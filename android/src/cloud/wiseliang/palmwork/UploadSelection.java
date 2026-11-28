package cloud.wiseliang.palmwork;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import org.json.JSONArray;

final class UploadSelection {
    private static final String STORE = "palm_upload_selection";
    private static final int READ = Intent.FLAG_GRANT_READ_URI_PERMISSION;
    private static final long TTL = 24L*60*60*1000;

    private UploadSelection() {}

    private static SharedPreferences store(Context context) {
        return context.getSharedPreferences(STORE,Context.MODE_PRIVATE);
    }

    static synchronized Uri[] available(Context context,String id,String owner) {
        SharedPreferences preferences=store(context);
        if (!id.equals(preferences.getString("id","")) || !owner.equals(preferences.getString("owner",""))) return null;
        if (System.currentTimeMillis()-preferences.getLong("updated",0)>TTL) {
            forget(context,id);
            return null;
        }
        return decode(preferences.getString("documents",""));
    }

    static synchronized void remember(Context context,String id,String owner,Uri[] documents) {
        SharedPreferences preferences=store(context);
        Uri[] previous=decode(preferences.getString("documents",""));
        if (previous!=null) release(context,previous);
        JSONArray entries=new JSONArray();
        for (Uri uri:documents) {
            entries.put(uri.toString());
            try {context.getContentResolver().takePersistableUriPermission(uri,READ);}
            catch (RuntimeException ignored) { /* Some providers grant only the current foreground task. */ }
        }
        preferences.edit().putString("id",id).putString("owner",owner).putString("documents",entries.toString())
            .putLong("updated",System.currentTimeMillis()).apply();
    }

    static synchronized void forget(Context context,String id) {
        SharedPreferences preferences=store(context);
        if (!id.equals(preferences.getString("id",""))) return;
        Uri[] documents=decode(preferences.getString("documents",""));
        if (documents!=null) release(context,documents);
        preferences.edit().clear().apply();
    }

    static synchronized void cleanup(Context context) {
        SharedPreferences preferences=store(context);
        if (System.currentTimeMillis()-preferences.getLong("updated",0)>TTL) forget(context,preferences.getString("id",""));
    }

    private static Uri[] decode(String text) {
        try {
            JSONArray entries=new JSONArray(text);
            if (entries.length()<1||entries.length()>200) return null;
            Uri[] documents=new Uri[entries.length()];
            for (int index=0;index<documents.length;index++) {
                Uri uri=Uri.parse(entries.getString(index));
                if (!"content".equals(uri.getScheme())) return null;
                documents[index]=uri;
            }
            return documents;
        } catch (Exception ignored) {return null;}
    }

    private static void release(Context context,Uri[] documents) {
        for (Uri uri:documents) {
            try {context.getContentResolver().releasePersistableUriPermission(uri,READ);}
            catch (RuntimeException ignored) {}
        }
    }
}
