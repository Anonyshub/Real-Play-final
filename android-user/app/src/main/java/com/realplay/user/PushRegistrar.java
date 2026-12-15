package com.realplay.user;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Log;

import com.google.firebase.messaging.FirebaseMessaging;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

// Keeps the FCM device token on the native side. The page only hands us its
// signed-in JWT through the JavaScript bridge; the device token is never
// exposed to page JavaScript.
final class PushRegistrar {
    private static final String TAG = "PushRegistrar";
    private static final String PREFS = "rp_push";
    private static final String BASE = "https://realplay-5cui.onrender.com";
    private static final String CHANNEL = "realplay_high";

    private PushRegistrar() {}

    static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static String channelId() {
        return CHANNEL;
    }

    static void storeToken(Context c, String token) {
        if (token == null) return;
        prefs(c).edit().putString("fcm_token", token).apply();
    }

    // Called by the web page on login and logout.
    static void setAuthToken(Context c, String jwt) {
        final String clean = jwt == null ? "" : jwt.trim();
        final String old = prefs(c).getString("jwt", "");
        prefs(c).edit().putString("jwt", clean).apply();
        final String token = prefs(c).getString("fcm_token", "");
        if (clean.isEmpty()) {
            if (!token.isEmpty()) unregister(c, token, old);
            try { FirebaseMessaging.getInstance().unsubscribeFromTopic("all"); } catch (Exception ignored) {}
            return;
        }
        register(c, token);
        try { FirebaseMessaging.getInstance().subscribeToTopic("all"); } catch (Exception ignored) {}
    }

    static void register(Context c, String fcmToken) {
        final String jwt = prefs(c).getString("jwt", "");
        if (fcmToken == null || fcmToken.isEmpty() || jwt.isEmpty()) return;
        post(c, "/api/push/register", jwt, fcmToken);
    }

    static void unregister(Context c, String fcmToken, String jwt) {
        if (fcmToken == null || fcmToken.isEmpty()) return;
        final String use = jwt == null ? "" : jwt;
        if (use.isEmpty()) return;
        post(c, "/api/push/unregister", use, fcmToken);
    }

    private static void post(Context c, String path, String jwt, String fcmToken) {
        final Context app = c.getApplicationContext();
        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                URL url = new URL(BASE + path);
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("POST");
                conn.setConnectTimeout(12000);
                conn.setReadTimeout(12000);
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                conn.setRequestProperty("Authorization", "Bearer " + jwt);
                String body = "{\"token\":\"" + fcmToken.replace("\"", "") + "\"}";
                try (OutputStream out = conn.getOutputStream()) {
                    out.write(body.getBytes(StandardCharsets.UTF_8));
                }
                int code = conn.getResponseCode();
                if (code == 401) {
                    // Session ended elsewhere; keep the token for the next login.
                    Log.w(TAG, path + " returned 401");
                }
            } catch (Exception e) {
                Log.w(TAG, "push " + path + " failed: " + e.getMessage());
            } finally {
                if (conn != null) conn.disconnect();
            }
        }, "rp-push-register").start();
    }
}
