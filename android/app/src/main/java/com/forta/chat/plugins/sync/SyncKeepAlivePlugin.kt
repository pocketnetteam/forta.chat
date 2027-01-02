package com.forta.chat.plugins.sync

import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.WindowManager
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/**
 * Keeps the first /sync alive (`first-sync-keep-alive.ts`): a foreground service
 * and a page that is not frozen while Forta is not on the screen, and no screen
 * timeout while it is.
 */
@CapacitorPlugin(name = "SyncKeepAlive")
class SyncKeepAlivePlugin : Plugin() {

    private companion object {
        /** Less than the five minutes after which Chromium freezes a hidden page. */
        const val SHOW_PAGE_EVERY_MS = 4 * 60 * 1000L
        const val SHOW_PAGE_FOR_MS = 300L
    }

    private val handler = Handler(Looper.getMainLooper())
    private val screenOff = Runnable { keepScreenOn(false) }
    private val showPage = Runnable { showPageForAMoment() }
    private var showPagePlanned = false

    /** Stands for the page of this activity, see [KeepAliveClaim]. */
    private val page = Any()

    /** Called for the first request, and about once a minute while its answer arrives. */
    @PluginMethod
    fun start(call: PluginCall) {
        handler.post {
            keepScreenOn(true)
            handler.removeCallbacks(screenOff)
            handler.postDelayed(screenOff, SyncKeepAliveService.MAX_QUIET_MS)
        }
        try {
            val renewed = SyncKeepAliveService.start(context, page)
            handler.post {
                // Not anew with every sign of life: its turn would never come.
                if (!showPagePlanned) planShowPage()
            }
            call.resolve(JSObject().put("renewed", renewed))
        } catch (e: RuntimeException) {
            // The sync runs on without the protection; JS asks again later.
            call.reject("Android refused the keep-alive service: ${e.message}", e)
        }
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        SyncKeepAliveService.stop(context)
        handler.post {
            handler.removeCallbacks(screenOff)
            keepScreenOn(false)
        }
        call.resolve()
    }

    override fun handleOnDestroy() {
        handler.removeCallbacksAndMessages(null)
        // An activity that is only rebuilt (its renderer died) goes on with the
        // first sync, and could not start the service again from the background.
        if (activity?.isChangingConfigurations != true) SyncKeepAliveService.stop(context, page)
        super.handleOnDestroy()
    }

    private fun planShowPage() {
        showPagePlanned = true
        handler.postDelayed(showPage, SHOW_PAGE_EVERY_MS)
    }

    /**
     * Chromium stops everything a page does, its downloads too, once it has
     * been hidden for five minutes; a foreground service does not change that.
     * A page that was visible for a moment gets another five. Nothing appears on
     * the screen, and the app does not take it for a return of the user.
     */
    private fun showPageForAMoment() {
        showPagePlanned = false
        if (!SyncKeepAliveService.running) return
        planShowPage()
        val webView = bridge.webView
        if (webView.windowVisibility == View.VISIBLE) return
        webView.dispatchWindowVisibilityChanged(View.VISIBLE)
        webView.evaluateJavascript("console.info('[sync] keep-alive: page shown for a moment, Chromium would freeze it')", null)
        // Back to what is true by then: the user may have returned.
        handler.postDelayed({ webView.dispatchWindowVisibilityChanged(webView.windowVisibility) }, SHOW_PAGE_FOR_MS)
    }

    private fun keepScreenOn(on: Boolean) {
        val window = activity?.window ?: return
        if (on) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }
}
