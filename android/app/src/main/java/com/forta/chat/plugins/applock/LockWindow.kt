package com.forta.chat.plugins.applock

import android.app.Activity
import android.content.res.Configuration
import android.graphics.Color
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ProgressBar

/**
 * What the main window gives away while a PIN is set: no screenshot of the lock
 * screen, no picture in the overview of recent apps, and from the moment the app
 * is left a plain cover over the page. The page takes it off when it is back and
 * has decided whether to lock. Main thread only.
 */
class LockWindow(private val activity: Activity, private val reloadPage: () -> Unit) {
    private val handler = Handler(Looper.getMainLooper())
    private var cover: View? = null
    private var isInFront = false
    private var isReloading = false
    private var hidesPicture = false

    /** The page does not answer. Start it anew: it begins with the lock screen. */
    private val giveUp = Runnable {
        if (cover == null) return@Runnable
        isReloading = true
        LockState.onPageStart()
        reloadPage()
    }

    /** Changes only what is different: each change keeps the window busy, and the page waits for it while it starts. */
    fun update() {
        val hasPin = LockState.hasPin(activity)
        // Before Android 13 only a secure window leaves no picture behind.
        val canHidePicture = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
        if (canHidePicture && hidesPicture != hasPin) {
            hidesPicture = hasPin
            activity.setRecentsScreenshotEnabled(!hasPin)
        }
        secure(hasPin && ((!isInFront && !canHidePicture) || LockState.isLocked(activity)))
        if (!hasPin) uncover()
    }

    private fun secure(on: Boolean) {
        val flag = WindowManager.LayoutParams.FLAG_SECURE
        val isOn = activity.window.attributes.flags and flag != 0
        if (on && !isOn) activity.window.addFlags(flag)
        if (!on && isOn) activity.window.clearFlags(flag)
    }

    fun onResume() {
        isInFront = true
        update()
        val view = cover ?: return
        view.findViewWithTag<View>(SPINNER)?.postDelayed({ showSpinner(view) }, SPINNER_AFTER_MS)
        handler.postDelayed(giveUp, GIVE_UP_AFTER_MS)
    }

    fun onPause() {
        isInFront = false
        handler.removeCallbacks(giveUp)
        update()
    }

    fun onStop() {
        if (LockState.hasPin(activity)) cover()
    }

    fun onPageLoaded() {
        if (isReloading) uncover()
    }

    private fun cover() {
        if (cover != null) return
        cover = FrameLayout(activity).apply {
            setBackgroundColor(color ?: defaultColor())
            isClickable = true // nothing is touched through it
            val spinner = ProgressBar(activity).apply { tag = SPINNER; visibility = View.INVISIBLE }
            val wrap = ViewGroup.LayoutParams.WRAP_CONTENT
            addView(spinner, FrameLayout.LayoutParams(wrap, wrap, Gravity.CENTER))
        }
        val match = ViewGroup.LayoutParams.MATCH_PARENT
        activity.addContentView(cover, ViewGroup.LayoutParams(match, match))
    }

    fun uncover() {
        isReloading = false
        handler.removeCallbacks(giveUp)
        cover?.let { (it.parent as? ViewGroup)?.removeView(it) }
        cover = null
    }

    private fun showSpinner(view: View) {
        if (view === cover) view.findViewWithTag<View>(SPINNER)?.visibility = View.VISIBLE
    }

    private fun defaultColor(): Int {
        val night = activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
        return if (night == Configuration.UI_MODE_NIGHT_YES) Color.BLACK else Color.WHITE
    }

    companion object {
        private const val SPINNER = "spinner"
        private const val SPINNER_AFTER_MS = 700L
        private const val GIVE_UP_AFTER_MS = 12_000L

        /** The background of the page, so that the cover is not a flash of another theme. */
        @Volatile
        var color: Int? = null
    }
}
