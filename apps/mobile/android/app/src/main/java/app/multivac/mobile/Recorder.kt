package app.multivac.mobile

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.*
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.Base64

internal class Wav(seconds: Int) {
    val bytes = ByteArray(44 + seconds.coerceIn(1, 180) * 32000)
    var size = 44
        private set
    private var next = 0
    val full get() = size == bytes.size
    fun advance(count: Int) {
        require(count >= 0 && count % 2 == 0 && count <= bytes.size - size)
        size += count
    }
    fun seal() {
        ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN).apply {
            put("RIFF".toByteArray()).putInt(size - 8).put("WAVEfmt ".toByteArray()).putInt(16)
            putShort(1).putShort(1).putInt(16000).putInt(32000).putShort(2).putShort(16)
            put("data".toByteArray()).putInt(size - 44)
        }
    }
    fun chunk(offset: Int): String {
        require(offset == next && next < size)
        val end = minOf(size, next + 48 * 1024)
        val result = Base64.getEncoder().encodeToString(bytes.copyOfRange(next, end))
        next = end
        return result
    }
    val eof get() = next == size
}

internal class Recorder(private val host: MainActivity, private val event: (String, String) -> Unit) {
    private class Capture(val run: String, val wav: Wav, val focus: AudioFocusRequest, val end: Long) {
        var input: AudioRecord? = null
    }
    private val manager by lazy { host.getSystemService(Context.AUDIO_SERVICE) as AudioManager }
    private val handler = Handler(Looper.getMainLooper())
    private var current: Capture? = null
    private val changes = object : AudioManager.AudioRecordingCallback() {
        override fun onRecordingConfigChanged(configs: MutableList<AudioRecordingConfiguration>) {
            val input = current?.input ?: return
            if (configs.any { it.clientAudioSessionId == input.audioSessionId && it.isClientSilenced }) interrupt()
        }
    }

    fun start(run: String, maximum: Int, call: PluginCall) {
        if (current != null) return call.reject("已有录音", "BUSY")
        host.inputs.microphone(call) {
            if (host.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                call.reject("请开启麦克风权限", "SETTINGS")
                return@microphone
            }
            val seconds = minOf(180, maximum)
            lateinit var capture: Capture
            val focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
                .setOnAudioFocusChangeListener({ change -> if (change < 0 && current === capture) interrupt() }, handler).build()
            capture = Capture(run, Wav(seconds), focus, SystemClock.elapsedRealtime() + seconds * 1000L)
            try {
                if (manager.requestAudioFocus(focus) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
                    call.reject("麦克风正在使用", "BUSY")
                    return@microphone
                }
                current = capture
                val input = AudioRecord.Builder().setAudioSource(MediaRecorder.AudioSource.MIC)
                    .setAudioFormat(AudioFormat.Builder().setSampleRate(16000).setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT).build()).setBufferSizeInBytes(32000).build()
                capture.input = input
                input.registerAudioRecordingCallback(host.mainExecutor, changes)
                input.startRecording()
                check(input.recordingState == AudioRecord.RECORDSTATE_RECORDING)
                call.resolve()
                poll(capture)
            } catch (_: Exception) {
                release(capture)
                current = null
                call.reject("无法启动录音", "UNSUPPORTED")
            }
        }
    }

    // 非阻塞读取使权限、焦点、封口和读取在同一线程有序处理，不跨线程释放麦克风。
    private fun poll(capture: Capture) {
        if (current !== capture) return
        val input = capture.input ?: return
        val wav = capture.wav
        val count = runCatching {
            if (manager.isMicrophoneMute || input.activeRecordingConfiguration?.isClientSilenced == true) -1
            else input.read(wav.bytes, wav.size, minOf(32000, wav.bytes.size - wav.size), AudioRecord.READ_NON_BLOCKING)
        }.getOrDefault(-1)
        if (count < 0 || count % 2 != 0) return interrupt()
        wav.advance(count)
        if (wav.full || SystemClock.elapsedRealtime() >= capture.end) {
            release(capture)
            wav.seal()
            event("limit", capture.run)
        } else handler.postDelayed({ poll(capture) }, 20)
    }
    private fun release(capture: Capture) {
        handler.removeCallbacksAndMessages(null)
        capture.input?.let {
            runCatching { it.unregisterAudioRecordingCallback(changes) }
            runCatching { it.stop() }
            it.release()
            capture.input = null
        }
        manager.abandonAudioFocusRequest(capture.focus)
    }
    fun stop(run: String, call: PluginCall) {
        val capture = current
        if (capture == null || capture.run != run) return call.reject("录音已中断", "INTERRUPTED")
        if (capture.input != null) {
            release(capture)
            capture.wav.seal()
        }
        call.resolve(JSObject().apply { put("bytes", capture.wav.size) })
    }
    fun read(run: String, offset: Int, call: PluginCall) {
        val capture = current
        if (capture == null || capture.run != run) return call.reject("录音已中断", "INTERRUPTED")
        if (capture.input != null) return call.reject("录音尚未结束", "BUSY")
        val base64 = capture.wav.chunk(offset)
        call.resolve(JSObject().apply { put("base64", base64); put("eof", capture.wav.eof) })
    }
    fun discard(run: String) {
        host.inputs.cancel(run)
        val capture = current ?: return
        if (capture.run != run) return
        current = null
        if (capture.input != null) release(capture)
        capture.wav.bytes.fill(0)
    }
    fun interrupt() {
        val capture = current ?: return
        discard(capture.run)
        event("interrupted", capture.run)
    }
}
