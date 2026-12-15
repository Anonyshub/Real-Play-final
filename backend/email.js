'use strict';
// Email delivery for verification codes and security notices.
//
// The app talks to one small provider interface: send({ to, subject, text, html }).
// Brevo is the production adapter; tests use an in-memory transport so no real
// message ever leaves the process. Nothing here logs a message body, a code or
// an API key.

const BREVO_ENDPOINT = 'https://api.brevo.com/v3/smtp/email';

// Deliberately small: the obvious burners people paste into signup forms.
// This is not trying to be an exhaustive anti-spam database.
const DISPOSABLE_DOMAINS = new Set([
  '10minutemail.com', '10minutemail.net', 'dispostable.com', 'fakeinbox.com',
  'getnada.com', 'guerrillamail.com', 'guerrillamail.net', 'maildrop.cc',
  'mailinator.com', 'mailnesia.com', 'sharklasers.com', 'tempmail.com',
  'tempmail.net', 'throwawaymail.com', 'trashmail.com', 'yopmail.com',
]);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;

class EmailError extends Error {
  constructor(code, message, status = 502) {
    super(message || code);
    this.code = code;
    this.status = status;
  }
}

function normalizeEmail(value) {
  return String(value == null ? '' : value).trim().toLowerCase();
}

function isDisposableEmail(email) {
  const domain = normalizeEmail(email).split('@')[1] || '';
  return DISPOSABLE_DOMAINS.has(domain);
}

function isValidEmail(value) {
  const email = normalizeEmail(value);
  if (!EMAIL_RE.test(email) || email.length > 254) return false;
  const at = email.lastIndexOf('@');
  if (at <= 0 || at === email.length - 1) return false;
  const local = email.slice(0, at);
  if (local.length > 64) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  if (email.includes('..')) return false;
  return !isDisposableEmail(email);
}

function maskEmail(value) {
  const email = normalizeEmail(value);
  if (!email || !email.includes('@')) return null;
  const [local, domain] = email.split('@');
  return (local ? local[0] : '') + '***@' + domain;
}

function createTestTransport(outbox) {
  return {
    name: 'test',
    async send(message) {
      outbox.push(Object.assign({}, message));
      return { ok: true, status: 200 };
    },
  };
}

function createBrevoTransport({ apiKey, senderEmail, senderName, fetchImpl, timeoutMs = 10000 }) {
  if (!apiKey) throw new EmailError('EMAIL_NOT_CONFIGURED', 'Email delivery is not configured yet.', 503);
  if (!senderEmail) throw new EmailError('EMAIL_NOT_CONFIGURED', 'Email sender is not configured yet.', 503);
  const doFetch = fetchImpl || global.fetch;
  if (typeof doFetch !== 'function') throw new EmailError('EMAIL_NOT_CONFIGURED', 'Email delivery is not available.', 503);
  const sender = { email: senderEmail, name: senderName || 'Real-Play' };

  return {
    name: 'brevo',
    async send(message) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
      let res;
      try {
        res = await doFetch(BREVO_ENDPOINT, {
          method: 'POST',
          headers: {
            'api-key': apiKey,
            accept: 'application/json',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            sender,
            to: [{ email: message.to }],
            subject: message.subject,
            htmlContent: message.html,
            textContent: message.text,
          }),
          signal: controller ? controller.signal : undefined,
        });
      } catch (e) {
        throw new EmailError('EMAIL_SEND_FAILED', 'Could not send the email right now. Try again.', 502);
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (!res || res.status >= 400) {
        // Never include the provider response body: it can echo the recipient
        // or message content back into an API response.
        throw new EmailError('EMAIL_SEND_FAILED', 'Could not send the email right now. Try again.', 502);
      }
      return { ok: true, status: res.status };
    },
  };
}

const state = {
  outbox: [],
  override: null,
};

function setEmailTransportForTests(transport) {
  state.override = transport || null;
}

function getEmailOutbox() {
  return state.outbox;
}

function clearEmailOutbox() {
  state.outbox.length = 0;
}

function getEmailTransport() {
  if (state.override) return state.override;
  if (String(process.env.EMAIL_TRANSPORT || '').toLowerCase() === 'test') {
    return createTestTransport(state.outbox);
  }
  const apiKey = process.env.BREVO_API_KEY;
  if (!apiKey) return null;
  return createBrevoTransport({
    apiKey,
    senderEmail: process.env.BREVO_SENDER_EMAIL,
    senderName: process.env.BREVO_SENDER_NAME,
  });
}

function emailConfigured() {
  if (state.override) return true;
  if (String(process.env.EMAIL_TRANSPORT || '').toLowerCase() === 'test') return true;
  return !!(process.env.BREVO_API_KEY && process.env.BREVO_SENDER_EMAIL);
}

async function sendEmail(message) {
  const transport = getEmailTransport();
  if (!transport) {
    throw new EmailError('EMAIL_NOT_CONFIGURED', 'Email delivery is not configured yet. Contact support.', 503);
  }
  return transport.send(message);
}

function otpEmail({ code, minutes = 5 }) {
  const subject = 'Your Real-Play verification code';
  const text = `Your Real-Play verification code is ${code}.\n\nIt expires in ${minutes} minutes and can be used once.\n\nIf you did not request this, you can ignore this email.`;
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:0 auto;color:#0B1F3F">`
    + `<h2 style="margin:0 0 12px;font-size:20px">Verify your email</h2>`
    + `<p style="margin:0 0 16px;color:#334155">Use this one-time code to continue with Real-Play.</p>`
    + `<div style="font-size:34px;letter-spacing:8px;font-weight:700;background:#F2F4F7;border-radius:12px;padding:18px 0;text-align:center">${code}</div>`
    + `<p style="margin:16px 0 0;color:#64748B;font-size:13px">It expires in ${minutes} minutes and can be used once. Check your spam folder if you did not see it.</p>`
    + `</div>`;
  return { subject, text, html };
}

function emailChangedEmail({ newEmail }) {
  const subject = 'Your Real-Play email was changed';
  const text = `The email on your Real-Play account is now ${newEmail}.\n\nIf you did not make this change, contact support immediately and reset your password.`;
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:0 auto;color:#0B1F3F">`
    + `<h2 style="margin:0 0 12px;font-size:20px">Email changed</h2>`
    + `<p style="color:#334155">The email on your Real-Play account is now <b>${newEmail}</b>.</p>`
    + `<p style="color:#64748B;font-size:13px">If you did not make this change, contact support immediately and reset your password.</p>`
    + `</div>`;
  return { subject, text, html };
}

function passwordChangedEmail() {
  const subject = 'Your Real-Play password was changed';
  const text = 'Your Real-Play password was changed and every other session was signed out.\n\nIf this was not you, contact support immediately.';
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:0 auto;color:#0B1F3F">`
    + `<h2 style="margin:0 0 12px;font-size:20px">Password changed</h2>`
    + `<p style="color:#334155">Your Real-Play password was changed and every other session was signed out.</p>`
    + `<p style="color:#64748B;font-size:13px">If this was not you, contact support immediately.</p>`
    + `</div>`;
  return { subject, text, html };
}

module.exports = {
  EmailError,
  normalizeEmail,
  isValidEmail,
  isDisposableEmail,
  maskEmail,
  createBrevoTransport,
  createTestTransport,
  setEmailTransportForTests,
  getEmailOutbox,
  clearEmailOutbox,
  emailConfigured,
  sendEmail,
  otpEmail,
  emailChangedEmail,
  passwordChangedEmail,
};
