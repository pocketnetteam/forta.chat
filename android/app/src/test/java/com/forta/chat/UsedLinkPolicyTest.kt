package com.forta.chat

import android.content.Intent
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class UsedLinkPolicyTest {

    private val newTask = Intent.FLAG_ACTIVITY_NEW_TASK
    private val fromRecents = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY

    @Test
    fun `a link that starts the app is opened`() {
        assertFalse(UsedLinkPolicy.isUsed(Intent.ACTION_VIEW, newTask, isRestored = false))
    }

    @Test
    fun `the same link is not opened again when the app comes back`() {
        assertTrue("rebuilt by Android", UsedLinkPolicy.isUsed(Intent.ACTION_VIEW, newTask, isRestored = true))
        assertTrue("started from Recents", UsedLinkPolicy.isUsed(Intent.ACTION_VIEW, fromRecents, isRestored = false))
    }

    @Test
    fun `other intents are left alone`() {
        for (action in listOf(Intent.ACTION_MAIN, Intent.ACTION_SEND, null)) {
            assertFalse(UsedLinkPolicy.isUsed(action, fromRecents, isRestored = true))
        }
    }

    private val mainActivity: String by lazy {
        listOf(
            "src/main/java/com/forta/chat/MainActivity.kt",
            "android/app/src/main/java/com/forta/chat/MainActivity.kt",
        ).map { File(it) }.first { it.exists() }.readText()
    }

    @Test
    fun `mainActivity drops a used link before Capacitor reads the intent`() {
        val onCreate = mainActivity.substring(mainActivity.indexOf("override fun onCreate("))
        val drop = onCreate.indexOf("UsedLinkPolicy.isUsed(")
        assertTrue(drop in 1 until onCreate.indexOf("super.onCreate(savedInstanceState)"))
        assertTrue(onCreate.substring(drop).lineSequence().take(3).any { it.contains("intent.data = null") })
    }
}
