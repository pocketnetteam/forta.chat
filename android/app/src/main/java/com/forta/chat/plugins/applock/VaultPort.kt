package com.forta.chat.plugins.applock

import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.util.concurrent.Executors

/**
 * The files of the vault for the page (`src/shared/lib/vault/vault-files.ts`). Not
 * methods of the plugin: a debug build of Capacitor writes into the log what a
 * plugin is given, and here that is plain keys, or a vault whose PIN could be guessed.
 */
internal class VaultPort(private val files: VaultFiles) : WebViewCompat.WebMessageListener {
    private val thread = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())

    override fun onPostMessage(
        view: WebView, message: WebMessageCompat, sourceOrigin: Uri, isMainFrame: Boolean, replyProxy: JavaScriptReplyProxy,
    ) {
        val text = message.data
        if (!isMainFrame || text == null) return
        thread.execute {
            val answer = answer(files, text)
            main.post { replyProxy.postMessage(answer) }
        }
    }

    /** What the page has asked for before is still done. */
    fun close() = thread.shutdown()

    companion object {
        private const val NAME = "fortaVault"

        /** Before the page is loaded. Null: this WebView is too old, and the page does with its database. */
        fun open(webView: WebView, origin: String, files: VaultFiles): VaultPort? {
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return null
            return VaultPort(files).also { WebViewCompat.addWebMessageListener(webView, NAME, setOf(origin), it) }
        }

        /** `<number> <read|write|delete> <name>`, in the next line the text. Back comes
         *  `<number> <ok|none|failed>`, in the next line the text. */
        fun answer(files: VaultFiles, message: String): String {
            val asked = message.substringBefore('\n').split(' ')
            val number = asked.first()
            return try {
                val (_, what, name) = asked
                val text = when (what) {
                    "read" -> files.read(name) ?: return "$number none\n"
                    "write" -> "".also { files.write(name, message.substringAfter('\n')) }
                    "delete" -> "".also { files.delete(name) }
                    else -> throw IllegalArgumentException()
                }
                "$number ok\n$text"
            } catch (e: Exception) {
                "$number failed\n${e.javaClass.simpleName}"
            }
        }
    }
}
