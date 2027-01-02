package com.forta.chat.plugins.applock

import android.os.SystemClock
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.Mac
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlin.concurrent.thread

private const val PROVIDER = "AndroidKeyStore"

private fun keystore(): KeyStore = KeyStore.getInstance(PROVIDER).apply { load(null) }

/**
 * The hardware half of the vault key: an HMAC key that never leaves this phone.
 * Every guess at a PIN has to go through it, some hundred times in a row, so a
 * copy of the storage cannot be guessed anywhere else.
 *
 * Every vault has a key with a name of its own. While a PIN is being set or
 * turned off, a kill can bring the vault before it back, so making a key never
 * touches another one, and old ones go only later ([keepOnly]).
 */
object VaultKey {
    private const val PREFIX = "forta_vault_"
    private const val TARGET_NS = 250_000_000L
    private const val SAMPLE_ROUNDS = 8
    private const val KEPT_MS = 24 * 60 * 60_000L
    private const val FLUSH_MS = 3000L

    /** The key is gone for good: no PIN can open the vault any more. */
    class Lost : Exception("The vault key is not in the Keystore")

    class Made(val id: String, val rounds: Int)

    /** Makes a new key and measures how many rounds take about a quarter of a second here. */
    fun create(): Made {
        val id = ByteArray(8).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }
        KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_HMAC_SHA256, PROVIDER).run {
            init(KeyGenParameterSpec.Builder(PREFIX + id, KeyProperties.PURPOSE_SIGN).build())
            generateKey()
        }
        flushDisk()
        derive(id, ByteArray(32), 2) // the first rounds are slower
        val started = SystemClock.elapsedRealtimeNanos()
        derive(id, ByteArray(32), SAMPLE_ROUNDS)
        return Made(id, roundsFor(SystemClock.elapsedRealtimeNanos() - started))
    }

    /** The Keystore does not say when a new key is on the disk. The vault that needs it is there at once, and
     *  would be lost if the battery died in between. */
    private fun flushDisk() {
        val flush = thread(isDaemon = true) { runCatching { Runtime.getRuntime().exec("sync").waitFor() } }
        flush.join(FLUSH_MS)
    }

    internal fun roundsFor(sampleNs: Long): Int =
        (TARGET_NS * SAMPLE_ROUNDS / sampleNs.coerceAtLeast(1)).coerceIn(8, 4096).toInt()

    fun derive(id: String, data: ByteArray, rounds: Int): ByteArray {
        val key = keystore().getKey(PREFIX + id, null) as? SecretKey ?: throw Lost()
        val mac = Mac.getInstance("HmacSHA256")
        try {
            mac.init(key)
        } catch (e: KeyPermanentlyInvalidatedException) {
            throw Lost()
        }
        var block = data
        repeat(rounds) { block = mac.doFinal(block) }
        return block
    }

    /** Deletes the keys of other vaults, except those of the last day. Null: every one, at once. */
    fun keepOnly(id: String?) {
        val store = keystore()
        for (alias in store.aliases().toList()) {
            if (!alias.startsWith(PREFIX)) continue
            val ageMs = System.currentTimeMillis() - (store.getCreationDate(alias)?.time ?: 0)
            if (mayGo(alias.removePrefix(PREFIX), id, ageMs)) store.deleteEntry(alias)
        }
    }

    internal fun mayGo(key: String, needed: String?, ageMs: Long): Boolean =
        needed == null || (key != needed && ageMs > KEPT_MS)
}

/** Wraps the key of the app's own encrypted entries (see [SealedPrefs]). No PIN is involved. */
internal object WrapKey {
    private const val ALIAS = "forta_lock_files"

    fun encryptor(): Cipher = Cipher.getInstance(AES_GCM).apply { init(Cipher.ENCRYPT_MODE, existing() ?: create()) }

    fun decryptor(iv: ByteArray): Cipher = Cipher.getInstance(AES_GCM).apply {
        init(Cipher.DECRYPT_MODE, existing() ?: throw VaultKey.Lost(), GCMParameterSpec(GCM_TAG_BITS, iv))
    }

    private fun existing(): SecretKey? = keystore().getKey(ALIAS, null) as? SecretKey

    private fun create(): SecretKey =
        KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER).run {
            init(
                KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .build(),
            )
            generateKey()
        }
}

internal const val AES_GCM = "AES/GCM/NoPadding"
internal const val GCM_TAG_BITS = 128
