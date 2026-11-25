package cloud.wiseliang.palmwork;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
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
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.PopupMenu;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Private website client. No injected JavaScript bridge or embedded credentials. */
public final class MainActivity extends Activity {
    private static final String HOME = "https://wiseliang.cloud/palm-work/";
    private static final int PICK_FILE = 10, SAVE_FILE = 11;
    private WebView web;
    private ProgressBar progress;
    private LinearLayout errorPanel;
    private ValueCallback<Uri[]> fileCallback;
    private String pendingDownload, pendingCookie, pendingAgent;
    private boolean saving;
    private final ExecutorService downloads = Executors.newSingleThreadExecutor();

    private int dp(int n) { return (int)(n * getResources().getDisplayMetrics().density + 0.5f); }
    private void message(String text) { Toast.makeText(this, text, Toast.LENGTH_LONG).show(); }
    static boolean isInternal(Uri uri) {
        return "https".equalsIgnoreCase(uri.getScheme())
            && "wiseliang.cloud".equalsIgnoreCase(uri.getHost())
            && (uri.getPort() == -1 || uri.getPort() == 443)
            && uri.getUserInfo() == null
            && uri.getPath() != null && uri.getPath().startsWith("/palm-work/");
    }

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.rgb(242, 245, 249));
        LinearLayout bar = new LinearLayout(this);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(dp(16), 0, dp(6), 0);
        TextView title = new TextView(this);
        title.setText("掌心工作簿");
        title.setTextSize(16);
        title.setTextColor(Color.rgb(32, 50, 73));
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
        errorPanel.setBackgroundColor(Color.rgb(242, 245, 249));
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
        settings.setUserAgentString(settings.getUserAgentString() + " PalmWork/1.0");
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true); // Only user-selected content URIs for uploads.
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        if (android.os.Build.VERSION.SDK_INT >= 26) settings.setSafeBrowsingEnabled(true);
        settings.setSupportMultipleWindows(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setMediaPlaybackRequiresUserGesture(true);
        web.setBackgroundColor(Color.rgb(242, 245, 249));
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                if (!req.isForMainFrame()) return false;
                Uri uri = req.getUrl();
                if (isInternal(uri)) return false;
                external(uri.toString());
                return true;
            }
            @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) {
                errorPanel.setVisibility(View.GONE);
                progress.setVisibility(View.VISIBLE);
            }
            @Override public void onPageFinished(WebView view, String url) {
                progress.setVisibility(View.GONE);
                CookieManager.getInstance().flush();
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
        if (state == null || web.restoreState(state) == null) web.loadUrl(HOME);
    }

    private void showMenu(View anchor) {
        if (web == null) { external(HOME); return; }
        PopupMenu menu = new PopupMenu(this, anchor);
        menu.getMenu().add(0, 1, 0, "刷新页面");
        menu.getMenu().add(0, 2, 1, "回到首页");
        menu.getMenu().add(0, 3, 2, "在浏览器中打开");
        menu.getMenu().add(0, 4, 3, "关于与使用说明");
        menu.setOnMenuItemClickListener(item -> {
            if (item.getItemId() == 1) web.reload();
            if (item.getItemId() == 2) web.loadUrl(HOME);
            if (item.getItemId() == 3) external(isInternal(Uri.parse(web.getUrl() == null ? HOME : web.getUrl())) ? web.getUrl() : HOME);
            if (item.getItemId() == 4) new AlertDialog.Builder(this).setTitle("掌心工作簿 1.2.0")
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

    private void clearDownload() { pendingDownload = null; pendingCookie = null; pendingAgent = null; }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == PICK_FILE && fileCallback != null) {
            fileCallback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result, data));
            fileCallback = null;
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
                        if (code != 200) throw new java.io.IOException("HTTP " + code);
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
                final boolean done = success;
                runOnUiThread(() -> { saving = false; message(done ? "文件已保存到所选位置" : "下载未完成，请检查网络和登录状态后重试"); });
            });
        }
    }

    @Override protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        if (web != null) web.saveState(state);
    }
    @Override protected void onPause() {
        if (web != null) { web.onPause(); CookieManager.getInstance().flush(); }
        super.onPause();
    }
    @Override protected void onResume() { super.onResume(); if (web != null) web.onResume(); }
    @Override public void onBackPressed() {
        if (web != null && web.canGoBack()) web.goBack();
        else moveTaskToBack(true);
    }
    @Override protected void onDestroy() {
        if (fileCallback != null) { fileCallback.onReceiveValue(null); fileCallback = null; }
        if (web != null) { web.stopLoading(); web.destroy(); }
        downloads.shutdown();
        super.onDestroy();
    }
}
