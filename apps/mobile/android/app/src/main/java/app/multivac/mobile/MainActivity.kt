package app.multivac.mobile

import android.Manifest
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock.elapsedRealtime
import android.view.View
import android.webkit.CookieManager
import android.webkit.WebStorage
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.webkit.WebViewFeature
import app.multivac.mobile.ports.Bootstrap
import app.multivac.mobile.ports.RemotePage
import com.getcapacitor.*
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong

class MainActivity : BridgeActivity(), Bootstrap {
    private class Launch(val page: RemotePage?, val deadline: Long, val failure: MobileError?)
    internal var page: RemotePage? = null
        private set
    private var next: Launch? = null
    private var failure: MobileError? = null
    private var deadline = Long.MAX_VALUE
    private var delay = 1000L
    private enum class Operation { IDLE, CONNECT, UNPAIR }
    private var operation = Operation.IDLE
    private val busy get() = operation != Operation.IDLE
    private var localLoaded = false
    private var paired: Boolean? = null
    private var ready = false
    private var foreground = false
    private var enabled = false
    private val waiters = mutableListOf<PluginCall>()
    private val handler = Handler(Looper.getMainLooper())
    private val refresh = Runnable { if (foreground && ready) connect() }
    private val cover get() = findViewById<TextView>(R.id.cover)
    private val plugin get() = bridge.getPlugin("Multivac").instance as MultivacPlugin
    internal val inputs = MobileInputs(this)
    internal val audio = Recorder(this) { kind, run -> emit(kind, "run", run) }
    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        if (current() && page != null) Push.schedule(this)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        val launch = lastCustomNonConfigurationInstance as? Launch
        page = launch?.page
        failure = launch?.failure
        deadline = launch?.deadline ?: Long.MAX_VALUE
        config = CapConfig.Builder(this).setLoggingEnabled(false).setWebContentsDebuggingEnabled(false)
            .setResolveServiceWorkerRequests(false).apply { page?.let { setServerUrl(it.origin) } }.create()
        super.onCreate(null)
    }

    // 只在此次重建传递一次；进程被回收后必须从内置页重新证明身份。
    override fun onRetainCustomNonConfigurationInstance(): Any? = next

    override fun load() {
        val listener = listenerSupported()
        registerPlugins(blocked.values.toList() + MultivacPlugin::class.java)
        super.load()
        val view = bridge.webView as GuardedWebView
        cover.isClickable = true
        cover.text = "正在连接电脑…"
        if (blocked.any { (name, type) -> bridge.getPlugin(name)?.instance?.javaClass != type } ||
            !view.release(bridge, page?.origin, listener)) {
            cover.text = "请更新 Android 系统 WebView"
            return
        }
        enabled = true
        if (page != null) {
            handler.postDelayed({ if (current() && !ready) fail(MobileError("TIMEOUT")) }, 30000)
        } else {
            CookieManager.getInstance().removeAllCookies {
                if (current()) {
                    if (failure != null) showLocal() else connect()
                }
            }
        }
    }

    private fun current() = enabled && !isDestroyed && !isFinishing && next == null &&
        (page == null || page?.generation == liveGeneration)
    internal fun available(remote: Boolean, requireReady: Boolean = true): Boolean {
        val origin = page?.origin ?: "https://localhost"
        return current() && foreground && operation != Operation.UNPAIR && remote == (page != null) && (!requireReady || ready) &&
            bridge.webView.url in setOf(origin, "$origin/")
    }

    internal fun localFinished() {
        localLoaded = true
        renderLocal()
    }
    private fun showLocal() {
        paired = runCatching { Vault.read(this) != null }.getOrElse {
            failure = MobileError("STORAGE")
            true
        }
        renderLocal()
    }
    private fun renderLocal() {
        if (!localLoaded || paired == null || !current()) return
        val state = JSONObject().put("paired", paired).put("error", failure?.description.orEmpty())
        bridge.webView.evaluateJavascript("window.dispatchEvent(new CustomEvent('local-state',{detail:$state}))") {
            if (!busy && current()) cover.visibility = View.GONE
        }
    }

    internal fun scan(call: PluginCall) {
        if (busy || paired != false) return call.reject("当前无法扫码", "BUSY")
        inputs.scan(call) decoded@{ raw ->
            val qr = try { Binding.scan(raw) } catch (e: Exception) {
                fail(e as? MobileError ?: MobileError("QR"))
                return@decoded
            }
            connect(qr)
        }
    }

    internal fun reconnect(call: PluginCall) {
        if (operation == Operation.UNPAIR) return call.reject("正在解除配对", "BUSY")
        if (waiters.size >= 16) return call.reject("正在连接", "BUSY")
        waiters.add(call)
        if (!busy && (failure == null || elapsedRealtime() >= deadline || page == null)) connect()
        else if (!busy) settle("OFFLINE")
    }
    private fun settle(code: String? = null) {
        waiters.forEach { if (code == null) it.resolve() else it.reject("无法连接电脑", code) }
        waiters.clear()
    }

    private fun connect(qr: Binding? = null) {
        if (busy || !current()) return
        operation = Operation.CONNECT
        handler.removeCallbacks(refresh)
        if (page == null) cover.visibility = View.VISIBLE
        val previous = page
        io.execute {
            try {
                if (qr != null) {
                    val name = Build.MODEL.trim().take(64).takeIf { it.isNotBlank() && !Regex("[\\p{Cc}\\p{Cs}]").containsMatchIn(it) } ?: "Android 手机"
                    try {
                        MobileApi(qr).pair(name) { Vault.pending(this, it) }
                        Vault.confirm(this, qr.id)
                    } catch (e: Exception) {
                        // 可能是配对事务已提交但回包丢失。只用已落盘的派生密钥核实，绝不重放 pair。
                        if (e is MobileError && e.code in setOf("PAIR_USED", "PAIR_EXPIRED", "CHALLENGE_EXPIRED", "BAD_PROOF")) {
                            Vault.rejectPending(this, qr.id)
                            throw e
                        }
                        if (Vault.read(this)?.id != qr.id) throw e
                    }
                }
                val device = Vault.read(this)
                if (device == null && previous == null) {
                    handler.post { operation = Operation.IDLE; settle("INVALID"); showLocal() }
                    return@execute
                }
                checkNotNull(device)
                check(previous == null || previous.deviceId == device.id)
                val start = elapsedRealtime()
                val ticket = try { MobileApi(device).session() } catch (e: MobileError) {
                    if (e.code == "DEVICE_INVALID") Vault.rejectPending(this, device.id)
                    throw e
                }
                Vault.activate(this, device.id, ticket.pushConfigured)
                handler.post {
                    if (!current()) return@post
                    deadline = start + ticket.renewAfter
                    val target = previous ?: RemotePage(device.origin, ticket.build, device.id, serial.incrementAndGet())
                    openRemote(target, ticket.cookie, { current() && (page == null || page == target) }) { fail(MobileError("COOKIE")) }
                }
            } catch (e: Exception) {
                val error = e as? MobileError ?: MobileError("NETWORK")
                handler.post { if (current()) fail(error) }
            }
        }
    }

    override fun openRemote(page: RemotePage, setCookie: String, isCurrent: () -> Boolean, onFailure: () -> Unit) {
        if (!isCurrent()) return
        CookieManager.getInstance().setCookie(page.origin, setCookie) { saved ->
            if (!isDestroyed && !isFinishing && isCurrent()) {
                if (!saved) onFailure() else {
                    operation = Operation.IDLE
                    failure = null
                    delay = 1000L
                    settle()
                    if (this.page == null) {
                        liveGeneration = page.generation
                        next = Launch(page, deadline, null)
                        recreate()
                    } else {
                        schedule()
                        emit("connected")
                        syncPush()
                    }
                }
            }
        }
    }

    private fun schedule() {
        handler.removeCallbacks(refresh)
        if (foreground && ready && deadline != Long.MAX_VALUE) handler.postDelayed(refresh, maxOf(0L, deadline - elapsedRealtime()))
    }
    private fun fail(error: MobileError) {
        operation = Operation.IDLE
        failure = error
        settle(if (error.reason == "incompatible") "INCOMPATIBLE" else "OFFLINE")
        if (ready) emit("disconnected", "reason", error.reason)
        if (error.reason == "invalid" && paired != false) runCatching { Vault.pause(this) }
        if (page == null) showLocal()
        else if (!ready || error.reason in setOf("invalid", "incompatible")) openLocal()
        else {
            deadline = elapsedRealtime() + delay
            delay = minOf(delay * 2, 60000L)
            schedule()
        }
    }
    override fun openLocal() {
        liveGeneration = null
        next = Launch(null, Long.MAX_VALUE, failure)
        inputs.close()
        audio.interrupt()
        recreate()
    }

    internal fun markReady(call: PluginCall) {
        val target = requireNotNull(page)
        if (call.data.opt("bridge") != 1 || call.data.opt("webBuild") != target.webBuild) {
            call.reject("网页版本不匹配", "INCOMPATIBLE")
            fail(MobileError("BUILD"))
            return
        }
        val response = JSObject().apply {
            put("scope", target.deviceId)
            put("pending", Push.pending(this@MainActivity) ?: JSONObject.NULL)
            put("push", Push.status(this@MainActivity))
        }
        ready = true
        cover.visibility = View.GONE
        schedule()
        call.resolve(response)
        syncPush()
    }
    private fun syncPush() {
        if (!ready || !foreground || !current() || operation == Operation.UNPAIR || !Vault.active(this, page?.deviceId ?: return)) return
        val prefs = Vault.prefs(this)
        if (Messaging.configured && Build.VERSION.SDK_INT >= 33 && !Push.allowed(this) && !prefs.getBoolean("asked", false)) {
            prefs.edit().putBoolean("asked", true).apply()
            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        } else Push.schedule(this)
    }
    private fun emit(kind: String, key: String? = null, value: Any? = null) {
        if (ready && current()) plugin.emit(JSObject().apply { put("kind", kind); if (key != null) put(key, value) })
    }
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        runCatching { Push.click(this, intent) }
        if (foreground) dispatchOpen()
    }
    private fun dispatchOpen() {
        if (ready && current() && foreground) Push.pending(this)?.let { emit("open", "jump", it) }
    }
    internal fun acknowledge(id: String) {
        if (Push.acknowledge(this, id)) dispatchOpen()
    }

    internal fun unpair(call: PluginCall) {
        if (busy) return call.reject("请稍后重试", "BUSY")
        operation = Operation.UNPAIR
        inputs.close()
        handler.removeCallbacks(refresh)
        fun cancel() { operation = Operation.IDLE; schedule(); call.reject("已取消", "INTERRUPTED") }
        fun clear() {
            audio.interrupt()
            bridge.webView.stopLoading()
            bridge.webView.clearCache(true)
            WebStorage.getInstance().deleteAllData()
            try { Vault.clear(this) } catch (_: Exception) {
                call.reject("无法清除本机配对", "OFFLINE")
                fail(MobileError("STORAGE"))
                return
            }
            CookieManager.getInstance().removeAllCookies {
                if (current()) {
                    call.resolve()
                    failure = null
                    openLocal()
                }
            }
        }
        fun confirmLocal() {
            AlertDialog.Builder(this).setTitle("未能确认电脑已撤销")
                .setMessage("只清除此机后，仍须去旧电脑撤销这台设备。")
                .setNegativeButton("取消") { _, _ -> cancel() }.setOnCancelListener { cancel() }
                .setPositiveButton("只清除此机") { _, _ -> clear() }.show()
        }
        AlertDialog.Builder(this).setTitle("解除配对？").setMessage("将撤销此设备，清除本机登录、草稿和通知。")
            .setNegativeButton("取消") { _, _ -> cancel() }.setOnCancelListener { cancel() }
            .setPositiveButton("解除配对") { _, _ ->
                audio.interrupt()
                io.execute {
                    val success = runCatching { MobileApi(requireNotNull(Vault.read(this))).unpair() }.isSuccess
                    handler.post { if (current()) { if (success) clear() else confirmLocal() } }
                }
            }.show()
    }

    override fun onResume() {
        super.onResume()
        foreground = true
        inputs.resume()
        schedule()
        syncPush()
        dispatchOpen()
    }
    override fun onPause() {
        foreground = false
        handler.removeCallbacks(refresh)
        inputs.pause()
        audio.interrupt()
        super.onPause()
    }
    override fun onDestroy() {
        enabled = false
        handler.removeCallbacksAndMessages(null)
        inputs.close()
        audio.interrupt()
        super.onDestroy()
        // recreate 可能复用窗口，不会触发 Capacitor 在窗口分离时的销毁逻辑。
        if (isChangingConfigurations) {
            val view = bridge.webView
            (view.parent as? android.view.ViewGroup)?.removeView(view)
            view.destroy()
        }
    }

    companion object {
        private val io = Executors.newSingleThreadExecutor()
        private val serial = AtomicLong()
        private var liveGeneration: Long? = null
        internal var listenerSupported = { WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) }
        private val blocked = mapOf(
            "CapacitorHttp" to NoHttp::class.java,
            "CapacitorCookies" to NoCookies::class.java,
            "WebView" to NoWebView::class.java,
        )
    }
}

@CapacitorPlugin(name = "CapacitorHttp") class NoHttp : Plugin()
@CapacitorPlugin(name = "CapacitorCookies") class NoCookies : Plugin()
@CapacitorPlugin(name = "WebView") class NoWebView : Plugin()
