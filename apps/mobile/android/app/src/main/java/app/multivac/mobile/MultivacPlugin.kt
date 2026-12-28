package app.multivac.mobile

import android.view.View
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

@CapacitorPlugin(name = "Multivac")
class MultivacPlugin : Plugin() {
    @PluginMethod
    fun ready(call: PluginCall) {
        val host = activity as MainActivity
        host.runOnUiThread {
            val page = host.page
            if (host.isDestroyed || !host.hasWindowFocus() || page == null || call.data.length() != 2 ||
                call.data.opt("bridge") != 1 || call.data.opt("webBuild") != page.webBuild) {
                call.reject("网页版本或状态不匹配", "INCOMPATIBLE")
                return@runOnUiThread
            }
            host.findViewById<View>(R.id.cover).visibility = View.GONE
            call.resolve(JSObject().apply {
                put("scope", page.deviceId)
                put("pending", JSObject.NULL)
                put("push", "unconfigured")
            })
        }
    }
}
