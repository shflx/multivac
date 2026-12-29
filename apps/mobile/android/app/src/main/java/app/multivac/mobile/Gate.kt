package app.multivac.mobile

internal sealed interface Gate {
    data object Locked : Gate
    data object NoCredential : Gate
    data class Verifying(val attempt: Long) : Gate
    data object Visible : Gate
    data class Covered(val sinceElapsedMs: Long) : Gate
}

/** 仅保留在当前任务的内存中。所有时间均来自 elapsedRealtime，绝不写入 Bundle。 */
internal class GateController {
    var state: Gate = Gate.Locked
        private set
    private var serial = 0L
    private var pausedAt: Long? = null
    private var automatic = true
    val visible get() = state == Gate.Visible && pausedAt == null

    fun pause(now: Long) {
        if (pausedAt == null) pausedAt = now
        if (state == Gate.Visible) state = Gate.Covered(now)
    }

    fun resume(now: Long, secure: Boolean): Long? {
        val previous = state
        val since = pausedAt
        pausedAt = null
        if (!secure) {
            automatic = true
            state = Gate.NoCredential
            return null
        }
        when (previous) {
            Gate.Visible -> return null
            is Gate.Covered -> {
                if (now - previous.sinceElapsedMs in 0L until TIMEOUT) {
                    state = Gate.Visible
                    return null
                }
                automatic = true
            }
            is Gate.Verifying -> {
                if (since == null || now - since in 0L until TIMEOUT) return null
                automatic = true
            }
            Gate.NoCredential, Gate.Locked -> Unit
        }
        state = Gate.Locked
        return if (automatic) retry() else null
    }

    fun retry(): Long? {
        if (state != Gate.Locked || pausedAt != null) return null
        automatic = false
        state = Gate.Verifying(++serial)
        return serial
    }

    fun authenticated(attempt: Long, success: Boolean): Boolean {
        if (state != Gate.Verifying(attempt)) return false
        // 系统凭据页可能先回调、后 resume。沿用第一次暂停时间，不能在后台揭幕或延长宽限期。
        state = if (success) pausedAt?.let { Gate.Covered(it) } ?: Gate.Visible else Gate.Locked
        return true
    }

    fun invalidateAttempt() {
        if (state is Gate.Verifying) state = Gate.Locked
    }

    private companion object { const val TIMEOUT = 300_000L }
}
