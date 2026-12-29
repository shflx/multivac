package app.multivac.mobile

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import org.json.JSONObject

internal object Vault {
    private var store: SharedPreferences? = null

    @Synchronized fun prefs(context: Context): SharedPreferences {
        store?.let { return it }
        val app = context.applicationContext
        val master = MasterKey.Builder(app).setKeyScheme(MasterKey.KeyScheme.AES256_GCM).build()
        return EncryptedSharedPreferences.create(app, "mobile_device", master,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM).also { prefs ->
            // 旧版跳转队列与配对中的布尔标记共用 pending，换票会误删未确认通知。
            val previous = prefs.all["pending"]
            if (previous is String) {
                check(prefs.edit().putString("pendingOpens", previous).remove("pending").commit())
            }
            store = prefs
        }
    }

    fun read(context: Context): Binding? = prefs(context).getString("identity", null)?.let { Binding.parse(JSONObject(it)) }

    @Synchronized fun pending(context: Context, device: Binding) {
        check(read(context) == null)
        val data = device.base().put("key", device.key.encode())
        check(prefs(context).edit().putString("identity", data.toString()).putBoolean("pending", true).commit())
    }

    @Synchronized fun rejectPending(context: Context, id: String) {
        val prefs = prefs(context)
        if (prefs.getBoolean("pending", false) && read(context)?.id == id) {
            check(prefs.edit().remove("identity").remove("pending").commit())
        }
    }

    @Synchronized fun confirm(context: Context, id: String) {
        check(read(context)?.id == id)
        check(prefs(context).edit().remove("pending").commit())
    }

    @Synchronized fun activate(context: Context, id: String, configured: Boolean) {
        check(read(context)?.id == id)
        check(prefs(context).edit().remove("pending").putBoolean("active", true).putBoolean("serverPush", configured).commit())
    }

    fun active(context: Context, id: String) = prefs(context).getBoolean("active", false) && read(context)?.id == id

    @Synchronized fun pause(context: Context) {
        val prefs = prefs(context)
        val edit = prefs.edit().putBoolean("active", false).remove("pendingOpens")
        prefs.all.keys.filter { it.startsWith("ref:") }.forEach { edit.remove(it) }
        check(edit.commit())
        Push.cancel(context)
    }

    @Synchronized fun clear(context: Context) {
        check(prefs(context).edit().clear().commit())
        Push.cancel(context)
        Messaging.reset()
    }
}
