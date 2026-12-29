package app.multivac.mobile

import android.Manifest
import android.animation.ValueAnimator
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import android.os.SystemClock.elapsedRealtime
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.WebStorage
import android.webkit.WebView
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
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
    private class Retained(val launch: Launch, val gate: GateController)
    private var gate = GateController()
    private val authentication: DeviceAuthentication = SystemAuthentication(this)
    private lateinit var gateScreen: GateScreen
    private var verification: CancellationSignal? = null
    private var lockout = false
    private var dialog: AlertDialog? = null
    @Volatile internal var document = 0L
        private set
    private var pendingReady: PluginCall? = null
    private var startLocal: (() -> Unit)? = null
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
    private val foreground get() = gate.visible
    private var enabled = false
    private val waiters = mutableListOf<PluginCall>()
    private val handler = Handler(Looper.getMainLooper())
    private val refresh = Runnable { if (foreground && ready) connect() }
    private val cover get() = findViewById<View>(R.id.cover)
    private var progressSince = 0L
    private var safeArea = Insets.NONE
    private val plugin get() = bridge.getPlugin("Multivac").instance as MultivacPlugin
    internal val inputs = MobileInputs(this)
    internal val audio = Recorder(this) { kind, run -> emit(kind, "run", run) }
    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        if (current() && page != null) Push.schedule(this)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        val retained = lastCustomNonConfigurationInstance as? Retained
        val launch = retained?.launch
        gate = retained?.gate ?: GateController()
        if (Build.VERSION.SDK_INT >= 33) setRecentsScreenshotEnabled(false)
        else window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        page = launch?.page
        failure = launch?.failure
        deadline = launch?.deadline ?: Long.MAX_VALUE
        config = CapConfig.Builder(this).setLoggingEnabled(false).setWebContentsDebuggingEnabled(false)
            .setResolveServiceWorkerRequests(false).apply { page?.let { setServerUrl(it.origin) } }.create()
        super.onCreate(null)
        runCatching { Push.click(this, intent) }
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val verifying = gate.state as? Gate.Verifying
                val view = bridge.webView
                when {
                    verifying != null -> {
                        gate.authenticated(verifying.attempt, false)
                        verification?.cancel()
                        renderGate()
                    }
                    !foreground -> moveTaskToBack(true)
                    ViewCompat.getRootWindowInsets(view)?.isVisible(WindowInsetsCompat.Type.ime()) == true ->
                        ViewCompat.getWindowInsetsController(view)?.hide(WindowInsetsCompat.Type.ime())
                    available(true) -> emit("back")
                    else -> moveTaskToBack(true)
                }
            }
        })
        if (Build.VERSION.SDK_INT >= 31) splashScreen.setOnExitAnimationListener { it.remove() }
    }

    // 只在此次重建传递一次；进程被回收后必须从内置页重新证明身份。
    override fun onRetainCustomNonConfigurationInstance(): Any {
        verification?.cancel()
        gate.invalidateAttempt()
        return Retained(next ?: Launch(page, deadline, failure), gate)
    }

    override fun load() {
        val listener = listenerSupported()
        registerPlugins(blocked.values.toList() + MultivacPlugin::class.java)
        super.load()
        gateScreen = GateScreen(this) { resumeGate(retry = true) }
        val view = bridge.webView as GuardedWebView
        // 部分系统 WebView 不报告安全区或键盘高度，直接收缩远端网页的实际视口。
        if (page != null) ViewCompat.setOnApplyWindowInsetsListener(view) { web, insets ->
            val bounds = insets.getInsets(WindowInsetsCompat.Type.systemBars() or
                WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            val params = web.layoutParams as ViewGroup.MarginLayoutParams
            if (params.leftMargin != bounds.left || params.topMargin != bounds.top ||
                params.rightMargin != bounds.right || params.bottomMargin != bounds.bottom) {
                params.setMargins(bounds.left, bounds.top, bounds.right, bounds.bottom)
                web.layoutParams = params
            }
            WindowInsetsCompat.CONSUMED
        }
        ViewCompat.setOnApplyWindowInsetsListener(cover) { _, insets ->
            safeArea = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            if (localLoaded) applySafeArea()
            insets
        }
        if (page != null) showProgress("正在连接电脑…")
        if (blocked.any { (name, type) -> bridge.getPlugin(name)?.instance?.javaClass != type } ||
            !view.release(bridge, page?.origin, listener)) {
            showProgress("请更新 Android 系统 WebView", false)
            return
        }
        enabled = true
        if (page == null) {
            startLocal = {
                CookieManager.getInstance().removeAllCookies {
                    if (current()) {
                        if (failure != null) showLocal() else connect()
                    }
                }
            }
        }
    }

    private fun current() = enabled && !isDestroyed && !isFinishing && next == null &&
        (page == null || page?.generation == liveGeneration)
    private fun trusted(remote: Boolean): Boolean {
        val origin = page?.origin ?: "https://localhost"
        return current() && operation != Operation.UNPAIR && remote == (page != null) &&
            bridge.webView.url in setOf(origin, "$origin/")
    }
    internal fun available(remote: Boolean, requireReady: Boolean = true) =
        foreground && (!requireReady || ready) && trusted(remote)

    private fun showProgress(message: String, running: Boolean = true) {
        progressSince = elapsedRealtime()
        cover.visibility = View.VISIBLE
        // 遮罩覆盖期间，不让读屏读到下面网页的旧状态。
        bridge.webView.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        findViewById<TextView>(R.id.status).text = message
        // 系统关闭动画时只保留文字，不显示静止的进度环。
        findViewById<View>(R.id.progress).visibility = if (running && ValueAnimator.areAnimatorsEnabled()) View.VISIBLE else View.GONE
    }
    private fun hideCover() {
        progressSince = 0L
        cover.visibility = View.GONE
        findViewById<TextView>(R.id.status).text = ""
        if (foreground && hasWindowFocus()) bridge.webView.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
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
    // 旧版 WebView 的 env(safe-area-inset-*) 不含状态栏和手势区，内置页改用原生提供的值。
    private fun applySafeArea() {
        val density = resources.displayMetrics.density
        val sides = mapOf("top" to safeArea.top, "right" to safeArea.right, "bottom" to safeArea.bottom, "left" to safeArea.left)
        bridge.webView.evaluateJavascript(sides.entries.joinToString("") { (side, px) ->
            "document.documentElement.style.setProperty('--safe-area-inset-$side','${px / density}px');"
        }, null)
    }
    private fun renderLocal() {
        if (!localLoaded || paired == null || !current()) return
        applySafeArea()
        val reason = failure?.let { JSONObject().put("reason", it.reason).put("code", it.code) }
        val state = JSONObject().put("paired", paired).put("failure", reason ?: JSONObject.NULL)
        val view = bridge.webView
        val generation = document
        view.evaluateJavascript("window.dispatchEvent(new CustomEvent('local-state',{detail:$state}))") {
            if (!current() || generation != document || !view.isAttachedToWindow) return@evaluateJavascript
            // 等新状态绘制后再揭开遮罩；进度至少停留片刻，避免快速失败时一闪而过。
            view.postVisualStateCallback(0, object : WebView.VisualStateCallback() {
                override fun onComplete(id: Long) {
                    val remaining = progressSince + MIN_PROGRESS_MS - elapsedRealtime()
                    handler.postDelayed({ if (!busy && current() && generation == document) hideCover() }, maxOf(0L, remaining))
                }
            })
        }
    }

    internal fun scan(call: PluginCall) {
        if (busy || paired != false) return call.reject("当前无法扫码", "BUSY")
        inputs.scan(call) { connect(it) }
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
        if (page == null && (qr != null || paired == true)) showProgress("正在连接电脑…")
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
                if (previous == null && paired == null) handler.post { if (busy && current()) showProgress("正在连接电脑…") }
                check(previous == null || previous.deviceId == device.id)
                val start = elapsedRealtime()
                val ticket = try { MobileApi(device).session() } catch (e: MobileError) {
                    if (e.code == "DEVICE_INVALID") Vault.rejectPending(this, device.id)
                    throw e
                }
                Vault.activate(this, device.id, ticket.pushConfigured)
                runCatching { Push.schedule(this) }
                handler.post {
                    if (!current()) return@post
                    deadline = start + ticket.renewAfter
                    val target = previous ?: RemotePage(device.origin, ticket.build, device.id, serial.incrementAndGet())
                    openRemote(target, ticket.cookie, { current() && (page == null || page == target) }) { fail(MobileError("COOKIE")) }
                }
            } catch (e: Exception) {
                val error = e as? MobileError ?: MobileError("NETWORK")
                handler.post {
                    if (!current()) return@post
                    if (qr != null && error.code in setOf("PAIR_EXPIRED", "PAIR_USED") && inputs.rescan(qr.id)) {
                        operation = Operation.IDLE
                        hideCover()
                    } else {
                        if (qr != null) inputs.finishScan()
                        fail(error)
                    }
                }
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
        val target = page ?: return call.reject("页面已失效", "DENIED")
        if (!trusted(true)) return call.reject("页面已失效", "DENIED")
        if (!foreground) {
            if (pendingReady == null) pendingReady = call else call.reject("正在等待解锁", "BUSY")
            return
        }
        if (call.data.opt("bridge") != BRIDGE_VERSION || call.data.opt("webBuild") != target.webBuild) {
            call.reject("网页版本不匹配", "INCOMPATIBLE")
            fail(MobileError("BUILD"))
            return
        }
        ready = true
        val response = JSObject().apply {
            put("scope", target.deviceId)
            put("pending", pendingJump() ?: JSONObject.NULL)
            put("push", Push.status(this@MainActivity))
        }
        hideCover()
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
        }
    }
    private fun emit(kind: String, key: String? = null, value: Any? = null) {
        if (ready && current()) plugin.emit(JSObject().apply { put("kind", kind); if (key != null) put(key, value) })
    }
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        runCatching { Push.click(this, intent) }
        if (foreground) dispatchOpen() else if (::gateScreen.isInitialized) renderGate()
    }
    private fun pendingJump(): JSONObject? {
        val target = page ?: return null
        if (!available(true) || !Vault.active(this, target.deviceId)) return null
        return Push.pending(this)
    }
    private fun dispatchOpen() {
        pendingJump()?.let { emit("open", "jump", it) }
    }
    internal fun acknowledge(id: String) {
        if (pendingJump()?.getString("eventId") == id && Push.acknowledge(this, id)) dispatchOpen()
    }

    internal fun unpair(call: PluginCall) {
        if (busy) return call.reject("请稍后重试", "BUSY")
        operation = Operation.UNPAIR
        inputs.close(pageEnded = false)
        handler.removeCallbacks(refresh)
        fun cancel() {
            operation = Operation.IDLE
            if (page == null) hideCover()
            schedule()
            call.reject("已取消", "INTERRUPTED")
        }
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
            if (!foreground) return cancel()
            dialog = AlertDialog.Builder(this).setTitle("未能确认电脑已撤销")
                .setMessage("只清除此机后，仍须去旧电脑撤销这台设备。")
                .setNegativeButton("取消") { _, _ -> cancel() }.setOnCancelListener { cancel() }
                .setPositiveButton("只清除此机") { _, _ -> if (foreground && current()) clear() else cancel() }.show()
        }
        dialog = AlertDialog.Builder(this).setTitle("解除配对？").setMessage("将撤销此设备，并清除本机的登录、草稿和通知。电脑上的会话与任务不受影响，重新使用需要再次扫码。")
            .setNegativeButton("取消") { _, _ -> cancel() }.setOnCancelListener { cancel() }
            .setPositiveButton("解除配对") { _, _ ->
                if (!foreground || !current()) return@setPositiveButton cancel()
                audio.interrupt()
                if (page == null) showProgress("正在解除配对…")
                io.execute {
                    val success = runCatching { MobileApi(requireNotNull(Vault.read(this))).unpair() }.isSuccess
                    handler.post { if (current()) { if (success) clear() else confirmLocal() } }
                }
            }.show()
    }

    private val timeout = Runnable { if (current() && !ready && foreground) fail(MobileError("TIMEOUT")) }

    internal fun pageStarted() {
        if (document != 0L && gate.state is Gate.Verifying) {
            gate.invalidateAttempt()
            verification?.cancel()
            renderGate()
        }
        document++
        pendingReady = null
        ready = false
        localLoaded = false
        inputs.close()
        audio.interrupt()
        handler.removeCallbacks(refresh)
        if (page != null) {
            showProgress("正在连接电脑…")
            handler.removeCallbacks(timeout)
            if (foreground) handler.postDelayed(timeout, 30000)
        }
    }

    // 手势概览可能只让窗口失焦，Activity 仍处于 RESUMED，系统展示的是实时画面而非截图。
    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (::gateScreen.isInitialized && foreground) renderGate()
    }

    private fun renderGate() {
        val view = bridge.webView
        val exposed = foreground && hasWindowFocus()
        view.visibility = if (foreground) View.VISIBLE else View.INVISIBLE
        view.importantForAccessibility = if (exposed && cover.visibility != View.VISIBLE)
            View.IMPORTANT_FOR_ACCESSIBILITY_AUTO else View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        cover.importantForAccessibility = if (exposed) View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
            else View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        if (!foreground) {
            view.clearFocus()
            ViewCompat.getWindowInsetsController(view)?.hide(WindowInsetsCompat.Type.ime())
        }
        val pending = !foreground && gate.state !is Gate.Covered && runCatching { Push.pending(this) != null }.getOrDefault(false)
        gateScreen.render(gate.state, lockout, pending, exposed)
    }

    private fun resumeGate(retry: Boolean = false) {
        if (isDestroyed || isFinishing || next != null) return
        if (retry && !lifecycle.currentState.isAtLeast(androidx.lifecycle.Lifecycle.State.RESUMED)) return
        val attempt = gate.resume(elapsedRealtime(), authentication.secure) ?: if (retry) gate.retry() else null
        renderGate()
        if (foreground) return reveal()
        inputs.close(pageEnded = false)
        if (attempt == null && gate.state is Gate.Verifying) return
        verification?.cancel()
        if (attempt == null) return
        val signal = CancellationSignal()
        val generation = page?.generation
        verification = signal
        fun complete(success: Boolean, blocked: Boolean) {
            if (signal !== verification || signal.isCanceled || isDestroyed || isFinishing || next != null ||
                (generation != null && generation != liveGeneration)) return
            if (!gate.authenticated(attempt, success && authentication.secure)) return
            verification = null
            lockout = blocked
            renderGate()
            if (foreground) reveal()
        }
        runCatching { authentication.verify(signal, lockout, ::complete) }.onFailure { complete(false, false) }
    }

    private fun reveal() {
        if (!current()) return
        startLocal?.let { startLocal = null; it() }
        inputs.resume()
        if (page != null && !ready) {
            handler.removeCallbacks(timeout)
            handler.postDelayed(timeout, 30000)
        }
        pendingReady?.let { pendingReady = null; markReady(it); return }
        schedule()
        syncPush()
        if (available(true)) emit("push", "status", Push.status(this))
        dispatchOpen()
    }

    override fun onResume() {
        super.onResume()
        runCatching { if (Vault.prefs(this).getBoolean("active", false)) Push.schedule(this) }
        resumeGate()
    }
    override fun onPause() {
        gate.pause(elapsedRealtime())
        renderGate()
        dialog?.takeIf { it.isShowing }?.cancel()
        handler.removeCallbacks(timeout)
        handler.removeCallbacks(refresh)
        inputs.pause()
        audio.interrupt()
        super.onPause()
    }
    override fun onDestroy() {
        enabled = false
        verification?.cancel()
        dialog?.dismiss()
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
        private const val MIN_PROGRESS_MS = 600L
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
