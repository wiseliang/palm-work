package cloud.wiseliang.palmwork;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.Uri;
import android.os.Build;
import android.os.IBinder;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.webkit.CookieManager;

import org.json.JSONArray;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.FileNotFoundException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Locale;

public final class AttachmentUploadService extends Service {
    static final String HOME = "https://wiseliang.cloud/palm-work/";
    private static final String CHANNEL = "palm-attachment-transfer";
    private static final int NOTIFICATION = 421;
    private static final int BUFFER = 512 * 1024;
    private static final String UUID = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
    private static volatile String latest = "{}";
    private static volatile boolean busy;
    private static volatile long startupUntil;
    private volatile boolean destroyed;

    static String snapshot() { return latest; }
    static boolean isBusy() { return busy || android.os.SystemClock.elapsedRealtime()<startupUntil; }
    static void starting(String id) {
        startupUntil=android.os.SystemClock.elapsedRealtime()+12_000;
        try {latest=new JSONObject().put("id",id).put("state","running").put("message","正在启动后台上传").put("percent",-1).toString();}
        catch (Exception ignored) {}
    }
    static void abandonStartup() {startupUntil=0;latest="{}";}

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public void onCreate() {
        super.onCreate();
        if (Build.VERSION.SDK_INT >= 26) {
            manager().createNotificationChannel(new NotificationChannel(CHANNEL, "附件后台上传", NotificationManager.IMPORTANCE_LOW));
        }
    }

    private NotificationManager manager() {
        return (NotificationManager)getSystemService(NOTIFICATION_SERVICE);
    }

    private Notification notice(String text,int percent,boolean running) {
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this,CHANNEL) : new Notification.Builder(this);
        Intent open = new Intent(this,MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP|Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent content=PendingIntent.getActivity(this,0,open,PendingIntent.FLAG_UPDATE_CURRENT|PendingIntent.FLAG_IMMUTABLE);
        builder.setSmallIcon(android.R.drawable.stat_sys_upload).setContentTitle("掌心工作簿")
            .setContentText(text).setOngoing(running).setOnlyAlertOnce(true)
            .setVisibility(Notification.VISIBILITY_PRIVATE).setContentIntent(content);
        if (running) builder.setProgress(100,Math.max(0,percent),percent<0);
        return builder.build();
    }

    private void report(String id,String state,String message,int current,int total,int percent) {
        try {
            latest=new JSONObject().put("id",id).put("state",state).put("message",message)
                .put("current",current).put("total",total).put("percent",percent).toString();
        } catch (Exception ignored) { /* All values are application-generated. */ }
        if (!destroyed) {
            String progress=state.equals("running")&&total>0 ? "正在传输附件 · "+current+"/"+total : message;
            try {manager().notify(NOTIFICATION,notice(progress,percent,state.equals("running")));}
            catch (SecurityException ignored) { /* Transfer may run without notification permission. */ }
        }
    }

    @Override public int onStartCommand(Intent intent,int flags,int startId) {
        if (busy) return START_NOT_STICKY;
        startupUntil=0;
        final String spec=intent==null?null:intent.getStringExtra("upload");
        final String[] source=intent==null?null:intent.getStringArrayExtra("documents");
        if (spec==null||source==null) {stopSelf(startId);return START_NOT_STICKY;}
        busy=true;
        Notification initial=notice("准备后台上传", -1,true);
        try {
            if (Build.VERSION.SDK_INT >= 29) startForeground(NOTIFICATION, initial, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            else startForeground(NOTIFICATION,initial);
        } catch (RuntimeException error) {
            android.util.Log.w("PalmWorkUpload","Foreground notification rejected: "+error.getClass().getSimpleName());
            stopSelf(startId);
            busy=false;
            try {report(new JSONObject(spec).optString("queueId"),"failed","Android 暂时无法启动后台上传",0,0,-1);} catch (Exception ignored) {}
            return START_NOT_STICKY;
        }
        new Thread(()->execute(spec,source,startId),"palm-attachment-upload").start();
        return START_NOT_STICKY;
    }

    private void execute(String spec,String[] sources,int startId) {
        String queue="";
        String end="failed";
        String message="上传已暂停，请打开工作簿继续。";
        boolean reselect=false;
        PowerManager.WakeLock wakeLock=null;
        try {
            JSONObject draft=new JSONObject(spec);
            queue=draft.getString("queueId");
            if (!queue.matches(UUID)) throw new IOException();
            JSONArray files=draft.getJSONArray("files");
            if (files.length()!=sources.length || files.length()<1 || files.length()>200) throw new IOException();
            PowerManager power=(PowerManager)getSystemService(POWER_SERVICE);
            wakeLock=power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK,"palmwork:attachment-upload");
            wakeLock.acquire(2L*60*60*1000);
            String cookie=workbookCookie();
            String user=draft.getString("owner");
            JSONObject identity=request("session","GET",null,null,0,cookie,null);
            if (!identity.optBoolean("authenticated") || !user.equals(identity.getJSONObject("user").getString("id"))) {
                throw new UploadProblem("工作簿登录已变化，请返回应用继续上传。");
            }
            String queuePath="materials/transfer-queue/"+queue;
            if (notFound(queuePath,cookie,user)==null) {
                JSONArray ids=new JSONArray();
                int first=draft.optInt("next",0);
                if (first<0||first>=files.length()) throw new IOException();
                byte[] buffer=new byte[BUFFER];
                for (int index=first;index<files.length();index++) {
                    JSONObject file=files.getJSONObject(index);
                    String id=file.getString("id");
                    if (!id.matches(UUID)) throw new IOException();
                    ids.put(id);
                    for (int retry=0;;retry++) {
                        try {
                            uploadFile(queue,index+1,files.length(),Uri.parse(sources[index]),file,buffer,cookie,user);
                            break;
                        } catch (IOException error) {
                            int status=error instanceof UploadProblem?((UploadProblem)error).status:0;
                            boolean temporary=!(error instanceof UploadProblem)||status==408||status==429||status>=500;
                            if (error instanceof FileNotFoundException||!temporary||retry>=5||destroyed) throw error;
                            report(queue,"running","网络暂时中断，正在重连 · 第 "+(retry+1)+" 次",index+1,files.length(),-1);
                            Thread.sleep(Math.min(10_000L,2_000L*(retry+1)));
                        }
                    }
                }
                JSONObject job=new JSONObject().put("ids",ids).put("first",first)
                    .put("record_id",draft.opt("recordId")==null?JSONObject.NULL:draft.opt("recordId"))
                    .put("metadata",draft.getJSONObject("metadata"));
                if (draft.has("version")) job.put("version",draft.get("version"));
                request(queuePath,"POST",job,null,0,cookie,user);
            }
            end="queued";
            message="文件已传到工作簿，服务器继续保存到飞书。";
        } catch (UploadProblem problem) {
            message=problem.getMessage();
        } catch (SecurityException|FileNotFoundException error) {
            reselect=true;
            message="无法在后台读取所选文件，请重新选择后续传。";
        } catch (Exception ignored) {
            if (!destroyed) message="文件传输已暂停，打开工作簿可从断点继续。";
        } finally {
            if (wakeLock!=null&&wakeLock.isHeld()) wakeLock.release();
            if ("queued".equals(end)||reselect) UploadSelection.forget(this,queue);
            String completedQueue=queue;
            String completedState=end;
            String completedMessage=message;
            new Handler(Looper.getMainLooper()).post(()->{
                if (!destroyed) {
                    stopForeground(true);
                    stopSelf(startId);
                    report(completedQueue,completedState,completedMessage,0,0,-1);
                }
                busy=false;
            });
        }
    }

    private void uploadFile(String queue,int index,int total,Uri uri,JSONObject file,byte[] buffer,String cookie,String user) throws Exception {
        if (!"content".equals(uri.getScheme())) throw new IOException();
        String route="materials/transfers/"+file.getString("id");
        JSONObject response=notFound(route,cookie,user);
        JSONObject transfer=response==null?null:response.getJSONObject("transfer");
        int size=file.getInt("size");
        if (size<=0||size>25*1024*1024) throw new UploadProblem("附件大小超出当前上限。");
        if (transfer!=null&&transfer.optBoolean("received")) return;
        report(queue,"running","正在校验第 "+index+"/"+total+" 份 · "+file.getString("name"),index,total,-1);
        String signature=signature(uri,size,buffer);
        // Creating an existing transfer also verifies the selected file against its registered checksum.
        JSONObject metadata=new JSONObject().put("name",file.getString("name")).put("size",size).put("signature",signature);
        if (file.has("folder")) metadata.put("folder",file.getString("folder"));
        transfer=request(route,"POST",metadata,null,0,cookie,user).getJSONObject("transfer");
        if (transfer.optBoolean("reused")) {
            report(queue,"running","复用飞书原件，无需重复传输 · "+file.getString("name"),index,total,100);
            return;
        }
        int offset=transfer.getInt("offset");
        int chunk=Math.min(buffer.length,transfer.getInt("chunkBytes"));
        if (chunk<1||offset<0||offset>size) throw new IOException();
        try (InputStream input=stream(uri)) {
            skip(input,offset,buffer);
            while (offset<size) {
                if (destroyed) throw new IOException();
                int bytes=Math.min(chunk,size-offset);
                readExactly(input,buffer,bytes);
                JSONObject updated;
                try {
                    updated=request(route,"POST",null,buffer,bytes,cookie,user,offset).getJSONObject("transfer");
                } catch (UploadProblem error) {
                    if (error.status!=409) throw error;
                    updated=request(route,"GET",null,null,0,cookie,user).getJSONObject("transfer");
                    if (updated.getInt("offset")!=offset+bytes) throw new IOException();
                }
                int next=updated.getInt("offset");
                if (next!=offset+bytes) throw new IOException();
                offset=next;
                int percent=(int)((long)offset*100/size);
                report(queue,"running","传到工作簿 · "+index+"/"+total+" 份 · "+file.getString("name")+" · "+percent+"%",index,total,percent);
            }
        }
    }

    private InputStream stream(Uri uri) throws IOException {
        InputStream input=getContentResolver().openInputStream(uri);
        if (input==null) throw new IOException();
        return input;
    }

    private String signature(Uri uri,int expected,byte[] buffer) throws Exception {
        MessageDigest digest=MessageDigest.getInstance("SHA-256");
        int total=0;
        try (InputStream input=stream(uri)) {
            for (int count;(count=input.read(buffer))!=-1;) {
                total+=count;
                if (total>expected || destroyed) throw new IOException();
                digest.update(buffer,0,count);
            }
        }
        if (total!=expected) throw new UploadProblem("文件已变化，请重新选择原件。");
        StringBuilder hex=new StringBuilder(64);
        for (byte value:digest.digest()) hex.append(String.format(Locale.ROOT,"%02x",value&255));
        return hex.toString();
    }

    private static void readExactly(InputStream input,byte[] buffer,int size) throws IOException {
        int used=0;
        while (used<size) {
            int count=input.read(buffer,used,size-used);
            if (count<0) throw new IOException();
            used+=count;
        }
    }

    private static void skip(InputStream input,int total,byte[] buffer) throws IOException {
        while (total>0) {
            int count=Math.min(total,buffer.length);
            readExactly(input,buffer,count);
            total-=count;
        }
    }

    private JSONObject notFound(String route,String cookie,String user) throws Exception {
        try {return request(route,"GET",null,null,0,cookie,user);}
        catch (UploadProblem issue) {if (issue.status==404) return null; throw issue;}
    }

    private JSONObject request(String route,String method,JSONObject body,byte[] binary,int size,String cookie,String user) throws Exception {
        return request(route,method,body,binary,size,cookie,user,-1);
    }

    private static String workbookCookie() {
        String raw=CookieManager.getInstance().getCookie(HOME);
        if (raw==null) return null;
        for (String cookie:raw.split(";")) {
            String value=cookie.trim();
            if (value.startsWith("palm_work_session=")) return value;
        }
        return null;
    }

    private JSONObject request(String route,String method,JSONObject body,byte[] binary,int size,String cookie,String user,int offset) throws Exception {
        if (destroyed || cookie==null || !cookie.equals(workbookCookie())) {
            throw new UploadProblem("工作簿登录已变化，请返回应用继续上传。");
        }
        HttpURLConnection connection=(HttpURLConnection)new URL(HOME+"api/"+route).openConnection();
        try {
            connection.setRequestMethod(method);
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(15_000);
            connection.setReadTimeout(90_000);
            connection.setRequestProperty("Cookie",cookie);
            connection.setRequestProperty("User-Agent","PalmWork-Android transfer");
            if (body!=null||binary!=null) {
                byte[] data=body==null?binary:body.toString().getBytes(StandardCharsets.UTF_8);
                int length=body==null?size:data.length;
                connection.setRequestProperty("Content-Type",body==null?"application/offset+octet-stream":"application/json");
                if (offset>=0) connection.setRequestProperty("Upload-Offset",String.valueOf(offset));
                connection.setFixedLengthStreamingMode(length);
                connection.setDoOutput(true);
                try (OutputStream output=connection.getOutputStream()) {output.write(data,0,length);}
            }
            int status=connection.getResponseCode();
            if (status>=200&&status<300&&user!=null&&!user.equals(connection.getHeaderField("X-Palm-User"))) {
                throw new UploadProblem("工作簿账号变化，请重新登录。");
            }
            InputStream input=status<400?connection.getInputStream():connection.getErrorStream();
            ByteArrayOutputStream bytes=new ByteArrayOutputStream();
            if (input!=null) {
                try (InputStream source=input) {
                    byte[] block=new byte[4096];
                    for (int count;(count=source.read(block))!=-1;) {
                        if (bytes.size()+count>65_536) throw new IOException();
                        bytes.write(block,0,count);
                    }
                }
            }
            JSONObject response;
            try {response=new JSONObject(new String(bytes.toByteArray(),StandardCharsets.UTF_8));}
            catch (Exception error) {response=new JSONObject();}
            if (status<200||status>=300) throw new UploadProblem(status,response.optString("error","上传暂时中断，请返回工作簿继续。"));
            return response;
        } finally {connection.disconnect();}
    }

    @Override public void onDestroy() { destroyed=true; super.onDestroy(); }

    private static final class UploadProblem extends IOException {
        final int status;
        UploadProblem(String message) { this(0,message); }
        UploadProblem(int status,String message) {super(message);this.status=status;}
    }
}
