package com.forta.chat.plugins.calls

import android.media.AudioManager

/** Main thread only. A delayed grant still owns a live system request. */
internal class FocusRequestRetry(
    private val schedule: (Runnable, Long) -> Unit,
    private val needed: (String) -> Boolean,
    private val exhausted: (String) -> Unit,
    private val onException: (RuntimeException) -> Unit = {},
) {
    private var generation = 0L

    fun cancel() {
        generation++
    }

    fun start(owner: String, request: () -> Int) {
        cancel()
        val ticket = generation
        fun attempt(number: Int) {
            if (generation != ticket || (number > 0 && !needed(owner))) return
            val result = try {
                request()
            } catch (error: RuntimeException) {
                onException(error)
                AudioManager.AUDIOFOCUS_REQUEST_FAILED
            }
            if (result != AudioManager.AUDIOFOCUS_REQUEST_FAILED || generation != ticket || !needed(owner)) return
            if (number == 3) {
                exhausted(owner)
                return
            }
            schedule(Runnable { attempt(number + 1) }, 1000L shl number)
        }
        attempt(0)
    }
}
