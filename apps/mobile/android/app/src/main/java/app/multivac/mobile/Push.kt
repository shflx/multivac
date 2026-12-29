package app.multivac.mobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.work.*
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

internal class Notice(val id: String, val expires: Long, val text: String, val target: JSONObject?) {
    companion object {
        fun parse(data: Map<String, String>, device: String, now: Long): Notice {
            require(data["v"] == "1" && data["deviceId"] == device && mobileId.matches(device))
            val id = data.getValue("eventId")
            require(id.startsWith("multivac:") && mobileId.matches(id.removePrefix("multivac:")))
            val expires = timestamp(data.getValue("expiresAt"))
            require(expires > now && JSONObject(data).toString().toByteArray().size <= 3500)
            val base = setOf("v", "eventId", "deviceId", "expiresAt", "kind")
            return when (data["kind"]) {
                "reminder" -> {
                    require(data.keys == base + "notificationId" + "text")
                    val notification = data.getValue("notificationId")
                    require(notification.isNotBlank() && data.getValue("text").isNotBlank())
                    Notice(id, expires, data.getValue("text"), JSONObject().put("kind", "reminder").put("notificationId", notification))
                }
                "inbox-count" -> {
                    val count = data.getValue("count")
                    require(data.keys == base + "count" && count.matches(Regex("[1-9][0-9]*")))
                    Notice(id, expires, "有 $count 项待处理", JSONObject().put("kind", "inbox"))
                }
                "test" -> {
                    require(data.keys == base)
                    Notice(id, expires, "测试编号：$id", null)
                }
                else -> error("未知通知")
            }
        }
    }
}

internal object Push {
    private const val CHANNEL = "multivac"
    private const val WORK = "mobile-push"
    private const val ACTION = "app.multivac.mobile.OPEN"
    private fun manager(context: Context) = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    fun allowed(context: Context): Boolean {
        val manager = manager(context)
        manager.createNotificationChannel(NotificationChannel(CHANNEL, "提醒和待处理事项", NotificationManager.IMPORTANCE_HIGH))
        val channel = manager.getNotificationChannel(CHANNEL) ?: return false
        return manager.areNotificationsEnabled() && channel.importance != NotificationManager.IMPORTANCE_NONE
    }

    fun status(context: Context): String {
        if (!allowed(context)) return "denied"
        if (!Messaging.configured) return "unconfigured"
        val prefs = Vault.prefs(context)
        return when {
            !prefs.getBoolean("serverPush", false) -> "unconfigured"
            prefs.getString("state", null) == "ready" && prefs.getInt("sent", -1) == prefs.getInt("revision", 0) -> "registered"
            else -> "waiting"
        }
    }

    fun schedule(context: Context) {
        // 私网可达时系统可能仍判定公网未验证；实际连接失败由 Worker 退避重试。
        val work = OneTimeWorkRequestBuilder<RegistrationWorker>().build()
        WorkManager.getInstance(context).enqueueUniqueWork(WORK, ExistingWorkPolicy.REPLACE, work)
    }
    fun cancel(context: Context) {
        WorkManager.getInstance(context).cancelUniqueWork(WORK)
        manager(context).cancelAll()
    }

    fun receive(context: Context, data: Map<String, String>) = synchronized(Vault) {
        val device = data.getValue("deviceId")
        if (!Vault.active(context, device) || !allowed(context)) return@synchronized
        val now = System.currentTimeMillis()
        val notice = Notice.parse(data, device, now)
        val prefs = Vault.prefs(context)
        val key = "seen:${notice.id}"
        if (prefs.contains(key)) return@synchronized
        val edit = prefs.edit()
        for ((name, value) in prefs.all) {
            if (name.startsWith("seen:") && value is Long && value <= now) edit.remove(name)
            if (name.startsWith("ref:") && value is String && JSONObject(value).getLong("expires") <= now) edit.remove(name)
        }
        val redacted = Notification.Builder(context, CHANNEL).setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("Multivac 有新通知").setVisibility(Notification.VISIBILITY_PUBLIC).build()
        val notification = Notification.Builder(context, CHANNEL).setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("Multivac").setContentText(notice.text).setStyle(Notification.BigTextStyle().bigText(notice.text))
            .setTimeoutAfter(notice.expires - now).setAutoCancel(true)
            .setVisibility(Notification.VISIBILITY_PRIVATE).setPublicVersion(redacted)
        notice.target?.let {
            val ref = UUID.randomUUID().toString()
            val jump = JSONObject().put("eventId", notice.id).put("target", it)
            edit.putString("ref:$ref", JSONObject().put("deviceId", device).put("jump", jump).put("expires", notice.expires).toString())
            val intent = Intent(context, MainActivity::class.java).setAction(ACTION).setIdentifier(ref)
            notification.setContentIntent(PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_ONE_SHOT))
        }
        check(edit.putLong(key, notice.expires).commit())
        val tag = if (data["kind"] == "inbox-count") "inbox" else notice.id
        manager(context).notify(tag, 1, notification.build())
    }

    fun click(context: Context, intent: Intent) = synchronized(Vault) {
        if (intent.action != ACTION) return@synchronized
        val ref = intent.identifier ?: return@synchronized
        if (!mobileId.matches(ref)) return@synchronized
        val prefs = Vault.prefs(context)
        val entry = JSONObject(prefs.getString("ref:$ref", null) ?: return@synchronized)
        if (!Vault.active(context, entry.getString("deviceId")) || entry.getLong("expires") <= System.currentTimeMillis()) return@synchronized
        val queue = queue(context).put(entry.getJSONObject("jump"))
        check(prefs.edit().remove("ref:$ref").putString("pendingOpens", queue.toString()).commit())
    }
    private fun queue(context: Context) = JSONArray(Vault.prefs(context).getString("pendingOpens", null) ?: "[]")
    fun pending(context: Context): JSONObject? = queue(context).optJSONObject(0)
    fun acknowledge(context: Context, id: String): Boolean = synchronized(Vault) {
        val queue = queue(context)
        if (queue.optJSONObject(0)?.getString("eventId") != id) return@synchronized false
        queue.remove(0)
        check(Vault.prefs(context).edit().putString("pendingOpens", queue.toString()).commit())
        true
    }
}

class RegistrationWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result = try {
        registerDevice()
        Result.success()
    } catch (e: MobileError) {
        if (e.reason == "invalid" || e.code in setOf("STALE_PUSH", "TOKEN_CONFLICT")) Result.failure() else Result.retry()
    } catch (_: Exception) { Result.retry() }

    private fun registerDevice(stale: Int? = null) {
        val app = applicationContext
        val device = Vault.read(app) ?: return
        if (!Vault.active(app, device.id)) return
        val state = when {
            !Messaging.configured -> "unconfigured"
            !Push.allowed(app) -> "denied"
            else -> "ready"
        }
        val token = if (state == "ready") Messaging.token() else ""
        if (state == "ready") require(token.length in 1..4096 && token.none { it.isISOControl() })
        val prefs = Vault.prefs(app)
        fun current() = !isStopped && Vault.active(app, device.id)
        val revision = synchronized(Vault) {
            if (!current()) return
            val previous = prefs.getInt("revision", 0)
            if (stale != null && previous != stale) return
            if (stale == null && state == prefs.getString("state", null) && token == prefs.getString("token", null)) {
                previous
            } else {
                val next = Math.incrementExact(previous)
                check(prefs.edit().putInt("revision", next).putString("state", state).putString("token", token).commit())
                next
            }
        }
        fun latest() = current() && prefs.getInt("revision", 0) == revision
        try {
            MobileApi(device).push(revision, state, token) { check(latest()) }
        } catch (e: MobileError) {
            if (e.code != "STALE_PUSH" || stale != null) throw e
            // 旧登记在电脑端已作废；重新读取权限和令牌，只推进一次，避免持续冲突时空转。
            if (latest()) registerDevice(revision)
            return
        }
        synchronized(Vault) { if (latest()) prefs.edit().putInt("sent", revision).commit() }
    }
}
