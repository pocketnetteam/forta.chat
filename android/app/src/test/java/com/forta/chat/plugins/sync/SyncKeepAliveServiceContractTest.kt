package com.forta.chat.plugins.sync

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * The first sync of a small account ends the keep-alive service before Android
 * has started it. `stopService()` then crashes the app ("did not then call
 * Service.startForeground()"), and a service nobody ends holds the CPU awake for
 * 20 minutes. The one of a big account on a slow line must not end before its
 * download, and Chromium must not freeze the page meanwhile.
 *
 * Robolectric-free source-level assertions, same pattern as
 * `ModelDownloadServiceWakeLockContractTest`; who may end the service is tested
 * in [KeepAliveClaimTest].
 */
class SyncKeepAliveServiceContractTest {

    private val service = source("SyncKeepAliveService.kt")
    private val plugin = source("SyncKeepAlivePlugin.kt")

    @Test
    fun ends_byCommand_neverByStopService() {
        assertTrue(body(service, "fun stop(").contains("startService(command(context, ACTION_STOP))"))
        assertFalse("stopService( crashes while a start is pending", service.contains("context.stopService("))
        assertFalse("stopSelf() ignores a start that is on its way", service.contains("stopSelf()"))
    }

    @Test
    fun everyStart_isAnsweredWithStartForeground_beforeAnythingElse() {
        val start = body(service, "override fun onStartCommand(")
        assertTrue(start.contains("intent?.action == ACTION_START && startInForeground() && claim.active"))
    }

    @Test
    fun runsOn_untilThePageHasBeenQuietForTheWholeLimit() {
        val check = body(service, "private fun endWhenQuiet()")
        assertTrue(check.contains("claim.timeLeftMs(SystemClock.elapsedRealtime())"))
        assertTrue(check.contains("if (leftMs <= 0) return end()"))
        assertTrue(check.contains("handler.postDelayed(expire, leftMs)"))
        assertTrue("the CPU lock has to outlast the check", check.contains("acquireLocks(leftMs + 60_000)"))
    }

    @Test
    fun theHiddenPage_isShownBeforeChromiumFreezesIt() {
        assertTrue(plugin.contains("SHOW_PAGE_EVERY_MS = 4 * 60 * 1000L"))
        val start = body(plugin, "fun start(call: PluginCall)")
        assertTrue("a sign of life must not put it off", start.contains("if (!showPagePlanned) planShowPage()"))
        val show = body(plugin, "private fun showPageForAMoment()")
        assertTrue(show.contains("if (!SyncKeepAliveService.running) return"))
        assertTrue(show.contains("dispatchWindowVisibilityChanged(View.VISIBLE)"))
        assertTrue("the user may be back", show.contains("dispatchWindowVisibilityChanged(webView.windowVisibility)"))
    }

    @Test
    fun end_removesTheNotification_andReleasesTheLocks() {
        val end = body(service, "private fun end()")
        assertTrue(end.contains("releaseLocks()"))
        assertTrue(end.contains("stopForeground(STOP_FOREGROUND_REMOVE)"))
        assertTrue(end.contains("stopSelfResult(lastStartId)"))
    }

    @Test
    fun ends_whenFortaIsSwipedAway_andWhenAndroidSaysSo() {
        assertTrue(body(service, "override fun onTaskRemoved(").contains("end()"))
        assertTrue(body(service, "override fun onTimeout(").contains("end()"))
    }

    @Test
    fun ends_withItsPage_butNotWhenTheActivityIsOnlyRebuilt() {
        val destroy = body(plugin, "override fun handleOnDestroy()")
        assertTrue(destroy.contains("isChangingConfigurations != true"))
        assertTrue(destroy.contains("SyncKeepAliveService.stop(context, page)"))
    }

    @Test
    fun aRefusedStart_isReportedToJs() {
        assertTrue(body(plugin, "fun start(call: PluginCall)").contains("call.reject("))
    }

    private fun body(source: String, signature: String): String {
        val from = source.indexOf(signature)
        check(from >= 0) { "$signature not found" }
        val to = source.indexOf("\n    }", from)
        return source.substring(from, if (to < 0) source.length else to)
    }

    private fun source(name: String): String {
        val path = "src/main/java/com/forta/chat/plugins/sync/$name"
        return listOf(path, "android/app/$path").map(::File).first { it.exists() }.readText()
    }
}
