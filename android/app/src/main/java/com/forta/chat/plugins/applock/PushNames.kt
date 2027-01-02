package com.forta.chat.plugins.applock

import android.content.Context
import com.forta.chat.FortaFirebaseMessagingService
import java.util.concurrent.ConcurrentHashMap

/**
 * Names of chats and people for notifications that are built before the page
 * runs. Without a PIN they are on disk. With one they are of use only while the
 * app is unlocked, so they stay in memory, unless the user wants full
 * notifications on the locked app as well. Those of hidden chats are not kept.
 */
object PushNames {
    private const val ROOM = "room_name_"
    private const val SENDER = "sender_name_"
    private val GROUP = FortaFirebaseMessagingService.groupRoomKey("")

    private val memory = ConcurrentHashMap<String, Any>()

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(FortaFirebaseMessagingService.PREFS_NAME, Context.MODE_PRIVATE)

    internal fun isOnDisk(hasPin: Boolean, whileLocked: Show): Boolean = !hasPin || whileLocked == Show.FULL

    private fun isOnDisk(context: Context) =
        isOnDisk(LockState.hasPin(context), LockState.book(context).whileLocked)

    private fun put(context: Context, entries: Map<String, Any>) {
        if (!isOnDisk(context)) {
            memory.putAll(entries)
            return
        }
        val editor = prefs(context).edit()
        for ((key, value) in entries) {
            if (value is Boolean) editor.putBoolean(key, value) else editor.putString(key, value.toString())
        }
        editor.apply()
    }

    private fun <T> withoutHidden(context: Context, rooms: Map<String, T>): Map<String, T> =
        LockState.book(context).let { book -> rooms.filterKeys { book.exists(it) && !book.isHidden(it) } }

    fun putRooms(context: Context, names: Map<String, String>) =
        put(context, withoutHidden(context, names).mapKeys { ROOM + it.key })

    fun putGroups(context: Context, groups: Map<String, Boolean>) =
        put(context, withoutHidden(context, groups).mapKeys { GROUP + it.key })

    fun putSenders(context: Context, names: Map<String, String>) = put(context, names.mapKeys { SENDER + it.key })

    fun room(context: Context, roomId: String): String? =
        memory[ROOM + roomId] as? String ?: prefs(context).getString(ROOM + roomId, null)

    fun sender(context: Context, sender: String): String? =
        memory[SENDER + sender] as? String ?: prefs(context).getString(SENDER + sender, null)

    fun isGroup(context: Context, roomId: String): Boolean =
        memory[GROUP + roomId] as? Boolean ?: prefs(context).getBoolean(GROUP + roomId, false)

    fun forget(context: Context, rooms: Collection<String>) {
        if (rooms.isEmpty()) return
        val editor = prefs(context).edit()
        for (key in rooms.flatMap { listOf(ROOM + it, GROUP + it) }) {
            memory.remove(key)
            editor.remove(key)
        }
        editor.apply()
    }

    /** Move them to where they belong now. */
    fun follow(context: Context) {
        if (isOnDisk(context)) {
            if (memory.isEmpty()) return
            val entries = HashMap(memory)
            put(context, entries)
            memory.clear()
            return
        }
        val onDisk = prefs(context).all.filterKeys { it.startsWith(ROOM) || it.startsWith(SENDER) || it.startsWith(GROUP) }
        if (onDisk.isEmpty()) return
        val editor = prefs(context).edit()
        for ((key, value) in onDisk) {
            value?.let { memory[key] = it }
            editor.remove(key)
        }
        editor.commit()
    }
}
