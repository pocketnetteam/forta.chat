package com.forta.chat.plugins.applock

import com.forta.chat.plugins.applock.LockBook.Rooms
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LockBookTest {
    private val book = LockBook(
        rooms = mapOf(
            "PAnna" to Rooms(all = setOf("!a:s", "!hidden:s", "!both:s"), hidden = setOf("!hidden:s")),
            "PWork" to Rooms(all = setOf("!w:s", "!both:s")),
        ),
    )

    @Test
    fun withoutALockEverythingIsShownButHiddenChats() {
        assertEquals(Show.FULL, book.messageFrom("!a:s", isLocked = false))
        assertEquals(Show.FULL, book.messageFrom("!new:s", isLocked = false))
        assertEquals(Show.NEUTRAL, book.messageFrom("!hidden:s", isLocked = false))
    }

    @Test
    fun theStricterOfTheTwoRulesCounts() {
        val strict = book.withRooms("PAnna") { it.copy(fromHidden = Show.NOTHING) }.copy(whileLocked = Show.FULL)
        assertEquals(Show.FULL, strict.messageFrom("!a:s", isLocked = true))
        assertEquals(Show.NOTHING, strict.messageFrom("!hidden:s", isLocked = true))
        val quiet = book.copy(whileLocked = Show.NOTHING)
        assertEquals(Show.NOTHING, quiet.messageFrom("!hidden:s", isLocked = true))
        assertEquals(Show.NEUTRAL, quiet.messageFrom("!hidden:s", isLocked = false))
    }

    @Test
    fun theRuleForHiddenChatsIsThatOfTheirAccount() {
        val work = book.withRooms("PWork") { it.copy(hidden = setOf("!w:s", "!hidden:s"), fromHidden = Show.NOTHING) }
        assertEquals(Show.NOTHING, work.messageFrom("!w:s", isLocked = false))
        assertEquals("the stricter of both", Show.NOTHING, work.messageFrom("!hidden:s", isLocked = false))
        val anna = work.copy(accounts = setOf("PAnna"))
        assertEquals(Show.NEUTRAL, anna.messageFrom("!hidden:s", isLocked = false))
    }

    @Test
    fun aCallRingsWithoutANameWhereAMessageShowsLessThanAll() {
        val quiet = book.withRooms("PAnna") { it.copy(fromHidden = Show.NOTHING) }.copy(whileLocked = Show.NOTHING)
        assertEquals(Show.NEUTRAL, quiet.callFrom("!a:s", isLocked = true))
        assertEquals(Show.NEUTRAL, quiet.callFrom("!hidden:s", isLocked = false))
        assertEquals(Show.FULL, quiet.callFrom("!a:s", isLocked = false))
    }

    @Test
    fun underTheSeparatePinOnlyTheChatsOfItsAccountExist() {
        val work = book.copy(accounts = setOf("PWork"), whileLocked = Show.FULL)
        for (room in listOf("!a:s", "!hidden:s", "!new:s")) {
            assertFalse(room, work.exists(room))
            assertEquals(room, Show.NOTHING, work.messageFrom(room, isLocked = false))
            assertEquals(room, Show.NOTHING, work.callFrom(room, isLocked = true))
        }
        assertEquals(Show.FULL, work.messageFrom("!w:s", isLocked = false))
        assertEquals(Show.FULL, work.callFrom("!both:s", isLocked = true))
        assertFalse(book.copy(accounts = emptySet()).exists("!w:s"))
    }

    @Test
    fun chatsHiddenUnderTheMainPinDoNotExistUnderTheSeparateOne() {
        val work = book.withRooms("PWork") { it.copy(hidden = setOf("!both:s"), absent = setOf("!w:s")) }
            .copy(accounts = setOf("PWork"))
        assertEquals(Show.NOTHING, work.callFrom("!w:s", isLocked = false))
        assertEquals(Show.NEUTRAL, work.messageFrom("!both:s", isLocked = false))
    }

    @Test
    fun anAccountWithNothingToSayLeavesNoEntry() {
        assertEquals(LockBook(), LockBook().withRooms("PAnna") { it })
        assertFalse("PWork" in book.withRooms("PWork") { Rooms() }.rooms)
    }

    @Test
    fun hiddenInOneOfTheOpenAccountsIsHidden() {
        val both = book.withRooms("PWork") { it.copy(hidden = setOf("!both:s")) }
        assertTrue(both.isHidden("!both:s"))
        assertFalse(both.copy(accounts = setOf("PAnna")).isHidden("!both:s"))
    }

    @Test
    fun comesBackFromTheFileAsItWas() {
        val full = book
            .withRooms("PWork") { it.copy(absent = setOf("!w:s"), fromHidden = Show.NOTHING) }
            .copy(autoLockMs = 0, whileLocked = Show.NOTHING, accounts = setOf("PWork"))
        for (each in listOf(full, book, LockBook(), LockBook(accounts = emptySet()))) {
            assertEquals(each, LockBook.decode(each.encode()))
        }
    }

    @Test
    fun aDamagedFileNeverSaysMoreThanTheDefaults() {
        for (text in listOf("", "nonsense", "whileLocked", "whileLocked loud\nautoLock soon", "all !x:s")) {
            assertEquals(text, LockBook(), LockBook.decode(text))
        }
        val loud = LockBook.decode("account PAnna\nhidden !h:s\nfromHidden loud")
        assertEquals(Show.NEUTRAL, loud.messageFrom("!h:s", isLocked = false))
        // A name with a line break in it cannot smuggle in a setting.
        val evil = LockBook(rooms = mapOf("PAnna" to Rooms(all = setOf("!x:s\nwhileLocked full", "!ok:s"))))
        assertEquals(setOf("!ok:s"), LockBook.decode(evil.encode()).rooms.getValue("PAnna").all)
    }
}
