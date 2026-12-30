package com.datasaver;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Notification;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;

import org.json.JSONArray;

import java.net.HttpURLConnection;
import java.net.URL;

/**
 * Background receiver that polls for notifications using AlarmManager.
 * Runs every 30 seconds even when app is closed.
 */
public class NotificationReceiver extends BroadcastReceiver {
    private static final String CHANNEL_ID = "datasaver_push_bg";
    private static final String SERVER_URL = "https://datasaver-server.onrender.com";
    
    @Override
    public void onReceive(Context context, Intent intent) {
        // Create notification channel
        createNotificationChannel(context);
        
        // Check for notifications in background
        checkNotificationsBackground(context);
        
        // Schedule next poll (30 seconds)
        scheduleNextPoll(context);
    }
    
    private void createNotificationChannel(Context context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "DataSaver Notifications",
                NotificationManager.IMPORTANCE_HIGH
            );
            channel.setDescription("Push notifications for data saved, airtime purchased");
            channel.enableVibration(true);
            channel.setVibrationPattern(new long[]{0, 500, 200, 500});
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            if (manager != null) {
                manager.createNotificationChannel(channel);
            }
        }
    }
    
    private void checkNotificationsBackground(final Context context) {
        new Thread(new Runnable() {
            public void run() {
                try {
                    android.content.SharedPreferences prefs = context.getSharedPreferences("datasaver", Context.MODE_PRIVATE);
                    String phone = prefs.getString("phone", "");
                    if (phone.isEmpty()) return;
                    
                    long lastId = prefs.getLong("last_notif_id", 0);
                    
                    URL url = new URL(SERVER_URL + "/api/notifications?phone=" + phone + "&since_id=" + lastId);
                    HttpURLConnection conn = (HttpURLConnection) url.openConnection();
                    conn.setConnectTimeout(10000);
                    conn.setReadTimeout(10000);
                    
                    if (conn.getResponseCode() != 200) return;
                    
                    java.io.BufferedReader reader = new java.io.BufferedReader(
                        new java.io.InputStreamReader(conn.getInputStream()));
                    StringBuilder sb = new StringBuilder();
                    String line;
                    while ((line = reader.readLine()) != null) sb.append(line);
                    reader.close();
                    
                    JSONArray arr = new JSONArray(sb.toString());
                    if (arr.length() > 0) {
                        long newLastId = lastId;
                        String latestTitle = "";
                        String latestBody = "";
                        
                        for (int i = 0; i < arr.length(); i++) {
                            long nid = arr.getJSONObject(i).optLong("id", 0);
                            if (nid > newLastId) newLastId = nid;
                            if (i == arr.length() - 1) {
                                latestTitle = arr.getJSONObject(i).optString("title", "DataSaver");
                                latestBody = arr.getJSONObject(i).optString("body", "");
                            }
                        }
                        
                        prefs.edit()
                            .putLong("last_notif_id", newLastId)
                            .apply();
                        
                        // Show system notification
                        if (!latestBody.isEmpty()) {
                            showNotification(context, latestTitle, latestBody);
                        }
                    }
                } catch (Exception e) {
                    // Silently fail - polling will retry
                }
            }
        }).start();
    }
    
    private void showNotification(Context context, String title, String body) {
        try {
            Intent intent = new Intent(context, MainActivity.class);
            intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
            PendingIntent pendingIntent = PendingIntent.getActivity(
                context, 0, intent, PendingIntent.FLAG_IMMUTABLE
            );
            
            Notification.Builder builder = new Notification.Builder(context);
            builder.setContentTitle(title);
            builder.setContentText(body);
            builder.setSmallIcon(android.R.drawable.ic_dialog_info);
            builder.setContentIntent(pendingIntent);
            builder.setAutoCancel(true);
            
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
                builder.setVibrate(new long[]{0, 500, 200, 500});
                builder.setPriority(Notification.PRIORITY_HIGH);
            }
            
            NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager != null) {
                manager.notify((int) System.currentTimeMillis(), builder.build());
            }
        } catch (Exception e) {}
    }
    
    private void scheduleNextPoll(Context context) {
        try {
            Intent intent = new Intent(context, NotificationReceiver.class);
            PendingIntent pendingIntent = PendingIntent.getBroadcast(
                context, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
            );
            
            android.app.AlarmManager alarmManager = (android.app.AlarmManager) 
                context.getSystemService(Context.ALARM_SERVICE);
            
            if (alarmManager != null) {
                // Schedule next poll in 30 seconds
                long triggerTime = System.currentTimeMillis() + 30000;
                
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    alarmManager.setAndAllowWhileIdle(
                        android.app.AlarmManager.RTC_WAKEUP,
                        triggerTime,
                        pendingIntent
                    );
                } else {
                    alarmManager.set(
                        android.app.AlarmManager.RTC_WAKEUP,
                        triggerTime,
                        pendingIntent
                    );
                }
            }
        } catch (Exception e) {}
    }
    
    // Static method to start background polling
    public static void startBackgroundPolling(Context context) {
        try {
            Intent intent = new Intent(context, NotificationReceiver.class);
            PendingIntent pendingIntent = PendingIntent.getBroadcast(
                context, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
            );
            
            android.app.AlarmManager alarmManager = (android.app.AlarmManager) 
                context.getSystemService(Context.ALARM_SERVICE);
            
            if (alarmManager != null) {
                // Start immediately, then repeat every 30 seconds
                long triggerTime = System.currentTimeMillis() + 1000;
                
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    alarmManager.setAndAllowWhileIdle(
                        android.app.AlarmManager.RTC_WAKEUP,
                        triggerTime,
                        pendingIntent
                    );
                } else {
                    alarmManager.set(
                        android.app.AlarmManager.RTC_WAKEUP,
                        triggerTime,
                        pendingIntent
                    );
                }
            }
        } catch (Exception e) {}
    }
}
