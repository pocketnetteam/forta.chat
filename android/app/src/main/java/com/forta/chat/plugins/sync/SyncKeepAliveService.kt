package com.forta.chat.plugins.sync

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.forta.chat.R

/**
 * Foreground service that does no work itself: the first /sync of a large
 * account runs for minutes in the WebView, and Android cuts the network of an
 * app soon after it leaves the screen. Same pattern as
 * `AiInferenceForegroundService`, plus CPU and Wi-Fi locks, because the wait is
 * for the network. It ends when JS says so, with the page it was started for,
 * when Forta is swiped away, and [MAX_QUIET_MS] after the last sign of life: a
 * slow line may need longer than any fixed limit.
 */
class SyncKeepAliveService : Service() {

    companion object {
        private const val TAG = "SyncKeepAliveService"
        private const val CHANNEL_ID = "first_sync"
        private const val NOTIFICATION_ID = 20003
        private const val ACTION_START = "com.forta.chat.FIRST_SYNC_START"
        private const val ACTION_STOP = "com.forta.chat.FIRST_SYNC_STOP"
        const val MAX_QUIET_MS = 20 * 60 * 1000L

        private val claim = KeepAliveClaim(MAX_QUIET_MS)

        val running: Boolean get() = claim.active

        /**
         * Starts it, or gives a running one more time (true). Throws when
         * Android refuses the start: from the background on Android 12+.
         */
        fun start(context: Context, page: Any): Boolean = claim.claim(page, SystemClock.elapsedRealtime()) {
            ContextCompat.startForegroundService(context, command(context, ACTION_START))
        }

        /**
         * [page] null: whoever it runs for. A command, not `stopService()`: that
         * crashes the app while a start has not been handled yet, and on a small
         * account the first sync is through sooner than that.
         */
        fun stop(context: Context, page: Any? = null) {
            if (!claim.release(page)) return
            runCatching { context.startService(command(context, ACTION_STOP)) }
                .onFailure { Log.w(TAG, "stop command refused, the service ends by itself", it) }
        }

        private fun command(context: Context, action: String) =
            Intent(context, SyncKeepAliveService::class.java).setAction(action)
    }

    private val handler = Handler(Looper.getMainLooper())
    private val expire = Runnable { endWhenQuiet() }
    private var lastStartId = 0
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        lastStartId = startId
        // Every start has to be answered with startForeground(), also one that
        // is no longer wanted.
        if (intent?.action == ACTION_START && startInForeground() && claim.active) endWhenQuiet() else end()
        return START_NOT_STICKY
    }

    private fun endWhenQuiet() {
        val leftMs = claim.timeLeftMs(SystemClock.elapsedRealtime())
        if (leftMs <= 0) return end()
        // Beyond the next look at the clock: it must not end while the CPU sleeps.
        acquireLocks(leftMs + 60_000)
        handler.removeCallbacks(expire)
        handler.postDelayed(expire, leftMs)
    }

    /** Forta was swiped away: the page that was loading is gone with it. */
    override fun onTaskRemoved(rootIntent: Intent?) {
        end()
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        handler.removeCallbacks(expire)
        releaseLocks()
        super.onDestroy()
    }

    private fun end() {
        handler.removeCallbacks(expire)
        releaseLocks()
        stopForeground(STOP_FOREGROUND_REMOVE)
        // False when another start is on its way: that one goes on.
        if (stopSelfResult(lastStartId)) claim.release()
    }

    private fun acquireLocks(wakeLockMs: Long) {
        try {
            val wake = wakeLock ?: (getSystemService(Context.POWER_SERVICE) as PowerManager)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "forta:first-sync")
                .apply { setReferenceCounted(false) }
                .also { wakeLock = it }
            wake.acquire(wakeLockMs)
            @Suppress("DEPRECATION")
            val wifi = wifiLock ?: (applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager)
                ?.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "forta:first-sync")
                ?.apply { setReferenceCounted(false) }
                ?.also { wifiLock = it }
            wifi?.acquire()
        } catch (e: Throwable) {
            Log.w(TAG, "locks not acquired", e)
        }
    }

    private fun releaseLocks() {
        wakeLock?.takeIf { it.isHeld }?.release()
        wifiLock?.takeIf { it.isHeld }?.release()
    }

    /** False when Android does not allow it (no dataSync time left today). */
    private fun startInForeground(): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).createNotificationChannel(
                NotificationChannel(CHANNEL_ID, getString(R.string.channel_first_sync), NotificationManager.IMPORTANCE_LOW)
                    .apply { setSound(null, null); enableVibration(false) })
        }
        val open = packageManager.getLaunchIntentForPackage(packageName)?.let {
            PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE)
        }
        val notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle(getString(R.string.first_sync_notification_title))
            .setContentIntent(open)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setProgress(0, 0, true)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .build()
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
            true
        } catch (e: Throwable) {
            Log.e(TAG, "startForeground rejected", e)
            false
        }
    }

    /** Android 15+: the daily dataSync allowance is used up. */
    override fun onTimeout(startId: Int, fgsType: Int) {
        end()
    }
}
