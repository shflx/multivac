package app.multivac.mobile

import android.os.SystemClock
import android.widget.TextView
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import app.multivac.mobile.ports.RemotePage
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.net.InetAddress
import java.util.UUID
import java.util.concurrent.TimeUnit

@RunWith(AndroidJUnit4::class)
class BootstrapTest {
    @get:org.junit.Rule val authentication = TestAuthentication()
    private val scope = UUID.randomUUID().toString()
    private val cookie = "multivac_remote=$scope"

    private fun remote(script: String, verify: (MockWebServer, ActivityScenario<MainActivity>) -> Unit) {
        MockWebServer().use { server ->
            server.start(InetAddress.getByName("127.0.0.1"), 0)
            server.enqueue(MockResponse().setHeader("Content-Type", "text/html").setBody(
                """<!doctype html><link rel="icon" href="data:,"><title>loaded</title><script>$script</script>"""
            ))
            val page = RemotePage("http://127.0.0.1:${server.port}", "test", scope, 1)
            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                scenario.onActivity {
                    assertNull(it.page)
                    it.openRemote(page, "$cookie; Path=/; Max-Age=43200; SameSite=Strict; HttpOnly", { true }) {
                        fail("Cookie 写入失败")
                    }
                }
                verify(server, scenario)
            }
        }
    }

    private fun awaitTitle(scenario: ActivityScenario<MainActivity>, title: String) {
        val end = SystemClock.elapsedRealtime() + 10000
        var observed: String? = null
        do {
            scenario.onActivity { observed = it.bridge.webView.title }
            if (observed == title) return
            SystemClock.sleep(50)
        } while (SystemClock.elapsedRealtime() < end)
        assertEquals(title, observed)
    }

    @Test fun firstRequestAfterRecreateHasCookie() = remote("") { server, scenario ->
        val first = requireNotNull(server.takeRequest(10, TimeUnit.SECONDS))
        assertEquals("/", first.path)
        assertEquals(cookie, first.getHeader("Cookie"))
        scenario.onActivity { assertEquals(scope, it.page?.deviceId) }
    }

    @Test fun remoteDocumentCallsMultivac() = remote("""
        Capacitor.Plugins.Multivac.ready({bridge:2, webBuild:'test'}).then(result => {
          if (!window.CapacitorHttpAndroidInterface && !window.CapacitorCookiesAndroidInterface &&
              !document.cookie && !Capacitor.Plugins.CapacitorHttp.request) document.title = result.scope;
        }).catch(error => document.title = error.code);
    """) { _, scenario -> awaitTitle(scenario, scope) }

    @Test fun lockedPageCannotRevealOrUseInteractiveBridge() {
        authentication.secure = false
        remote("""
            const m = Capacitor.Plugins.Multivac;
            m.ready({bridge:2,webBuild:'test'}).then(() => document.title='ready');
            m.background({}).catch(e => document.title=e.code);
        """) { _, scenario ->
            awaitTitle(scenario, "DENIED")
            scenario.onActivity {
                assertFalse(it.bridge.webView.isShown)
                assertEquals(android.view.View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS, it.bridge.webView.importantForAccessibility)
                assertTrue(it.findViewById<android.view.View>(R.id.gate).isShown)
                authentication.secure = true
                it.findViewById<android.view.View>(R.id.recheck).performClick()
            }
            awaitTitle(scenario, "ready")
            scenario.onActivity { assertTrue(it.bridge.webView.isShown) }
        }
    }

    @Test fun hardwareBackEmitsSingleEvent() = remote("""
        const m = Capacitor.Plugins.Multivac;
        let count = 0;
        m.addListener('mobile', e => { if (e.kind==='back') document.title='back:'+ ++count; });
        m.ready({bridge:2,webBuild:'test'}).then(() => document.title='ready');
    """) { _, scenario ->
        awaitTitle(scenario, "ready")
        scenario.onActivity { it.onBackPressedDispatcher.onBackPressed() }
        awaitTitle(scenario, "back:1")
    }

    @Test fun blocksCrossPortNavigation() {
        MockWebServer().use { other ->
            other.start(InetAddress.getByName("127.0.0.1"), 0)
            other.enqueue(MockResponse().setBody("<title>escaped</title>"))
            remote("location.href='http://127.0.0.1:${other.port}/';document.title='attempted'") { _, scenario ->
                awaitTitle(scenario, "attempted")
                assertNull(other.takeRequest(1, TimeUnit.SECONDS))
                scenario.onActivity { assertEquals(it.page!!.origin + "/", it.bridge.webView.url) }
            }
        }
    }

    @Test fun missingListenerNeverLoads() {
        val supported = MainActivity.listenerSupported
        try {
            MainActivity.listenerSupported = { false }
            remote("") { server, scenario ->
                assertNull(server.takeRequest(2, TimeUnit.SECONDS))
                scenario.onActivity {
                    assertEquals(scope, it.page?.deviceId)
                    assertNull(it.bridge.webView.url)
                    assertTrue(it.findViewById<TextView>(R.id.status).text.contains("WebView"))
                }
            }
        } finally {
            MainActivity.listenerSupported = supported
        }
    }
}
