package com.forta.chat.plugins.calls

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.SystemClock
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.forta.chat.R
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class CallControlsTouchTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()

    @Test
    fun remoteCameraOffBackdropRestoresAutoHiddenVideoCallControls() {
        withAutoHiddenControls { activity, backdrop, controls ->
            val position = IntArray(2)
            backdrop.getLocationInWindow(position)
            tap(activity, position[0] + backdrop.width / 8f, position[1] + backdrop.height * 0.4f)
            assertTrue("Tapping the voice background must restore the controls", await(1500) { controls.isShown && controls.alpha == 1f })
        }
    }

    @Test
    fun tapWhereTheHiddenHangupButtonWasRestoresControls() {
        withAutoHiddenControls { activity, _, controls ->
            val button = activity.findViewById<View>(R.id.btn_hangup)
            val position = IntArray(2)
            button.getLocationInWindow(position)
            tap(activity, position[0] + button.width / 2f, position[1] + button.height / 2f)
            assertTrue("A hidden hangup button must not receive the tap", !activity.isFinishing)
            assertTrue("A tap in the hidden bar must restore it", await(1500) { controls.isShown && controls.alpha == 1f })
        }
    }

    @Test
    fun hangupOnlyAcceptsTapsAfterTheControlsHaveReappeared() {
        withAutoHiddenControls { activity, _, controls ->
            val button = activity.findViewById<View>(R.id.btn_hangup)
            val position = IntArray(2)
            button.getLocationInWindow(position)
            val x = position[0] + button.width / 2f
            val y = position[1] + button.height / 2f
            instrumentation.runOnMainSync {
                // Reveal and send the second tap in the same frame, before the buttons can be seen.
                activity.findViewById<View>(R.id.call_surface).performClick()
                assertTrue("The extra tap happens before the first fade-in frame", controls.alpha == 0f)
                dispatchTap(activity, x, y)
            }
            instrumentation.waitForIdleSync()
            assertTrue("A tap before the first visible frame must not hang up", !activity.isFinishing)
            assertTrue("The bar must fully reappear", await(1500) { controls.isShown && controls.alpha == 1f })
            tap(activity, x, y)
            assertTrue("A visible hangup button must still work", await(1500) { activity.isFinishing })
        }
    }

    @Test
    fun doubleTapOnHiddenHangupDoesNotBecomeASecondHangupClick() {
        withAutoHiddenControls { activity, _, controls ->
            val button = activity.findViewById<View>(R.id.btn_hangup)
            val position = IntArray(2)
            button.getLocationInWindow(position)
            val x = position[0] + button.width / 2f
            val y = position[1] + button.height / 2f
            val firstUp = tap(activity, x, y)
            // Samsung recorded a second DOWN 110 ms after the revealing UP with animations disabled.
            val secondDown = firstUp + 110
            SystemClock.sleep((secondDown - SystemClock.uptimeMillis()).coerceAtLeast(0))
            instrumentation.runOnMainSync { dispatchTap(activity, x + 1, y + 1, secondDown) }
            instrumentation.waitForIdleSync()
            assertTrue("The second tap of the reveal gesture must not hang up", !activity.isFinishing)
            assertTrue("The controls stay open", await(1500) { controls.isShown && button.isEnabled })
            SystemClock.sleep(ViewConfiguration.getDoubleTapTimeout().toLong() + 1)
            tap(activity, x, y)
            assertTrue("A separate tap must hang up", await(1500) { activity.isFinishing })
        }
    }

    @Test
    fun revealElsewhereDoesNotBlockTheFirstVisibleHangupClick() {
        withAutoHiddenControls { activity, backdrop, _ ->
            val button = activity.findViewById<View>(R.id.btn_hangup)
            val position = IntArray(2)
            backdrop.getLocationInWindow(position)
            tap(activity, position[0] + backdrop.width / 8f, position[1] + backdrop.height * 0.4f)
            assertTrue("The visible button accepts input", await(1500) { button.isEnabled })
            button.getLocationInWindow(position)
            tap(activity, position[0] + button.width / 2f, position[1] + button.height / 2f)
            assertTrue("A tap in a different location is independent", await(1500) { activity.isFinishing })
        }
    }

    @Test
    fun aNewCallDoesNotInheritThePreviousCallsRevealTap() {
        withAutoHiddenControls { activity, _, _ ->
            val button = activity.findViewById<View>(R.id.btn_hangup)
            val position = IntArray(2)
            button.getLocationInWindow(position)
            val x = position[0] + button.width / 2f
            val y = position[1] + button.height / 2f
            tap(activity, x, y)
            instrumentation.runOnMainSync {
                val next = Intent(activity.intent).putExtra(CallActivity.EXTRA_CALL_ID, "next-controls-test-call")
                instrumentation.callActivityOnNewIntent(activity, next)
            }
            assertTrue("Controls are available for the new call", await(1500) { button.isEnabled })
            tap(activity, x, y)
            assertTrue("The next call must receive its own hangup tap", await(1500) { activity.isFinishing })
        }
    }

    private fun withAutoHiddenControls(check: (CallActivity, View, View) -> Unit) {
        val context = instrumentation.targetContext
        if (context.checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            val grant = instrumentation.uiAutomation.executeShellCommand("pm grant ${context.packageName} android.permission.CAMERA")
            android.os.ParcelFileDescriptor.AutoCloseInputStream(grant).use { it.readBytes() }
        }
        val intent = Intent(context, CallActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            .putExtra(CallActivity.EXTRA_CALL_ID, "controls-touch-test")
            .putExtra(CallActivity.EXTRA_CALL_TYPE, "video")
        val activity = instrumentation.startActivitySync(intent) as CallActivity
        try {
            val controls = activity.findViewById<View>(R.id.controls_bar)
            val backdrop = activity.findViewById<View>(R.id.voice_bg)
            instrumentation.runOnMainSync {
                activity.handleCallConnected()
                CallActivity.onRemoteVideoMuted!!.invoke(true)
            }
            assertTrue("Remote camera off shows the voice background", backdrop.isShown)
            assertTrue("Local camera preview stays visible", activity.findViewById<View>(R.id.local_video).isShown)
            assertTrue("The video call should auto-hide its controls", await { !controls.isShown || controls.alpha == 0f })
            check(activity, backdrop, controls)
        } finally {
            instrumentation.runOnMainSync { activity.finish() }
            instrumentation.waitForIdleSync()
        }
    }

    private fun tap(activity: CallActivity, x: Float, y: Float): Long {
        var up = 0L
        instrumentation.runOnMainSync { up = dispatchTap(activity, x, y) }
        instrumentation.waitForIdleSync()
        return up
    }

    private fun dispatchTap(activity: CallActivity, x: Float, y: Float, down: Long = SystemClock.uptimeMillis()): Long {
        var time = down
        for (action in listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
            if (action == MotionEvent.ACTION_UP) time = SystemClock.uptimeMillis()
            val event = MotionEvent.obtain(down, time, action, x, y, 0)
            try { activity.dispatchTouchEvent(event) } finally { event.recycle() }
        }
        return time
    }

    private fun await(timeoutMs: Long = 8000, predicate: () -> Boolean): Boolean {
        val until = SystemClock.uptimeMillis() + timeoutMs
        do {
            var matches = false
            instrumentation.runOnMainSync { matches = predicate() }
            if (matches) return true
            SystemClock.sleep(40)
        } while (SystemClock.uptimeMillis() < until)
        return false
    }
}
