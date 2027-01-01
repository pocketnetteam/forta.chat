package com.forta.chat.plugins.applock

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** Where the rules of the lock are asked. The rules themselves: [LockBookTest], [AwayClockTest]. */
class AppLockContractTest {

    private fun file(path: String): String {
        val candidates = listOf("src/main/$path", "android/app/src/main/$path")
        return candidates.map(::File).firstOrNull { it.exists() }?.readText()?.replace("\r\n", "\n")
            ?: error("$path not found from ${File(".").absolutePath}")
    }

    private fun kotlin(path: String) = file("java/com/forta/chat/$path")

    private fun String.after(start: String): String {
        assertTrue("missing: $start", contains(start))
        return substringAfter(start)
    }

    private fun assertInOrder(text: String, vararg parts: String) {
        var at = -1
        for (part in parts) {
            val next = text.indexOf(part, at + 1)
            assertTrue("\"$part\" is missing or too early", next > at)
            at = next
        }
    }

    @Test
    fun aPushForAnAccountThatDoesNotExistLeavesNoTrace() {
        val service = kotlin("FortaFirebaseMessagingService.kt").after("override fun onMessageReceived")
        assertInOrder(
            service,
            "if (!LockState.exists(this, roomId)) return",
            "Log.d(TAG, \"Push received",
            "cacheRoomName(",
            "cacheSenderName(",
            "showCallNotification(",
            "showMessageNotification(",
        )
        val before = service.substringBefore("LockState.exists(")
        assertFalse("the chat is named before the question", Regex("Log\\.[a-z]\\(.*(room_id|roomId|display_name)").containsMatchIn(before))
        assertFalse(before.contains("forwardToJs("))
    }

    @Test
    fun aMessageNotificationAsksWhatMayBeShown() {
        val service = kotlin("FortaFirebaseMessagingService.kt")
        assertInOrder(
            service,
            "when (LockState.messageFrom(this, roomId))",
            "getString(R.string.app_name), getString(R.string.push_new_message)",
            "val content = buildMessageNotification(",
        )
        assertTrue(service.contains("showCallNotification(roomId, LockState.callerName(this, roomId, "))
        val replace = kotlin("plugins/push/PushDataPlugin.kt").after("fun replaceNotificationContent(")
        assertInOrder(replace, "if (LockState.messageFrom(context, roomId) != Show.FULL)", "nm.notify(")
    }

    @Test
    fun theRingerNeverGetsANameThatIsNotToBeSeen() {
        assertTrue(
            kotlin("plugins/calls/CallPlugin.kt").after("fun reportIncomingCall(")
                .contains("val callerName = LockState.callerName(context, roomId, "),
        )
    }

    @Test
    fun namesAreNotLogged() {
        val calls = listOf("CallPlugin", "CallActivity", "CallForegroundService", "CallConnectionService", "IncomingCallActivity")
        val sources = calls.map { kotlin("plugins/calls/$it.kt") } + kotlin("FortaFirebaseMessagingService.kt")
        val names = Regex("Log\\.[a-z]\\([^)]*(callerName|senderName|roomName|display_name)")
        for (source in sources) assertNull(names.find(source)?.value)
    }

    @Test
    fun theWindowIsClosedBeforeAnythingIsDrawn() {
        val main = kotlin("MainActivity.kt")
        assertInOrder(
            main.after("override fun onCreate("),
            "LockState.onPageStart()", "LockState.watch(application)", "lockWindow.update()",
            "StorageRenewal.onProcessStart(this)", "registerPlugin(AppLockPlugin::class.java)", "super.onCreate(savedInstanceState)",
        )
        assertInOrder(main.after("override fun startActivityForResult("), "announceOwnTrip(", "super.startActivityForResult(")
        for (moment in listOf("onResume", "onPause", "onStop")) {
            assertTrue(moment, main.after("override fun $moment()").substringBefore("\n    }").contains("lockWindow.$moment()"))
        }
    }

    /** Setting the flags again, also to what they are, held up the start of the page by 25 ms and more. */
    @Test
    fun withoutAPinTheWindowIsLeftAlone() {
        val window = kotlin("plugins/applock/LockWindow.kt").after("fun update()").substringBefore("fun onResume()")
        assertInOrder(window, "if (canHidePicture && hidesPicture != hasPin)", "setRecentsScreenshotEnabled(")
        assertInOrder(window, "if (on && !isOn)", "addFlags(", "if (!on && isOn)", "clearFlags(")
    }

    @Test
    fun nothingLeavesThePhoneInABackup() {
        val manifest = file("AndroidManifest.xml")
        assertTrue(manifest.contains("android:allowBackup=\"false\""))
        assertTrue(manifest.contains("android:dataExtractionRules=\"@xml/data_extraction_rules\""))
        val rules = file("res/xml/data_extraction_rules.xml")
        for (section in listOf("cloud-backup", "device-transfer")) {
            val body = rules.after("<$section>").substringBefore("</$section>")
            for (domain in listOf("root", "file", "database", "sharedpref", "external")) {
                assertTrue("$section $domain", body.contains("<exclude domain=\"$domain\" path=\".\" />"))
            }
        }
    }

    @Test
    fun wrongEntriesAreWrittenAtOnce() {
        val write = kotlin("plugins/applock/AppLockPlugin.kt").after("fun writeTries(").substringBefore("\n    }")
        assertTrue(write.contains(".commit()"))
    }

    @Test
    fun aTicketIsGivenOutOnceAndNotForLong() {
        val box = TicketBox()
        assertNull(box.take(0))
        box.put("keys", 1_000)
        assertEquals("keys", box.take(31_000))
        assertNull(box.take(31_000))
        box.put("keys", 1_000)
        assertNull(box.take(31_001))
        assertNull(box.take(1_500))
    }

    @Test
    fun aGuessTakesAQuarterOfASecondOnAnyPhone() {
        assertEquals(100, VaultKey.roundsFor(sampleNs = 8 * 2_500_000L))
        assertEquals(8, VaultKey.roundsFor(sampleNs = 5_000_000_000L))
        assertEquals(4096, VaultKey.roundsFor(sampleNs = 0))
    }

    @Test
    fun aHardwareKeyGoesOnlyWhenNoVaultCanNeedItAnyMore() {
        val day = 24 * 60 * 60_000L
        assertFalse("the one in use", VaultKey.mayGo("a", needed = "a", ageMs = 400 * day))
        assertFalse("a kill may bring its vault back", VaultKey.mayGo("b", needed = "a", ageMs = day))
        assertTrue(VaultKey.mayGo("b", needed = "a", ageMs = day + 1))
        assertTrue("nobody is signed in any more", VaultKey.mayGo("b", needed = null, ageMs = 0))
        assertFalse("no PIN is set, but one may be in the making", VaultKey.mayGo("b", needed = "", ageMs = 0))
        val create = kotlin("plugins/applock/Keystore.kt").after("fun create(): Made").substringBefore("\n    }")
        assertFalse(create.contains("keepOnly") || create.contains("deleteEntry"))
    }

    /** A debug build of Capacitor writes into the log what a plugin is given and what it answers. */
    @Test
    fun theVaultGoesPastThePluginAndOnlyToThePageItself() {
        val (setup, methods) = kotlin("plugins/applock/AppLockPlugin.kt").split("// ── The vault key")
        assertTrue(setup.after("override fun load()").substringBefore("\n    }").contains("VaultPort.open(bridge.webView, bridge.localUrl, "))
        assertFalse(methods.contains("VaultFiles"))
        val port = kotlin("plugins/applock/VaultPort.kt")
        assertInOrder(port.after("override fun onPostMessage("), "if (!isMainFrame || text == null) return", "answer(files, text)")
        assertFalse((port + kotlin("plugins/applock/VaultFiles.kt")).contains("Log."))
    }

    @Test
    fun withAPinNamesAreOnDiskOnlyForFullNotifications() {
        assertTrue(PushNames.isOnDisk(hasPin = false, whileLocked = Show.NEUTRAL))
        assertTrue(PushNames.isOnDisk(hasPin = true, whileLocked = Show.FULL))
        assertFalse(PushNames.isOnDisk(hasPin = true, whileLocked = Show.NEUTRAL))
        assertFalse(PushNames.isOnDisk(hasPin = true, whileLocked = Show.NOTHING))
    }

    @Test
    fun anUnknownSettingIsNotReadAsFull() {
        assertEquals(Show.NEUTRAL, Show.of(null))
        assertEquals(Show.NEUTRAL, Show.of("FULL"))
        assertEquals(Show.NOTHING, Show.of("none"))
    }
}
