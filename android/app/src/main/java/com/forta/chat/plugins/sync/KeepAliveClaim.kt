package com.forta.chat.plugins.sync

/**
 * The page [SyncKeepAliveService] runs for, or nobody, and when that page last
 * said that its first sync goes on. Android cannot be asked whether the service
 * runs: for a moment a start is only a command that is still on its way. Used
 * from the plugin thread and from the main thread.
 */
internal class KeepAliveClaim(private val quietLimitMs: Long) {
    private var page: Any? = null
    private var signAt = 0L

    val active: Boolean
        @Synchronized get() = page != null

    /**
     * Also the sign of life of a page: a service that runs already is not
     * started again, Android would refuse that in the background. True when it
     * was. [start] throws when Android refuses it; then nobody has claimed it.
     */
    @Synchronized
    fun claim(page: Any, now: Long, start: () -> Unit): Boolean {
        val renewed = this.page != null
        if (!renewed) start()
        this.page = page
        signAt = now
        return renewed
    }

    /** How long the service may still run without another sign of life. */
    @Synchronized
    fun timeLeftMs(now: Long): Long = signAt + quietLimitMs - now

    /** True when there was something to end. [page] null: whoever it runs for. */
    @Synchronized
    fun release(page: Any? = null): Boolean {
        if (this.page == null || (page != null && page !== this.page)) return false
        this.page = null
        return true
    }
}
