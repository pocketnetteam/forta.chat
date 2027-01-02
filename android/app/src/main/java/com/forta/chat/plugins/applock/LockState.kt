package com.forta.chat.plugins.applock

import android.app.Activity
import android.app.Application
import android.content.Context
import android.content.SharedPreferences
import android.os.Bundle
import android.os.SystemClock
import com.forta.chat.MainActivity
import com.forta.chat.R
import com.forta.chat.plugins.calls.CallActivity
import com.forta.chat.plugins.calls.IncomingCallActivity

/**
 * What native knows about the lock, one for the process: the page tells it, and
 * the push service, the windows and the call screens ask it.
 */
object LockState {
    private const val PREFS = "forta_lock"
    private const val KEY_PIN = "pin"
    private const val KEY_BOOK = "book"

    val away = AwayClock()

    /** The page has said that it is unlocked. In memory only: a new process starts locked. */
    @Volatile
    private var isOpen = false
    private var pin: Boolean? = null
    private var book: LockBook? = null
    private var files: SealedPrefs? = null

    fun prefs(context: Context): SharedPreferences =
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private fun files(context: Context) = files ?: SealedPrefs(prefs(context)).also { files = it }

    @Synchronized
    fun hasPin(context: Context): Boolean = pin ?: prefs(context).getBoolean(KEY_PIN, false).also { pin = it }

    @Synchronized
    fun book(context: Context): LockBook =
        book ?: (files(context).read(KEY_BOOK)?.let(LockBook::decode) ?: LockBook()).also { book = it }

    @Synchronized
    fun change(context: Context, edit: (LockBook) -> LockBook) {
        val old = book(context)
        val new = edit(old)
        if (new == old) return
        book = new
        files(context).write(KEY_BOOK, new.encode())
    }

    @Synchronized
    fun set(context: Context, hasPin: Boolean, isLocked: Boolean, edit: (LockBook) -> LockBook) {
        if (hasPin != hasPin(context)) {
            pin = hasPin
            prefs(context).edit().putBoolean(KEY_PIN, hasPin).commit()
        }
        val limitBefore = book(context).autoLockMs
        change(context, edit)
        // Not at any other time: an absence the page has not heard of yet must not be forgotten.
        if (!isLocked && (!isOpen || book(context).autoLockMs != limitBefore)) away.reset()
        isOpen = !isLocked
    }

    /** The page starts anew. Whatever was open before, now it has to ask again. */
    fun onPageStart() {
        isOpen = false
    }

    /**
     * Also after the time that the page would lock at: it may be frozen in the
     * background and get to it only when the app is opened again.
     */
    fun isLocked(context: Context): Boolean {
        if (!hasPin(context)) return false
        if (!isOpen) return true
        val ms = away.awayMs(SystemClock.elapsedRealtime())
        return ms > 0 && ms >= book(context).autoLockMs
    }

    fun exists(context: Context, roomId: String): Boolean = book(context).exists(roomId)

    fun messageFrom(context: Context, roomId: String): Show = book(context).messageFrom(roomId, isLocked(context))

    /** The name for the ringer, which anybody can see. */
    fun callerName(context: Context, roomId: String, name: String?): String {
        val isShown = book(context).callFrom(roomId, isLocked(context)) == Show.FULL
        return name?.takeIf { isShown } ?: context.getString(R.string.app_name)
    }

    // ── When the app is left ────────────────────────────────────────────────

    private val shown = HashSet<Activity>()
    private var isWatching = false

    /**
     * The screen of a call is part of the app. The ringer is not, unless it comes
     * up over the open app: it can lie over the lock screen of the phone.
     */
    private fun belongsToApp(activity: Activity): Boolean =
        activity is MainActivity || activity is CallActivity || (activity is IncomingCallActivity && shown.isNotEmpty())

    fun watch(application: Application) {
        if (isWatching) return
        isWatching = true
        application.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
            override fun onActivityStarted(activity: Activity) {
                if (!belongsToApp(activity)) return
                if (shown.isEmpty()) away.onBack(SystemClock.elapsedRealtime())
                shown += activity
            }

            override fun onActivityStopped(activity: Activity) {
                if (shown.remove(activity) && shown.isEmpty()) away.onLeft(SystemClock.elapsedRealtime())
            }

            override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit
            override fun onActivityResumed(activity: Activity) = Unit
            override fun onActivityPaused(activity: Activity) = Unit
            override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
            override fun onActivityDestroyed(activity: Activity) {
                shown -= activity
            }
        })
    }
}
