package cloud.wiseliang.palmwork;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import java.util.Arrays;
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

    static synchronized Uri[] availableGrants(Context context, String id, String owner, Uri[] documents) {
        SharedPreferences preferences=store(context);
        if (!id.equals(preferences.getString("id","")) || !owner.equals(preferences.getString("owner",""))) return documents;
        return grants(preferences,documents);
    }

    private static Uri[] grants(SharedPreferences preferences, Uri[] documents) {
        Uri[] current=decode(preferences.getString("grants",""));
        if (current!=null) return current;
        Uri[] trees=decode(preferences.getString("trees",""));
        if (trees!=null) return trees;
        String legacy=preferences.getString("tree","");
        return legacy.isEmpty()?documents:new Uri[]{Uri.parse(legacy)};
    }

    static synchronized void remember(Context context,String id,String owner,Uri[] documents,Uri[] grants) {
        SharedPreferences preferences=store(context);
        Uri[] previous=grants(preferences,decode(preferences.getString("documents","")));
        for (Uri uri:grants) persist(context,uri);
        if (previous!=null) for (Uri uri:previous) {
            if (!Arrays.asList(grants).contains(uri)) release(context,new Uri[]{uri});
        }
        preferences.edit().putString("id",id).putString("owner",owner).putString("documents",encode(documents))
            .remove("tree").remove("trees").putString("grants",encode(grants))
            .putLong("updated",System.currentTimeMillis()).apply();
    }

    static synchronized void forget(Context context,String id) {
        SharedPreferences preferences=store(context);
        if (!id.equals(preferences.getString("id",""))) return;
        Uri[] documents=decode(preferences.getString("documents",""));
        Uri[] grants=grants(preferences,documents);
        if (grants!=null) release(context,grants);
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

    private static String encode(Uri[] documents) {
        JSONArray entries=new JSONArray();
        for (Uri uri:documents) entries.put(uri.toString());
        return entries.toString();
    }

    private static void release(Context context,Uri[] documents) {
        for (Uri uri:documents) {
            try {context.getContentResolver().releasePersistableUriPermission(uri,READ);}
            catch (RuntimeException ignored) {}
        }
    }

    private static void persist(Context context,Uri uri) {
        try {context.getContentResolver().takePersistableUriPermission(uri,READ);}
        catch (RuntimeException ignored) { /* Some providers grant only the current foreground task. */ }
    }
}
