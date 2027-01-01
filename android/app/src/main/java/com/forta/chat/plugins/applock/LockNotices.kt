package com.forta.chat.plugins.applock

import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.service.notification.StatusBarNotification
import androidx.core.app.NotificationCompat
import com.forta.chat.FortaFirebaseMessagingService
import com.forta.chat.R

/** Message notifications that are already there when the app is locked or other accounts are opened. */
object LockNotices {
    private fun manager(context: Context) =
        context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

    private fun messages(context: Context): List<StatusBarNotification> =
        runCatching { manager(context).activeNotifications.orEmpty().toList() }.getOrDefault(emptyList()).filter {
            it.tag == FortaFirebaseMessagingService.NOTIF_TAG && it.notification.category == Notification.CATEGORY_MESSAGE
        }

    fun removeAll(context: Context) = messages(context).forEach { manager(context).cancel(it.tag, it.id) }

    /** What came while the app was open has names and text in it. */
    fun hideContents(context: Context, show: Show) {
        when (show) {
            Show.FULL -> Unit
            Show.NOTHING -> removeAll(context)
            Show.NEUTRAL -> messages(context).forEach {
                val neutral = NotificationCompat.Builder(context, FortaFirebaseMessagingService.CHANNEL_MESSAGES)
                    .setSmallIcon(R.drawable.ic_notification)
                    .setContentTitle(context.getString(R.string.app_name))
                    .setContentText(context.getString(R.string.push_new_message))
                    .setWhen(it.notification.`when`)
                    .setAutoCancel(true)
                    .setContentIntent(it.notification.contentIntent)
                    .setPriority(NotificationCompat.PRIORITY_HIGH)
                    .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                    .setSilent(true)
                    .build()
                manager(context).notify(it.tag, it.id, neutral)
            }
        }
    }
}
