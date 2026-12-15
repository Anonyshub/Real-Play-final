'use strict';
// Firebase Cloud Messaging sender. Delivery failures are logged and returned,
// never thrown into the caller's request path: a push problem must not block
// releasing a room, declaring a result or broadcasting an announcement.

let _messaging = null;

function enabled() {
  if (/^(0|false|no|off)$/i.test(String(process.env.PUSH_ENABLED || ''))) return false;
  const backend = process.env.DATA_BACKEND || 'firestore';
  if (backend !== 'firestore') return false;
  return !!(process.env.FIREBASE_SERVICE_ACCOUNT || process.env.GOOGLE_APPLICATION_CREDENTIALS);
}

function messaging() {
  if (_messaging) return _messaging;
  // The Firestore driver owns app initialisation; booting it here guarantees a
  // single default app even when the first call is a push.
  const { boot } = require('./db/driver-firestore');
  boot();
  const { getMessaging } = require('firebase-admin/messaging');
  _messaging = getMessaging();
  return _messaging;
}

const INVALID_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/invalid-argument',
]);

function androidConfig() {
  return {
    priority: 'high',
    notification: {
      channelId: 'realplay_high',
      icon: 'ic_notification',
      color: '#4361FF',
      sound: 'default',
      defaultVibrateTimings: true,
    },
  };
}

function buildData(data) {
  const out = {};
  for (const [k, v] of Object.entries(data || {})) {
    if (v === undefined || v === null) continue;
    out[k] = String(v);
  }
  return out;
}

async function sendToTokens(tokens, payload = {}) {
  const list = [...new Set((tokens || []).filter(Boolean))];
  const result = { sent: 0, failed: 0, invalid: [], skipped: false };
  if (!list.length) return result;
  if (!enabled()) {
    result.skipped = true;
    return result;
  }

  try {
    const msg = messaging();
    const data = buildData(payload.data);
    for (let i = 0; i < list.length; i += 500) {
      const chunk = list.slice(i, i + 500);
      const message = {
        tokens: chunk,
        notification: { title: payload.title || 'Real-Play', body: payload.body || '' },
        data,
        android: androidConfig(),
      };
      if (payload.imageUrl) message.notification.imageUrl = payload.imageUrl;
      const res = await msg.sendEachForMulticast(message);
      result.sent += res.successCount;
      result.failed += res.failureCount;
      res.responses.forEach((r, idx) => {
        if (r.success) return;
        const code = r.error && r.error.code;
        if (INVALID_CODES.has(code)) result.invalid.push(chunk[idx]);
      });
    }
  } catch (e) {
    console.error('[PUSH] send failed:', e.message);
    result.failed += list.length - result.sent;
    result.error = true;
  }
  return result;
}

async function sendToTopic(topic, payload = {}) {
  if (!enabled()) return { sent: 0, failed: 0, skipped: true };
  try {
    const msg = messaging();
    await msg.send({
      topic,
      notification: { title: payload.title || 'Real-Play', body: payload.body || '' },
      data: buildData(payload.data),
      android: androidConfig(),
      ...(payload.imageUrl ? { notification: { title: payload.title || 'Real-Play', body: payload.body || '', imageUrl: payload.imageUrl } } : {}),
    });
    return { sent: 1, failed: 0 };
  } catch (e) {
    console.error('[PUSH] topic send failed:', e.message);
    return { sent: 0, failed: 1, error: true };
  }
}

module.exports = { enabled, sendToTokens, sendToTopic, INVALID_CODES };
