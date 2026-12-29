package app.multivac.mobile

import com.google.android.gms.tasks.Tasks
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import java.util.concurrent.TimeUnit

internal object Messaging {
    const val configured = true
    fun token(): String = Tasks.await(FirebaseMessaging.getInstance().token, 20, TimeUnit.SECONDS)
    fun reset() { FirebaseMessaging.getInstance().deleteToken() }
}

class MultivacMessagingService : FirebaseMessagingService() {
    override fun onNewToken(token: String) { Push.schedule(this) }
    override fun onMessageReceived(message: RemoteMessage) {
        if (message.notification == null) runCatching { Push.receive(this, message.data) }
    }
}
