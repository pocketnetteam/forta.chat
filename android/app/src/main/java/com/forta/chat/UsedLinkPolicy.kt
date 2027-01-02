package com.forta.chat

import android.content.Intent

/**
 * An app link opens once.
 *
 * Android keeps the intent an activity was started with. When it brings the app back
 * after killing it, or rebuilds the activity, it hands over the same intent again, and
 * Capacitor reports its link as if somebody had just tapped it: the card of a person met
 * yesterday, or a pairing code that expired long ago, would open again.
 */
object UsedLinkPolicy {
    /** @param isRestored the activity gets the state of an earlier one. */
    fun isUsed(action: String?, flags: Int, isRestored: Boolean): Boolean =
        action == Intent.ACTION_VIEW &&
            (isRestored || flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0)
}
