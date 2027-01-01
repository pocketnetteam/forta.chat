package com.forta.chat.plugins.applock

import android.content.Context
import android.content.SharedPreferences
import java.io.File

/**
 * New files for the localStorage of the page. What was removed from it stays
 * readable in the old ones, and with a PIN the plain keys must not
 * (`src/features/app-lock/model/storage-renewal.ts`). The page has written down
 * what else there is; the exchange happens at the next start of the process,
 * before there is a WebView.
 *
 * The old files are only moved. They are deleted when a PIN has opened the
 * vault that the page brought into the new ones. A page that finds no vault, or
 * does not come up at all, gets the old files back.
 */
internal class StorageRenewal(private val webView: File, private val parked: File, private val store: Store) {

    interface Store {
        val step: Step
        val tries: Int

        /** True: it is on the disk. */
        fun write(step: Step, tries: Int): Boolean
    }

    enum class Step {
        NONE,
        /** At the next start. */
        READY,
        /** The old files are parked. Unless the page finds the vault, they come back. */
        MOVED,
        /** The page has the vault again. Nobody has opened it yet. */
        FOUND,
        /** Somebody has: the old files only have to go. */
        OPENED,
    }

    /** They could not be moved back in this process. The next one tries again; starting it at once would not help. */
    private var isStuck = false

    /** False: it has not worked several times, and will not. */
    fun request(): Boolean {
        if (store.tries >= MAX_TRIES) return false
        if (store.step == Step.NONE) set(Step.READY)
        return true
    }

    fun onProcessStart() {
        when (store.step) {
            Step.READY -> exchange()
            Step.MOVED -> putBack()
            Step.OPENED -> dropParked()
            Step.NONE, Step.FOUND -> Unit
        }
    }

    /** What the page says of the lock tells how far it got. True: it has no vault, and the app has to start
     *  again with the old files. */
    fun onPageState(hasPin: Boolean, isLocked: Boolean): Boolean {
        if (store.step == Step.READY && !hasPin) set(Step.NONE) // the plain keys are back, and meant to be
        if (store.step == Step.OPENED) dropParked()
        if (store.step != Step.MOVED && store.step != Step.FOUND) return false
        if (hasPin && !isLocked) {
            set(Step.OPENED)
            dropParked()
        } else {
            set(if (hasPin) Step.FOUND else Step.MOVED)
        }
        return !hasPin && !isStuck && parked.exists()
    }

    private fun set(step: Step, tries: Int = store.tries) = store.write(step, tries)

    private fun exchange() {
        val isClear = parked.deleteRecursively()
        // Files that are moved without a note of it would be taken for leftovers at the next start.
        if (!set(if (isClear) Step.MOVED else Step.NONE, store.tries + 1) || !isClear) return
        // Of a page that is gone; a recovery phrase may have been in it.
        for (path in SESSION_FILES) File(webView, path).deleteRecursively()
        if (!move(webView, parked)) putBack()
    }

    /** Stays at [Step.MOVED] when it fails. */
    private fun putBack() {
        isStuck = !move(parked, webView)
        if (isStuck) return
        parked.deleteRecursively()
        set(Step.NONE)
    }

    private fun dropParked() {
        if (parked.deleteRecursively()) set(Step.NONE, tries = 0)
    }

    private fun move(from: File, to: File): Boolean = STORAGE_FILES.map { File(from, it) to File(to, it) }
        .filter { (old, _) -> old.exists() }
        .all { (old, new) ->
            new.deleteRecursively()
            new.parentFile?.mkdirs()
            old.renameTo(new)
        }

    private class Prefs(private val prefs: SharedPreferences) : Store {
        override val step
            get() = prefs.getString("renewal", null)?.let { name -> Step.entries.find { it.name == name } } ?: Step.NONE
        override val tries get() = prefs.getInt("renewal_tries", 0)
        override fun write(step: Step, tries: Int) =
            prefs.edit().putString("renewal", step.name).putInt("renewal_tries", tries).commit()
    }

    companion object {
        private const val MAX_TRIES = 3

        /** Where a WebView keeps them, with a profile folder and, in old versions, without. */
        private val STORAGE_FILES = listOf("Default/Local Storage", "Local Storage")
        private val SESSION_FILES = listOf("Default/Session Storage", "Session Storage")

        private var hasStarted = false
        private var ofProcess: StorageRenewal? = null

        fun of(context: Context) = ofProcess ?: StorageRenewal(
            File(context.applicationInfo.dataDir, "app_webview"),
            File(context.applicationInfo.dataDir, "app_webview_old"),
            Prefs(LockState.prefs(context)),
        ).also { ofProcess = it }

        /** Before the first WebView of the process; later calls do nothing. */
        fun onProcessStart(context: Context) {
            if (hasStarted) return
            hasStarted = true
            of(context).onProcessStart()
        }
    }
}
