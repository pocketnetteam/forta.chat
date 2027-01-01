package com.forta.chat.plugins.applock

import com.forta.chat.plugins.applock.StorageRenewal.Step
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/** The old files hold plain keys: they must go, but never before the page has everything again. */
class StorageRenewalTest {
    @get:Rule
    val folder = TemporaryFolder()

    /** Like the preferences of Android: what cannot be written is known until the process ends. */
    private class Disk(override var step: Step = Step.NONE, override var tries: Int = 0) : StorageRenewal.Store {
        var isFull = false

        override fun write(step: Step, tries: Int): Boolean {
            this.step = step
            this.tries = tries
            return !isFull
        }
    }

    private val webView by lazy { File(folder.root, "app_webview") }
    private val parked by lazy { File(folder.root, "app_webview_old") }
    private val live by lazy { File(webView, "Default/Local Storage/leveldb/000003.log") }
    private val disk = Disk()
    private val renewal by lazy { StorageRenewal(webView, parked, disk) }

    private fun File.fill(text: String) = apply { parentFile!!.mkdirs(); writeText(text) }
    private fun allText() = folder.root.walk().filter { it.isFile }.joinToString { it.readText() }

    private fun aStorageWithPlainKeys() {
        live.fill("plain keys")
        File(webView, "Default/Session Storage/000003.log").fill("twelve words")
        File(webView, "Default/IndexedDB/https_localhost_0.indexeddb.leveldb/000003.log").fill("messages")
    }

    @Test
    fun theOldFilesGoWhenAPinHasOpenedTheVaultFromTheNewOnes() {
        aStorageWithPlainKeys()
        assertTrue(renewal.request())
        assertEquals("plain keys", live.readText())
        renewal.onProcessStart()
        assertFalse(live.exists())
        assertFalse("a recovery phrase may be in there", allText().contains("twelve words"))
        live.fill("the vault")
        assertFalse(renewal.onPageState(hasPin = true, isLocked = true))
        assertTrue("not before the PIN", allText().contains("plain keys"))
        assertFalse(renewal.onPageState(hasPin = true, isLocked = false))
        assertFalse(allText().contains("plain keys"))
        assertEquals("the vault", live.readText())
        assertTrue(allText().contains("messages"))
        assertEquals(Step.NONE to 0, disk.step to disk.tries)
        renewal.onProcessStart()
        assertEquals("the vault", live.readText())
    }

    @Test
    fun aStartWithoutARequestTouchesNothing() {
        aStorageWithPlainKeys()
        renewal.onProcessStart()
        assertFalse(renewal.onPageState(hasPin = false, isLocked = false))
        assertEquals("plain keys", live.readText())
        assertTrue(allText().contains("twelve words"))
        assertFalse(parked.exists())
    }

    @Test
    fun aPageThatFindsNoVaultGetsTheOldFilesBack() {
        aStorageWithPlainKeys()
        renewal.request()
        renewal.onProcessStart()
        live.fill("nothing but a theme")
        assertTrue("the app has to start again", renewal.onPageState(hasPin = false, isLocked = false))
        assertTrue(allText().contains("plain keys"))
        renewal.onProcessStart()
        assertEquals("plain keys", live.readText())
        assertFalse(parked.exists())
        assertFalse("only once", renewal.onPageState(hasPin = false, isLocked = false))
    }

    @Test
    fun soDoesAPageThatNeverCameUp() {
        aStorageWithPlainKeys()
        renewal.request()
        renewal.onProcessStart()
        renewal.onProcessStart()
        assertEquals("plain keys", live.readText())
        assertEquals(Step.NONE, disk.step)
    }

    @Test
    fun aLockScreenThatWasLeftWithoutAPinLosesNoGround() {
        aStorageWithPlainKeys()
        renewal.request()
        renewal.onProcessStart()
        live.fill("the vault")
        renewal.onPageState(hasPin = true, isLocked = true)
        repeat(5) { renewal.onProcessStart() }
        assertEquals("the vault", live.readText())
        renewal.onPageState(hasPin = true, isLocked = false)
        assertFalse(allText().contains("plain keys"))
    }

    /** Lost from the new files and from the database, before anybody could open it. */
    @Test
    fun aVaultThatIsGoneAgainAtALaterStartBringsTheOldFilesBack() {
        aStorageWithPlainKeys()
        renewal.request()
        renewal.onProcessStart()
        renewal.onPageState(hasPin = true, isLocked = true)
        renewal.onProcessStart()
        assertTrue(renewal.onPageState(hasPin = false, isLocked = false))
        renewal.onProcessStart()
        assertEquals("plain keys", live.readText())
    }

    @Test
    fun filesThatCannotBeMovedBackStayWhereTheyAreAndDoNotRestartTheAppForEver() {
        aStorageWithPlainKeys()
        renewal.request()
        renewal.onProcessStart()
        // Nothing can be made where they have to go.
        webView.deleteRecursively()
        webView.writeText("a file in the way")
        renewal.onProcessStart()
        assertFalse(renewal.onPageState(hasPin = false, isLocked = false))
        assertEquals(Step.MOVED, disk.step)
        assertTrue(allText().contains("plain keys"))
        webView.delete()
        renewal.onProcessStart()
        assertEquals("plain keys", live.readText())
    }

    /** Otherwise turning the PIN off would replace the new plain keys by what is left of the old files. */
    @Test
    fun oldFilesThatCannotBeDeletedNeverComeBackOnceAPinHasOpenedTheNewOnes() {
        aStorageWithPlainKeys()
        renewal.request()
        renewal.onProcessStart()
        live.fill("the vault")
        val locked = File(parked, "Default/Local Storage/leveldb").apply { setWritable(false) }
        assertFalse(renewal.onPageState(hasPin = true, isLocked = false))
        assertEquals(Step.OPENED, disk.step)
        live.fill("plain again, the PIN is off")
        assertFalse(renewal.onPageState(hasPin = false, isLocked = false))
        renewal.onProcessStart()
        assertEquals("plain again, the PIN is off", live.readText())
        locked.setWritable(true)
        renewal.onProcessStart()
        assertFalse(allText().contains("plain keys"))
        assertEquals(Step.NONE to 0, disk.step to disk.tries)
        assertEquals("plain again, the PIN is off", live.readText())
    }

    @Test
    fun leftoversThatCannotBeDeletedAreNotTakenForTheFilesInUse() {
        aStorageWithPlainKeys()
        File(parked, "Default/Local Storage/leveldb/000001.log").fill("of long ago")
        val locked = File(parked, "Default/Local Storage/leveldb").apply { setWritable(false) }
        renewal.request()
        renewal.onProcessStart()
        assertEquals("plain keys", live.readText())
        assertEquals(Step.NONE to 1, disk.step to disk.tries)
        locked.setWritable(true)
    }

    @Test
    fun nothingIsMovedOnAFullDiskWhereNobodyWouldKnowOfIt() {
        aStorageWithPlainKeys()
        renewal.request()
        disk.isFull = true
        renewal.onProcessStart()
        assertEquals("plain keys", live.readText())
        assertFalse(renewal.onPageState(hasPin = true, isLocked = true))
        assertFalse(renewal.onPageState(hasPin = false, isLocked = false))
        assertEquals("plain keys", live.readText())
    }

    @Test
    fun turningThePinOffCallsItOff() {
        aStorageWithPlainKeys()
        renewal.request()
        renewal.onPageState(hasPin = false, isLocked = false)
        renewal.onProcessStart()
        assertEquals("plain keys", live.readText())
    }

    @Test
    fun itIsGivenUpAfterThreeTries() {
        aStorageWithPlainKeys()
        repeat(3) {
            assertTrue(renewal.request())
            renewal.onProcessStart()
            renewal.onProcessStart()
        }
        assertFalse(renewal.request())
        renewal.onProcessStart()
        assertEquals("plain keys", live.readText())
    }

    @Test
    fun aKillBetweenAnyTwoStepsLosesNothing() {
        // The step is written before the files move, so these are the states a kill can leave.
        aStorageWithPlainKeys()
        disk.step = Step.MOVED // killed before the first file was moved
        renewal.onProcessStart()
        assertEquals("plain keys", live.readText())

        renewal.request()
        renewal.onProcessStart()
        live.fill("a page that never said anything")
        File(webView, "Default/Local Storage").deleteRecursively() // killed while putting back
        renewal.onProcessStart()
        assertEquals("plain keys", live.readText())
        assertEquals(Step.NONE, disk.step)
    }

    @Test
    fun filesWithoutAProfileFolderAreFoundAsWell() {
        val old = File(webView, "Local Storage/leveldb/000003.log").fill("plain keys")
        renewal.request()
        renewal.onProcessStart()
        assertFalse(old.exists())
        renewal.onPageState(hasPin = true, isLocked = false)
        assertFalse(allText().contains("plain keys"))
    }
}
