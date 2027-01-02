package com.forta.chat.plugins.applock

import org.junit.Assert.assertEquals
import org.junit.Test

class AwayClockTest {
    private val clock = AwayClock()

    @Test
    fun countsFromLeavingToComingBack() {
        assertEquals(0, clock.awayMs(1_000))
        clock.onLeft(1_000)
        assertEquals(500, clock.awayMs(1_500))
        clock.onBack(31_000)
        assertEquals(30_000, clock.awayMs(90_000))
    }

    @Test
    fun aShortVisitDoesNotHideALongAbsenceBeforeIt() {
        clock.onLeft(0)
        clock.onBack(600_000) // the page was frozen and has not asked
        clock.onLeft(601_000)
        clock.onBack(602_000)
        assertEquals(600_000, clock.awayMs(602_000))
    }

    @Test
    fun startsAgainWhenThePageHasBeenTold() {
        clock.onLeft(0)
        clock.onBack(50_000)
        clock.reset()
        assertEquals(0, clock.awayMs(60_000))
        clock.onLeft(60_000)
        clock.reset() // told while the app is away: this absence goes on
        assertEquals(5_000, clock.awayMs(65_000))
    }

    @Test
    fun theCameraTheAppHasOpenedDoesNotCount() {
        clock.announceOwnTrip(1_000)
        clock.onLeft(1_400)
        assertEquals(0, clock.awayMs(60_000))
        clock.onBack(100_000)
        assertEquals(0, clock.awayMs(100_000))
        // Nor does it excuse the next time the app is left.
        clock.onLeft(101_000)
        assertEquals(9_000, clock.awayMs(110_000))
    }

    @Test
    fun aLongTripFromTheCameraOnCounts() {
        clock.announceOwnTrip(0)
        clock.onLeft(100)
        assertEquals(0, clock.awayMs(120_100))
        assertEquals(120_001, clock.awayMs(120_101))
        clock.onBack(200_100)
        assertEquals(200_000, clock.awayMs(200_100))
    }

    @Test
    fun anAnnouncementThatLedNowhereIsForgotten() {
        clock.announceOwnTrip(0)
        clock.onLeft(3_001)
        assertEquals(1_000, clock.awayMs(4_001))
    }
}
