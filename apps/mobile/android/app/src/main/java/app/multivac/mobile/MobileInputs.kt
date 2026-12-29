package app.multivac.mobile

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.webkit.ValueCallback
import androidx.activity.result.contract.ActivityResultContracts
import com.getcapacitor.PluginCall
import java.util.concurrent.Executors

internal class Selection(types: Array<String>, multiple: Boolean) {
    private val accepted = types.flatMap { it.split(',') }.map { it.trim() }.filter { it.isNotEmpty() }
    val imagesOnly = accepted.isNotEmpty() && accepted.all { it.startsWith("image/") }
    val count = when {
        !multiple -> 1
        imagesOnly -> 16
        else -> 20
    }
    fun accepts(lengths: List<Long>): Boolean {
        val limit = (if (imagesOnly) 16L else 10L) * 1024 * 1024
        return lengths.size in 1..count && lengths.all { it in 1..limit } &&
            (imagesOnly || lengths.sum() <= 50L * 1024 * 1024)
    }
}

internal class MobileInputs(private val host: MainActivity) {
    private class Permission(val name: String, val call: PluginCall, val start: () -> Unit)
    private var pending: Permission? = null
    private var granted = false
    private var resumed = false
    private var scanner: Scanner? = null
    private class Picker(val callback: ValueCallback<Array<Uri>>, val selection: Selection)
    private var picker: Picker? = null
    private var deliver: (() -> Unit)? = null
    // 系统回调没有请求标识。页面作废后等旧结果返回，不能把授权或文件转给下一次请求。
    private var awaitingResult = false
    private val images = setOf("image/png", "image/jpeg", "image/webp", "image/gif")
    val occupied get() = awaitingResult || pending != null || scanner != null || picker != null

    private val permission = host.registerForActivityResult(ActivityResultContracts.RequestPermission()) { result ->
        awaitingResult = false
        val request = pending ?: return@registerForActivityResult
        if (result) {
            granted = true
            startIfReady()
        } else {
            pending = null
            val code = if (host.shouldShowRequestPermissionRationale(request.name)) "DENIED" else "SETTINGS"
            request.call.reject("请在应用权限设置中开启权限", code)
        }
    }
    private fun startIfReady() {
        val request = pending ?: return
        if (!resumed || !granted) return
        pending = null
        granted = false
        val remote = request.name == Manifest.permission.RECORD_AUDIO
        if (host.available(remote, remote)) request.start() else request.call.reject("操作已中断", "INTERRUPTED")
    }
    private fun request(name: String, call: PluginCall, start: () -> Unit) {
        if (occupied) return call.reject("权限请求正在进行", "BUSY")
        pending = Permission(name, call, start)
        granted = host.checkSelfPermission(name) == PackageManager.PERMISSION_GRANTED
        if (granted) startIfReady() else {
            awaitingResult = true
            permission.launch(name)
        }
    }
    fun microphone(call: PluginCall, start: () -> Unit) = request(Manifest.permission.RECORD_AUDIO, call, start)
    fun cancel(run: String) {
        val request = pending ?: return
        if (request.call.data.opt("run") == run) {
            pending = null
            request.call.reject("录音已取消", "INTERRUPTED")
        }
    }

    /** [read] 拒绝的内容只在取景页提示并继续扫描，识别成功才关闭相机。 */
    fun <T> scan(call: PluginCall, read: (String) -> T, complete: (T) -> Unit) = request(Manifest.permission.CAMERA, call) {
        val view = Scanner(host) { raw ->
            if (!resumed) return@Scanner null
            val value = try { read(raw) } catch (e: Exception) {
                return@Scanner if (e is MobileError && e.reason == "incompatible") "手机应用版本较旧，请更新后再扫码"
                    else "这不是 Multivac 配对码，请对准电脑上「手机设备」中的二维码"
            }
            scanner?.dismiss()
            call.resolve()
            complete(value)
            null
        }
        scanner = view
        view.setOnCancelListener { call.reject("已取消", "INTERRUPTED") }
        view.setOnDismissListener {
            view.pause()
            scanner = null
        }
        view.show()
        view.resume()
    }

    private val select = host.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        awaitingResult = false
        val request = picker ?: return@registerForActivityResult
        val policy = request.selection
        validation.execute {
            val uris = runCatching {
                require(result.resultCode == Activity.RESULT_OK)
                val intent = requireNotNull(result.data)
                val clip = intent.clipData
                val items = if (clip == null) listOf(requireNotNull(intent.data)) else {
                    require(clip.itemCount in 1..policy.count)
                    List(clip.itemCount) { requireNotNull(clip.getItemAt(it).uri) }
                }
                val resolver = host.contentResolver
                val lengths = items.map { uri ->
                    require(uri.scheme == "content")
                    if (policy.imagesOnly) require(resolver.getType(uri) in images)
                    resolver.openAssetFileDescriptor(uri, "r").use { requireNotNull(it).length }
                }
                require(policy.accepts(lengths))
                items.toTypedArray()
            }.getOrNull()
            host.runOnUiThread {
                if (picker !== request) return@runOnUiThread
                deliver = {
                    deliver = null
                    picker = null
                    request.callback.onReceiveValue(if (host.available(true)) uris else null)
                }
                if (resumed) deliver?.invoke()
            }
        }
    }
    fun choose(callback: ValueCallback<Array<Uri>>, selection: Selection): Boolean {
        if (!host.available(true) || occupied) return false
        picker = Picker(callback, selection)
        val intent = Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, selection.count > 1)
        if (selection.imagesOnly) intent.setType("image/*").putExtra(Intent.EXTRA_MIME_TYPES, images.toTypedArray())
        else intent.type = "*/*"
        awaitingResult = true
        return runCatching { select.launch(intent); true }.getOrElse {
            awaitingResult = false
            picker = null
            false
        }
    }
    fun resume() { resumed = true; scanner?.resume(); startIfReady(); deliver?.invoke() }
    fun pause() { resumed = false; scanner?.pause() }
    fun close() {
        pending?.call?.reject("操作已中断", "INTERRUPTED")
        pending = null
        scanner?.dismiss()
        deliver = null
        picker?.callback?.onReceiveValue(null)
        picker = null
    }
    companion object {
        private val validation = Executors.newSingleThreadExecutor()
    }
}
