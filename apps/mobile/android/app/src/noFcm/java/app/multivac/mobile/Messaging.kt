package app.multivac.mobile

internal object Messaging {
    const val configured = false
    fun token(): String = error("未配置 Firebase")
    fun reset() = Unit
}
