package app.multivac.mobile.ports

/** 仅供原生握手成功后使用，不接收 Intent 或 JS 输入。 */
data class RemotePage(val origin: String, val webBuild: String, val deviceId: String, val generation: Long)

interface Bootstrap {
    fun openRemote(page: RemotePage, setCookie: String, isCurrent: () -> Boolean, onFailure: () -> Unit)
    fun openLocal()
}
