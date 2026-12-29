package app.multivac.mobile

import org.junit.Assert.*
import org.junit.Test

class GateTest {
    private val gate = GateController()

    @Test fun coldStartAndNoCredentialNeverReveal() {
        assertFalse(gate.visible)
        assertNull(gate.resume(0, false))
        assertEquals(Gate.NoCredential, gate.state)
        assertNull(gate.retry())
        val attempt = requireNotNull(gate.resume(1, true))
        assertFalse(gate.visible)
        gate.authenticated(attempt, true)
        assertTrue(gate.visible)
        gate.pause(2)
        assertNull(gate.resume(3, false))
        assertFalse(gate.visible)
        assertFalse(gate.authenticated(attempt, true))
        assertNotNull(gate.resume(4, true))
        assertFalse(GateController().visible)
    }

    @Test fun firstPauseStartsGraceAndBoundaryIsExclusive() {
        gate.authenticated(requireNotNull(gate.resume(0, true)), true)
        gate.pause(100)
        assertFalse(gate.visible)
        assertNull(gate.resume(300099, true))
        assertTrue(gate.visible)
        gate.pause(400000)
        gate.pause(699999)
        assertNotNull(gate.resume(700000, true))
        assertFalse(gate.visible)
    }

    @Test fun promptPauseBackgroundResultAndTimeout() {
        val attempt = requireNotNull(gate.resume(0, true))
        gate.pause(100)
        assertNull(gate.resume(200, true))
        assertNull(gate.retry())
        gate.pause(300)
        assertTrue(gate.authenticated(attempt, true))
        assertFalse(gate.visible)
        assertNull(gate.resume(301, true))
        assertTrue(gate.visible)
        gate.pause(400)
        val late = requireNotNull(gate.resume(300400, true))
        gate.pause(300500)
        assertNotNull(gate.resume(600500, true))
        assertFalse(gate.authenticated(late, true))
        assertFalse(gate.visible)
    }

    @Test fun cancelAndRecreateRequireExplicitRetryAndRejectOldResults() {
        val cancelled = requireNotNull(gate.resume(0, true))
        gate.authenticated(cancelled, false)
        gate.pause(1)
        assertNull(gate.resume(2, true))
        val old = requireNotNull(gate.retry())
        gate.pause(3)
        gate.invalidateAttempt()
        assertNull(gate.resume(4, true))
        val fresh = requireNotNull(gate.retry())
        assertFalse(gate.authenticated(cancelled, true))
        assertFalse(gate.authenticated(old, true))
        assertFalse(gate.visible)
        assertTrue(gate.authenticated(fresh, true))
        assertTrue(gate.visible)
    }
}
