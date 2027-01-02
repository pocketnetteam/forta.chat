package com.forta.chat.plugins.applock

/** Carries the opened keys over a restart of the page: in memory, for a short while, once. */
class TicketBox {
    private var ticket: String? = null
    private var putAt = 0L

    @Synchronized
    fun put(value: String, now: Long) {
        ticket = value
        putAt = now
    }

    @Synchronized
    fun take(now: Long): String? = ticket.takeIf { now - putAt <= VALID_MS }.also { ticket = null }

    private companion object {
        const val VALID_MS = 30_000L
    }
}
