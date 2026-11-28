package cloud.wiseliang.palmwork;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.webkit.CookieManager;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

public final class PartnerNoticeService extends JobService {
    private static final String HOME = "https://wiseliang.cloud/palm-work/";
    private static final String CHANNEL = "partner_updates";
    private static final int JOB = 522, NOTIFICATION = 523;
    static volatile boolean foreground;
    private volatile JobParameters active;

    private static SharedPreferences preferences(Context context) {
        return context.getSharedPreferences("partner_notice", Context.MODE_PRIVATE);
    }

    static boolean enabled(Context context, String owner) {
        return !owner.isEmpty() && preferences(context).getBoolean("opt_in_" + owner, false);
    }

    static boolean permitted(Context context) {
        if (Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission("android.permission.POST_NOTIFICATIONS") != android.content.pm.PackageManager.PERMISSION_GRANTED) return false;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null || Build.VERSION.SDK_INT >= 24 && !manager.areNotificationsEnabled()) return false;
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel channel = manager.getNotificationChannel(CHANNEL);
            if (channel != null && channel.getImportance() == NotificationManager.IMPORTANCE_NONE) return false;
        }
        return true;
    }

    static void configure(Context context, String owner, boolean enabled) {
        preferences(context).edit().putBoolean("opt_in_" + owner, enabled).apply();
        sync(context, owner);
    }

    static boolean sync(Context context, String owner) {
        if (!enabled(context, owner) || !permitted(context)) {
            stop(context);
            return false;
        }
        SharedPreferences prefs = preferences(context);
        if (!owner.equals(prefs.getString("owner", ""))) stop(context);
        prefs.edit().putString("owner", owner).apply();
        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        if (scheduler == null) return false;
        for (JobInfo job : scheduler.getAllPendingJobs()) if (job.getId() == JOB) return true;
        JobInfo job = new JobInfo.Builder(JOB, new ComponentName(context, PartnerNoticeService.class))
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY).setPersisted(true).setPeriodic(15 * 60 * 1000L).build();
        try { return scheduler.schedule(job) == JobScheduler.RESULT_SUCCESS; }
        catch (RuntimeException error) { return false; }
    }

    static void stop(Context context) {
        preferences(context).edit().remove("owner").apply();
        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        if (scheduler != null) scheduler.cancel(JOB);
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager != null) manager.cancel(NOTIFICATION);
    }

    @Override public boolean onStartJob(JobParameters parameters) {
        if (foreground || !permitted(this)) return false;
        active = parameters;
        new Thread(() -> {
            try { check(parameters); }
            catch (Exception ignored) { /* The system will run the next scheduled check. */ }
            finally {
                if (active == parameters) {
                    active = null;
                    jobFinished(parameters, false);
                }
            }
        }, "palm-partner-notice").start();
        return true;
    }

    @Override public boolean onStopJob(JobParameters parameters) {
        if (active == parameters) active = null;
        return false;
    }

    private void check(JobParameters parameters) throws Exception {
        SharedPreferences prefs = preferences(this);
        String owner = prefs.getString("owner", "");
        String cookie = workbookCookie();
        if (owner.isEmpty() || cookie.isEmpty()) return;
        HttpURLConnection connection = (HttpURLConnection)new URL(HOME + "api/work-partners/notice").openConnection();
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(8000);
            connection.setReadTimeout(8000);
            connection.setRequestProperty("Cookie",cookie);
            if (connection.getResponseCode() != 200 || !owner.equals(connection.getHeaderField("X-Palm-User"))) return;
            JSONObject data;
            try (InputStream stream = connection.getInputStream(); ByteArrayOutputStream bytes = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[1024];
                for (int read; (read = stream.read(buffer)) != -1;) {
                    bytes.write(buffer, 0, read);
                    if (bytes.size() > 4096) return;
                }
                data = new JSONObject(new String(bytes.toByteArray(), StandardCharsets.UTF_8));
            }
            if (active != parameters || foreground || !owner.equals(prefs.getString("owner","")) ||
                !cookie.equals(workbookCookie()) || !permitted(this)) return;
            JSONObject event = data.optJSONObject("event");
            long eventId = event == null ? 0 : event.optLong("id");
            String partner = event == null ? "" : event.optString("partner");
            int pending = data.optInt("pending");
            boolean newEvent = eventId > prefs.getLong("event_" + owner, 0);
            boolean newRequest = pending > prefs.getInt("pending_" + owner, 0);
            prefs.edit().putInt("pending_" + owner,pending).apply();
            if (newEvent && !partner.matches("[a-f0-9-]{36}")) return;
            if (newEvent || newRequest) {
                String destination = newEvent ? partner + ":" + eventId : "requests";
                notifyUpdate(destination, !newEvent);
                if (newEvent) prefs.edit().putLong("event_" + owner, eventId).apply();
            } else if (event == null && pending == 0) {
                getSystemService(NotificationManager.class).cancel(NOTIFICATION);
            }
        } finally { connection.disconnect(); }
    }

    private static String workbookCookie() {
        String raw = CookieManager.getInstance().getCookie(HOME);
        if (raw == null) return "";
        for (String piece : raw.split(";")) {
            String value = piece.trim();
            if (value.matches("palm_work_session=[A-Za-z0-9_-]{43}")) return value;
        }
        return "";
    }

    private void notifyUpdate(String destination, boolean request) {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return;
        Notification.Builder notice;
        if (Build.VERSION.SDK_INT >= 26) {
            manager.createNotificationChannel(new NotificationChannel(CHANNEL,"亲密号提醒",NotificationManager.IMPORTANCE_DEFAULT));
            notice = new Notification.Builder(this, CHANNEL);
        } else {
            notice = new Notification.Builder(this).setDefaults(Notification.DEFAULT_ALL);
        }
        Intent launch = new Intent(this, MainActivity.class).putExtra("partner_notice",destination)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent open = PendingIntent.getActivity(this,NOTIFICATION,launch,PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        notice.setSmallIcon(android.R.drawable.ic_dialog_info).setContentTitle(request?"亲密号有申请待确认":"亲密号有新动态")
            .setContentText("打开掌心工作簿查看").setVisibility(Notification.VISIBILITY_PRIVATE).setAutoCancel(true)
            .setOnlyAlertOnce(false).setContentIntent(open);
        manager.notify(NOTIFICATION, notice.build());
    }
}
