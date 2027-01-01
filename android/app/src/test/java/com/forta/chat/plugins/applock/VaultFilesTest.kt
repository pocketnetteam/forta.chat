package com.forta.chat.plugins.applock

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException

/** A kill, a full disk or a damaged file must leave the keys as they were before or as they are afterwards. */
class VaultFilesTest {
    @get:Rule
    val temporary = TemporaryFolder()

    private val folder by lazy { File(temporary.root, "no_backup") } // Android makes it when it is first asked for
    /** What was in the folder each time it was written to the disk. */
    private val synced = mutableListOf<String>()
    private val files by lazy { VaultFiles(folder) { synced += it.list()!!.sorted().joinToString() } }

    private fun ask(message: String) = VaultPort.answer(files, message)

    @Test
    fun aFileIsReplacedAsAWhole() {
        assertNull(files.read("vault"))
        files.write("vault", "one")
        files.write("snapshot", "settings")
        files.write("vault", "two ключ")
        assertEquals("two ключ" to "settings", files.read("vault") to files.read("snapshot"))
        files.delete("snapshot")
        files.delete("snapshot")
        assertNull(files.read("snapshot"))
        assertEquals(
            listOf("vault.json", "vault-snapshot.json, vault.json", "vault-snapshot.json, vault.json", "vault.json"),
            synced,
        )
    }

    @Test
    fun aKillInTheMiddleLeavesTheOldOneAndNothingOfTheNewOne() {
        files.write("vault", "the vault")
        File(folder, "vault.json.new").writeText("plain ke")
        assertEquals("the vault", files.read("vault"))
        assertEquals(listOf("vault.json"), folder.list()!!.toList())
    }

    @Test
    fun whatCannotBeWrittenLeavesTheOldOne() {
        files.write("vault", "old")
        File(folder, "vault.json.new").mkdirs() // no file can be made there
        assertThrows(IOException::class.java) { files.write("vault", "new") }
        assertEquals("old", files.read("vault"))
        assertEquals(1, synced.size)
    }

    @Test
    fun whatIsThereButCannotBeReadOrReplacedIsNotTakenForNothing() {
        File(folder, "vault.json/x").mkdirs()
        assertThrows(IOException::class.java) { files.read("vault") }
        assertThrows(IOException::class.java) { files.write("vault", "new") }
        assertThrows(IOException::class.java) { files.delete("vault") }
        assertEquals(listOf("vault.json"), folder.list()!!.toList())
    }

    @Test
    fun thePageIsAnsweredWhateverItAsks() {
        assertEquals("1 none\n", ask("1 read vault\n"))
        assertEquals("2 ok\n", ask("2 write vault\n{\"a\":\n1}"))
        assertEquals("3 ok\n{\"a\":\n1}", ask("3 read vault\n"))
        assertEquals("4 ok\n", ask("4 delete vault\n"))
        assertEquals("5 none\n", ask("5 read vault\n"))
        for (other in listOf("6 read ../shared_prefs/forta_lock.xml\n", "6 write\n", "6 chmod vault\n", "6")) {
            assertTrue(other, ask(other).startsWith("6 failed\n"))
        }
        assertEquals(emptyList<String>(), folder.list()!!.toList())
    }

    /** The name only: a message of an exception has paths in it. */
    @Test
    fun aFailureSaysWhatItWasAndNotWhere() {
        File(folder, "vault.json/x").mkdirs()
        assertEquals("7 failed\nFileNotFoundException", ask("7 read vault\n"))
    }
}
