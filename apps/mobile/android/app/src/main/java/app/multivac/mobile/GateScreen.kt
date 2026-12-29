package app.multivac.mobile

import android.app.Activity
import android.app.KeyguardManager
import android.content.Intent
import android.hardware.biometrics.BiometricManager.Authenticators
import android.hardware.biometrics.BiometricPrompt
import android.os.Build
import android.os.CancellationSignal
import android.provider.Settings
import android.view.View
import android.widget.TextView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

internal interface DeviceAuthentication {
    val secure: Boolean
    fun verify(signal: CancellationSignal, credentialOnly: Boolean, complete: (Boolean, Boolean) -> Unit)
}

internal class SystemAuthentication(private val activity: Activity) : DeviceAuthentication {
    override val secure get() = activity.getSystemService(KeyguardManager::class.java)?.isDeviceSecure == true

    override fun verify(signal: CancellationSignal, credentialOnly: Boolean, complete: (Boolean, Boolean) -> Unit) {
        val builder = BiometricPrompt.Builder(activity).setTitle("验证身份").setSubtitle("打开 Multivac")
        if (Build.VERSION.SDK_INT >= 30) {
            val biometric = if (credentialOnly) 0 else Authenticators.BIOMETRIC_STRONG
            builder.setAllowedAuthenticators(Authenticators.DEVICE_CREDENTIAL or biometric)
        } else {
            builder.setDeviceCredentialAllowed(true)
        }
        builder.build().authenticate(signal, activity.mainExecutor, object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) = complete(true, false)
            override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                complete(false, errorCode == BiometricPrompt.BIOMETRIC_ERROR_LOCKOUT ||
                    errorCode == BiometricPrompt.BIOMETRIC_ERROR_LOCKOUT_PERMANENT)
            }
        })
    }
}

internal class GateScreen(private val host: MainActivity, private val retry: () -> Unit) {
    private val root = host.findViewById<View>(R.id.gate)
    private val title = host.findViewById<TextView>(R.id.gate_title)
    private val hint = host.findViewById<TextView>(R.id.gate_hint)
    private val primary = host.findViewById<TextView>(R.id.unlock)
    private val check = host.findViewById<View>(R.id.recheck)

    init {
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }
        check.setOnClickListener { retry() }
    }

    fun render(state: Gate, lockout: Boolean, pending: Boolean, exposed: Boolean) {
        val visible = state == Gate.Visible
        root.visibility = if (visible || state is Gate.Covered) View.GONE else View.VISIBLE
        host.findViewById<View>(R.id.recents).visibility = if (state is Gate.Covered || visible && !exposed) View.VISIBLE else View.GONE
        if (visible || state is Gate.Covered) return
        val settings = state == Gate.NoCredential
        title.text = when {
            settings -> "先设置手机锁屏"
            lockout -> "尝试次数过多"
            else -> "已锁定"
        }
        hint.text = when {
            settings -> "Multivac 能操作你的电脑，手机没有锁屏时不能使用。请先在系统设置里添加锁屏密码，再回到这里。"
            lockout -> "指纹已暂时停用，请改用锁屏密码。"
            pending -> "验证后打开这条通知。"
            else -> "验证后继续使用。"
        }
        primary.text = when {
            settings -> "去系统设置"
            lockout -> "使用锁屏密码"
            else -> "解锁"
        }
        primary.isEnabled = state !is Gate.Verifying
        primary.setOnClickListener {
            if (!settings) retry() else runCatching { host.startActivity(Intent(Settings.ACTION_SECURITY_SETTINGS)) }
                .onFailure { hint.text = "请在系统设置的安全选项中添加锁屏密码，再回来重新检查。" }
        }
        check.visibility = if (settings) View.VISIBLE else View.GONE
    }
}
