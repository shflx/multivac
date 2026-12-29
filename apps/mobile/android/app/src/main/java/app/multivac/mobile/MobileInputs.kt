package app.multivac.mobile

import android.Manifest
import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.BitmapFactory
import android.net.Uri
import android.provider.MediaStore
import android.webkit.ValueCallback
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import com.getcapacitor.PluginCall
import java.io.File
import java.util.concurrent.Executors

class CaptureProvider : FileProvider()

internal class Selection(types: Array<String>, multiple: Boolean, capture: Boolean = false) {
    private val accepted = types.flatMap { it.split(',') }.map { it.trim() }.filter { it.isNotEmpty() }
    val imagesOnly = accepted.isNotEmpty() && accepted.all { it.startsWith("image/") }
    val camera = capture && imagesOnly
    val count = when {
        camera || !multiple -> 1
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
    private class Permission(val name: String, val call: PluginCall?, val start: () -> Unit)
    private var pending: Permission? = null
    private var granted = false
    private var resumed = false
    private var scanner: Scanner? = null
    private var scanning: String? = null
    private var rejected: String? = null
    private class Photo(val file: File, val uri: Uri)
    private class Picker(val callback: ValueCallback<Array<Uri>>, val selection: Selection, var photo: Photo? = null)
    private val directory by lazy { File(host.cacheDir, "capture") }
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
            if (request.call == null) abortPicker("请在应用权限设置中开启相机权限")
            else request.call.reject("请在应用权限设置中开启权限", code)
        }
    }
    private fun startIfReady() {
        val request = pending ?: return
        if (!resumed || !granted) return
        pending = null
        granted = false
        val remote = request.call == null || request.name == Manifest.permission.RECORD_AUDIO
        if (host.available(remote, remote)) request.start()
        else if (request.call == null) abortPicker()
        else request.call.reject("操作已中断", "INTERRUPTED")
    }
    private fun request(name: String, call: PluginCall?, start: () -> Unit) {
        if (call != null && occupied) return call.reject("权限请求正在进行", "BUSY")
        pending = Permission(name, call, start)
        granted = host.checkSelfPermission(name) == PackageManager.PERMISSION_GRANTED
        if (granted) startIfReady() else {
            awaitingResult = true
            runCatching { permission.launch(name) }.onFailure {
                awaitingResult = false
                pending = null
                if (call == null) abortPicker("无法请求相机权限") else call.reject("无法请求权限", "DENIED")
            }
        }
    }
    fun microphone(call: PluginCall, start: () -> Unit) = request(Manifest.permission.RECORD_AUDIO, call, start)
    fun cancel(run: String) {
        val request = pending ?: return
        val call = request.call ?: return
        if (call.data.opt("run") == run) {
            pending = null
            call.reject("录音已取消", "INTERRUPTED")
        }
    }

    /** 在电脑确认配对前暂停取景，过期时留在原页等待新码。 */
    fun scan(call: PluginCall, complete: (Binding) -> Unit) = request(Manifest.permission.CAMERA, call) {
        rejected = null
        val view = Scanner(host) { raw ->
            if (!resumed || scanning != null || !host.available(false, false)) return@Scanner null
            val value = try { Binding.scan(raw) } catch (e: Exception) {
                return@Scanner if (e is MobileError && e.reason == "incompatible") "手机应用版本较旧，请更新后再扫码"
                    else "这不是 Multivac 配对码，请对准电脑上「手机设备」中的二维码"
            }
            if (value.id == rejected) return@Scanner expired
            scanning = value.id
            scanner?.pause()
            complete(value)
            scanner?.connecting()
            null
        }
        scanner = view
        view.setOnDismissListener {
            view.pause()
            if (scanner === view) {
                scanner = null
                scanning = null
            }
            call.resolve()
        }
        view.show()
        view.resume()
    }

    fun rescan(id: String): Boolean {
        val view = scanner ?: return false
        if (!resumed || !view.isShowing || scanning != id) return false
        scanning = null
        rejected = id
        view.problem(expired)
        view.resume()
        return true
    }
    fun finishScan() { scanner?.dismiss() }

    private val select = host.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        awaitingResult = false
        val request = picker ?: return@registerForActivityResult
        val policy = request.selection
        val photo = request.photo
        photo?.let { revoke(it) }
        validation.execute {
            val uris = runCatching {
                require(result.resultCode == Activity.RESULT_OK)
                val items = if (photo != null) {
                    require(policy.accepts(listOf(photo.file.length())))
                    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                    BitmapFactory.decodeFile(photo.file.path, bounds)
                    require(bounds.outMimeType == "image/jpeg" && bounds.outWidth > 0 && bounds.outHeight > 0)
                    listOf(photo.uri)
                } else {
                    val intent = requireNotNull(result.data)
                    val clip = intent.clipData
                    if (clip == null) listOf(requireNotNull(intent.data)) else {
                        require(clip.itemCount in 1..policy.count)
                        List(clip.itemCount) { requireNotNull(clip.getItemAt(it).uri) }
                    }
                }
                val resolver = host.contentResolver
                val lengths = items.map { uri ->
                    require(uri.scheme == "content" && (photo != null || uri.authority != authority))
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
                    val accepted = uris?.takeIf { host.available(true) }
                    if (accepted == null) photo?.file?.delete()
                    request.callback.onReceiveValue(accepted)
                }
                if (resumed) deliver?.invoke()
            }
        }
    }
    fun choose(callback: ValueCallback<Array<Uri>>, selection: Selection): Boolean {
        if (!host.available(true) || occupied) return false
        picker = Picker(callback, selection)
        if (selection.camera) {
            request(Manifest.permission.CAMERA, null) { launchCamera() }
            return true
        }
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
    private val authority get() = "${host.packageName}.capture"
    private val grants = Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION
    private fun revoke(photo: Photo) { host.revokeUriPermission(photo.uri, grants) }

    private fun launchCamera() {
        val request = picker ?: return
        runCatching {
            directory.mkdirs()
            val file = File.createTempFile("photo-", ".jpg", directory)
            val uri = FileProvider.getUriForFile(host, authority, file)
            request.photo = Photo(file, uri)
            val intent = Intent(MediaStore.ACTION_IMAGE_CAPTURE).putExtra(MediaStore.EXTRA_OUTPUT, uri).addFlags(grants)
            intent.clipData = ClipData.newRawUri("照片", uri)
            awaitingResult = true
            select.launch(intent)
        }.onFailure {
            awaitingResult = false
            abortPicker("无法打开系统相机")
        }
    }

    private fun abortPicker(message: String? = null) {
        val request = picker ?: return
        picker = null
        request.photo?.let { revoke(it); it.file.delete() }
        request.callback.onReceiveValue(null)
        if (message != null && resumed) Toast.makeText(host, message, Toast.LENGTH_LONG).show()
    }

    fun resume() { resumed = true; startIfReady(); deliver?.invoke() }
    fun pause() { resumed = false; finishScan() }
    fun close(pageEnded: Boolean = true) {
        pending?.call?.reject("操作已中断", "INTERRUPTED")
        pending = null
        scanner?.dismiss()
        deliver = null
        abortPicker()
        // WebView 异步读取已提交的 URI，页面失效后才可清理；冷启时同时清理进程被杀的残留。
        if (pageEnded) directory.listFiles()?.forEach { it.delete() }
    }
    companion object {
        private const val expired = "配对码已过期或已使用，请在电脑上刷新后重新扫码"
        private val validation = Executors.newSingleThreadExecutor()
    }
}
