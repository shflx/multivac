package app.multivac.mobile

import android.os.Bundle
import android.view.View
import android.webkit.CookieManager
import android.widget.TextView
import androidx.webkit.WebViewFeature
import app.multivac.mobile.ports.Bootstrap
import app.multivac.mobile.ports.RemotePage
import com.getcapacitor.BridgeActivity
import com.getcapacitor.CapConfig
import com.getcapacitor.Plugin
import com.getcapacitor.annotation.CapacitorPlugin

class MainActivity : BridgeActivity(), Bootstrap {
    internal var page: RemotePage? = null
        private set
    private var next: RemotePage? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        page = lastCustomNonConfigurationInstance as? RemotePage
        config = CapConfig.Builder(this).setLoggingEnabled(false).setWebContentsDebuggingEnabled(false)
            .setResolveServiceWorkerRequests(false).apply { page?.let { setServerUrl(it.origin) } }.create()
        super.onCreate(null)
    }

    // 只在本次重建传递一次，不进入系统保存状态，也不随下次重建复用。
    override fun onRetainCustomNonConfigurationInstance(): RemotePage? = next

    override fun load() {
        val listener = listenerSupported()
        registerPlugins(blocked.values.toList() + MultivacPlugin::class.java)
        super.load()
        val view = bridge.webView as GuardedWebView
        val cover = findViewById<TextView>(R.id.cover)
        if (blocked.any { (name, type) -> bridge.getPlugin(name)?.instance?.javaClass != type } ||
            !view.release(bridge, page?.origin, listener)) {
            cover.text = "请更新 Android 系统 WebView"
            return
        }
        if (page == null) cover.visibility = View.GONE
        else cover.postDelayed({ if (!isDestroyed && cover.isShown) openLocal() }, 30_000)
    }

    override fun openRemote(page: RemotePage, setCookie: String, isCurrent: () -> Boolean, onFailure: () -> Unit) {
        if (!isCurrent()) return
        CookieManager.getInstance().setCookie(page.origin, setCookie) { saved ->
            if (!isDestroyed && !isFinishing && isCurrent()) {
                if (!saved) onFailure() else {
                    next = page
                    recreate()
                }
            }
        }
    }

    override fun openLocal() {
        next = null
        recreate()
    }

    companion object {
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
