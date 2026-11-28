package cloud.wiseliang.palmwork;

import android.content.ClipData;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.UUID;

final class IncomingShare {
    final String id;
    final String text;
    final Uri[] documents;

    private IncomingShare(String id,String text,Uri[] documents) {
        this.id=id;
        this.text=text;
        this.documents=documents;
    }

    static boolean accepts(Intent intent) {
        return intent!=null && (Intent.ACTION_SEND.equals(intent.getAction()) || Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction()));
    }

    static IncomingShare read(Intent intent,String appPackage) {
        if (!accepts(intent)) return null;
        LinkedHashSet<Uri> files=new LinkedHashSet<>();
        String text="";
        try {
            CharSequence shared=intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
            if (shared!=null) text=shared.toString().trim();
            ClipData clip=intent.getClipData();
            if (clip!=null) {
                for (int index=0;index<clip.getItemCount() && files.size()<=200;index++) {
                    add(files,clip.getItemAt(index).getUri(),appPackage);
                }
            }
            if (Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction())) {
                ArrayList<?> items=intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
                if (items!=null) for (Object item:items) {
                    if (files.size()>200) break;
                    add(files,item,appPackage);
                }
            } else add(files,intent.getParcelableExtra(Intent.EXTRA_STREAM),appPackage);
        } catch (RuntimeException ignored) { return null; }
        if (files.size()>200 || files.isEmpty() && text.isEmpty()) return null;
        return new IncomingShare(UUID.randomUUID().toString(),text.substring(0,Math.min(text.length(),4000)),files.toArray(new Uri[0]));
    }

    private static void add(LinkedHashSet<Uri> files,Object value,String appPackage) {
        if (!(value instanceof Uri)) return;
        Uri uri=(Uri)value;
        String authority=uri.getAuthority();
        if ("content".equals(uri.getScheme()) && authority!=null && !authority.startsWith(appPackage)) files.add(uri);
    }

    Bundle save() {
        Bundle state=new Bundle();
        state.putString("id",id);
        state.putString("text",text);
        state.putParcelableArray("documents",documents);
        return state;
    }

    static IncomingShare restore(Bundle state,String appPackage) {
        if (state==null) return null;
        String id=state.getString("id","");
        String text=state.getString("text","");
        if (id.isEmpty()) return null;
        LinkedHashSet<Uri> files=new LinkedHashSet<>();
        android.os.Parcelable[] entries=state.getParcelableArray("documents");
        if (entries!=null) for (Object entry:entries) add(files,entry,appPackage);
        return new IncomingShare(id,text,files.toArray(new Uri[0]));
    }
}
