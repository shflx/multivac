package app.multivac.mobile

import android.os.CancellationSignal
import androidx.test.runner.lifecycle.ActivityLifecycleCallback
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import org.junit.rules.ExternalResource

/** 只在测试 APK 替换系统认证交互，不在应用侧提供测试开关；Activity 的门禁与生命周期照常执行。 */
class TestAuthentication : ExternalResource() {
    @Volatile var secure = true
    private val system = object : DeviceAuthentication {
        override val secure get() = this@TestAuthentication.secure
        override fun verify(signal: CancellationSignal, credentialOnly: Boolean, complete: (Boolean, Boolean) -> Unit) {
            complete(secure, false)
        }
    }
    private val callback = ActivityLifecycleCallback { activity, stage ->
        if (activity is MainActivity && stage == Stage.PRE_ON_CREATE) {
            MainActivity::class.java.getDeclaredField("authentication").apply {
                isAccessible = true
                set(activity, system)
            }
        }
    }
    override fun before() { ActivityLifecycleMonitorRegistry.getInstance().addLifecycleCallback(callback) }
    override fun after() { ActivityLifecycleMonitorRegistry.getInstance().removeLifecycleCallback(callback) }
}
