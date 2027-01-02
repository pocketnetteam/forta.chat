package com.forta.chat.plugins.applock

/**
 * What the page last said about the lock, the accounts and their chats. A push
 * may start the process, and then native has to decide alone what is shown.
 */
data class LockBook(
    val autoLockMs: Long = 60_000,
    val whileLocked: Show = Show.NEUTRAL,
    /** The accounts that exist under the PIN entered last; null: all of them. */
    val accounts: Set<String>? = null,
    val rooms: Map<String, Rooms> = emptyMap(),
) {
    data class Rooms(
        val all: Set<String> = emptySet(),
        val hidden: Set<String> = emptySet(),
        /** Hidden under the main PIN: under the separate one they do not exist. */
        val absent: Set<String> = emptySet(),
        /** For the hidden ones, locked or not. */
        val fromHidden: Show = Show.NEUTRAL,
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

    fun messageFrom(room: String, isLocked: Boolean): Show {
        if (!exists(room)) return Show.NOTHING
        val fromHidden = open.filter { room in it.hidden }.map { it.fromHidden }
        return (fromHidden + if (isLocked) whileLocked else Show.FULL).max()
    }

    /** A call rings also where a message would not be shown: it can be answered with the app locked. */
    fun callFrom(room: String, isLocked: Boolean): Show = when {
        !exists(room) -> Show.NOTHING
        messageFrom(room, isLocked) == Show.FULL -> Show.FULL
        else -> Show.NEUTRAL
    }

    /** Whoever uses neither a PIN nor hidden chats leaves no entry. */
    fun withRooms(account: String, change: (Rooms) -> Rooms): LockBook {
        val new = change(rooms[account] ?: Rooms())
        return copy(rooms = if (new == Rooms()) rooms - account else rooms + (account to new))
    }

    /** One entry a line: a word that says what it is, then its values. */
    fun encode(): String = buildString {
        fun line(name: String, values: Collection<String>) =
            appendLine((listOf(name) + values.filter(::isPlain)).joinToString(" "))
        line("autoLock", listOf(autoLockMs.toString()))
        line("whileLocked", listOf(whileLocked.key))
        accounts?.let { line("only", it) }
        for ((account, chats) in rooms) {
            if (!isPlain(account)) continue
            line("account", listOf(account))
            line("all", chats.all)
            line("hidden", chats.hidden)
            line("absent", chats.absent)
            line("fromHidden", listOf(chats.fromHidden.key))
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
                    book = book.withRooms(account ?: return, change)
                }
                when (words.firstOrNull()) {
                    "autoLock" -> values.firstOrNull()?.toLongOrNull()?.let { book = book.copy(autoLockMs = it) }
                    "whileLocked" -> book = book.copy(whileLocked = Show.of(values.firstOrNull()))
                    "only" -> book = book.copy(accounts = values.toSet())
                    "account" -> { account = values.firstOrNull(); set { it } }
                    "all" -> set { it.copy(all = values.toSet()) }
                    "hidden" -> set { it.copy(hidden = values.toSet()) }
                    "absent" -> set { it.copy(absent = values.toSet()) }
                    "fromHidden" -> set { it.copy(fromHidden = Show.of(values.firstOrNull())) }
                }
            }
            return book
        }
    }
}
