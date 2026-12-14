package com.realplay.admin;

import android.annotation.SuppressLint;
import android.annotation.TargetApi;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.WebChromeClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.ProgressBar;

import androidx.core.content.FileProvider;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;

// Real Play - Admin App WebView Wrapper
// Package: com.realplay.admin (separate from user app)
// Controls everything in user app via same backend

public class AdminActivity extends Activity {
    private WebView webView;
    private ProgressBar loadingBar;
    private Button retryButton;
    private FrameLayout container;

    private static final String ADMIN_URL = "http://192.168.31.221:3000/admin/";
    private static final int REQUEST_INSTALL_PACKAGES = 1001;

    @SuppressLint("JavascriptInterface")
    public class ReallyPlayUpdate {
        @android.webkit.JavascriptInterface
        public void downloadAndInstall(final String apkUrl, final String apkSha256, final String appName) {
            new Thread(() -> {
                try {
                    File apkFile = downloadApk(apkUrl);
                    if (apkFile == null) {
                        new Handler(Looper.getMainLooper()).post(() ->
                                android.widget.Toast.makeText(AdminActivity.this, "Download failed", android.widget.Toast.LENGTH_LONG).show());
                        return;
                    }
                    if (!verifySha256(apkFile, apkSha256)) {
                        new Handler(Looper.getMainLooper()).post(() ->
                                android.widget.Toast.makeText(AdminActivity.this, "Checksum verification failed", android.widget.Toast.LENGTH_LONG).show());
                        apkFile.delete();
                        return;
                    }
                    installApk(apkFile);
                } catch (Exception e) {
                    e.printStackTrace();
                    new Handler(Looper.getMainLooper()).post(() ->
                            android.widget.Toast.makeText(AdminActivity.this, "Install failed: " + e.getMessage(), android.widget.Toast.LENGTH_LONG).show());
                }
            }).start();
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        container = new FrameLayout(this);
        FrameLayout.LayoutParams matchParams = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);

        webView = new WebView(this);
        container.addView(webView, matchParams);

        loadingBar = new ProgressBar(this);
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.gravity = Gravity.CENTER;
        loadingBar.setLayoutParams(lp);
        loadingBar.setVisibility(View.VISIBLE);
        container.addView(loadingBar, lp);

        retryButton = new Button(this);
        retryButton.setText("Retry");
        retryButton.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.CENTER));
        retryButton.setVisibility(View.GONE);
        retryButton.setOnClickListener(v -> {
            retryButton.setVisibility(View.GONE);
            loadingBar.setVisibility(View.VISIBLE);
            webView.loadUrl(ADMIN_URL + "?v=" + System.currentTimeMillis());
        });
        container.addView(retryButton, lp);

        setContentView(container);

        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(true);
        s.setJavaScriptCanOpenWindowsAutomatically(true);
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);

        webView.addJavascriptInterface(new ReallyPlayUpdate(), "ReallyPlayUpdate");

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onJsAlert(WebView view, String url, String message, JsResult result) { result.confirm(); return true; }
            @Override
            public boolean onJsConfirm(WebView view, String url, String message, JsResult result) { result.confirm(); return true; }
            @Override
            public boolean onJsPrompt(WebView view, String url, String message, String defaultValue, JsPromptResult result) { result.confirm(defaultValue); return true; }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                super.onPageStarted(view, url, favicon);
                loadingBar.setVisibility(View.VISIBLE);
                retryButton.setVisibility(View.GONE);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                loadingBar.setVisibility(View.GONE);
                retryButton.setVisibility(View.GONE);
            }

            @TargetApi(Build.VERSION_CODES.M)
            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request != null && request.isForMainFrame()) {
                    loadingBar.setVisibility(View.GONE);
                    retryButton.setVisibility(View.VISIBLE);
                }
            }

            @Override
            public void onReceivedError(WebView view, int errorCode, String description, String failingUrl) {
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
                    if (failingUrl != null && failingUrl.equals(ADMIN_URL)) {
                        loadingBar.setVisibility(View.GONE);
                        retryButton.setVisibility(View.VISIBLE);
                    }
                }
            }
        });

        webView.loadUrl(ADMIN_URL + "?v=" + System.currentTimeMillis());
    }

    @Override
    public void onBackPressed() {
        if (webView.canGoBack()) webView.goBack();
        else super.onBackPressed();
    }

    private File downloadApk(String urlString) throws Exception {
        URL url = new URL(urlString);
        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
        conn.setRequestMethod("GET");
        conn.setConnectTimeout(30000);
        conn.setReadTimeout(30000);
        conn.connect();

        if (conn.getResponseCode() != HttpURLConnection.HTTP_OK) {
            throw new Exception("HTTP " + conn.getResponseCode());
        }

        File cacheDir = getCacheDir();
        File apkFile = new File(cacheDir, "RealPlay-Admin-update.apk");
        try (InputStream in = conn.getInputStream();
             FileOutputStream out = new FileOutputStream(apkFile)) {
            byte[] buf = new byte[8192];
            int len;
            while ((len = in.read(buf)) > 0) {
                out.write(buf, 0, len);
            }
        }
        conn.disconnect();
        return apkFile;
    }

    private boolean verifySha256(File file, String expectedSha256) throws Exception {
        if (expectedSha256 == null || expectedSha256.isEmpty()) return true;
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (FileInputStream fis = new FileInputStream(file)) {
            byte[] buf = new byte[8192];
            int len;
            while ((len = fis.read(buf)) > 0) {
                digest.update(buf, 0, len);
            }
        }
        byte[] hashBytes = digest.digest();
        StringBuilder sb = new StringBuilder();
        for (byte b : hashBytes) sb.append(String.format("%02x", b));
        return sb.toString().equalsIgnoreCase(expectedSha256);
    }

    private void installApk(File apkFile) {
        Uri apkUri = FileProvider.getUriForFile(this, "com.realplay.admin.updateprovider", apkFile);
        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(apkUri, "application/vnd.android.package-archive");
        intent.setFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        startActivity(intent);
    }
}
