package com.forta.chat.plugins.sync

import android.os.Handler
import android.os.Looper
import android.view.WindowManager
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/**
 * Keeps the first /sync alive (`first-sync-keep-alive.ts`): a foreground
 * service while Forta is not on the screen, and no screen timeout while it is.
 */
@CapacitorPlugin(name = "SyncKeepAlive")
class SyncKeepAlivePlugin : Plugin() {
    private val handler = Handler(Looper.getMainLooper())
    private val screenOff = Runnable { keepScreenOn(false) }

    @PluginMethod
    fun start(call: PluginCall) {
        SyncKeepAliveService.start(context)
        handler.post { keepScreenOn(true) }
        handler.removeCallbacks(screenOff)
        handler.postDelayed(screenOff, SyncKeepAliveService.MAX_DURATION_MS)
        call.resolve()
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        SyncKeepAliveService.stop(context)
        handler.removeCallbacks(screenOff)
        handler.post { keepScreenOn(false) }
        call.resolve()
    }

    override fun handleOnDestroy() {
        handler.removeCallbacks(screenOff)
        super.handleOnDestroy()
    }

    private fun keepScreenOn(on: Boolean) {
        val window = activity?.window ?: return
        if (on) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }
}
