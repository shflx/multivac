package app.multivac.mobile

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.SystemClock
import androidx.core.content.FileProvider
import androidx.test.core.app.ActivityScenario
import androidx.work.WorkManager
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import app.multivac.mobile.ports.RemotePage
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.time.Instant
import java.time.format.DateTimeFormatterBuilder
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class MobileTest {
    @get:org.junit.Rule val authentication = TestAuthentication()
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val app = instrumentation.targetContext
    private val id = UUID.randomUUID().toString()
    private val instance = "00112233445566778899aabb"
    private val qr = Binding(instance, id, "http://100.64.0.8:3210", ByteArray(32) { it.toByte() })
    private val header = "multivac_remote=${ByteArray(32).encode()}; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200"
    private val expiry = DateTimeFormatterBuilder().appendInstant(3).toFormatter().format(Instant.now().plusSeconds(120))

    private fun isolated(block: () -> Unit) {
        check(Vault.read(app) == null) { "请在空白测试设备上运行" }
        try { block() } finally { Vault.clear(app) }
    }

    @Test fun pendingSurvivesLostPairResponseAndRenewsAfterRestart() = isolated {
        val code = qr.base().put("key", qr.key.encode()).put("protocol", 1).put("expiresAt", expiry)
        val scanned = Binding.scan(code.toString())
        var server = qr
        fun api(local: Binding, hour: Int): MobileApi {
            var fields = emptyList<String>()
            return MobileApi(local, { address, route, data ->
                assertEquals(qr.origin, address)
                if (route == "challenge") {
                    val nonce = ByteArray(32) { hour.toByte() }.encode()
                    assertEquals(2, data.getInt("bridge"))
                    fields = listOf("1", "2", data.getString("op"), instance, id, address, data.getString("clientNonce"), nonce)
                    Reply(JSONObject().put("serverNonce", nonce).put("serverProof", hmac(server.key, listOf("mv/server/1") + fields).encode()))
                } else {
                    val args = if (route == "pair") listOf("手机A") else emptyList()
                    assertEquals(hmac(server.key, listOf("mv/client/1") + fields + args).encode(), data.getString("clientProof"))
                    if (route == "pair") {
                        server = qr.active(fields[6])
                        assertArrayEquals(server.key, Vault.read(app)?.key)
                        throw IOException()
                    }
                    val day = if (hour == 13) "02" else "01"
                    Reply(JSONObject().put("serverTime", "2026-01-01T${hour.toString().padStart(2, '0')}:00:00.000Z")
                        .put("expiresAt", "2026-01-${day}T${(hour + 12).rem(24).toString().padStart(2, '0')}:00:00.000Z")
                        .put("webBuild", "test").put("pushConfigured", false).put("cookieName", "multivac_remote"), listOf(header))
                }
            })
        }
        assertThrows(IOException::class.java) { api(scanned, 0).pair("手机A") { Vault.pending(app, it) } }
        assertFalse(Vault.active(app, id))
        for (hour in listOf(0, 13)) {
            assertEquals(header, api(requireNotNull(Vault.read(app)), hour).session().cookie)
            Vault.activate(app, id, false)
            assertTrue(Vault.active(app, id))
        }
        Vault.pause(app)
        assertFalse(Vault.active(app, id))
        assertArrayEquals(server.key, Vault.read(app)?.key)
    }

    @Test fun onlyUnconfirmedPairCanBeRejected() = isolated {
        Vault.pending(app, qr)
        Vault.rejectPending(app, id)
        assertNull(Vault.read(app))
        Vault.pending(app, qr)
        Vault.confirm(app, id)
        Vault.rejectPending(app, id)
        assertArrayEquals(qr.key, Vault.read(app)?.key)
        Vault.activate(app, id, false)
        Vault.pause(app)
        Vault.rejectPending(app, id)
        assertArrayEquals(qr.key, Vault.read(app)?.key)
    }

    private fun await(condition: () -> Boolean) {
        val end = SystemClock.elapsedRealtime() + 10000
        while (!condition() && SystemClock.elapsedRealtime() < end) SystemClock.sleep(50)
        assertTrue(condition())
    }
    private fun remote(script: String, test: (ActivityScenario<MainActivity>) -> Unit) {
        MockWebServer().use { server ->
            server.start(InetAddress.getByName("127.0.0.1"), 0)
            server.enqueue(MockResponse().setHeader("Content-Type", "text/html").setBody("""
                <!doctype html><title>loading</title><link rel="icon" href="data:,"><script>
                const m = Capacitor.Plugins.Multivac;
                m.ready({bridge:2,webBuild:'test'}).then(async () => { $script }).catch(e => document.title=e.code);
                </script>
            """))
            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                scenario.onActivity { it.openRemote(RemotePage("http://127.0.0.1:${server.port}", "test", id, 1), header, { true }) { fail() } }
                test(scenario)
            }
        }
    }
    private fun title(scenario: ActivityScenario<MainActivity>, expected: String) = await {
        var loaded = false
        scenario.onActivity { loaded = it.bridge.webView.title == expected }
        loaded
    }

    @Test fun cameraProviderOnlyServesTemporaryCaptureDirectory() {
        val directory = File(app.cacheDir, "capture").apply { mkdirs() }
        val photo = File.createTempFile("photo-", ".jpg", directory)
        try {
            val authority = "${app.packageName}.capture"
            val uri = FileProvider.getUriForFile(app, authority, photo)
            assertEquals("content", uri.scheme)
            assertEquals("image/jpeg", app.contentResolver.getType(uri))
            assertThrows(IllegalArgumentException::class.java) {
                FileProvider.getUriForFile(app, authority, File(app.cacheDir, "other.jpg"))
            }
        } finally { photo.delete() }
    }

    @Test fun remoteCannotScanOrReadInvalidRun() = remote("""
        const denied = await m.scan().catch(e => e.code);
        const invalid = await m.read({run:'bad',offset:0}).catch(e => e.code);
        document.title=denied+':'+invalid;
    """) { title(it, "DENIED:INVALID") }

    @Test fun microphoneInterruptedOnPause() {
        instrumentation.uiAutomation.grantRuntimePermission(app.packageName, Manifest.permission.RECORD_AUDIO)
        remote("""
            await m.addListener('mobile', e => { if (e.kind==='interrupted') document.title=e.run; });
            await m.start({run:'$id',maxSeconds:180}); document.title='recording';
        """) { scenario ->
            title(scenario, "recording")
            scenario.moveToState(androidx.lifecycle.Lifecycle.State.STARTED)
            scenario.moveToState(androidx.lifecycle.Lifecycle.State.RESUMED)
            title(scenario, id)
        }
    }

    @Test fun coldNotificationWaitsForAcknowledgement() = isolated {
        val event = "multivac:$id"
        val target = JSONObject().put("kind", "inbox")
        val jump = JSONObject().put("eventId", event).put("target", target)
        authentication.secure = false
        Vault.pending(app, qr)
        Vault.activate(app, id, true)
        val ref = JSONObject().put("deviceId", id).put("expires", timestamp(expiry)).put("jump", jump)
        Vault.prefs(app).edit().putString("ref:$id", ref.toString()).commit()
        val intent = Intent(app, MainActivity::class.java).setAction("app.multivac.mobile.OPEN")
            .setIdentifier(id).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        ActivityScenario.launch<MainActivity>(intent).use { scenario ->
            scenario.onActivity { activity ->
                assertFalse(activity.available(false, false))
                activity.acknowledge(event)
            }
            val registrations = WorkManager.getInstance(app).getWorkInfosForUniqueWork("mobile-push").get()
            assertTrue(registrations.isNotEmpty())
            Vault.activate(app, id, true)
            assertEquals(event, Push.pending(app)?.getString("eventId"))
            assertFalse(Push.acknowledge(app, "other"))
            assertTrue(Push.acknowledge(app, event))
            assertNull(Push.pending(app))
        }
    }

    @Test fun pendingClicksAreBoundToDeviceAndClearedOnInvalidation() = isolated {
        Vault.pending(app, qr)
        Vault.activate(app, id, true)
        val prefs = Vault.prefs(app)
        fun click(device: String, expires: Long) {
            val jump = JSONObject().put("eventId", "multivac:$id").put("target", JSONObject().put("kind", "inbox"))
            val ref = JSONObject().put("deviceId", device).put("expires", expires).put("jump", jump)
            prefs.edit().putString("ref:$id", ref.toString()).commit()
            Push.click(app, Intent().setAction("app.multivac.mobile.OPEN").setIdentifier(id))
        }
        click(UUID.randomUUID().toString(), timestamp(expiry))
        click(id, 0)
        assertNull(Push.pending(app))
        click(id, timestamp(expiry))
        assertNotNull(Push.pending(app))
        Vault.pause(app)
        assertNull(Push.pending(app))
    }

    @Test fun privateReminderDedupAndJump() = isolated {
        if (Build.VERSION.SDK_INT >= 33) instrumentation.uiAutomation.grantRuntimePermission(app.packageName, Manifest.permission.POST_NOTIFICATIONS)
        val manager = app.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        remote("""
            await m.addListener('mobile', async e => {
                if (e.kind!=='open') return;
                await m.acknowledgeOpen({eventId:e.jump.eventId}); document.title=e.jump.target.notificationId;
            }); document.title='listening';
        """) { scenario ->
            title(scenario, "listening")
            Vault.pending(app, qr.active(ByteArray(32).encode()))
            Vault.activate(app, id, true)
            val eventId = "multivac:$id"
            val data = mapOf("deviceId" to id, "eventId" to eventId, "expiresAt" to expiry, "kind" to "reminder", "v" to "1", "notificationId" to "notification:1", "text" to "测试提醒")
            Push.receive(app, data)
            await { manager.activeNotifications.any { it.tag == eventId } }
            val notice = manager.activeNotifications.single { it.tag == eventId }.notification
            assertEquals(Notification.VISIBILITY_PRIVATE, notice.visibility)
            assertEquals("Multivac 有新通知", notice.publicVersion.extras.getString(Notification.EXTRA_TITLE))
            assertNull(notice.publicVersion.extras.getString(Notification.EXTRA_TEXT))
            Push.click(app, Intent().setAction("app.multivac.mobile.OPEN").setIdentifier(id))
            assertNull(Push.pending(app))
            notice.contentIntent.send()
            title(scenario, "notification:1")
            assertNull(Push.pending(app))
            manager.cancel(eventId, 1)
            await { manager.activeNotifications.none { it.tag == eventId } }
            Push.receive(app, data)
            assertFalse(manager.activeNotifications.any { it.tag == eventId })
        }
    }
}
