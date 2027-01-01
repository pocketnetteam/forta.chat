package com.forta.chat.plugins.applock

/**
 * How long the app has been left, on a clock nobody can set. The page may be
 * frozen meanwhile, so the longest absence counts until the page has been told.
 */
class AwayClock {
    private var leftAt: Long? = null
    private var isOwnTrip = false
    private var ownTripAnnouncedAt: Long? = null
    private var longest = 0L

    /** The app itself opens the camera or a file picker, whose answer it waits for. */
    @Synchronized
    fun announceOwnTrip(now: Long) {
        ownTripAnnouncedAt = now
    }

    @Synchronized
    fun onLeft(now: Long) {
        leftAt = now
        isOwnTrip = ownTripAnnouncedAt?.let { now - it <= OWN_TRIP_BEGINS_WITHIN_MS } == true
        ownTripAnnouncedAt = null
    }

    @Synchronized
    fun onBack(now: Long) {
        longest = awayMs(now)
        leftAt = null
    }

    /** The longest absence since [reset], the present one included; 0: none that counts. */
    @Synchronized
    fun awayMs(now: Long): Long {
        val present = leftAt?.let { now - it } ?: 0
        return if (isOwnTrip && present <= OWN_TRIP_MAX_MS) longest else maxOf(longest, present)
    }

    @Synchronized
    fun reset() {
        longest = 0
    }

    private companion object {
        const val OWN_TRIP_BEGINS_WITHIN_MS = 3_000L

        /** Enough to take a picture. Whoever goes on from the camera to other apps has left. */
        const val OWN_TRIP_MAX_MS = 120_000L
    }
}
