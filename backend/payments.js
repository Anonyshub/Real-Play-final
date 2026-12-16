'use strict';
// Tranz UPI adapter. No credential value is ever read into a log or response.
// The public docs confirm only POST /api/create-order (user_token, amount,
// order_id, customer_mobile, redirect_url), a webhook and an order-status
// endpoint. They do NOT document a sandbox base URL, test-key format, webhook
// signature scheme or status path, so unknown values must be configured
// explicitly and nothing is called until the live gate is open.

const crypto = require('crypto');

const PRESET_AMOUNTS = Object.freeze([10, 50, 100, 200, 500]);
const MIN_AMOUNT = 10;
const MAX_AMOUNT = 10000;
const FEE = 0;
const DEFAULT_CREATE_PATH = '/api/create-order';
const WEBHOOK_TTL_MS = 5 * 60 * 1000;

const env = (name) => {
  const v = process.env[name];
  return v === undefined || v === '' ? null : String(v);
};
const truthy = (name) => /^(1|true|yes|on)$/i.test(String(process.env[name] || ''));

function paymentsEnabled() { return truthy('PAYMENTS_ENABLED'); }
function liveGateOpen() { return truthy('PAYMENTS_LIVE'); }
function hasConfiguredLiveCredential() { return !!env('TRANZUPI_API_KEY'); }

// Treat the configured key as LIVE unless the provider has positively
// confirmed a sandbox/test key. Boot must refuse when that key is present but
// the statutory gate is closed.
function assertBootConfig() {
  if (hasConfiguredLiveCredential() && !liveGateOpen()) {
    throw new Error(
      'PAYMENTS GATE CLOSED: a Tranz UPI credential is configured but PAYMENTS_LIVE is not true. ' +
      'No payment call will be made. Set PAYMENTS_LIVE=true only after live payments are authorised.'
    );
  }
}

function providerConfig() {
  if (!paymentsEnabled()) return { available: false, reason: 'disabled', mode: null, baseUrl: null, key: null };
  if (liveGateOpen()) {
    const baseUrl = env('TRANZUPI_LIVE_BASE_URL');
    const key = env('TRANZUPI_API_KEY');
    if (!baseUrl || !key) return { available: false, reason: 'live_not_configured', mode: 'live', baseUrl: null, key: null };
    return { available: true, mode: 'live', baseUrl, key };
  }
  const baseUrl = env('TRANZUPI_SANDBOX_BASE_URL');
  const key = env('TRANZUPI_SANDBOX_API_KEY');
  if (!baseUrl || !key) return { available: false, reason: 'sandbox_not_configured', mode: 'sandbox', baseUrl: null, key: null };
  return { available: true, mode: 'sandbox', baseUrl, key };
}

function publicConfig() {
  const cfg = providerConfig();
  return {
    enabled: paymentsEnabled(),
    available: cfg.available,
    mode: cfg.mode,
    testMode: !liveGateOpen(),
    amounts: PRESET_AMOUNTS,
    minAmount: MIN_AMOUNT,
    maxAmount: MAX_AMOUNT,
    fee: FEE,
    statusConfigured: !!process.env.TRANZUPI_STATUS_PATH,
    liveGateOpen: liveGateOpen(),
  };
}

function cleanAmount(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= MIN_AMOUNT && n <= MAX_AMOUNT ? n : null;
}

async function providerRequest(cfg, path, body) {
  const url = new URL(path, cfg.baseUrl.replace(/\/?$/, '/')).toString();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(body || {})) {
      if (v !== undefined && v !== null) form.set(k, String(v));
    }
    form.set('user_token', cfg.key);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form.toString(),
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch (_) { parsed = null; }
    return { ok: res.ok, status: res.status, body: parsed };
  } finally {
    clearTimeout(timer);
  }
}

function parseCreateResponse(body) {
  const result = (body && (body.result || body.data)) || body || {};
  return {
    providerOrderId: sanitize(result.orderId || result.order_id || result.provider_order_id || null, 80),
    paymentUrl: sanitizeUrl(
      result.payment_url || result.paymentUrl || result.url || result.order_url ||
      (body && (body.payment_url || body.paymentUrl)) || null
    ),
  };
}

function sanitize(value, max = 120) {
  if (value === undefined || value === null) return null;
  return String(value).replace(/[^\w.\-:@/]/g, '').slice(0, max) || null;
}
function sanitizeUrl(value) {
  if (!value) return null;
  try {
    const u = new URL(String(value));
    return /^https?:$/.test(u.protocol) ? u.toString().slice(0, 500) : null;
  } catch (_) { return null; }
}

function parseStatusResponse(body) {
  const data = (body && (body.result || body.data)) || body || {};
  const status = String(data.status || '').trim().toLowerCase();
  return {
    status,
    amount: Number(data.amount),
    reference: sanitize(data.utr || data.transaction_id || data.provider_reference || data.orderId || null, 80),
    paidAt: data.paid_at || data.paidAt || null,
    rawStatus: status,
  };
}

function statusMeaning(status) {
  if (['paid', 'success', 'successful', 'completed', 'credited'].includes(status)) return 'paid';
  if (['failed', 'failure', 'expired', 'cancelled', 'canceled', 'rejected'].includes(status)) return 'failed';
  return 'pending';
}

function verifyWebhookSignature(rawBody, signature) {
  // Docs: application/x-www-form-urlencoded fields, ksort, join k=v with &,
  // HMAC-SHA256 with the API key, hex, header X-TranzUPI-Signature.
  const secret = env('TRANZUPI_WEBHOOK_SECRET') || env('TRANZUPI_API_KEY');
  if (!secret || !signature) return false;
  const fields = Object.fromEntries(new URLSearchParams(rawBody.toString('utf8')));
  const message = Object.keys(fields).sort().map((k) => k + '=' + fields[k]).join('&');
  const expected = crypto.createHmac('sha256', secret).update(message).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function webhookTimestampValid(payload) {
  const ts = payload && (payload.timestamp || payload.created_at || payload.createdAt);
  if (!ts) return true; // Docs do not define a timestamp; do not reject on that basis.
  const ms = Number(ts);
  const at = isNaN(ms) ? Date.parse(String(ts)) : (String(ts).length <= 10 ? ms * 1000 : ms);
  return !isNaN(at) && Math.abs(Date.now() - at) <= WEBHOOK_TTL_MS;
}

function webhookOrderId(payload) {
  return sanitize(
    (payload && (payload.order_id || payload.orderId || payload.client_order_id || (payload.data && payload.data.order_id))) || null,
    80
  );
}

module.exports = {
  PRESET_AMOUNTS,
  MIN_AMOUNT,
  MAX_AMOUNT,
  FEE,
  DEFAULT_CREATE_PATH,
  paymentsEnabled,
  liveGateOpen,
  hasConfiguredLiveCredential,
  assertBootConfig,
  providerConfig,
  publicConfig,
  cleanAmount,
  providerRequest,
  parseCreateResponse,
  parseStatusResponse,
  statusMeaning,
  verifyWebhookSignature,
  webhookTimestampValid,
  webhookOrderId,
};
