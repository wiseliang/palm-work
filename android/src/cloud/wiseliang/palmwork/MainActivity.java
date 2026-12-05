package cloud.wiseliang.palmwork;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.JsResult;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.os.Build;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.PopupMenu;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.Set;
import java.util.Arrays;
import java.util.HashSet;
import java.util.ArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;
import org.json.JSONArray;
import android.provider.DocumentsContract;

/** Private website client with an origin-pinned attachment transfer channel. */
public final class MainActivity extends Activity {
    private static final String WORKBOOK_PATH = "/palm-work/";
    private static final String HOME = "https://wiseliang.cloud" + WORKBOOK_PATH;
    private static final String FEISHU_PACKAGE = "com.ss.android.lark";
    private static final String WORKBOOK_CSP =
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
        "font-src 'self'; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
    private static final int PICK_FILE = 10, SAVE_FILE = 11, PICK_FOLDER = 12;
    private WebView web;
    private ProgressBar progress;
    private LinearLayout errorPanel;
    private ValueCallback<Uri[]> fileCallback;
    private Uri[] chosenDocuments;
    private static final class FolderPick {
        final Uri tree;
        final FolderUploadSelection selection;
        FolderPick(Uri tree, FolderUploadSelection selection) {this.tree=tree; this.selection=selection;}
    }
    private final Map<String,FolderPick> pickedFolders=new HashMap<>();
    private JSONObject folderRequest, folderResult;
    private int folderPage;
    private final ExecutorService folderScanner = Executors.newSingleThreadExecutor();
    private IncomingShare incomingShare;
    private String armedShare, shareOwner;
    private WebMessagePort uploadPort;
    private int uploadPage;
    private boolean uploadPortReady;
    private boolean resumed;
    private String noticePermissionOwner;
    private String pendingDownload, pendingCookie, pendingAgent;
    private boolean saving, useOnlineAssets;
    private final ExecutorService downloads = Executors.newSingleThreadExecutor();

    private int dp(int n) { return (int)(n * getResources().getDisplayMetrics().density + 0.5f); }
    private void message(String text) { Toast.makeText(this, text, Toast.LENGTH_LONG).show(); }
    static boolean isInternal(Uri uri) {
        return "https".equalsIgnoreCase(uri.getScheme())
            && "wiseliang.cloud".equalsIgnoreCase(uri.getHost())
            && (uri.getPort() == -1 || uri.getPort() == 443)
            && uri.getUserInfo() == null
            && uri.getPath() != null && uri.getPath().startsWith(WORKBOOK_PATH);
    }

    private String versionName() {
        try { return getPackageManager().getPackageInfo(getPackageName(), 0).versionName; }
        catch (android.content.pm.PackageManager.NameNotFoundException e) { return ""; }
    }

    // Serve only the packaged interface at its HTTPS origin. API requests and
    // attachments still use the normal authenticated network connection.
    private WebResourceResponse bundledPage(WebResourceRequest request) {
        if (useOnlineAssets) return null;
        Uri uri = request.getUrl();
        if (!"GET".equals(request.getMethod()) || !isInternal(uri)) return null;
        String encodedPath = uri.getEncodedPath();
        if (encodedPath == null || !encodedPath.startsWith(WORKBOOK_PATH)) return null;
        String asset = encodedPath.substring(WORKBOOK_PATH.length());
        String type;
        switch (asset) {
            case "":
                if (!request.isForMainFrame()) return null;
                asset = "index.html";
                type = "text/html";
                break;
            case "index.html":
                if (!request.isForMainFrame()) return null;
                type = "text/html";
                break;
            case "style.css":
            case "accounts.css":
            case "materials.css":
            case "workbook.css":
                type = "text/css";
                break;
            case "app.js":
            case "materials.js":
            case "materials-native.js":
                type = "text/javascript";
                break;
            case "manifest.webmanifest":
                type = "application/manifest+json";
                break;
            case "icon.svg":
                type = "image/svg+xml";
                break;
            default:
                return null;
        }
        try {
            InputStream data = getAssets().open("workbook/" + asset);
            Map<String, String> headers = new HashMap<>();
            headers.put("Cache-Control", "no-store");
            headers.put("X-Content-Type-Options", "nosniff");
            headers.put("Referrer-Policy", "no-referrer");
            headers.put("X-Frame-Options", "DENY");
            headers.put("Content-Security-Policy", WORKBOOK_CSP);
            return new WebResourceResponse(type, "UTF-8", 200, "OK", headers, data);
        } catch (IOException error) {
            return null;
        }
    }

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        UploadSelection.cleanup(this);
        if (state!=null) {
            incomingShare=IncomingShare.restore(state.getBundle("inbox_share"),getPackageName());
            shareOwner=state.getString("inbox_owner");
        }
        else if (IncomingShare.accepts(getIntent())) receiveShare(getIntent());
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.rgb(247, 248, 243));
        LinearLayout bar = new LinearLayout(this);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(dp(16), 0, dp(6), 0);
        TextView title = new TextView(this);
        title.setText("掌心工作簿");
        title.setTextSize(16);
        title.setTextColor(Color.rgb(25, 37, 32));
        bar.addView(title, new LinearLayout.LayoutParams(0, dp(44), 1));
        title.setGravity(Gravity.CENTER_VERTICAL);
        Button menuButton = new Button(this, null, android.R.attr.borderlessButtonStyle);
        menuButton.setText("⋮");
        menuButton.setTextSize(24);
        menuButton.setContentDescription("更多选项");
        bar.addView(menuButton, new LinearLayout.LayoutParams(dp(48), dp(44)));
        menuButton.setOnClickListener(v -> showMenu(v));
        root.addView(bar);
        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        root.addView(progress, new LinearLayout.LayoutParams(-1, dp(2)));
        FrameLayout body = new FrameLayout(this);
        root.addView(body, new LinearLayout.LayoutParams(-1, 0, 1));
        setContentView(root);
        try { web = new WebView(this); }
        catch (RuntimeException e) {
            TextView missing = new TextView(this);
            missing.setPadding(dp(24), dp(24), dp(24), dp(24));
            missing.setText("当前运行环境缺少可用的网页组件。请更新卓易通，或使用浏览器访问掌心工作簿。");
            body.addView(missing);
            menuButton.setOnClickListener(v -> external(HOME));
            return;
        }
        body.addView(web, new FrameLayout.LayoutParams(-1, -1));
        errorPanel = new LinearLayout(this);
        errorPanel.setOrientation(LinearLayout.VERTICAL);
        errorPanel.setGravity(Gravity.CENTER);
        errorPanel.setPadding(dp(24), dp(24), dp(24), dp(24));
        errorPanel.setBackgroundColor(Color.rgb(247, 248, 243));
        TextView errorText = new TextView(this);
        errorText.setText("暂时无法连接掌心工作簿\n请检查网络后重试。");
        errorText.setTextSize(18);
        errorText.setGravity(Gravity.CENTER);
        errorPanel.addView(errorText);
        Button retry = new Button(this);
        retry.setText("重新连接");
        retry.setOnClickListener(v -> { errorPanel.setVisibility(View.GONE); web.loadUrl(HOME); });
        errorPanel.addView(retry);
        body.addView(errorPanel, new FrameLayout.LayoutParams(-1, -1));
        errorPanel.setVisibility(View.GONE);

        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setUserAgentString(settings.getUserAgentString() + " PalmWork/" + versionName());
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true); // Only user-selected content URIs for uploads.
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        if (android.os.Build.VERSION.SDK_INT >= 26) settings.setSafeBrowsingEnabled(true);
        settings.setSupportMultipleWindows(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setMediaPlaybackRequiresUserGesture(true);
        web.setBackgroundColor(Color.rgb(247, 248, 243));
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);
        web.setWebViewClient(new WebViewClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return bundledPage(request);
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                if (!req.isForMainFrame()) return false;
                Uri uri = req.getUrl();
                if (isInternal(uri)) return false;
                external(uri.toString());
                return true;
            }
            @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) {
                uploadPage++;
                chosenDocuments=null;
                pickedFolders.clear();
                folderResult=null;
                closeUploadPort();
                errorPanel.setVisibility(View.GONE);
                progress.setVisibility(View.VISIBLE);
            }
            @Override public void onPageFinished(WebView view, String url) {
                progress.setVisibility(View.GONE);
                CookieManager.getInstance().flush();
                connectUploadPort(view,uploadPage,12);
            }
            @Override public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError error) {
                if (req.isForMainFrame()) {
                    errorPanel.setVisibility(View.VISIBLE);
                    progress.setVisibility(View.GONE);
                }
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public void onProgressChanged(WebView view, int n) { progress.setProgress(n); }
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                if (incomingShare!=null && incomingShare.id.equals(armedShare) && incomingShare.documents.length>0) {
                    armedShare=null;
                    chosenDocuments=incomingShare.documents;
                    incomingShare=null;
                    shareOwner=null;
                    fileCallback=null;
                    callback.onReceiveValue(chosenDocuments);
                    return true;
                }
                Intent pick = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                pick.addCategory(Intent.CATEGORY_OPENABLE);
                pick.setType("*/*");
                String[] types = params.getAcceptTypes();
                java.util.ArrayList<String> valid = new java.util.ArrayList<>();
                for (String type : types) if (type != null && type.contains("/") && !type.contains(",")) valid.add(type);
                if (!valid.isEmpty()) pick.putExtra(Intent.EXTRA_MIME_TYPES, valid.toArray(new String[0]));
                pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
                try { startActivityForResult(pick, PICK_FILE); }
                catch (ActivityNotFoundException e) {
                    fileCallback.onReceiveValue(null); fileCallback = null;
                    message("卓易通内没有可用的文件选择器，请先通过文件互传导入文件，或在浏览器上传。");
                }
                return true;
            }
            @Override public boolean onJsAlert(WebView view, String url, String text, JsResult result) {
                new AlertDialog.Builder(MainActivity.this).setTitle("掌心工作簿").setMessage(text)
                    .setPositiveButton("确定", (d, w) -> result.confirm())
                    .setOnCancelListener(d -> result.cancel()).show();
                return true;
            }
            @Override public boolean onJsConfirm(WebView view, String url, String text, JsResult result) {
                new AlertDialog.Builder(MainActivity.this).setTitle("掌心工作簿").setMessage(text)
                    .setPositiveButton("确定", (d, w) -> result.confirm())
                    .setNegativeButton("取消", (d, w) -> result.cancel())
                    .setOnCancelListener(d -> result.cancel()).show();
                return true;
            }
        });
        web.setDownloadListener((url, agent, disposition, mime, length) -> chooseDownload(url, agent, disposition, mime));
        String notice = state == null ? noticeUrl(getIntent()) : null;
        if (notice != null) web.loadUrl(notice);
        else if (state == null || web.restoreState(state) == null) web.loadUrl(HOME);
    }

    private String noticeUrl(Intent intent) {
        String destination = intent.getStringExtra("partner_notice");
        if (destination == null) return null;
        if (destination.equals("requests") || destination.matches("[a-f0-9-]{36}:[1-9][0-9]{0,15}")) {
            return HOME + "?partner_notice=" + Uri.encode(destination);
        }
        return null;
    }

    private void receiveShare(Intent intent) {
        if (incomingShare!=null) {
            message("已有一批分享待接收，请先处理");
            return;
        }
        shareOwner=null;
        incomingShare=IncomingShare.read(intent,getPackageName());
        if (incomingShare==null) {
            message("暂无法读取这批资料。可尝试分批分享，或在工作簿中选择原文件。");
        } else if (web!=null && isWorkbookPage(web.getUrl())) {
            web.evaluateJavascript("window.dispatchEvent(new Event('palm-work-incoming-share'))",null);
        }
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (IncomingShare.accepts(intent)) {
            receiveShare(intent);
            if (web!=null&&!isWorkbookPage(web.getUrl())) web.loadUrl(HOME);
            return;
        }
        String notice = noticeUrl(intent);
        if (notice != null && web != null) web.loadUrl(notice);
    }

    private void showMenu(View anchor) {
        if (web == null) { external(HOME); return; }
        PopupMenu menu = new PopupMenu(this, anchor);
        menu.getMenu().add(0, 1, 0, "刷新页面");
        menu.getMenu().add(0, 5, 1, "在线加载最新版");
        menu.getMenu().add(0, 2, 2, "回到首页");
        menu.getMenu().add(0, 3, 3, "在浏览器中打开");
        menu.getMenu().add(0, 4, 4, "关于与使用说明");
        menu.setOnMenuItemClickListener(item -> {
            if (item.getItemId() == 1) web.reload();
            if (item.getItemId() == 5) { useOnlineAssets = true; web.clearCache(true); web.loadUrl(HOME); }
            if (item.getItemId() == 2) web.loadUrl(HOME);
            if (item.getItemId() == 3) external(isInternal(Uri.parse(web.getUrl() == null ? HOME : web.getUrl())) ? web.getUrl() : HOME);
            if (item.getItemId() == 4) new AlertDialog.Builder(this).setTitle("掌心工作簿 " + versionName())
                .setMessage("私人工作记录，连接当前服务器。\n\n待办完成后自动归档；需要汇报的事项完成后转入待汇报，汇报后归档。归档记录可恢复。\n\n年度资料库：保存照片和文件，按工作日期归年。年度包包含 Word、Excel 和原始附件。\n\n需要联网使用；新用户可注册账号，旧用户使用 owner 和原密码登录。请保存恢复码。掌心助理联动接口已预留，尚未实际连接。")
                .setPositiveButton("知道了", null).show();
            return true;
        });
        menu.show();
    }

    private void external(String url) {
        Uri uri = Uri.parse(url);
        String scheme = uri.getScheme();
        if (!("https".equalsIgnoreCase(scheme) || "mailto".equalsIgnoreCase(scheme) || "tel".equalsIgnoreCase(scheme))) {
            message("此链接暂不支持在 App 内打开"); return;
        }
        String host = uri.getHost();
        String path = uri.getPath();
        if ("https".equalsIgnoreCase(scheme) && host != null
            && ("feishu.cn".equals(host) || host.endsWith(".feishu.cn"))
            && uri.getUserInfo() == null && (uri.getPort() == -1 || uri.getPort() == 443)
            && path != null && path.startsWith("/base/")) {
            Uri appLink = Uri.parse("https://applink.feishu.cn/client/docs/open").buildUpon()
                .appendQueryParameter("url", uri.toString()).build();
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, appLink)
                    .addCategory(Intent.CATEGORY_BROWSABLE).setPackage(FEISHU_PACKAGE));
                return;
            } catch (ActivityNotFoundException | SecurityException ignored) {
                // Open the original Feishu link with the system handler below.
            }
        }
        try { startActivity(new Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)); }
        catch (ActivityNotFoundException e) { message("当前环境没有可以打开此链接的应用"); }
    }

    private void chooseDownload(String url, String agent, String disposition, String mime) {
        if (!isInternal(Uri.parse(url))) { external(url); return; }
        if (pendingDownload != null || saving) { message("请等待当前文件保存完成"); return; }
        pendingDownload = url;
        pendingCookie = CookieManager.getInstance().getCookie(url);
        pendingAgent = agent;
        String filename = URLUtil.guessFileName(url, disposition, mime).replaceAll("[\\\\/\\r\\n]", "_");
        Intent save = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        save.addCategory(Intent.CATEGORY_OPENABLE);
        save.setType(mime != null && mime.contains("/") ? mime : "application/octet-stream");
        save.putExtra(Intent.EXTRA_TITLE, filename);
        try { startActivityForResult(save, SAVE_FILE); }
        catch (ActivityNotFoundException e) {
            clearDownload(); message("当前环境没有可用的文件保存器，请通过右上角菜单在浏览器下载。");
        }
    }

    private String downloadError(HttpURLConnection connection) {
        String mime = connection.getContentType();
        if (mime == null || !mime.startsWith("application/json")) return null;
        try (InputStream in = connection.getErrorStream()) {
            if (in == null) return null;
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[1024];
            while (out.size() < 8192) {
                int count = in.read(buffer, 0, Math.min(buffer.length, 8192 - out.size()));
                if (count < 0) {
                    String message = new JSONObject(new String(out.toByteArray(), StandardCharsets.UTF_8))
                        .optString("error", "").replaceAll("[\r\n]+", " ").trim();
                    return message.isEmpty() ? null : message.substring(0, Math.min(message.length(), 300));
                }
                out.write(buffer, 0, count);
            }
        } catch (Exception ignored) { /* Fall back to the local download error. */ }
        return null;
    }

    private void clearDownload() { pendingDownload = null; pendingCookie = null; pendingAgent = null; }

    private static boolean isWorkbookPage(String url) {
        if (url == null) return false;
        Uri uri=Uri.parse(url);
        return isInternal(uri)&&(WORKBOOK_PATH.equals(uri.getPath())||(WORKBOOK_PATH+"index.html").equals(uri.getPath()));
    }

    @Override protected void onPostResume() {
        super.onPostResume();
        resumed=true;
        PartnerNoticeService.foreground=true;
        if (web!=null) {
            closeUploadPort();
            connectUploadPort(web,uploadPage,12);
        }
    }

    private void closeUploadPort() {
        uploadPortReady=false;
        if (uploadPort!=null) {
            try {uploadPort.close();} catch (RuntimeException ignored) {}
            uploadPort=null;
        }
    }

    private void connectUploadPort(WebView view,int page,int attempts) {
        if (page!=uploadPage||uploadPortReady||!isWorkbookPage(view.getUrl())||isFinishing()) return;
        if (uploadPort==null) {
            try {
                WebMessagePort[] channel=view.createWebMessageChannel();
                uploadPort=channel[0];
                uploadPort.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
                    @Override public void onMessage(WebMessagePort port,WebMessage message) {
                        if (port!=uploadPort||!isWorkbookPage(view.getUrl())) return;
                        if ("ready".equals(message.getData())) uploadPortReady=true;
                        else handleUploadMessage(port,message.getData());
                    }
                });
                view.postWebMessage(new WebMessage("palm-work-native-upload-v1",new WebMessagePort[]{channel[1]}),
                    Uri.parse("https://wiseliang.cloud"));
            } catch (RuntimeException error) {closeUploadPort();}
        }
        if (attempts<=0) return;
        WebMessagePort pendingPort=uploadPort;
        view.postDelayed(()->{
            if (page!=uploadPage||uploadPortReady||pendingPort!=uploadPort) return;
            closeUploadPort();
            connectUploadPort(view,page,attempts-1);
        },450);
    }

    private void handleUploadMessage(WebMessagePort port,String raw) {
        if (raw==null||raw.length()>160_000) return;
        try {
            JSONObject data=new JSONObject(raw);
            JSONObject answer=new JSONObject().put("serial",data.optInt("serial"));
            String command=data.optString("command");
            if ("pick-folder".equals(command)) {
                if (resumed && folderRequest==null && data.optString("id").matches("[a-f0-9-]{36}")) {
                    Intent pick = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
                        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION|Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
                    try {
                        pickedFolders.keySet().retainAll(pickIds(data.optJSONArray("keep")));
                        folderRequest=data;
                        folderPage=uploadPage;
                        startActivityForResult(pick,PICK_FOLDER);
                        answer.put("opened",true);
                    } catch (ActivityNotFoundException | SecurityException ignored) {
                        folderRequest=null;
                    }
                }
            } else if ("folder-result".equals(command)) {
                if (folderResult!=null && folderResult.optString("id").equals(data.optString("id"))) {
                    answer.put("selection",folderResult);
                }
            } else if ("inbox-share".equals(command)) {
                String operation=data.optString("operation");
                String id=data.optString("id");
                String owner=data.optString("owner");
                if (incomingShare!=null && owner.matches("[a-zA-Z0-9_-]{1,48}") &&
                        (shareOwner==null || owner.equals(shareOwner))) {
                    if ("status".equals(operation)) {
                        shareOwner=owner;
                        answer.put("share",new JSONObject().put("id",incomingShare.id)
                            .put("text",incomingShare.text).put("count",incomingShare.documents.length));
                    } else if ("logout".equals(operation) || "clear".equals(operation) && incomingShare.id.equals(id)) {
                        incomingShare=null;
                        armedShare=null;
                        shareOwner=null;
                    } else if (incomingShare.id.equals(id)) {
                        if ("arm".equals(operation)) {
                            armedShare=id;
                            answer.put("armed",true);
                        } else if ("disarm".equals(operation) && id.equals(armedShare)) {
                            armedShare=null;
                        }
                    }
                }
            } else if ("partner-notice".equals(command)) {
                String owner = data.optString("owner");
                String operation = data.optString("operation");
                if (operation.equals("logout")) {
                    PartnerNoticeService.stop(this);
                } else if (owner.matches("[a-zA-Z0-9_-]{1,48}")) {
                    if (operation.equals("toggle") && resumed) {
                        boolean enabled = data.optBoolean("enabled");
                        PartnerNoticeService.configure(this,owner,enabled);
                        if (enabled && Build.VERSION.SDK_INT >= 33 &&
                            checkSelfPermission("android.permission.POST_NOTIFICATIONS") != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                            noticePermissionOwner = owner;
                            requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"},30);
                        }
                    }
                    boolean scheduled=PartnerNoticeService.sync(this,owner);
                    answer.put("enabled",PartnerNoticeService.enabled(this,owner))
                        .put("permitted",PartnerNoticeService.permitted(this)).put("scheduled",scheduled);
                }
            } else if ("status".equals(command)) {
                Uri[] saved=UploadSelection.available(this,data.optString("id"),data.optString("owner"));
                answer.put("info",new JSONObject(AttachmentUploadService.snapshot()))
                    .put("busy",AttachmentUploadService.isBusy()).put("canResume",saved!=null);
            } else if ("forget".equals(command)) {
                if (!AttachmentUploadService.isBusy() &&
                        UploadSelection.available(this,data.optString("id"),data.optString("owner"))!=null) {
                    UploadSelection.forget(this,data.optString("id"));
                }
            } else if ("start".equals(command)) {
                JSONObject draft=data.getJSONObject("draft");
                int count=draft.getJSONArray("files").length();
                String id=draft.optString("queueId"), owner=draft.optString("owner");
                boolean usePicked=data.optBoolean("usePicked");
                ArrayList<Uri> files=new ArrayList<>(), selectedGrants=new ArrayList<>();
                JSONArray folderIds=draft.optJSONArray("folderPickIds");
                Uri[] documents;
                Uri[] grants;
                if (usePicked && folderIds!=null && folderIds.length()>0) {
                    for (String pickId:pickIds(folderIds)) {
                        FolderPick folder=pickedFolders.get(pickId);
                        if (folder==null) {files.clear();break;}
                        selectedGrants.add(folder.tree);
                        files.addAll(Arrays.asList(folder.selection.documents));
                    }
                    int looseCount=draft.optInt("looseFileCount",0);
                    if (looseCount>0 && !files.isEmpty() && chosenDocuments!=null && chosenDocuments.length==looseCount) {
                        files.addAll(Arrays.asList(chosenDocuments));
                        selectedGrants.addAll(Arrays.asList(chosenDocuments));
                    } else if (looseCount!=0) files.clear();
                    documents=files.toArray(new Uri[0]);
                    grants=selectedGrants.toArray(new Uri[0]);
                } else {
                    documents=usePicked?chosenDocuments:UploadSelection.available(this,id,owner);
                    grants=documents;
                }
                String reason=null;
                if (!resumed) reason="foreground";
                else if (AttachmentUploadService.isBusy()) reason="busy";
                else if (documents==null||count!=documents.length||count<1||count>200||id.isEmpty()||owner.isEmpty()) {
                    reason="selection";
                } else {
                    reason=startAttachmentUpload(draft,documents,usePicked,grants);
                    if (reason==null && usePicked) {
                        chosenDocuments=null;
                        pickedFolders.clear();
                        folderResult=null;
                    }
                }
                answer.put("accepted",reason==null);
                if (reason!=null) answer.put("reason",reason);
            }
            port.postMessage(new WebMessage(answer.toString()));
        } catch (Exception ignored) { /* The web editor retains its resume state. */ }
    }

    @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode,permissions,results);
        if (requestCode == 30 && noticePermissionOwner != null) {
            PartnerNoticeService.sync(this,noticePermissionOwner);
            noticePermissionOwner = null;
            if (web != null && isWorkbookPage(web.getUrl()))
                web.evaluateJavascript("window.dispatchEvent(new Event('palm-work-native-ready'))",null);
        }
    }

    private String startAttachmentUpload(JSONObject draft,Uri[] documents,boolean usePicked,Uri[] grants) {
        String[] urls=new String[documents.length];
        for (int index=0; index<documents.length; index++) {
            urls[index]=documents[index].toString();
        }
        // The service shares this app's UID. Keep each picker grant in that
        // UID instead of requesting a prefix grant for every URI in a mixed batch.
        if (usePicked) UploadSelection.remember(this,draft.optString("queueId"),draft.optString("owner"),documents,grants);
        draft.remove("folderPickIds");
        draft.remove("looseFileCount");
        Intent upload=new Intent(this,AttachmentUploadService.class).putExtra("upload",draft.toString()).putExtra("documents",urls);
        AttachmentUploadService.starting(draft.optString("queueId"));
        try {
            if (Build.VERSION.SDK_INT>=26) startForegroundService(upload); else startService(upload);
        } catch (RuntimeException error) {
            AttachmentUploadService.abandonStartup();
            String kind=error.getClass().getSimpleName();
            android.util.Log.w("PalmWorkUpload","Service start rejected: "+kind);
            if ("ForegroundServiceStartNotAllowedException".equals(kind)) return "foreground";
            if (error.getCause() instanceof android.os.TransactionTooLargeException) return "selection-size";
            return error instanceof SecurityException ? "service-permission" : "service";
        }
        if (Build.VERSION.SDK_INT>=33 && checkSelfPermission("android.permission.POST_NOTIFICATIONS")!=android.content.pm.PackageManager.PERMISSION_GRANTED
                && !getPreferences(MODE_PRIVATE).getBoolean("attachment_notice_requested",false)) {
            getPreferences(MODE_PRIVATE).edit().putBoolean("attachment_notice_requested",true).apply();
            try {requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"},29);}
            catch (RuntimeException ignored) {}
        }
        return null;
    }

    static Uri[] selectedDocumentUris(int result, Intent data) {
        if (result != RESULT_OK || data == null) return null;
        LinkedHashSet<Uri> selection = new LinkedHashSet<>();
        ClipData clips = data.getClipData();
        if (clips != null) {
            for (int index = 0; index < clips.getItemCount(); index++) {
                Uri uri = clips.getItemAt(index).getUri();
                if (uri != null && "content".equals(uri.getScheme())) selection.add(uri);
            }
        }
        Uri single = data.getData();
        if (single != null && "content".equals(single.getScheme())) selection.add(single);
        return selection.isEmpty() ? null : selection.toArray(new Uri[0]);
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == PICK_FOLDER && folderRequest!=null) readFolderResult(result,data);
        if (request == PICK_FILE && fileCallback != null) {
            ValueCallback<Uri[]> callback = fileCallback;
            fileCallback = null;
            Uri[] selection = selectedDocumentUris(result, data);
            if (selection!=null) chosenDocuments=selection;
            callback.onReceiveValue(selection);
            if (selection == null && result == RESULT_OK) {
                message("文件选择器没有返回可读取的附件，请重新选择。");
            }
        }
        if (request == SAVE_FILE && pendingDownload != null) {
            if (result != RESULT_OK || data == null || data.getData() == null) { clearDownload(); return; }
            Uri destination = data.getData();
            String source = pendingDownload, cookie = pendingCookie, agent = pendingAgent;
            clearDownload();
            saving = true;
            message("正在保存文件，请保持 App 打开");
            downloads.execute(() -> {
                HttpURLConnection connection = null;
                boolean success = false;
                String failure = null;
                try {
                    URL current = new URL(source);
                    for (int redirect = 0; redirect < 6; redirect++) {
                        if (!isInternal(Uri.parse(current.toString()))) throw new java.io.IOException("Unsupported redirect");
                        connection = (HttpURLConnection) current.openConnection();
                        connection.setInstanceFollowRedirects(false);
                        connection.setConnectTimeout(20000);
                        connection.setReadTimeout(current.getPath().endsWith("/materials/export") ? 195000 : 60000);
                        if (cookie != null) connection.setRequestProperty("Cookie", cookie);
                        if (agent != null) connection.setRequestProperty("User-Agent", agent);
                        int code = connection.getResponseCode();
                        if (code >= 300 && code < 400) {
                            String next = connection.getHeaderField("Location");
                            if (next == null) throw new java.io.IOException("Missing redirect");
                            current = new URL(current, next);
                            connection.disconnect(); connection = null;
                            continue;
                        }
                        if (code != 200) {
                            failure = downloadError(connection);
                            break;
                        }
                        try (InputStream in = connection.getInputStream(); OutputStream out = getContentResolver().openOutputStream(destination, "w")) {
                            if (out == null) throw new java.io.IOException("No destination");
                            byte[] buffer = new byte[32768];
                            int count;
                            while ((count = in.read(buffer)) != -1) out.write(buffer, 0, count);
                        }
                        success = true; break;
                    }
                } catch (Exception ignored) { /* No URLs, cookies or server responses are logged. */ }
                finally { if (connection != null) connection.disconnect(); }
                if (!success) {
                    try { android.provider.DocumentsContract.deleteDocument(getContentResolver(), destination); }
                    catch (Exception ignored) { }
                }
                final String outcome = success ? "文件已保存到所选位置"
                    : (failure != null ? failure : "下载未完成，请检查网络和登录状态后重试");
                runOnUiThread(() -> { saving = false; message(outcome); });
            });
        }
    }

    private void readFolderResult(int result, Intent data) {
        JSONObject request=folderRequest;
        int page=folderPage;
        Uri tree=result==RESULT_OK && data!=null ? data.getData() : null;
        if (tree==null || !"content".equals(tree.getScheme())) {
            finishFolderScan(request,page,null,null,tree==null?null:"系统未返回可读取的文件夹");
            return;
        }
        folderScanner.execute(()->{
            FolderUploadSelection selection=null;
            String error=null;
            try {
                Set<String> extensions=new HashSet<>(Arrays.asList(request.optString("accept").split(",")));
                int count=Math.max(1,Math.min(200,request.optInt("maxFiles")));
                long bytes=Math.max(1,Math.min(25L*1024*1024,request.optLong("maxBytes")));
                selection=FolderUploadSelection.scan(getContentResolver(),tree,extensions,count,bytes);
            } catch (IOException issue) {
                error=issue.getMessage();
            } catch (Exception issue) {
                error="无法读取所选文件夹，请检查目录权限后重试";
            }
            FolderUploadSelection scanned=selection;
            String message=error;
            runOnUiThread(()->finishFolderScan(request,page,tree,scanned,message));
        });
    }

    private void finishFolderScan(JSONObject request,int page,Uri tree,FolderUploadSelection selection,String error) {
        if (folderRequest!=request) return;
        folderRequest=null;
        if (web==null || page!=uploadPage || !isWorkbookPage(web.getUrl())) return;
        try {
            if (selection!=null && selection.documents.length>0) {
                int bytes=selection.manifestLength;
                Set<String> earlierDocuments=new HashSet<>();
                for (FolderPick folder:pickedFolders.values()) {
                    bytes+=folder.selection.manifestLength;
                    for (Uri uri:folder.selection.documents) earlierDocuments.add(documentKey(uri));
                }
                for (Uri uri:selection.documents) {
                    if (earlierDocuments.contains(documentKey(uri))) {
                        error="这个目录和已选目录有重复文件，请选择其他目录，或先移除重复的目录";
                        break;
                    }
                }
                if (bytes>120000) error="所选目录的文件路径太多，请分开上传";
            }
            JSONObject result=selection==null?new JSONObject():selection.preview;
            result.put("id",request.optString("id"));
            if (error!=null) result.put("error",error);
            if (error==null && selection!=null && selection.documents.length>0) {
                pickedFolders.put(request.optString("id"),new FolderPick(tree,selection));
            }
            folderResult=result;
            web.evaluateJavascript("window.dispatchEvent(new Event('palm-work-folder-ready'))",null);
        } catch (Exception ignored) { }
    }

    private static ArrayList<String> pickIds(JSONArray values) {
        ArrayList<String> ids=new ArrayList<>();
        if (values!=null) for (int index=0;index<values.length();index++) {
            String id=values.optString(index);
            if (id.matches("[a-f0-9-]{36}") && !ids.contains(id)) ids.add(id);
        }
        return ids;
    }

    private static String documentKey(Uri uri) {
        return uri.getAuthority()+":"+DocumentsContract.getDocumentId(uri);
    }

    @Override protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        if (incomingShare!=null) {
            state.putBundle("inbox_share",incomingShare.save());
            state.putString("inbox_owner",shareOwner);
        }
        if (web != null) web.saveState(state);
    }
    @Override protected void onPause() {
        resumed=false;
        PartnerNoticeService.foreground=false;
        if (web != null) { web.onPause(); CookieManager.getInstance().flush(); }
        super.onPause();
    }
    @Override protected void onResume() { super.onResume(); if (web != null) web.onResume(); }
    @Override public void onBackPressed() {
        if (web != null && web.canGoBack()) web.goBack();
        else moveTaskToBack(true);
    }
    @Override protected void onDestroy() {
        uploadPage++;
        closeUploadPort();
        if (fileCallback != null) { fileCallback.onReceiveValue(null); fileCallback = null; }
        if (web != null) { web.stopLoading(); web.destroy(); }
        downloads.shutdown();
        folderScanner.shutdownNow();
        super.onDestroy();
    }
}
