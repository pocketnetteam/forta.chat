package com.forta.chat.plugins.applock

/** How much may be said about a chat where others can see it. The later, the less. */
enum class Show(val key: String) {
    FULL("full"),

    /** That something has come, not from whom and what. */
    NEUTRAL("hidden"),
    NOTHING("none"),
    ;

    companion object {
        /** A value this build does not know is never read as [FULL]. */
        fun of(key: String?): Show = entries.firstOrNull { it.key == key } ?: NEUTRAL
    }
}
