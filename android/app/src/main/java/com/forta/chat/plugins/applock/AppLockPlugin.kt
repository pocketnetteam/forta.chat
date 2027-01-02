package com.forta.chat.plugins.applock

import android.app.ActivityManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.Process
import android.os.SystemClock
import android.provider.Settings
import android.util.Base64
import android.util.Log
import com.forta.chat.MainActivity
import com.forta.chat.plugins.calls.CallConnection
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.util.concurrent.Executors

/**
 * The Android side of the PIN lock. The page has the logic
 * (`src/features/app-lock/`), this has what a page cannot have: a hardware key,
 * a clock nobody can set, memory that outlives the page, and the windows. What
 * each method is for: `src/shared/lib/app-lock/lock-plugin.ts`.
 */
@CapacitorPlugin(name = "AppLock")
class AppLockPlugin : Plugin() {

    /** The Keystore takes its time on purpose; the other plugins do not wait for it. */
    private val keyThread = Executors.newSingleThreadExecutor()

    private var vaultPort: VaultPort? = null

    /** Before the page is there. */
    override fun load() {
        vaultPort = VaultPort.open(bridge.webView, bridge.localUrl, VaultFiles.of(context))
    }

    override fun handleOnDestroy() {
        keyThread.shutdown()
        vaultPort?.close()
    }

    // ── The vault key ───────────────────────────────────────────────────────

    private fun answer(call: PluginCall, work: () -> JSObject) = keyThread.execute {
        try {
            call.resolve(work())
        } catch (e: VaultKey.Lost) {
            call.reject("The vault key is gone", "KEY_LOST")
        } catch (e: Exception) {
            call.reject("Keystore: ${e.javaClass.simpleName}", "KEYSTORE")
        }
    }

    @PluginMethod
    fun createKey(call: PluginCall) = answer(call) {
        val key = VaultKey.create()
        JSObject().put("id", key.id).put("rounds", key.rounds)
    }

    @PluginMethod
    fun derive(call: PluginCall) = answer(call) {
        val data = Base64.decode(call.getString("data").orEmpty(), Base64.NO_WRAP)
        val rounds = call.getInt("rounds") ?: 0
        require(data.isNotEmpty() && rounds in 1..100_000)
        val answer = VaultKey.derive(call.getString("id").orEmpty(), data, rounds)
        JSObject().put("data", Base64.encodeToString(answer, Base64.NO_WRAP))
    }

    @PluginMethod
    fun keepOnlyKey(call: PluginCall) = answer(call) {
        VaultKey.keepOnly(call.getString("id"))
        JSObject()
    }

    // ── Wrong entries ───────────────────────────────────────────────────────

    @PluginMethod
    fun clock(call: PluginCall) {
        val boot = Settings.Global.getInt(context.contentResolver, Settings.Global.BOOT_COUNT, 0)
        call.resolve(JSObject().put("now", SystemClock.elapsedRealtime()).put("boot", boot))
    }

    @PluginMethod
    fun readTries(call: PluginCall) =
        call.resolve(JSObject().put("tries", LockState.prefs(context).getString(KEY_TRIES, null)))

    /** Synchronous: the app may be killed right after a wrong entry in order to forget it. */
    @PluginMethod
    fun writeTries(call: PluginCall) {
        LockState.prefs(context).edit().putString(KEY_TRIES, call.getString("tries")).commit()
        call.resolve()
    }

    // ── What native has to know ─────────────────────────────────────────────

    @PluginMethod
    fun setState(call: PluginCall) {
        val hasPin = call.getBoolean("pin") ?: return call.reject("pin is required")
        val isLocked = call.getBoolean("locked") ?: return call.reject("locked is required")
        call.getString("color")?.let { LockWindow.color = runCatching { Color.parseColor(it) }.getOrNull() }
        val before = LockState.book(context).accounts
        LockState.set(context, hasPin, isLocked) { book ->
            book.copy(
                autoLockMs = call.getInt("autoLockMs")?.toLong() ?: book.autoLockMs,
                whileLocked = call.getString("notifications")?.let(Show::of) ?: book.whileLocked,
                accounts = if (call.data.has("accounts")) call.strings("accounts") else book.accounts,
            )
        }
        PushNames.follow(context)
        val book = LockState.book(context)
        when {
            // What is there may be from accounts that do not exist any more.
            book.accounts != null && book.accounts != before -> LockNotices.removeAll(context)
            hasPin && isLocked -> LockNotices.hideContents(context, book.whileLocked)
        }
        if (StorageRenewal.of(context).onPageState(hasPin, isLocked)) return startAppAgain()
        withWindow(call) { it.update() }
    }

    /** The page has written down what it needs for new files. */
    @PluginMethod
    fun renewStorage(call: PluginCall) =
        call.resolve(JSObject().put("accepted", StorageRenewal.of(context).request()))

    /** The page found no vault in the new files. The old ones can only come back before there is a WebView. */
    private fun startAppAgain() {
        Log.w("AppLock", "The renewed storage has no vault: going back to the old one")
        context.startActivity(Intent.makeRestartActivityTask(ComponentName(context, MainActivity::class.java)))
        Process.killProcess(Process.myPid())
    }

    @PluginMethod
    fun setRooms(call: PluginCall) {
        val account = call.getString("account") ?: return call.reject("account is required")
        val hidden = call.strings("hidden").orEmpty()
        val absent = call.strings("absent").orEmpty()
        LockState.change(context) { book ->
            book.withRooms(account) { old ->
                LockBook.Rooms(
                    all = call.strings("all") ?: old.all,
                    hidden = hidden,
                    absent = absent,
                    fromHidden = Show.of(call.getString("hiddenNotifications")),
                )
            }
        }
        PushNames.forget(context, hidden + absent)
        call.resolve()
    }

    @PluginMethod
    fun forgetAccount(call: PluginCall) {
        val account = call.getString("account") ?: return call.reject("account is required")
        LockState.change(context) { it.copy(rooms = it.rooms - account) }
        call.resolve()
    }

    private fun PluginCall.strings(name: String): Set<String>? {
        val list: JSArray = getArray(name) ?: return null
        return (0 until list.length()).mapNotNull { list.optString(it).takeIf(String::isNotEmpty) }.toSet()
    }

    // ── Leaving and coming back ─────────────────────────────────────────────

    @PluginMethod
    fun away(call: PluginCall) =
        call.resolve(JSObject().put("ms", LockState.away.awayMs(SystemClock.elapsedRealtime())))

    @PluginMethod
    fun uncover(call: PluginCall) = withWindow(call) { it.uncover() }

    private fun withWindow(call: PluginCall, change: (LockWindow) -> Unit) {
        val main = activity as? MainActivity
        activity.runOnUiThread {
            main?.lockWindow?.let(change)
            call.resolve()
        }
    }

    /** Somebody has tapped "Accept" on the ringer, and the app is only starting: the PIN comes first. */
    @PluginMethod
    fun isCallWaiting(call: PluginCall) {
        val marker = CallConnection.pendingAnswer
        val isFresh = !marker.isEmpty && System.currentTimeMillis() - marker.atMs in 0..CALL_WAITS_MS
        call.resolve(JSObject().put("waiting", isFresh))
    }

    // ── Restart of the page, and the end ────────────────────────────────────

    @PluginMethod
    fun putTicket(call: PluginCall) {
        val ticket = call.getString("ticket") ?: return call.reject("ticket is required")
        tickets.put(ticket, SystemClock.elapsedRealtime())
        call.resolve()
    }

    @PluginMethod
    fun takeTicket(call: PluginCall) =
        call.resolve(JSObject().put("ticket", tickets.take(SystemClock.elapsedRealtime())))

    /** Files, databases, keys, notifications: Android deletes them all and ends the app. */
    @PluginMethod
    fun erase(call: PluginCall) {
        val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        if (manager.clearApplicationUserData()) call.resolve() else call.reject("Android did not erase the data")
    }

    private companion object {
        const val KEY_TRIES = "tries"

        /** As long as an invite lives. */
        const val CALL_WAITS_MS = 60_000L

        val tickets = TicketBox()
    }
}
