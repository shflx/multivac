package app.multivac.mobile

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.webkit.ValueCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import com.getcapacitor.PluginCall
import com.google.zxing.BarcodeFormat
import com.journeyapps.barcodescanner.BarcodeCallback
import com.journeyapps.barcodescanner.BarcodeResult
import com.journeyapps.barcodescanner.BarcodeView
import com.journeyapps.barcodescanner.DefaultDecoderFactory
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
    private var camera: BarcodeView? = null
    private var dialog: AlertDialog? = null
    private class Picker(val callback: ValueCallback<Array<Uri>>, val selection: Selection)
    private var picker: Picker? = null
    private var deliver: (() -> Unit)? = null
    // 系统回调没有请求标识。页面作废后等旧结果返回，不能把授权或文件转给下一次请求。
    private var awaitingResult = false
    private val images = setOf("image/png", "image/jpeg", "image/webp", "image/gif")
    val occupied get() = awaitingResult || pending != null || camera != null || picker != null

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

    fun scan(call: PluginCall, complete: (String) -> Unit) = request(Manifest.permission.CAMERA, call) {
        val view = BarcodeView(host)
        view.decoderFactory = DefaultDecoderFactory(listOf(BarcodeFormat.QR_CODE))
        camera = view
        val popup = AlertDialog.Builder(host).setTitle("扫描电脑上的配对二维码").setView(view)
            .setNegativeButton("取消") { _, _ -> call.reject("已取消", "INTERRUPTED") }
            .setOnCancelListener { call.reject("已取消", "INTERRUPTED") }.create()
        dialog = popup
        popup.setOnDismissListener {
            view.pause()
            camera = null
            dialog = null
        }
        popup.show()
        popup.window?.setLayout(-1, (host.resources.displayMetrics.heightPixels * 0.8).toInt())
        view.decodeSingle(object : BarcodeCallback {
            override fun barcodeResult(result: BarcodeResult) {
                if (camera === view && resumed && popup.isShowing) {
                    view.pause()
                    popup.dismiss()
                    call.resolve()
                    complete(result.text)
                }
            }
            override fun possibleResultPoints(points: MutableList<com.google.zxing.ResultPoint>?) = Unit
        })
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
    fun resume() { resumed = true; camera?.resume(); startIfReady(); deliver?.invoke() }
    fun pause() { resumed = false; camera?.pause() }
    fun close() {
        pending?.call?.reject("操作已中断", "INTERRUPTED")
        pending = null
        dialog?.dismiss()
        deliver = null
        picker?.callback?.onReceiveValue(null)
        picker = null
    }
    companion object {
        private val validation = Executors.newSingleThreadExecutor()
    }
}
