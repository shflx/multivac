package app.multivac.mobile

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.Base64

class MobileTest {
    private val vectors = JSONArray(requireNotNull(javaClass.getResourceAsStream("/mobile-hmac.json")).bufferedReader().use { it.readText() })
    private val first = vectors.getJSONObject(0)
    private val base = first.getJSONObject("start")
    private val instance = base.getString("instanceId")
    private val device = base.getString("deviceId")
    private val origin = base.getString("origin")
    private fun ByteArray.hex() = joinToString("") { "%02x".format(it) }
    private fun String.bytes() = chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    private val qr = Binding(instance, device, origin, first.getJSONObject("expected").getString("k0Hex").bytes())
    private val cookie = "multivac_remote_$instance=${ByteArray(32).encode()}; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200"
    private val session = JSONObject().put("cookieName", "multivac_remote_$instance").put("pushConfigured", false)
        .put("serverTime", "2026-01-01T00:00:00.000Z").put("expiresAt", "2026-01-01T12:00:00.000Z").put("webBuild", "test")

    @Test fun sharedV1BytesAndV2Handshake() {
        for (index in 0 until vectors.length()) {
            val vector = vectors.getJSONObject(index)
            val start = vector.getJSONObject("start")
            val expected = vector.getJSONObject("expected")
            val args = vector.getJSONArray("args").let { array -> List(array.length()) { array.getString(it) } }
            val op = start.getString("op")
            val c = start.getString("clientNonce")
            val s = vector.getString("serverNonce")
            val transcript = listOf("1", "1", op, instance, device, origin, c, s)
            assertEquals(expected.getString("serverInputHex"), frame(listOf("mv/server/1") + transcript).hex())
            assertEquals(expected.getString("clientInputHex"), frame(listOf("mv/client/1") + transcript + args).hex())
            assertEquals(expected.getString("k0Hex"), hmac(vector.getString("rootHex").bytes(), listOf("mv/device/1", instance, device, origin)).hex())
            val active = qr.active(vector.getString("pairNonce"))
            assertEquals(expected.getString("kHex"), active.key.hex())
            var pending: Binding? = null
            var proven = false
            val binding = if (op == "pair") qr else active
            assertEquals(expected.getString("serverProof"), hmac(binding.key, listOf("mv/server/1") + transcript).encode())
            assertEquals(expected.getString("clientProof"), hmac(binding.key, listOf("mv/client/1") + transcript + args).encode())
            val v2 = listOf("1", "2", op, instance, device, origin, c, s)
            val api = MobileApi(binding, { address, route, body ->
                assertEquals(origin, address)
                if (route == "challenge") {
                    assertEquals(start.length(), body.length())
                    start.keys().forEach { key -> assertEquals(if (key == "bridge") 2 else start.get(key), body.get(key)) }
                    Reply(JSONObject().put("serverNonce", s).put("serverProof", hmac(binding.key, listOf("mv/server/1") + v2).encode()))
                } else {
                    assertEquals(op, route)
                    assertEquals(s, body.getString("serverNonce"))
                    assertEquals(hmac(binding.key, listOf("mv/client/1") + v2 + args).encode(), body.getString("clientProof"))
                    if (op == "pair") assertArrayEquals(active.key, pending?.key)
                    proven = true
                    if (op == "session") Reply(session, listOf(cookie)) else Reply(JSONObject().put("ok", true))
                }
            }, { c })
            when (op) {
                "pair" -> api.pair(args.single()) { pending = it }
                "session" -> assertEquals(42900000L, api.session().renewAfter)
                "push" -> api.push(args[0].toInt(), args[1], args[2]) {}
            }
            assertTrue(proven)
        }
    }

    @Test fun forgedChallengesStopBeforePersistenceOrProof() {
        val transcript = listOf("1", "2", "pair", instance, device, origin, first.getString("pairNonce"), first.getString("serverNonce"))
        for (index in listOf(-1, 0, 1, 2, 5, 6)) {
            val wrong = transcript.toMutableList()
            if (index == 1) wrong[index] = "1" else if (index >= 0) wrong[index] += "1"
            val proof = hmac(qr.key, listOf(if (index == -1) "mv/client/1" else "mv/server/1") + wrong)
            val api = MobileApi(qr, { _, route, _ ->
                assertEquals("challenge", route)
                Reply(JSONObject().put("serverNonce", transcript.last()).put("serverProof", proof.encode()))
            }, { transcript[6] })
            assertEquals("BAD_PROOF", assertThrows(MobileError::class.java) { api.pair("手机A") { fail() } }.code)
        }
    }

    @Test fun strictQrAndCookie() {
        val data = qr.base().put("protocol", 1).put("key", qr.key.encode()).put("expiresAt", "2026-01-01T00:00:00.000Z")
        assertEquals(origin, Binding.scan(data.toString()).origin)
        for (bad in listOf("$origin/", "$origin?", "http://100.63.0.1", "http://100.128.0.1", "http://100.64.0.1:80", "http://100.64.00.1", "http://100.64.0.1:65536", "http://user@100.64.0.1")) {
            assertThrows(IllegalArgumentException::class.java) { Binding.scan(data.put("origin", bad).toString()) }
        }
        for (bad in listOf("$cookie; Domain=100.64.0.8", cookie.replace("Strict", "None"), cookie.replace("43200", "43201"), cookie.replace(instance, "wrong"), cookie.replace("HttpOnly", "Secure"))) {
            assertThrows(IllegalArgumentException::class.java) { ticket(Reply(session, listOf(bad)), instance) }
        }
        assertThrows(IllegalArgumentException::class.java) { ticket(Reply(session, listOf(cookie, cookie)), instance) }
    }

    @Test fun wavBytesAndContinuousOffsets() {
        val wav = Wav(300)
        assertEquals(5760044, wav.bytes.size)
        wav.advance(wav.bytes.size - 44)
        assertTrue(wav.full)
        wav.seal()
        val header = ByteBuffer.wrap(wav.bytes).order(ByteOrder.LITTLE_ENDIAN)
        assertEquals(16000, header.getInt(24))
        assertEquals(5760000, header.getInt(40))
        var offset = 0
        while (!wav.eof) {
            val chunk = Base64.getDecoder().decode(wav.chunk(offset))
            assertTrue(chunk.size in 1..49152)
            offset += chunk.size
        }
        assertEquals(wav.bytes.size, offset)
        assertThrows(IllegalArgumentException::class.java) { wav.chunk(0) }
    }

    @Test fun filePickerLimitsMatchComposer() {
        val mib = 1024L * 1024
        val camera = Selection(arrayOf("image/*"), true, capture = true)
        assertTrue(camera.camera)
        assertFalse(Selection(arrayOf("*/*"), false, capture = true).camera)
        assertFalse(Selection(arrayOf("image/*"), true).camera)
        assertTrue(camera.accepts(listOf(16 * mib)))
        assertFalse(camera.accepts(listOf(16 * mib + 1)))
        assertFalse(camera.accepts(listOf(1L, 1L)))
        val files = Selection(emptyArray(), true)
        assertFalse(files.imagesOnly)
        assertFalse(Selection(arrayOf("*/*"), true).imagesOnly)
        assertTrue(Selection(arrayOf("image/png,image/jpeg", "image/webp"), true).imagesOnly)
        assertTrue(files.accepts(List(20) { 2 * mib }))
        assertTrue(files.accepts(List(5) { 10 * mib }))
        assertFalse(files.accepts(List(21) { 1L }))
        assertFalse(files.accepts(listOf(10 * mib + 1)))
        assertFalse(files.accepts(List(5) { 10 * mib } + 1L))
        assertFalse(files.accepts(listOf(-1L)))
        assertFalse(Selection(arrayOf(""), false).accepts(listOf(1L, 1L)))
    }

    @Test fun notificationValidation() {
        val data = mapOf("v" to "1", "deviceId" to device, "eventId" to "multivac:$device", "expiresAt" to "2026-01-01T00:00:00.000Z", "kind" to "inbox-count", "count" to "3")
        assertEquals("inbox", Notice.parse(data, device, 0).target?.getString("kind"))
        assertThrows(IllegalArgumentException::class.java) { Notice.parse(data, device, Long.MAX_VALUE) }
        for (bad in listOf("text" to "xxx", "deviceId" to "other", "count" to "03", "v" to "2")) {
            assertThrows(IllegalArgumentException::class.java) { Notice.parse(data + bad, device, 0) }
        }
    }
}
