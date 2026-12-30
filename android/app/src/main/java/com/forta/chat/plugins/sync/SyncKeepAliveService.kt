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
import android.util.Log
import androidx.core.app.NotificationCompat
import com.forta.chat.R

/**
 * Foreground service that does no work itself: the first /sync of a large
 * account runs for minutes in the WebView, and Android cuts the network of an
 * app soon after it leaves the screen. Same pattern as
 * `AiInferenceForegroundService`, plus CPU and Wi-Fi locks, because the wait is
 * for the network. Ends by itself after [MAX_DURATION_MS] whatever JS does.
 */
class SyncKeepAliveService : Service() {

    companion object {
        private const val TAG = "SyncKeepAliveService"
        private const val CHANNEL_ID = "first_sync"
        private const val NOTIFICATION_ID = 20003
        const val MAX_DURATION_MS = 20 * 60 * 1000L

        fun start(context: Context) {
            try {
                androidx.core.content.ContextCompat.startForegroundService(
                    context, Intent(context, SyncKeepAliveService::class.java))
            } catch (e: Throwable) {
                // Not allowed from the background on Android 12+: the sync
                // still runs, only without the protection.
                Log.e(TAG, "startForegroundService rejected", e)
            }
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, SyncKeepAliveService::class.java))
        }
    }

    private val handler = Handler(Looper.getMainLooper())
    private val expire = Runnable { stopSelf() }
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startForegroundWithNotification()
        acquireLocks()
        handler.removeCallbacks(expire)
        handler.postDelayed(expire, MAX_DURATION_MS)
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        handler.removeCallbacks(expire)
        wakeLock?.takeIf { it.isHeld }?.release()
        wifiLock?.takeIf { it.isHeld }?.release()
        super.onDestroy()
    }

    private fun acquireLocks() {
        if (wakeLock != null) return
        try {
            wakeLock = (getSystemService(Context.POWER_SERVICE) as PowerManager)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "forta:first-sync")
                .apply { acquire(MAX_DURATION_MS) }
            @Suppress("DEPRECATION")
            wifiLock = (applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager)
                ?.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "forta:first-sync")
                ?.apply { setReferenceCounted(false); acquire() }
        } catch (e: Throwable) {
            Log.w(TAG, "locks not acquired", e)
        }
    }

    private fun startForegroundWithNotification() {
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
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
        } catch (e: Throwable) {
            Log.e(TAG, "startForeground rejected", e)
            stopSelf()
        }
    }

    /** Android 15+: the daily dataSync allowance is used up. */
    override fun onTimeout(startId: Int, fgsType: Int) {
        stopSelf()
    }
}
