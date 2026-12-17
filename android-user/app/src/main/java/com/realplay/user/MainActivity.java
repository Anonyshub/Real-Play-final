package com.realplay.user;

import android.Manifest;
import android.annotation.SuppressLint;
import android.annotation.TargetApi;
import android.app.Activity;
import android.app.DownloadManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.JavascriptInterface;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;

// Real Play - User App WebView Wrapper
// Loads the hosted user app. The Render free tier can sleep, so the error
// screen waits and retries for up to 90 seconds before asking for a tap.

public class MainActivity extends Activity {
    private WebView webView;
    private ProgressBar loadingBar;
    private Button retryButton;
    private FrameLayout container;
    private FrameLayout loadingOverlay;
    private TextView statusText;

    private static final String HOME_URL = "https://realplay-5cui.onrender.com/user/";
    private static final String SHELL_BUILD = "20261217e";
    private static final int REQUEST_INSTALL_PACKAGES = 1001;
    private static final int REQUEST_FILE_CHOOSER = 1002;
    private static final int REQUEST_CAMERA_PERMISSION = 1003;
    private static final int REQUEST_NOTIFICATIONS = 1004;
    private static final long WAKE_TIMEOUT_MS = 90000L;
    private static final long WAKE_RETRY_DELAY_MS = 4000L;

    private ValueCallback<Uri[]> filePathCallback;
    private Uri cameraImageUri;
    private boolean cameraPermissionAsked = false;

    private boolean waking = false;
    private boolean wakeTimedOut = false;
    private boolean mainFrameError = false;
    private long wakeStartedAt = 0L;
    private int wakeAttempts = 0;
    private final Handler wakeHandler = new Handler(Looper.getMainLooper());
    private String pendingPushScreen = null;
    private long lastBackAt = 0L;

    // The page only hands us its JWT. The device token stays in native storage.
    public class AndroidPush {
        @JavascriptInterface
        public void setAuthToken(final String jwt) {
            runOnUiThread(() -> PushRegistrar.setAuthToken(MainActivity.this, jwt));
        }

        @JavascriptInterface
        public int getVersionCode() {
            try {
                return getPackageManager().getPackageInfo(getPackageName(), 0).versionCode;
            } catch (Exception e) {
                return 9;
            }
        }

        @JavascriptInterface
        public String getVersionName() {
            try {
                return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
            } catch (Exception e) {
                return "1.6.1";
            }
        }

        @JavascriptInterface
        public String getShellBuild() {
            return SHELL_BUILD;
        }

        @JavascriptInterface
        public void openExternal(final String url) {
            try {
                Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(intent);
            } catch (Exception ignored) { /* no browser available */ }
        }

        // Load payment/provider pages inside this WebView instead of Chrome.
        @JavascriptInterface
        public void openInApp(final String url) {
            if (url == null || !(url.startsWith("https://") || url.startsWith("http://"))) return;
            runOnUiThread(() -> {
                try { webView.loadUrl(url); } catch (Exception ignored) { /* page unavailable */ }
            });
        }
    }

    // JavaScript interface exposed to the WebView for native update operations
    @SuppressLint("JavascriptInterface")
    public class ReallyPlayUpdate {
        @android.webkit.JavascriptInterface
        public void downloadAndInstall(final String apkUrl, final String apkSha256, final String appName) {
            new Thread(() -> {
                try {
                    File apkFile = downloadApk(apkUrl);
                    if (apkFile == null) {
                        new Handler(Looper.getMainLooper()).post(() ->
                                android.widget.Toast.makeText(MainActivity.this, "Download failed", android.widget.Toast.LENGTH_LONG).show());
                        return;
                    }
                    if (!verifySha256(apkFile, apkSha256)) {
                        new Handler(Looper.getMainLooper()).post(() ->
                                android.widget.Toast.makeText(MainActivity.this, "Checksum verification failed", android.widget.Toast.LENGTH_LONG).show());
                        apkFile.delete();
                        return;
                    }
                    installApk(apkFile);
                } catch (Exception e) {
                    e.printStackTrace();
                    new Handler(Looper.getMainLooper()).post(() ->
                            android.widget.Toast.makeText(MainActivity.this, "Install failed: " + e.getMessage(), android.widget.Toast.LENGTH_LONG).show());
                }
            }).start();
        }
    }

    private String launchUrl() {
        int vc = 9;
        try { vc = getPackageManager().getPackageInfo(getPackageName(), 0).versionCode; } catch (Exception ignored) {}
        return HOME_URL + "?av=" + vc + "&shell=" + SHELL_BUILD;
    }

    // Clears only the WebView HTTP/resource cache once per app version so an
    // existing install cannot keep serving an old cached shell. Does NOT clear
    // cookies, localStorage, auth tokens, WebStorage, form data, or user data.
    private void clearStaleWebCacheOnce() {
        try {
            int vc = getPackageManager().getPackageInfo(getPackageName(), 0).versionCode;
            android.content.SharedPreferences prefs = getSharedPreferences("rp_web_cache", MODE_PRIVATE);
            String key = "cache_cleared_vc_" + vc + "_" + SHELL_BUILD;
            if (!prefs.getBoolean(key, false)) {
                if (webView != null) webView.clearCache(true);
                prefs.edit().putBoolean(key, true).apply();
            }
        } catch (Exception ignored) {
            // Best effort: versioned launchUrl still forces a fresh shell request.
        }
    }

    private final Runnable startWakeAttempt = new Runnable() {
        @Override
        public void run() {
            if (!waking) return;
            if (System.currentTimeMillis() - wakeStartedAt >= WAKE_TIMEOUT_MS || wakeAttempts >= 20) {
                showWakeTimeout();
                return;
            }
            wakeAttempts++;
            mainFrameError = false;
            webView.loadUrl(launchUrl());
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        container = new FrameLayout(this);
        container.setBackgroundColor(Color.parseColor("#05060D"));
        FrameLayout.LayoutParams matchParams = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);

        webView = new WebView(this);
        container.addView(webView, matchParams);

        // Branded loading/splash overlay: logo on the brand dark, centred, never stretched.
        loadingOverlay = new FrameLayout(this);
        loadingOverlay.setBackgroundColor(Color.parseColor("#05060D"));
        container.addView(loadingOverlay, matchParams);

        LinearLayout loadingPanel = new LinearLayout(this);
        loadingPanel.setOrientation(LinearLayout.VERTICAL);
        loadingPanel.setGravity(Gravity.CENTER_HORIZONTAL);
        loadingOverlay.addView(loadingPanel, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER));

        ImageView splashLogo = new ImageView(this);
        splashLogo.setImageResource(R.drawable.ic_splash_logo);
        splashLogo.setScaleType(ImageView.ScaleType.FIT_CENTER);
        splashLogo.setContentDescription("REAL PLAY logo");
        LinearLayout.LayoutParams logoLp = new LinearLayout.LayoutParams(dp(132), dp(132));
        logoLp.bottomMargin = dp(20);
        loadingPanel.addView(splashLogo, logoLp);

        loadingBar = new ProgressBar(this);
        loadingBar.setVisibility(View.VISIBLE);
        LinearLayout.LayoutParams barLp = new LinearLayout.LayoutParams(dp(34), dp(34));
        barLp.bottomMargin = dp(12);
        loadingPanel.addView(loadingBar, barLp);

        statusText = new TextView(this);
        statusText.setText("Loading REAL PLAY");
        statusText.setTextColor(Color.parseColor("#AFC7DB"));
        statusText.setTextSize(12);
        statusText.setGravity(Gravity.CENTER);
        loadingPanel.addView(statusText, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        retryButton = new Button(this);
        retryButton.setText("Tap to retry");
        retryButton.setTextColor(Color.parseColor("#EAF4FF"));
        retryButton.setBackgroundTintList(ColorStateList.valueOf(Color.parseColor("#1B4A70")));
        retryButton.setVisibility(View.GONE);
        retryButton.setOnClickListener(v -> {
            retryButton.setVisibility(View.GONE);
            beginWaking();
        });
        LinearLayout.LayoutParams retryLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        retryLp.topMargin = dp(14);
        loadingPanel.addView(retryButton, retryLp);

        setContentView(container);

        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(true);
        s.setJavaScriptCanOpenWindowsAutomatically(true);
        // Use network by default; server sends no-store for the app shell and
        // launchUrl() is versioned so existing installs cannot keep a stale shell.
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        // Let the server distinguish the two Android WebViews from a public
        // browser while keeping the normal Android user-agent intact.
        String ua = s.getUserAgentString();
        if (ua == null) ua = "";
        if (!ua.contains("RealPlayAndroid")) {
            String vName = "1.6.1";
            int vCode = 9;
            try {
                android.content.pm.PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
                if (pi.versionName != null) vName = pi.versionName;
                vCode = pi.versionCode;
            } catch (Exception ignored) {}
            s.setUserAgentString(ua + " RealPlayAndroid/" + vName + " UserApp/" + vCode);
        }

        // Expose JavaScript interface for native update operations
        webView.addJavascriptInterface(new ReallyPlayUpdate(), "ReallyPlayUpdate");
        webView.addJavascriptInterface(new AndroidPush(), "RPAndroid");

        PushService.ensureChannel(this);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
            ActivityCompat.requestPermissions(this,
                    new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQUEST_NOTIFICATIONS);
        }
        pendingPushScreen = getIntent() != null ? getIntent().getStringExtra("push_screen") : null;

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onJsAlert(WebView view, String url, String message, JsResult result){
                result.confirm();
                return true;
            }

            @Override
            public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
                result.confirm();
                return true;
            }

            @Override
            public boolean onJsPrompt(WebView view, String url, String message, String defaultValue, JsPromptResult result) {
                result.confirm(defaultValue);
                return true;
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             WebChromeClient.FileChooserParams params) {
                if (filePathCallback != null) filePathCallback.onReceiveValue(null);
                filePathCallback = callback;
                cameraImageUri = null;

                if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.CAMERA)
                        != PackageManager.PERMISSION_GRANTED && !cameraPermissionAsked) {
                    cameraPermissionAsked = true;
                    ActivityCompat.requestPermissions(MainActivity.this,
                            new String[]{Manifest.permission.CAMERA}, REQUEST_CAMERA_PERMISSION);
                    return true;
                }
                openImageChooser();
                return true;
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                if(url.startsWith("upi://") || url.startsWith("tez://") || url.startsWith("phonepe://") || url.startsWith("paytmmp://")) {
                    try {
                        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                        startActivity(intent);
                    } catch (Exception e) {
                        try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url.replace("tez://","upi://").replace("phonepe://","upi://").replace("paytmmp://","upi://")))); } catch(Exception ex){}
                    }
                    return true;
                }
                return false;
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                super.onPageStarted(view, url, favicon);
                if (!waking) {
                    loadingOverlay.setVisibility(View.VISIBLE);
                    loadingBar.setVisibility(View.VISIBLE);
                    statusText.setText("Loading REAL PLAY");
                    retryButton.setVisibility(View.GONE);
                }
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                if (waking) {
                    if (!mainFrameError && url != null && url.startsWith(HOME_URL)) {
                        stopWaking();
                        dispatchPendingPush();
                    }
                    return;
                }
                loadingOverlay.setVisibility(View.GONE);
                retryButton.setVisibility(View.GONE);
                dispatchPendingPush();
            }

            @TargetApi(Build.VERSION_CODES.M)
            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request != null && request.isForMainFrame()) {
                    handleMainFrameError();
                }
            }

            @Override
            public void onReceivedError(WebView view, int errorCode, String description, String failingUrl) {
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
                    if (failingUrl != null && failingUrl.startsWith(HOME_URL)) {
                        handleMainFrameError();
                    }
                }
            }

            @TargetApi(Build.VERSION_CODES.M)
            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse errorResponse) {
                if (request != null && request.isForMainFrame()
                        && errorResponse != null && errorResponse.getStatusCode() >= 500) {
                    handleMainFrameError();
                }
            }
        });

        clearStaleWebCacheOnce();
        webView.loadUrl(launchUrl());
    }

    @Override
    public void onBackPressed() {
        if (webView == null) { super.onBackPressed(); return; }
        webView.evaluateJavascript(
                "(function(){try{return (window.RPBack&&window.RPBack())||'exit'}catch(e){return 'exit'}})()",
                value -> {
                    String result = value == null ? "" : value.replace("\"", "");
                    if ("handled".equals(result)) return;
                    String url = webView.getUrl();
                    if (!isAtRoot(url) && webView.canGoBack()) { webView.goBack(); return; }
                    long now = System.currentTimeMillis();
                    if (now - lastBackAt < 2000L) { finish(); }
                    else {
                        lastBackAt = now;
                        Toast.makeText(MainActivity.this, "Press back again to exit", Toast.LENGTH_SHORT).show();
                    }
                });
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (intent != null && intent.getStringExtra("push_screen") != null) {
            pendingPushScreen = intent.getStringExtra("push_screen");
            dispatchPendingPush();
        }
    }

    private boolean isAtRoot(String url) {
        if (url == null) return true;
        if (!url.startsWith(HOME_URL)) return false;
        String hash = "";
        int h = url.indexOf('#');
        if (h >= 0) hash = url.substring(h);
        return hash.isEmpty() || "#home".equals(hash) || "#/home".equals(hash);
    }

    private void dispatchPendingPush() {
        if (pendingPushScreen == null || webView == null) return;
        String screen = pendingPushScreen.replaceAll("[^a-zA-Z0-9_:/.-]", "");
        pendingPushScreen = null;
        webView.evaluateJavascript("window.RPOpenPush && window.RPOpenPush('" + screen + "')", null);
    }

    private void handleMainFrameError() {
        if (!waking) {
            beginWaking();
            return;
        }
        mainFrameError = true;
        wakeHandler.removeCallbacks(startWakeAttempt);
        if (System.currentTimeMillis() - wakeStartedAt >= WAKE_TIMEOUT_MS || wakeAttempts >= 20) {
            showWakeTimeout();
        } else {
            wakeHandler.postDelayed(startWakeAttempt, WAKE_RETRY_DELAY_MS);
        }
    }

    private void beginWaking() {
        if (waking) return;
        waking = true;
        wakeTimedOut = false;
        mainFrameError = false;
        wakeStartedAt = System.currentTimeMillis();
        wakeAttempts = 0;
        wakeHandler.removeCallbacksAndMessages(null);

        loadingOverlay.setVisibility(View.VISIBLE);
        loadingBar.setVisibility(View.VISIBLE);
        statusText.setText("Waking up server, please wait...");
        statusText.setVisibility(View.VISIBLE);
        retryButton.setEnabled(true);
        retryButton.setVisibility(View.GONE);

        webView.loadUrl("about:blank");
        wakeHandler.postDelayed(startWakeAttempt, 2000L);
    }

    private void stopWaking() {
        waking = false;
        wakeTimedOut = false;
        mainFrameError = false;
        wakeHandler.removeCallbacksAndMessages(null);
        loadingOverlay.setVisibility(View.GONE);
        retryButton.setEnabled(true);
        retryButton.setText("Tap to retry");
        retryButton.setVisibility(View.GONE);
    }

    private void showWakeTimeout() {
        waking = false;
        wakeTimedOut = true;
        wakeHandler.removeCallbacksAndMessages(null);
        loadingOverlay.setVisibility(View.VISIBLE);
        loadingBar.setVisibility(View.GONE);
        statusText.setText("Server is taking too long.");
        statusText.setVisibility(View.VISIBLE);
        retryButton.setText("Tap to retry");
        retryButton.setEnabled(true);
        retryButton.setVisibility(View.VISIBLE);
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private void openImageChooser() {
        if (filePathCallback == null) return;

        Intent gallery = new Intent(Intent.ACTION_GET_CONTENT);
        gallery.addCategory(Intent.CATEGORY_OPENABLE);
        gallery.setType("image/*");
        Intent chooser = Intent.createChooser(gallery, "Select image");

        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA)
                == PackageManager.PERMISSION_GRANTED) {
            Intent camera = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
            if (camera.resolveActivity(getPackageManager()) != null) {
                try {
                    File photo = File.createTempFile("realplay_", ".jpg", getCacheDir());
                    cameraImageUri = FileProvider.getUriForFile(this,
                            "com.realplay.user.updateprovider", photo);
                    camera.putExtra(MediaStore.EXTRA_OUTPUT, cameraImageUri);
                    camera.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                            | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                    chooser.putExtra(Intent.EXTRA_INITIAL_INTENTS, new Intent[]{camera});
                } catch (Exception ignored) {
                    cameraImageUri = null;
                }
            }
        }

        try {
            startActivityForResult(chooser, REQUEST_FILE_CHOOSER);
        } catch (Exception e) {
            if (filePathCallback != null) filePathCallback.onReceiveValue(null);
            filePathCallback = null;
            cameraImageUri = null;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQUEST_FILE_CHOOSER) {
            Uri[] result = null;
            if (resultCode == RESULT_OK) {
                if (data != null && data.getData() != null) {
                    result = new Uri[]{data.getData()};
                } else if (cameraImageUri != null) {
                    result = new Uri[]{cameraImageUri};
                }
            }
            if (filePathCallback != null) filePathCallback.onReceiveValue(result);
            filePathCallback = null;
            cameraImageUri = null;
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        if (requestCode == REQUEST_CAMERA_PERMISSION) {
            openImageChooser();
            return;
        }
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
    }

    // Download APK from URL to app cache directory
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
        File apkFile = new File(cacheDir, "RealPlay-User-update.apk");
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

    // Verify SHA-256 checksum of the downloaded APK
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

    // Install APK using FileProvider + PackageInstaller / Intent.ACTION_VIEW
    private void installApk(File apkFile) {
        Uri apkUri = FileProvider.getUriForFile(this, "com.realplay.user.updateprovider", apkFile);
        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(apkUri, "application/vnd.android.package-archive");
        intent.setFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        startActivity(intent);
    }
}
