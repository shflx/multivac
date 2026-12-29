package app.multivac.mobile

import android.app.Activity
import android.app.Dialog
import android.content.Context
import android.graphics.Color
import android.os.Bundle
import android.util.AttributeSet
import android.view.View
import android.widget.TextView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import com.google.zxing.BarcodeFormat
import com.google.zxing.ResultPoint
import com.journeyapps.barcodescanner.BarcodeCallback
import com.journeyapps.barcodescanner.BarcodeResult
import com.journeyapps.barcodescanner.BarcodeView
import com.journeyapps.barcodescanner.CameraPreview
import com.journeyapps.barcodescanner.DefaultDecoderFactory

/** 全屏扫码页。[accept] 接受内容时返回 null，否则返回提示，相机继续识别。 */
internal class Scanner(host: Activity, private val accept: (String) -> String?) : Dialog(host, R.style.Scanner) {
    private lateinit var camera: BarcodeView
    private lateinit var hint: TextView
    private val resetHint = Runnable { showHint(null) }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window?.addFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE)
        setTitle("扫描配对码")
        setContentView(R.layout.scanner)
        camera = findViewById(R.id.camera)
        hint = findViewById(R.id.hint)
        findViewById<View>(R.id.back).setOnClickListener { cancel() }

        // 相机铺满屏幕，只有文字和按钮避开状态栏、刘海与手势区。
        WindowCompat.setDecorFitsSystemWindows(requireNotNull(window), false)
        ViewCompat.setOnApplyWindowInsetsListener(findViewById(R.id.scanner)) { _, insets ->
            val safe = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            findViewById<View>(R.id.header).setPadding(safe.left, safe.top, safe.right, 0)
            findViewById<View>(R.id.footer).setPadding(safe.left, 0, safe.right, safe.bottom)
            insets
        }

        camera.decoderFactory = DefaultDecoderFactory(listOf(BarcodeFormat.QR_CODE))
        camera.addStateListener(object : CameraPreview.StateListener {
            override fun previewSized() = Unit
            override fun previewStarted() = Unit
            override fun previewStopped() = Unit
            override fun cameraClosed() = Unit
            override fun cameraError(error: Exception) = showHint("相机无法打开，请关闭其他正在使用相机的应用后重试")
        })
        camera.decodeContinuous(object : BarcodeCallback {
            override fun barcodeResult(result: BarcodeResult) {
                if (!isShowing) return
                val problem = accept(result.text.orEmpty()) ?: return
                showHint(problem)
                hint.removeCallbacks(resetHint)
                hint.postDelayed(resetHint, 3000)
            }
            override fun possibleResultPoints(points: MutableList<ResultPoint>?) = Unit
        })
    }

    private fun showHint(problem: String?) {
        val text = problem ?: context.getString(R.string.scan_hint)
        // 同一内容会被连续识别，文字不变时不重复触发读屏播报。
        if (hint.text.toString() == text) return
        hint.text = text
        hint.setTextColor(if (problem == null) Color.WHITE else context.getColor(R.color.scan_problem))
        if (problem == null) hint.setBackgroundColor(Color.TRANSPARENT) else hint.setBackgroundResource(R.drawable.scan_problem)
    }

    fun connecting() {
        hint.removeCallbacks(resetHint)
        showHint(null)
        hint.text = "正在连接电脑…"
    }
    fun problem(message: String) {
        hint.removeCallbacks(resetHint)
        showHint(message)
    }
    fun resume() = camera.resume()
    fun pause() = camera.pause()
}

/** 正方形取景框，随屏幕方向缩放，为上下的说明和按钮留出空间。 */
internal class ScanFrame(context: Context, attrs: AttributeSet) : View(context, attrs) {
    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val screen = resources.displayMetrics
        val size = minOf(264 * screen.density, screen.widthPixels * 0.72f, screen.heightPixels * 0.5f).toInt()
        setMeasuredDimension(size, size)
    }
}
