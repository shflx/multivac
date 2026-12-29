package app.multivac.mobile

import okhttp3.ConnectionPool
import okhttp3.CookieJar
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.MediaType.Companion.toMediaType
import org.json.JSONObject
import org.json.JSONTokener
import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.net.Proxy
import java.security.MessageDigest
import java.security.SecureRandom
import java.time.Instant
import java.time.format.DateTimeFormatterBuilder
import java.util.Base64
import java.util.concurrent.TimeUnit
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

internal val mobileId = Regex("[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}")
private val utc = DateTimeFormatterBuilder().appendInstant(3).toFormatter()
internal fun timestamp(value: String) = Instant.parse(value).also {
    require(value.length == 24 && utc.format(it) == value)
}.toEpochMilli()

internal fun JSONObject.exact(vararg keys: String) = apply {
    require(length() == keys.size && keys.all { has(it) })
}
internal fun JSONObject.text(key: String, max: Int = 128) = (get(key) as String).also {
    require(it.length in 1..max && !Regex("[\\p{Cc}\\p{Cs}]").containsMatchIn(it))
}
private fun json(value: String): JSONObject {
    val parser = JSONTokener(value)
    val body = parser.nextValue() as JSONObject
    require(parser.nextClean() == '\u0000')
    return body
}

internal fun ByteArray.encode() = Base64.getUrlEncoder().withoutPadding().encodeToString(this)
internal fun String.secret() = Base64.getUrlDecoder().decode(this).also {
    require(it.size == 32 && it.encode() == this)
}
internal fun frame(fields: List<String>): ByteArray {
    val bytes = ByteArrayOutputStream()
    DataOutputStream(bytes).use { output -> fields.forEach { field ->
        val utf8 = field.toByteArray()
        output.writeInt(utf8.size)
        output.write(utf8)
    } }
    return bytes.toByteArray()
}
internal fun hmac(key: ByteArray, fields: List<String>): ByteArray = Mac.getInstance("HmacSHA256").run {
    init(SecretKeySpec(key, "HmacSHA256"))
    doFinal(frame(fields))
}

internal class Binding(val instance: String, val id: String, val origin: String, val key: ByteArray) {
    init {
        require(instance.matches(Regex("[a-f0-9]{24}")) && mobileId.matches(id) && key.size == 32)
        val parts = requireNotNull(Regex("http://100\\.([0-9]{2,3})\\.([0-9]{1,3})\\.([0-9]{1,3})(?::([0-9]{1,5}))?").matchEntire(origin)).groupValues
        fun number(index: Int, range: IntRange) = parts[index].toInt().also {
            require(it.toString() == parts[index] && it in range)
        }
        number(1, 64..127)
        number(2, 0..255)
        number(3, 0..255)
        if (parts[4].isNotEmpty()) require(number(4, 1..65535) != 80)
    }
    fun active(nonce: String) = Binding(instance, id, origin, hmac(key, listOf("mv/active/1", nonce)))
    fun base() = JSONObject().put("instanceId", instance).put("deviceId", id).put("origin", origin)

    companion object {
        fun parse(data: JSONObject) = Binding(data.text("instanceId"), data.text("deviceId"), data.text("origin"), data.text("key").secret())
        fun scan(raw: String): Binding {
            require(raw.length <= 2048)
            val data = json(raw).exact("instanceId", "deviceId", "origin", "protocol", "key", "expiresAt")
            if (data.get("protocol") != 1) throw MobileError("UPDATE_APP")
            timestamp(data.text("expiresAt")) // 截止时间由电脑单调时钟裁定，不能信任手机时钟。
            return parse(data)
        }
    }
}

internal class MobileError(val code: String) : Exception() {
    val reason get() = when (code) {
        "REMOTE_DISABLED" -> "disabled"
        "DEVICE_INVALID", "INSTANCE_MISMATCH", "BAD_PROOF", "PAIR_USED", "PAIR_EXPIRED", "ORIGIN_MISMATCH", "QR" -> "invalid"
        "UPDATE_APP", "UPDATE_SERVER", "WEB_UNAVAILABLE", "BUILD" -> "incompatible"
        else -> "network"
    }
    val description get() = when (code) {
        "REMOTE_DISABLED" -> "远程访问未开启。请在电脑上开启后重试。"
        "UPDATE_APP" -> "版本不兼容。请更新手机 APP。"
        "UPDATE_SERVER" -> "版本不兼容。请更新电脑端。"
        "WEB_UNAVAILABLE", "BUILD" -> "版本不兼容。请重新构建电脑端网页后重试。"
        "PAIR_USED" -> "二维码已使用，请在电脑上刷新后重扫。"
        "PAIR_EXPIRED" -> "二维码已过期，请在电脑上刷新后重扫。"
        "QR" -> "这不是有效的 Multivac 配对码。"
        "DEVICE_INVALID" -> "配对已失效。请核对电脑，解除配对后重新扫码。"
        "BAD_PROOF", "INSTANCE_MISMATCH", "ORIGIN_MISMATCH" -> "配对已失效或电脑身份不符。请先核对电脑和地址。"
        "LOGIN_RATE_LIMITED" -> "连接过于频繁，请稍后重试。"
        "STORAGE" -> "无法读取或保存配对信息。请检查设备存储后重试。"
        else -> "网络不通。请检查 Tailscale、电脑服务和远程访问开关。"
    }
}

internal class Ticket(val cookie: String, val build: String, val renewAfter: Long, val pushConfigured: Boolean)
internal class Reply(val body: JSONObject, val cookies: List<String> = emptyList())
internal fun ticket(reply: Reply, instance: String): Ticket {
    val data = reply.body.exact("expiresAt", "serverTime", "webBuild", "cookieName", "pushConfigured")
    val name = data.text("cookieName")
    require(name == "multivac_remote" || name == "multivac_remote_$instance")
    val cookie = reply.cookies.single()
    val fields = cookie.split(';').map { it.trim() }
    require(fields.size == 5 && fields.drop(1).toSet() == setOf("Path=/", "HttpOnly", "SameSite=Strict", "Max-Age=43200"))
    require(fields.first().startsWith("$name="))
    fields.first().substringAfter('=').secret()
    val ttl = timestamp(data.text("expiresAt")) - timestamp(data.text("serverTime"))
    require(ttl in 300001L..43200000L)
    return Ticket(cookie, data.text("webBuild"), ttl - 300000, data.get("pushConfigured") as Boolean)
}

// 不保留空闲连接：电脑端会先关闭它们，而请求不自动重发，复用时会误报网络不通。
private val client = OkHttpClient.Builder().proxy(Proxy.NO_PROXY).cookieJar(CookieJar.NO_COOKIES)
    .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false)
    .connectionPool(ConnectionPool(0, 1, TimeUnit.SECONDS))
    .callTimeout(12, TimeUnit.SECONDS).build()

private fun request(origin: String, route: String, data: JSONObject): Reply {
    val body = data.toString().toByteArray().toRequestBody("application/json".toMediaType())
    require(body.contentLength() <= 16384)
    val request = Request.Builder().url("$origin/api/mobile/$route").header("Origin", origin)
        .method(if (route == "push") "PUT" else "POST", body).build()
    return client.newCall(request).execute().use { res ->
        val source = requireNotNull(res.body).source()
        require(!source.request(16385))
        val result = json(source.readUtf8())
        if (res.code != 200) {
            val error = result.exact("error").getJSONObject("error").exact("code", "message")
            error.text("message", 512)
            throw MobileError(error.text("code"))
        }
        Reply(result, res.headers("Set-Cookie"))
    }
}

internal class MobileApi(
    private val device: Binding,
    private val send: (String, String, JSONObject) -> Reply = ::request,
    private val nonce: () -> String = { ByteArray(32).also { SecureRandom().nextBytes(it) }.encode() }
) {
    private fun exchange(op: String, args: List<String> = emptyList(), beforeProof: (String) -> Unit = {}): Reply {
        val c = nonce()
        val start = device.base().put("protocol", 1).put("bridge", 1).put("op", op).put("clientNonce", c)
        val challenge = send(device.origin, "challenge", start).body.exact("serverNonce", "serverProof")
        val s = challenge.text("serverNonce")
        s.secret()
        val transcript = listOf("1", "1", op, device.instance, device.id, device.origin, c, s)
        val expected = hmac(device.key, listOf("mv/server/1") + transcript)
        val actual = runCatching { challenge.text("serverProof").secret() }.getOrElse { throw MobileError("BAD_PROOF") }
        if (!MessageDigest.isEqual(expected, actual)) throw MobileError("BAD_PROOF")
        beforeProof(c)
        val proof = hmac(device.key, listOf("mv/client/1") + transcript + args)
        val payload = JSONObject().put("serverNonce", s).put("clientProof", proof.encode())
        when (op) {
            "pair" -> payload.put("name", args.single())
            "push" -> {
                payload.put("revision", args[0].toInt()).put("state", args[1])
                if (args[1] == "ready") payload.put("token", args[2])
            }
        }
        val reply = send(device.origin, op, payload)
        if (op != "session") require(reply.body.exact("ok").get("ok") == true)
        return reply
    }

    fun pair(name: String, pending: (Binding) -> Unit) {
        exchange("pair", listOf(name)) { pending(device.active(it)) }
    }
    fun session() = ticket(exchange("session"), device.instance)
    fun unpair() { exchange("unpair") }
    fun push(revision: Int, state: String, token: String, checkCurrent: () -> Unit) {
        exchange("push", listOf(revision.toString(), state, token)) { checkCurrent() }
    }
}
