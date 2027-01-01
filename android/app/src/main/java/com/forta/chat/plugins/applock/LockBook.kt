package com.forta.chat.plugins.applock

/**
 * What the page last said about the lock, the accounts and their chats. A push
 * may start the process, and then native has to decide alone what is shown.
 */
data class LockBook(
    val autoLockMs: Long = 60_000,
    val whileLocked: Show = Show.NEUTRAL,
    /** For chats the user has hidden, locked or not. */
    val hiddenChats: Show = Show.NEUTRAL,
    /** The accounts that exist under the PIN entered last; null: all of them. */
    val accounts: Set<String>? = null,
    val rooms: Map<String, Rooms> = emptyMap(),
) {
    data class Rooms(
        val all: Set<String> = emptySet(),
        val hidden: Set<String> = emptySet(),
        /** Hidden under the main PIN: under the separate one they do not exist. */
        val absent: Set<String> = emptySet(),
    )

    private val open: Collection<Rooms>
        get() = accounts?.mapNotNull { rooms[it] } ?: rooms.values

    /**
     * Under the separate PIN only chats that are known to belong to its account
     * exist: a push does not say for which account it is, so a chat nobody knows
     * may be one of an account that must not be noticed.
     */
    fun exists(room: String): Boolean {
        if (accounts != null && open.none { room in it.all }) return false
        return open.none { room in it.absent }
    }

    fun isHidden(room: String): Boolean = open.any { room in it.hidden }

    fun messageFrom(room: String, isLocked: Boolean): Show = when {
        !exists(room) -> Show.NOTHING
        else -> maxOf(
            if (isLocked) whileLocked else Show.FULL,
            if (isHidden(room)) hiddenChats else Show.FULL,
        )
    }

    /** A call rings also where a message would not be shown: it can be answered with the app locked. */
    fun callFrom(room: String, isLocked: Boolean): Show = when {
        !exists(room) -> Show.NOTHING
        messageFrom(room, isLocked) == Show.FULL -> Show.FULL
        else -> Show.NEUTRAL
    }

    /** What is left out (null) stays as it is. */
    fun withRooms(account: String, all: Set<String>?, hidden: Set<String>?, absent: Set<String>?): LockBook {
        val old = rooms[account] ?: Rooms()
        return copy(rooms = rooms + (account to Rooms(all ?: old.all, hidden ?: old.hidden, absent ?: old.absent)))
    }

    /** One entry a line: a word that says what it is, then its values. */
    fun encode(): String = buildString {
        fun line(name: String, values: Collection<String>) =
            appendLine((listOf(name) + values.filter(::isPlain)).joinToString(" "))
        line("autoLock", listOf(autoLockMs.toString()))
        line("whileLocked", listOf(whileLocked.key))
        line("hiddenChats", listOf(hiddenChats.key))
        accounts?.let { line("only", it) }
        for ((account, chats) in rooms) {
            if (!isPlain(account)) continue
            line("account", listOf(account))
            line("all", chats.all)
            line("hidden", chats.hidden)
            line("absent", chats.absent)
        }
    }

    companion object {
        private fun isPlain(value: String) = value.isNotEmpty() && value.none { it.isWhitespace() }

        fun decode(text: String): LockBook {
            var book = LockBook()
            var account: String? = null
            for (line in text.lineSequence()) {
                val words = line.split(' ').filter { it.isNotEmpty() }
                val values = words.drop(1)
                fun set(change: (Rooms) -> Rooms) {
                    val name = account ?: return
                    book = book.copy(rooms = book.rooms + (name to change(book.rooms[name] ?: Rooms())))
                }
                when (words.firstOrNull()) {
                    "autoLock" -> values.firstOrNull()?.toLongOrNull()?.let { book = book.copy(autoLockMs = it) }
                    "whileLocked" -> book = book.copy(whileLocked = Show.of(values.firstOrNull()))
                    "hiddenChats" -> book = book.copy(hiddenChats = Show.of(values.firstOrNull()))
                    "only" -> book = book.copy(accounts = values.toSet())
                    "account" -> { account = values.firstOrNull(); set { it } }
                    "all" -> set { it.copy(all = values.toSet()) }
                    "hidden" -> set { it.copy(hidden = values.toSet()) }
                    "absent" -> set { it.copy(absent = values.toSet()) }
                }
            }
            return book
        }
    }
}
