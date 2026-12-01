package cloud.wiseliang.palmwork;

import android.content.ContentResolver;
import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;
import java.io.IOException;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONObject;

final class FolderUploadSelection {
    private static final String[] COLUMNS = {
        DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME,
        DocumentsContract.Document.COLUMN_MIME_TYPE, DocumentsContract.Document.COLUMN_SIZE,
        DocumentsContract.Document.COLUMN_LAST_MODIFIED
    };
    private static final class Directory {
        final String id, path;
        Directory(String id, String path) { this.id=id; this.path=path; }
    }
    private static final class File {
        final Uri uri;
        final String path;
        final JSONObject info;
        File(Uri uri, String path, JSONObject info) { this.uri=uri; this.path=path; this.info=info; }
    }
    final Uri[] documents;
    final JSONObject preview;
    final int manifestLength;

    private FolderUploadSelection(Uri[] documents, JSONObject preview, int manifestLength) {
        this.documents=documents;
        this.preview=preview;
        this.manifestLength=manifestLength;
    }

    private static boolean validSegment(String name) {
        if (name==null || name.isEmpty() || ".".equals(name) || "..".equals(name)) return false;
        for (int index=0; index<name.length(); index++) {
            char c=name.charAt(index);
            if (c=='/' || c=='\\' || Character.isISOControl(c)) return false;
        }
        return true;
    }

    static FolderUploadSelection scan(ContentResolver resolver, Uri tree, Set<String> extensions,
        int maxFiles, long maxBytes) throws Exception {
        String rootId=DocumentsContract.getTreeDocumentId(tree);
        String name;
        Uri root=DocumentsContract.buildDocumentUriUsingTree(tree,rootId);
        try (Cursor cursor=resolver.query(root,new String[]{COLUMNS[1]},null,null,null)) {
            if (cursor==null || !cursor.moveToFirst()) throw new IOException("无法读取所选文件夹");
            name=cursor.getString(0);
        }
        if (!validSegment(name) || name.length()>400) throw new IOException("文件夹名称无法读取");
        ArrayDeque<Directory> remaining=new ArrayDeque<>();
        remaining.add(new Directory(rootId,name));
        Set<String> visited=new HashSet<>();
        visited.add(rootId);
        ArrayList<File> files=new ArrayList<>();
        JSONArray skipped=new JSONArray();
        int skippedCount=0, scanned=0, manifestLength=0;
        while (!remaining.isEmpty()) {
            Directory directory=remaining.removeFirst();
            Uri children=DocumentsContract.buildChildDocumentsUriUsingTree(tree,directory.id);
            try (Cursor cursor=resolver.query(children,COLUMNS,null,null,null)) {
                if (cursor==null) throw new IOException("部分目录无法读取，请重新选择或分开上传");
                while (cursor.moveToNext()) {
                    if (++scanned>10000) throw new IOException("目录内容太多，请分几个子文件夹上传");
                    String id=cursor.getString(0), filename=cursor.getString(1), mime=cursor.getString(2);
                    String label=directory.path+"/"+(filename==null?"未命名":filename);
                    if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)) {
                        if (id==null || !validSegment(filename) || label.length()>400) {
                            throw new IOException("部分子目录无法识别，请分开上传");
                        }
                        if (visited.add(id)) remaining.add(new Directory(id,label));
                        if (visited.size()>500) throw new IOException("子文件夹太多，请分开上传");
                        continue;
                    }
                    long size=cursor.isNull(3)?-1:cursor.getLong(3);
                    String reason=null;
                    if (id==null || !validSegment(filename)) reason="文件名或原件无法读取";
                    else {
                        int dot=filename.lastIndexOf('.');
                        if (dot<0 || !extensions.contains(filename.substring(dot).toLowerCase(Locale.ROOT))) reason="格式不支持";
                        else if (size<=0) reason="文件为空或大小不可读";
                        else if (size>maxBytes) reason="超过单份上传上限";
                    }
                    if (reason!=null) {
                        skippedCount++;
                        if (skipped.length()<12) skipped.put(label.substring(0,Math.min(label.length(),520))+" · "+reason);
                        continue;
                    }
                    if (files.size()>=maxFiles) throw new IOException("文件夹超过这条资料还能添加的 "+maxFiles+" 份附件，请选择较小的子文件夹");
                    JSONObject info=new JSONObject().put("name",filename).put("folder",directory.path).put("size",size)
                        .put("lastModified",cursor.getLong(4));
                    Uri uri=DocumentsContract.buildDocumentUriUsingTree(tree,id);
                    manifestLength += info.toString().length()+uri.toString().length()+140;
                    if (manifestLength>120000) throw new IOException("目录路径太长，请选择较小的子文件夹");
                    files.add(new File(uri,label,info));
                }
            }
        }
        Collections.sort(files,(first,second)->{
            int order=first.path.compareTo(second.path);
            return order!=0 ? order : first.uri.toString().compareTo(second.uri.toString());
        });
        JSONArray entries=new JSONArray();
        Uri[] documents=new Uri[files.size()];
        for (int index=0; index<files.size(); index++) {
            File file=files.get(index);
            documents[index]=file.uri;
            entries.put(file.info);
        }
        return new FolderUploadSelection(documents,new JSONObject().put("name",name).put("files",entries)
            .put("skipped",skipped).put("skippedCount",skippedCount),manifestLength);
    }
}
