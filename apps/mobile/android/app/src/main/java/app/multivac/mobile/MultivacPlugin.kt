package app.multivac.mobile

import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

@CapacitorPlugin(name = "Multivac")
class MultivacPlugin : Plugin() {
    internal fun emit(data: JSObject) = notifyListeners("mobile", data)

    private fun invoke(call: PluginCall, vararg keys: String, action: MainActivity.() -> Unit) {
        val host = activity as MainActivity
        val document = host.document
        host.runOnUiThread {
            if (document != host.document) {
                call.reject("页面已失效", "DENIED")
                return@runOnUiThread
            }
            val remote = when (call.methodName) {
                "scan" -> false
                "reconnect", "unpair" -> host.page != null
                else -> true
            }
            val handshake = call.methodName == "ready" && host.page != null
            if (!handshake && !host.available(remote, remote)) {
                call.reject("此页面或状态不可用", "DENIED")
                return@runOnUiThread
            }
            try {
                call.data.exact(*keys)
                host.action()
            } catch (_: Exception) {
                call.reject("参数或状态无效", "INVALID")
            }
        }
    }

    private fun PluginCall.runId() = data.text("run").also { require(mobileId.matches(it)) }
    private fun PluginCall.number(name: String, min: Int) = (data.get(name) as Int).also { require(it >= min) }

    @PluginMethod fun ready(call: PluginCall) = invoke(call, "bridge", "webBuild") { markReady(call) }
    @PluginMethod fun notificationSettings(call: PluginCall) = invoke(call) {
        startActivity(android.content.Intent(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS)
            .putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, packageName))
        call.resolve()
    }
    @PluginMethod fun background(call: PluginCall) = invoke(call) {
        if (moveTaskToBack(true)) call.resolve() else call.reject("无法退到后台", "DENIED")
    }
    @PluginMethod fun scan(call: PluginCall) = invoke(call) { this.scan(call) }
    @PluginMethod fun reconnect(call: PluginCall) = invoke(call) { this.reconnect(call) }
    @PluginMethod fun unpair(call: PluginCall) = invoke(call) { this.unpair(call) }
    @PluginMethod fun acknowledgeOpen(call: PluginCall) = invoke(call, "eventId") {
        acknowledge(call.data.text("eventId"))
        call.resolve()
    }
    @PluginMethod fun start(call: PluginCall) = invoke(call, "run", "maxSeconds") {
        audio.start(call.runId(), call.number("maxSeconds", 1), call)
    }
    @PluginMethod fun stop(call: PluginCall) = invoke(call, "run") { audio.stop(call.runId(), call) }
    @PluginMethod fun read(call: PluginCall) = invoke(call, "run", "offset") {
        audio.read(call.runId(), call.number("offset", 0), call)
    }
    @PluginMethod fun discard(call: PluginCall) = invoke(call, "run") {
        audio.discard(call.runId())
        call.resolve()
    }
}
