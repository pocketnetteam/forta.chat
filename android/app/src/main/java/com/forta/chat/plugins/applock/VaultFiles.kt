package com.forta.chat.plugins.applock

import android.content.Context
import android.system.Os
import android.system.OsConstants
import java.io.File
import java.io.FileOutputStream
import java.io.IOException

/**
 * Files of our own for the vault. Those of the page will not do: half a record at
 * their end, after a full disk or a power cut, costs all that is written later.
 * Here a file is replaced as a whole, and after a kill it is the old one or the
 * new one. What is in them: `src/shared/lib/vault/file-journal.ts`.
 */
internal class VaultFiles(private val folder: File, private val syncFolder: (File) -> Unit) {

    /** Null: there is none. */
    @Synchronized
    fun read(name: String): String? {
        val file = fileOf(name)
        newOf(file).delete() // of a kill in the middle: plain keys may be in it
        return if (file.exists()) file.readText() else null
    }

    /** On the disk when it returns. If it throws, the old one is still there. */
    @Synchronized
    fun write(name: String, text: String) {
        val file = fileOf(name)
        val new = newOf(file)
        try {
            folder.mkdirs()
            FileOutputStream(new).use {
                it.write(text.toByteArray())
                it.fd.sync()
            }
            if (!new.renameTo(file)) throw IOException("not replaced")
        } catch (e: IOException) {
            new.delete()
            throw e
        }
        syncFolder(folder)
    }

    @Synchronized
    fun delete(name: String) {
        val file = fileOf(name)
        if (!file.exists()) return // asked at every start
        if (!file.delete()) throw IOException("not deleted")
        syncFolder(folder)
    }

    private fun fileOf(name: String) = File(folder, FILES.getValue(name))
    private fun newOf(file: File) = File(folder, "${file.name}.new")

    companion object {
        private val FILES = mapOf("vault" to "vault.json", "snapshot" to "vault-snapshot.json")
        private var ofProcess: VaultFiles? = null

        /** One for the process: a new page may be there before the old one has written everything. */
        @Synchronized
        fun of(context: Context) =
            ofProcess ?: VaultFiles(context.applicationContext.noBackupFilesDir, ::sync).also { ofProcess = it }

        /** Without it a power cut could bring back the file from before. */
        private fun sync(folder: File) {
            runCatching {
                val descriptor = Os.open(folder.path, OsConstants.O_RDONLY, 0)
                try {
                    Os.fsync(descriptor)
                } finally {
                    Os.close(descriptor)
                }
            }
        }
    }
}
