package com.forta.chat.plugins.applock

import android.content.SharedPreferences
import android.util.Base64
import android.util.Log
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Encrypted entries of a preferences file. Their key is random and lies next to
 * them, wrapped by a key of the Keystore: a copy of the file says nothing on
 * another device. It needs no PIN, since a push that comes while the app is
 * locked has to know which chats exist.
 */
internal class SealedPrefs(private val prefs: SharedPreferences) {
    private var key: SecretKey? = null

    /** Null: there is no such entry, or it does not open here. */
    @Synchronized
    fun read(name: String): String? {
        val sealed = prefs.getString(name, null) ?: return null
        return runCatching { open(storedKey() ?: return null, sealed) }
            .onFailure { Log.w(TAG, "An entry does not open: ${it.javaClass.simpleName}") }
            .getOrNull()
    }

    @Synchronized
    fun write(name: String, text: String) {
        runCatching { prefs.edit().putString(name, seal(storedKey() ?: newKey(), text)).commit() }
            .onFailure { Log.w(TAG, "An entry was not written: ${it.javaClass.simpleName}") }
    }

    private fun storedKey(): SecretKey? {
        key?.let { return it }
        val stored = prefs.getString(KEY, null) ?: return null
        val raw = runCatching {
            if (stored.startsWith(PLAIN)) decode(stored.removePrefix(PLAIN))
            else decode(stored).let { WrapKey.decryptor(it.copyOf(IV_BYTES)).doFinal(it, IV_BYTES, it.size - IV_BYTES) }
        }.getOrNull() ?: return null
        return SecretKeySpec(raw, "AES").also { key = it }
    }

    private fun newKey(): SecretKey {
        val raw = ByteArray(32).also { SecureRandom().nextBytes(it) }
        val stored = runCatching { WrapKey.encryptor().let { encode(it.iv + it.doFinal(raw)) } }
            .getOrElse { PLAIN + encode(raw) } // a phone whose Keystore does not work
        prefs.edit().putString(KEY, stored).commit()
        return SecretKeySpec(raw, "AES").also { key = it }
    }

    private fun seal(key: SecretKey, text: String): String {
        val cipher = Cipher.getInstance(AES_GCM).apply { init(Cipher.ENCRYPT_MODE, key) }
        return encode(cipher.iv + cipher.doFinal(text.toByteArray()))
    }

    private fun open(key: SecretKey, sealed: String): String {
        val bytes = decode(sealed)
        val cipher = Cipher.getInstance(AES_GCM)
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, bytes, 0, IV_BYTES))
        return String(cipher.doFinal(bytes, IV_BYTES, bytes.size - IV_BYTES))
    }

    private fun encode(bytes: ByteArray): String = Base64.encodeToString(bytes, Base64.NO_WRAP)
    private fun decode(text: String): ByteArray = Base64.decode(text, Base64.NO_WRAP)

    private companion object {
        const val TAG = "AppLock"
        const val KEY = "file_key"
        const val PLAIN = "plain:"
        const val IV_BYTES = 12
    }
}
