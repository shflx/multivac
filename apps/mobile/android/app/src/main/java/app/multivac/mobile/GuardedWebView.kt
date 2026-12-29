package app.multivac.mobile

import android.content.Context
import android.net.Uri
import android.util.AttributeSet
import android.webkit.*
import androidx.webkit.ProxyConfig
import androidx.webkit.ProxyController
import androidx.webkit.WebViewFeature
import com.getcapacitor.Bridge
import com.getcapacitor.BridgeWebViewClient
import com.getcapacitor.CapacitorWebView

class GuardedWebView(context: Context, attrs: AttributeSet) : CapacitorWebView(context, attrs) {
    private var requested: String? = null
    private var legacyBridge = false

    // Bridge 构造期间会先装通用接口、再主动导航；此时尚未装好定源策略。
    override fun addJavascriptInterface(obj: Any, name: String) {
        if (name == "androidBridge") legacyBridge = true
    }

    override fun loadUrl(url: String) { requested = url }

    internal fun release(bridge: Bridge, remote: String?, listener: Boolean): Boolean {
        val origin = remote ?: "https://localhost"
        if (!listener || legacyBridge || requested != origin ||
            !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT) ||
            !WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) return false

        settings.apply {
            allowFileAccess = false
            allowContentAccess = false
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(true)
            setGeolocationEnabled(false)
        }
        ServiceWorkerController.getInstance().serviceWorkerWebSettings.blockNetworkLoads = true
        setDownloadListener { _, _, _, _, _ -> }
        val host = bridge.activity as MainActivity
        webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: WebChromeClient.FileChooserParams): Boolean {
                if (remote == null || !view.hasWindowFocus()) return false
                val multiple = params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE
                return host.inputs.choose(callback, Selection(params.acceptTypes, multiple))
            }
        }
        bridge.setWebViewClient(OriginClient(bridge, origin, remote == null, host))
        ProxyController.getInstance().setProxyOverride(
            ProxyConfig.Builder().addDirect().build(), context.mainExecutor
        ) {
            post { if (isAttachedToWindow) super.loadUrl(origin) }
        }
        return true
    }
}

private class OriginClient(bridge: Bridge, val origin: String, val local: Boolean, val host: MainActivity) : BridgeWebViewClient(bridge) {
    override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
        host.inputs.close()
        host.audio.interrupt()
        super.onPageStarted(view, url, favicon)
    }

    override fun onPageFinished(view: WebView, url: String) {
        super.onPageFinished(view, url)
        if (local && root(Uri.parse(url))) host.localFinished()
    }

    private fun root(url: Uri) = url.toString() == "$origin/" || url.toString() == origin

    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) =
        !request.isForMainFrame || request.isRedirect || !root(request.url)

    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
        val url = request.url
        if ("${url.scheme}://${url.encodedAuthority}" != origin || request.isRedirect ||
            (request.isForMainFrame && !root(url)) || url.path.orEmpty().startsWith("/_capacitor_")) return denied()
        if (!local) return null
        if (!root(url) && !url.path.orEmpty().matches(Regex("/assets/[a-zA-Z0-9_.-]+"))) return denied()
        return super.shouldInterceptRequest(view, request) ?: denied()
    }

    private fun denied() = WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", emptyMap(), null)
}
