/* Real-Play user app. Vanilla JS SPA for the Android WebView wrapper. */
(() => {
  'use strict';

  const API = location.origin;
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const authRoot = $('#authRoot');
  const appRoot = $('#appRoot');
  const overlayRoot = $('#overlayRoot');
  const toastRoot = $('#toastRoot');

  let token = localStorage.getItem('rp_token') || '';
  let user = safeJson(localStorage.getItem('rp_user')) || null;

  // Self-update: if server build differs, reload once (no loop).
  (async function checkBuild() {
    try {
      const r = await fetch('/api/health', { cache: 'no-store' });
      if (!r.ok) return;
      const d = await r.json();
      const server = String((d && d.build) || '');
      const local = String(window.__RP_BUILD__ || '');
      if (server && server !== 'dev' && local && server !== local) {
        const key = 'rp_reload_' + server;
        const last = Number(localStorage.getItem(key) || 0);
        if (!last || (Date.now() - last) > 30000) {
          localStorage.setItem(key, String(Date.now()));
          location.reload();
        }
      }
    } catch (_) {}
  })();
  const mem = new Map();
  let renderSeq = 0;
  let slideTimer = null;
  let sentinelObserver = null;

  const S = {
    settings: null,
    games: null,
    banners: null,
    contests: null,
    wallet: null,
    notifs: null,
  };
  let gState = null;
  let matchesTab = 'ongoing';
  let lbBy = 'earnings';
  let lbLimit = 10;
  let lobbyTimer = null;
  let lobbyState = null;
  let updateMandatory = false;
  let lastUpdateInfo = null;
  let paySelectedAmount = 100;
  let payActiveOrder = null;
  let payBusy = false;
  let payLastCheck = 0;
  let payPollTimer = null;
  let payPollDelay = 1500;
  let payPollUntil = 0;
  const PAY_POLL_WINDOW_MS = 3 * 60 * 1000;
  let matchDetail = null;
  let matchDetailJoined = false;
  let matchDetailOffset = 0;
  let countdownTimer = null;

  class ApiError extends Error {
    constructor(message, status = 0, data = null) {
      super(message);
      this.status = status;
      this.data = data;
    }
  }

  function safeJson(str) {
    try { return str ? JSON.parse(str) : null; } catch { return null; }
  }
  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function icon(name, cls = '') {
    return `<svg class="icon ${cls}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
  }
  function money(n) {
    const v = Number(n || 0);
    return v.toLocaleString('en-IN', { maximumFractionDigits: 2 }) + ' coins';
  }
  function imgUrl(url, width) {
    const raw = String(url || '').trim();
    if (!raw) return '';
    const m = raw.match(/^(https?:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\/)(.+)$/i);
    if (!m) return raw;
    const rest = m[2].replace(/^(f_auto,q_auto[^/]*,?w_\d+\/|f_auto,q_auto[^/]*\/|w_\d+\/)/, '');
    const w = Math.max(64, Math.min(1600, Number(width) || 800));
    return m[1] + `f_auto,q_auto,w_${w}/` + rest;
  }
  function initials(name) {
    const s = String(name || 'RP').trim().split(/\s+/).map((x) => x[0]).join('').slice(0, 2).toUpperCase();
    return s || 'RP';
  }
  const IST_FORMAT = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: true,
  });
  const IST_SHORT = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short',
  });
  function istParts(d) {
    return Object.fromEntries(IST_FORMAT.formatToParts(d).map((p) => [p.type, p.value]));
  }
  function toDate(value) {
    if (!value) return null;
    if (value instanceof Date) return value;
    const raw = String(value).trim();
    // Backend DTO strings are already rendered in India time.
    const local = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(raw);
    if (local) {
      return new Date(Date.UTC(
        Number(local[1]), Number(local[2]) - 1, Number(local[3]),
        Number(local[4]), Number(local[5]), Number(local[6] || 0)
      ) - (5 * 60 + 30) * 60 * 1000);
    }
    const d = new Date(raw);
    return isNaN(d.getTime()) ? null : d;
  }
  function fmtDateTime(value) {
    const d = toDate(value);
    if (!d) return 'Time to be announced';
    const p = istParts(d);
    return `${p.day}/${p.month}/${p.year} at ${p.hour}:${p.minute} ${p.dayPeriod}`;
  }
  function fmtDateShort(value) {
    const d = toDate(value);
    if (!d) return '';
    return Object.fromEntries(IST_SHORT.formatToParts(d).map((p) => [p.type, p.value])).day + ' ' +
      Object.fromEntries(IST_SHORT.formatToParts(d).map((p) => [p.type, p.value])).month;
  }

  async function request(path, { method = 'GET', body, auth = true } = {}) {
    const opts = { method, headers: {} };
    if (auth && token) opts.headers.Authorization = 'Bearer ' + token;
    if (body instanceof FormData) {
      opts.body = body;
    } else if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(API + path, opts);
    } catch (e) {
      throw new ApiError('Network issue. Check your connection and try again.', 0);
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (res.status === 401 && auth) {
      clearSession();
      if (appRoot && !appRoot.hidden) { renderAuth(); toast('Session expired. Please log in again.', 'error'); }
      throw new ApiError('Session expired. Please log in again.', 401);
    }
    if (!res.ok) {
      const msg = data && typeof data.error === 'string' ? data.error : 'Request failed. Please try again.';
      throw new ApiError(msg, res.status, data);
    }
    if (data && typeof data.error === 'string' && data.error) {
      throw new ApiError(data.error, res.status, data);
    }
    return data;
  }

  const LS_CACHE_PREFIX = 'rp_cache_';
  function cacheGet(key, maxAgeMs = 60000) {
    const hit = mem.get(key);
    if (hit && (Date.now() - hit.at) <= maxAgeMs) return hit.value;
    if (hit) mem.delete(key);
    try {
      const raw = localStorage.getItem(LS_CACHE_PREFIX + key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.at !== 'number') return null;
      if ((Date.now() - parsed.at) > maxAgeMs) return null;
      mem.set(key, { at: parsed.at, value: parsed.value });
      return parsed.value;
    } catch (_) { return null; }
  }
  function cacheGetStale(key, maxAgeMs = 5 * 60 * 1000) {
    const hit = mem.get(key);
    if (hit && (Date.now() - hit.at) <= maxAgeMs) return { value: hit.value, fresh: (Date.now() - hit.at) <= 60000, at: hit.at };
    try {
      const raw = localStorage.getItem(LS_CACHE_PREFIX + key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.at !== 'number') return null;
      if ((Date.now() - parsed.at) > maxAgeMs) return null;
      mem.set(key, { at: parsed.at, value: parsed.value });
      return { value: parsed.value, fresh: (Date.now() - parsed.at) <= 60000, at: parsed.at };
    } catch (_) { return null; }
  }
  function cacheSet(key, value) {
    const entry = { at: Date.now(), value };
    mem.set(key, entry);
    try { localStorage.setItem(LS_CACHE_PREFIX + key, JSON.stringify(entry)); } catch (_) {}
    return value;
  }
  function cacheDel(prefix) {
    for (const k of [...mem.keys()]) if (k.startsWith(prefix)) mem.delete(k);
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && k.startsWith(LS_CACHE_PREFIX + prefix)) localStorage.removeItem(k);
      }
    } catch (_) {}
  }

  async function getSettings(force) {
    if (force) return (S.settings = cacheSet('settings', await request('/api/settings', { auth: false })));
    if (S.settings) return S.settings;
    const stale = cacheGetStale('settings', 10 * 60 * 1000);
    if (stale && stale.value) {
      S.settings = stale.value;
      if (!stale.fresh) request('/api/settings', { auth: false }).then((v) => { S.settings = cacheSet('settings', v); }).catch(() => {});
      return S.settings;
    }
    return (S.settings = cacheSet('settings', await request('/api/settings', { auth: false })));
  }
  async function getGames(force) {
    if (force) return (S.games = cacheSet('games', await request('/api/games', { auth: false })));
    if (S.games) return S.games;
    const stale = cacheGetStale('games', 10 * 60 * 1000);
    if (stale && stale.value) {
      S.games = stale.value;
      if (!stale.fresh) request('/api/games', { auth: false }).then((v) => { S.games = cacheSet('games', v); }).catch(() => {});
      return S.games;
    }
    return (S.games = cacheSet('games', await request('/api/games', { auth: false })));
  }
  function depositsEnabled() {
    return !!(S.settings && S.settings.features && S.settings.features.manualDeposits === true);
  }
  function paymentsEnabled() {
    return !!(S.settings && S.settings.features && S.settings.features.paymentsEnabled === true);
  }
  function paymentsAvailable() {
    return !!(S.settings && S.settings.features && S.settings.features.paymentsAvailable === true);
  }
  function paymentsTestMode() {
    return !!(S.settings && S.settings.features && S.settings.features.paymentsTestMode === true);
  }
  function paymentAmounts() {
    const list = S.settings && S.settings.features && S.settings.features.paymentAmounts;
    return Array.isArray(list) && list.length ? list.filter((n) => Number.isInteger(n) && n > 0) : [10, 50, 100, 200, 500];
  }
  function paymentMin() {
    const v = S.settings && S.settings.features && S.settings.features.paymentMinAmount;
    return Number.isInteger(v) && v > 0 ? v : 10;
  }
  function paymentMax() {
    const v = S.settings && S.settings.features && S.settings.features.paymentMaxAmount;
    return Number.isInteger(v) && v > 0 ? v : 10000;
  }
  const SOCIAL_TYPES = [
    { key: 'youtube', label: 'YouTube', icon: 'share' },
    { key: 'instagram', label: 'Instagram', icon: 'share' },
    { key: 'facebook', label: 'Facebook', icon: 'share' },
    { key: 'x', label: 'X', icon: 'share' },
    { key: 'telegram', label: 'Telegram', icon: 'send' },
    { key: 'whatsapp', label: 'WhatsApp', icon: 'phone' },
    { key: 'discord', label: 'Discord', icon: 'share' },
    { key: 'website', label: 'Website', icon: 'share' },
  ];
  function socialRows() {
    const links = (S.settings && S.settings.socials) || {};
    return SOCIAL_TYPES.map((s) => {
      const raw = String(links[s.key] || '').trim();
      const available = /^https?:\/\//i.test(raw);
      return { key: s.key, label: s.label, icon: s.icon, href: available ? raw : '', available };
    });
  }
  function socialStripHtml() {
    const rows = socialRows().filter((r) => r.available);
    if (!rows.length) return '';
    return `<div class="lobby__socials"><small>Follow us</small><div class="lobby__social-links">${rows.map((r) => `<button class="btn btn--ghost btn--sm" data-action="open-social" data-url="${esc(r.href)}">${esc(r.label)}</button>`).join('')}</div></div>`;
  }
  function openSocial(url) {
    const target = String(url || '').trim();
    if (!/^(https?:\/\/|mailto:)/i.test(target)) return;
    try {
      if (window.RPAndroid && window.RPAndroid.openExternal) { window.RPAndroid.openExternal(target); return; }
    } catch (_) { /* browser fallback */ }
    try { window.open(target, '_blank', 'noopener'); }
    catch (_) { toast('Open this link from your browser.', 'error'); }
  }
  function payTestBanner() {
    return paymentsTestMode() ? '<div class="pay-test" role="status">Test mode: no real money</div>' : '';
  }
  function payWaitNotice() {
    return `<div class="pay-notice" role="status">${icon('alert')}<span><b>Coins may take some time to appear after payment.</b> Do not panic and do not press back — we add them to your wallet automatically. Keep this app open.</span></div>`;
  }
  function paySummary(amount) {
    const bal = Number((S.wallet && S.wallet.balance) || (user && user.wallet_balance) || 0);
    const fee = Number((S.settings && S.settings.features && S.settings.features.paymentFee) || 0);
    return `<div class="pay-summary">
      <div><span>Top-up</span><b class="num">${money(amount)}</b></div>
      <div><span>Convenience fee</span><b class="num">${money(fee)}</b></div>
      <div><span>Balance after</span><b class="num">${money(bal + amount)}</b></div>
    </div>`;
  }
  async function getBanners(force) {
    if (force) return (S.banners = cacheSet('banners', await request('/api/banners', { auth: false })));
    if (S.banners) return S.banners;
    const stale = cacheGetStale('banners', 10 * 60 * 1000);
    if (stale && stale.value) {
      S.banners = stale.value;
      if (!stale.fresh) request('/api/banners', { auth: false }).then((v) => { S.banners = cacheSet('banners', v); }).catch(() => {});
      return S.banners;
    }
    return (S.banners = cacheSet('banners', await request('/api/banners', { auth: false })));
  }
  async function getContests(force) {
    if (force) return (S.contests = cacheSet('contests', await request('/api/my/contests')));
    if (S.contests) return S.contests;
    const stale = cacheGetStale('contests', 5 * 60 * 1000);
    if (stale && stale.value) {
      S.contests = stale.value;
      if (!stale.fresh) request('/api/my/contests').then((v) => { S.contests = cacheSet('contests', v); }).catch(() => {});
      return S.contests;
    }
    return (S.contests = cacheSet('contests', await request('/api/my/contests')));
  }
  async function getWallet(force) {
    const applyWallet = (w) => {
      S.wallet = w;
      if (user) {
        user.wallet_balance = Number(w.balance || 0);
        localStorage.setItem('rp_user', JSON.stringify(user));
      }
      return w;
    };
    if (force) return applyWallet(cacheSet('wallet', await request('/api/my/wallet')));
    if (S.wallet) return S.wallet;
    const stale = cacheGetStale('wallet', 60 * 1000);
    if (stale && stale.value) {
      applyWallet(stale.value);
      if (!stale.fresh) request('/api/my/wallet').then((w) => { applyWallet(cacheSet('wallet', w)); }).catch(() => {});
      return S.wallet;
    }
    return applyWallet(cacheSet('wallet', await request('/api/my/wallet')));
  }
  async function getNotifs(force) {
    if (!force && S.notifs) return S.notifs;
    return (S.notifs = await request('/api/notifications'));
  }
  function referralEarnings() {
    const tx = (S.wallet && S.wallet.tx) || [];
    return tx.filter((t) => t.method === 'referral_bonus' && t.type === 'credit').reduce((a, t) => a + Number(t.amount || 0), 0);
  }
  function userStats() {
    const list = S.contests || [];
    const played = list.filter((t) => ['result', 'resulted'].includes(t.status));
    return {
      played: played.length,
      kills: played.reduce((a, t) => a + Number(t.my_kills || 0), 0),
      earning: played.reduce((a, t) => a + Number(t.my_prize || 0), 0),
    };
  }

  // ------------------------------------------------------------- app updates
  function installedVersionCode() {
    try {
      if (window.RPAndroid && window.RPAndroid.getVersionCode) {
        const n = Number(window.RPAndroid.getVersionCode());
        if (Number.isInteger(n) && n > 0) return n;
      }
    } catch { /* no native bridge */ }
    const m = /(?:RealPlayAndroid\/[\d.]+\s*)?UserApp\/(\d+)/.exec(navigator.userAgent);
    return m ? Number(m[1]) : 0;
  }
  function installedVersionName() {
    try {
      if (window.RPAndroid && window.RPAndroid.getVersionName) return String(window.RPAndroid.getVersionName() || '');
    } catch { /* no native bridge */ }
    return '';
  }
  async function checkUpdates(manual = false) {
    const code = installedVersionCode();
    if (!(code > 0)) {
      if (manual) toast('Unable to determine the installed version. Please update the app from the website.', 'error');
      return null;
    }
    try {
      const info = await request(`/api/update-check?app=user&versionCode=${encodeURIComponent(code)}`, { auth: false });
      lastUpdateInfo = info;
      if (info && info.updateAvailable) showUpdateDialog(info);
      else if (manual) toast((info && info.message) || "You're using the latest version.");
      return info;
    } catch (e) {
      if (manual) toast('Unable to check for updates right now. Check your connection and try again.', 'error');
      return null;
    }
  }
  function showUpdateDialog(info) {
    updateMandatory = !!info.mandatory;
    openSheet(`
      <h2>Update Available</h2>
      <p style="font-size:13px;color:var(--ink-2)">A new version of REAL PLAY is available. Please update the application to continue enjoying the latest improvements.</p>
      ${info.notes ? `<p class="subtle" style="font-size:12px">${esc(info.notes)}</p>` : ''}
      <p class="subtle num" style="font-size:11px">Version ${esc(info.versionName || info.version_name || '')} (code ${esc(info.availableVersionCode || info.versionCode || '')})</p>
      <div class="sheet__actions">
        <button class="btn btn--primary btn--full" data-action="update-now">UPDATE NOW</button>
        ${updateMandatory ? '' : '<button class="btn btn--ghost btn--full" data-action="update-later">LATER</button>'}
      </div>`, { center: true });
  }
  function openWebsiteDownload() {
    const url = location.origin + '/#download';
    try {
      if (window.RPAndroid && window.RPAndroid.openExternal) { window.RPAndroid.openExternal(url); return; }
    } catch { /* fall through */ }
    try { window.open(url, '_blank', 'noopener'); }
    catch { location.href = url; }
  }

  // ------------------------------------------------------------- feedback
  function toast(message, type = 'info') {
    const el = document.createElement('div');
    el.className = `toast${type === 'error' ? ' toast--error' : ''}`;
    el.innerHTML = `${icon(type === 'error' ? 'alert' : 'check-circle')}<span>${esc(message)}</span>`;
    toastRoot.appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; setTimeout(() => el.remove(), 220); }, 3200);
  }

  let sheetOpen = false;

  function openSheet(html, { center = false } = {}) {
    overlayRoot.innerHTML = `<div class="scrim is-open${center ? ' modal-center' : ''}" data-scrim><div class="sheet" role="dialog" aria-modal="true">${center ? '' : '<div class="sheet__grab"></div>'}${html}</div></div>`;
    // One history entry per open sheet, so Android Back and the browser back
    // button dismiss the sheet before they leave the screen behind it.
    if (!sheetOpen) {
      sheetOpen = true;
      try { history.pushState({ rpSheet: true }, ''); } catch { /* file url */ }
    }
    requestAnimationFrame(() => {
      const first = overlayRoot.querySelector('input, select, textarea, button');
      if (first && !center) first.focus({ preventScroll: true });
    });
  }
  function closeSheet({ fromPop = false } = {}) {
    overlayRoot.innerHTML = '';
    if (sheetOpen && !fromPop) {
      sheetOpen = false;
      try { history.back(); } catch { /* ignore */ }
      return;
    }
    sheetOpen = false;
  }
  window.addEventListener('popstate', (e) => {
    if (sheetOpen) { closeSheet({ fromPop: true }); return; }
    if (e.state && e.state.rpSheet) return;
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && sheetOpen && !updateMandatory) closeSheet();
  });

  function confirmSheet(title, text, confirmLabel, onConfirm) {
    openSheet(`
      <h2>${esc(title)}</h2>
      <p style="font-size:13px;color:var(--ink-2)">${esc(text)}</p>
      <div class="sheet__actions">
        <button class="btn btn--primary btn--full" data-action="modal-confirm">${esc(confirmLabel)}</button>
        <button class="btn btn--ghost btn--full" data-close>Cancel</button>
      </div>`, { center: true });
    overlayRoot.querySelector('[data-action="modal-confirm"]').addEventListener('click', () => {
      closeSheet();
      onConfirm();
    });
  }

  // ---------------------------------------------------------------- session
  function syncPushAuth() {
    try {
      if (window.RPAndroid && window.RPAndroid.setAuthToken) window.RPAndroid.setAuthToken(token || '');
    } catch { /* not running in the Android shell */ }
  }
  function setSession(newToken, newUser) {
    token = newToken;
    user = newUser;
    localStorage.setItem('rp_token', token);
    localStorage.setItem('rp_user', JSON.stringify(user));
    syncPushAuth();
  }
  // Identity edits are made in the admin app. Always take the authoritative
  // profile before showing account details so a changed name/email is visible
  // immediately instead of the stale localStorage copy.
  async function refreshUserProfile() {
    if (!token) return user;
    try {
      const p = await request('/api/my/profile');
      if (!p || !p.id) return user;
      setSession(token, { ...user, ...p, wallet_balance: p.wallet_balance });
      return user;
    } catch (_) { return user; }
  }
  function clearSession() {
    token = '';
    user = null;
    S.settings = null; S.games = null; S.banners = null; S.contests = null; S.wallet = null; S.notifs = null;
    mem.clear();
    regState = { step: 1, email: '', phone: '', username: '' };
    emailFlow = { mode: 'add', step: 1, address: '', forced: false, currentPassword: '' };
    forgotState = null;
    localStorage.removeItem('rp_token');
    localStorage.removeItem('rp_user');
    syncPushAuth();
  }
  function logout() {
    clearSession();
    renderAuth();
  }

  let pendingPushScreen = '';
  let authLang = localStorage.getItem('rp_lang') === 'hi' ? 'hi' : 'en';
  let regState = { step: 1, email: '', phone: '', username: '' };
  let emailFlow = { mode: 'add', step: 1, address: '', forced: false, currentPassword: '' };
  let forgotState = null;
  let prefillLoginPhone = '';

  const AUTH_I18N = {
    en: {
      tagline: 'Free Fire & BGMI scrims with published prize pools, released rooms and wallet payouts.',
      login: 'Log in', register: 'Create account', phone: 'Phone number', phonePh: '10-digit mobile number',
      password: 'Password', passwordPh: 'Your password', loginBtn: 'Log in', forgot: 'Forgot password?',
      username: 'Username', usernamePh: 'Shown on leaderboards', email: 'Email', emailPh: 'you@example.com',
      regPassPh: 'At least 8 characters', referral: 'Referral code (optional)', referralPh: "Friend's referral code",
      sendCode: 'Send code to my email',
      regNote: 'We send a 6-digit code to your email. Your account is created only after the code is verified.',
      checkEmail: 'Check your email', sentTo: 'We sent a 6-digit code to', createBtn: 'Create account',
      resend: 'Resend code', spam: "Didn't see it? Check your spam folder before requesting another code.",
      foot: 'By continuing you agree to fair play. One account per player.',
      loggingIn: 'Logging in…', sending: 'Sending…', creating: 'Creating account…', verifying: 'Verifying…',
      codeSent: 'Code sent. Check your inbox.', resendIn: 'Resend in {s}s',
      enterValidPhone: 'Enter a valid 10-digit mobile number.', enterValidEmail: 'Enter a valid email address.',
      weakPassword: 'Password must be at least 8 characters.', usernameRule: 'Username must be 3-24 characters.',
      enterCode: 'Enter the 6-digit code from your email.', enterPassword: 'Enter your password.',
      resetTitle: 'Reset password', resetBody: 'Enter the phone number or username on your account and its verified email. We only send a code when both match.',
      phoneOrUsername: 'Phone or username', phoneOrUsernamePh: 'Registered phone or username',
      sendReset: 'Send reset code', resetSent: 'If those details match, a code is on its way. Check spam too.',
      verifyReset: 'Verify code', resetPassword: 'Set new password', newPassword: 'New password',
      confirmPassword: 'Confirm new password', resetDone: 'Password reset. Log in with your new password.',
      supportReset: 'No access to that email? Contact support to reset your password.',
      passwordMismatch: 'The new passwords do not match.',
      currentPassword: 'Current password', newEmail: 'New email', changeEmailTitle: 'Change email',
      changeEmailBody: 'Confirm your current password, then verify the new inbox. Other devices are signed out.',
      sendChangeCode: 'Send code to new email', changeEmailDone: 'Email changed. Other devices were signed out.',
      addEmailTitle: 'Add your email', addEmailBody: 'Your email secures password resets and match alerts. Verify it once to continue.',
      addEmailHero: 'We never show your email to other players.', emailRequired: 'Email is required to use Real-Play.',
      later: 'Later', signOut: 'Sign out', emailVerified: 'Verified', notVerified: 'Not verified',
      changeEmail: 'Change email', addEmail: 'Add email', verifyEmail: 'Verify email', saving: 'Saving…',
      codeSentTo: 'Code sent to', back: 'Back'
    },
    hi: {
      tagline: 'पब्लिश्ड प्राइज़ पूल, रिलीज़ किए गए रूम और वॉलेट पेआउट के साथ Free Fire और BGMI स्क्रिम।',
      login: 'लॉग इन', register: 'खाता बनाएं', phone: 'मोबाइल नंबर', phonePh: '10 अंकों का मोबाइल नंबर',
      password: 'पासवर्ड', passwordPh: 'आपका पासवर्ड', loginBtn: 'लॉग इन करें', forgot: 'पासवर्ड भूल गए?',
      username: 'यूज़रनेम', usernamePh: 'लीडरबोर्ड पर दिखेगा', email: 'ईमेल', emailPh: 'you@example.com',
      regPassPh: 'कम से कम 8 अक्षर', referral: 'रेफरल कोड (वैकल्पिक)', referralPh: 'दोस्त का रेफरल कोड',
      sendCode: 'ईमेल पर कोड भेजें',
      regNote: 'हम आपके ईमेल पर 6 अंकों का कोड भेजेंगे। कोड सही होने के बाद ही खाता बनेगा।',
      checkEmail: 'अपना ईमेल देखें', sentTo: '6 अंकों का कोड भेजा गया:', createBtn: 'खाता बनाएं',
      resend: 'कोड फिर भेजें', spam: 'ईमेल न दिखे तो स्पैम फ़ोल्डर देखें, फिर नया कोड मांगें।',
      foot: 'आगे बढ़ने पर आप फेयर प्ले से सहमत हैं। एक खिलाड़ी, एक खाता।',
      loggingIn: 'लॉग इन हो रहा है…', sending: 'भेजा जा रहा है…', creating: 'खाता बन रहा है…', verifying: 'जांच हो रही है…',
      codeSent: 'कोड भेज दिया गया। इनबॉक्स देखें।', resendIn: '{s} सेकंड में फिर भेजें',
      enterValidPhone: 'सही 10 अंकों का मोबाइल नंबर डालें।', enterValidEmail: 'सही ईमेल पता डालें।',
      weakPassword: 'पासवर्ड कम से कम 8 अक्षर का होना चाहिए।', usernameRule: 'यूज़रनेम 3-24 अक्षरों का होना चाहिए।',
      enterCode: 'ईमेल पर आया 6 अंकों का कोड डालें।', enterPassword: 'अपना पासवर्ड डालें।',
      resetTitle: 'पासवर्ड रीसेट करें', resetBody: 'खाते का मोबाइल नंबर या यूज़रनेम और उसका वेरिफाइड ईमेल डालें। दोनों मिलने पर ही कोड भेजा जाएगा।',
      phoneOrUsername: 'मोबाइल या यूज़रनेम', phoneOrUsernamePh: 'रजिस्टर्ड मोबाइल या यूज़रनेम',
      sendReset: 'रीसेट कोड भेजें', resetSent: 'जानकारी मिलने पर कोड भेजा जाएगा। स्पैम भी देखें।',
      verifyReset: 'कोड जांचें', resetPassword: 'नया पासवर्ड सेट करें', newPassword: 'नया पासवर्ड',
      confirmPassword: 'नया पासवर्ड दोबारा', resetDone: 'पासवर्ड रीसेट हो गया। नए पासवर्ड से लॉग इन करें।',
      supportReset: 'ईमेल तक पहुंच नहीं है? पासवर्ड रीसेट के लिए सपोर्ट से संपर्क करें।',
      passwordMismatch: 'नए पासवर्ड मेल नहीं खाते।',
      currentPassword: 'मौजूदा पासवर्ड', newEmail: 'नया ईमेल', changeEmailTitle: 'ईमेल बदलें',
      changeEmailBody: 'मौजूदा पासवर्ड डालें, फिर नए ईमेल पर कोड जांचें। दूसरे डिवाइस साइन आउट हो जाएंगे।',
      sendChangeCode: 'नए ईमेल पर कोड भेजें', changeEmailDone: 'ईमेल बदल गया। दूसरे डिवाइस साइन आउट हो गए।',
      addEmailTitle: 'अपना ईमेल जोड़ें', addEmailBody: 'ईमेल से पासवर्ड रीसेट और मैच अलर्ट सुरक्षित रहते हैं। आगे बढ़ने के लिए इसे वेरिफाई करें।',
      addEmailHero: 'आपका ईमेल दूसरे खिलाड़ियों को कभी नहीं दिखता।', emailRequired: 'Real-Play इस्तेमाल करने के लिए ईमेल जरूरी है।',
      later: 'बाद में', signOut: 'साइन आउट', emailVerified: 'वेरिफाइड', notVerified: 'वेरिफाइड नहीं',
      changeEmail: 'ईमेल बदलें', addEmail: 'ईमेल जोड़ें', verifyEmail: 'ईमेल वेरिफाई करें', saving: 'सेव हो रहा है…',
      codeSentTo: 'कोड भेजा गया:', back: 'वापस'
    }
  };
  function t(key, vars) {
    const pack = AUTH_I18N[authLang] || AUTH_I18N.en;
    let s = pack[key] || AUTH_I18N.en[key] || key;
    if (vars) Object.keys(vars).forEach((k) => { s = s.replace('{' + k + '}', String(vars[k])); });
    return s;
  }
  function applyAuthLang() {
    document.documentElement.lang = authLang === 'hi' ? 'hi' : 'en';
    $$('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
    $$('[data-i18n-ph]').forEach((el) => { el.placeholder = t(el.dataset.i18nPh); });
    const toggle = $('[data-action="toggle-lang"]');
    if (toggle) toggle.textContent = authLang === 'hi' ? 'English' : 'हिंदी';
  }
  function setError(id, message) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = message || '';
    el.hidden = !message;
  }
  function clearErrors() { ['loginError', 'regError1', 'regError2'].forEach((id) => setError(id, '')); }
  function readOtp(id) {
    const row = document.getElementById(id);
    if (!row) return '';
    return $$('.otp-box', row).map((i) => i.value.replace(/\D/g, '')).join('');
  }
  function otpBoxes() {
    return Array.from({ length: 6 }, (_, i) =>
      `<input class="otp-box" inputmode="numeric" maxlength="1" aria-label="Digit ${i + 1}"${i === 0 ? ' autocomplete="one-time-code"' : ''}>`
    ).join('');
  }
  function clearOtp(id) {
    const row = document.getElementById(id);
    if (row) $$('.otp-box', row).forEach((i) => { i.value = ''; });
  }
  function focusOtp(id, index = 0) {
    const row = document.getElementById(id);
    if (!row) return;
    const boxes = $$('.otp-box', row);
    const box = boxes[Math.max(0, Math.min(index, boxes.length - 1))];
    if (box) box.focus({ preventScroll: true });
  }
  function fillOtp(id, text) {
    const digits = String(text || '').replace(/\D/g, '').slice(0, 6);
    const row = document.getElementById(id);
    if (!row) return;
    const boxes = $$('.otp-box', row);
    boxes.forEach((b, i) => { b.value = digits[i] || ''; });
    focusOtp(id, Math.min(digits.length, 5));
  }
  function beginCooldown(button, seconds, idleLabel) {
    if (!button) return;
    if (button._cd) clearInterval(button._cd);
    let left = Math.max(0, Math.ceil(Number(seconds) || 0));
    const tick = () => {
      if (left <= 0) {
        clearInterval(button._cd);
        button.disabled = false;
        button.textContent = idleLabel;
        return;
      }
      button.disabled = true;
      button.textContent = t('resendIn', { s: left });
      left--;
    };
    tick();
    button._cd = setInterval(tick, 1000);
  }
  function setButton(button, busy, label) {
    if (!button) return;
    button.disabled = busy;
    button.textContent = label;
  }
  function showRegStep(step) {
    regState.step = step;
    $$('[data-reg-step]').forEach((el) => {
      const on = Number(el.dataset.regStep) === step;
      el.hidden = !on;
      el.style.display = on ? 'grid' : 'none';
    });
  }

  function renderAuth() {
    appRoot.hidden = true;
    appRoot.innerHTML = '';
    appRoot.classList.remove('is-forced');
    authRoot.hidden = false;
    closeSheet();
    // The auth markup lives in index.html so it paints before app.js loads.
    const loginForm = $('#loginForm');
    const regForm = $('#registerForm');
    if (loginForm) { loginForm.reset(); loginForm.style.display = 'grid'; }
    if (regForm) { regForm.reset(); regForm.style.display = 'none'; }
    if (prefillLoginPhone) {
      const phoneInput = $('#loginPhone');
      if (phoneInput) phoneInput.value = prefillLoginPhone;
      prefillLoginPhone = '';
    }
    clearErrors();
    clearOtp('regOtpRow');
    regState = { step: 1, email: '', phone: '', username: '' };
    showRegStep(1);
    const echo = $('#regEmailEcho');
    if (echo) echo.textContent = '';
    const tabs = $$('[data-auth-tab]');
    tabs.forEach((b) => b.classList.toggle('is-active', b.dataset.authTab === 'login'));
    applyAuthLang();
  }

  async function doLogin(form) {
    const fd = new FormData(form);
    const phone = String(fd.get('phone') || '').trim();
    const password = String(fd.get('password') || '');
    setError('loginError', '');
    if (phone.length !== 10) { setError('loginError', t('enterValidPhone')); return; }
    if (!password) { setError('loginError', t('enterPassword')); return; }
    const btn = form.querySelector('button[type="submit"]');
    setButton(btn, true, t('loggingIn'));
    try {
      const r = await request('/api/login', { method: 'POST', auth: false, body: { phone, password } });
      setSession(r.token, r.user);
      authRoot.hidden = true;
      showApp();
      checkUpdates();
      if (r.user && r.user.must_change_password) {
        navigate('page/change-password');
        toast('Set a new password to continue.');
      } else if (r.user && r.user.must_add_email && !r.user.allow_email_skip) {
        navigate('page/add-email');
        toast(t('emailRequired'));
      } else if (pendingPushScreen) {
        const to = pendingPushScreen;
        pendingPushScreen = '';
        navigate(to);
      } else if (!location.hash || location.hash === '#login') location.hash = '#home';
      else route();
    } catch (e) {
      setError('loginError', e.message);
    } finally {
      setButton(btn, false, t('loginBtn'));
    }
  }

  async function sendRegisterCode(button) {
    const email = String(($('#regEmail') || {}).value || '').trim();
    const phone = String(($('#regPhone') || {}).value || '').trim();
    const username = String(($('#regUser') || {}).value || '').trim();
    const password = String(($('#regPass') || {}).value || '');
    setError('regError1', '');
    setError('regError2', '');
    if (username.length < 3 || username.length > 24) { setError('regError1', t('usernameRule')); return; }
    if (!/^[6-9]\d{9}$/.test(phone)) { setError('regError1', t('enterValidPhone')); return; }
    if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) { setError('regError1', t('enterValidEmail')); return; }
    if (password.length < 8) { setError('regError1', t('weakPassword')); return; }
    const isResend = regState.step === 2;
    setButton(button, true, t('sending'));
    try {
      const r = await request('/api/send-otp', {
        method: 'POST', auth: false,
        body: { email, phone, username, purpose: 'register' },
      });
      regState = { step: 2, email, phone, username };
      const echo = $('#regEmailEcho');
      if (echo) echo.textContent = email;
      showRegStep(2);
      clearOtp('regOtpRow');
      focusOtp('regOtpRow', 0);
      const resend = $('#regResend');
      beginCooldown(resend, r.resend_after_seconds || 60, t('resend'));
      toast(t('codeSent'));
    } catch (e) {
      if (isResend) {
        setError('regError2', e.message);
        const wait = e.data && e.data.retry_after_seconds;
        if (wait) beginCooldown(button, wait, t('resend'));
      } else {
        setError('regError1', e.message);
      }
    } finally {
      if (!(isResend && button.disabled)) setButton(button, false, t('sendCode'));
    }
  }

  async function doRegister(form) {
    const code = readOtp('regOtpRow');
    setError('regError2', '');
    if (code.length !== 6) { setError('regError2', t('enterCode')); focusOtp('regOtpRow', 0); return; }
    const username = String(($('#regUser') || {}).value || '').trim();
    const phone = String(($('#regPhone') || {}).value || '').trim();
    const email = String(($('#regEmail') || {}).value || '').trim();
    const password = String(($('#regPass') || {}).value || '');
    const referral = String(($('#regRef') || {}).value || '').trim();
    const btn = form.querySelector('button[type="submit"]');
    setButton(btn, true, t('creating'));
    try {
      const r = await request('/api/register', {
        method: 'POST', auth: false,
        body: { phone, username, email, password, referral_code: referral || undefined, otp: code },
      });
      setSession(r.token, r.user);
      authRoot.hidden = true;
      showApp();
      checkUpdates();
      if (!location.hash || location.hash === '#login') location.hash = '#home'; else route();
      toast('Account created.');
    } catch (e) {
      setError('regError2', e.message);
      if (e.data && e.data.code === 'OTP_INVALID') { clearOtp('regOtpRow'); focusOtp('regOtpRow', 0); }
    } finally {
      setButton(btn, false, t('createBtn'));
    }
  }

  // ------------------------------------------------------------- forgot flow
  function openForgot() {
    forgotState = { step: 1, method: '', email: '', phone: '', username: '', token: '', resendAfter: 60 };
    renderForgotSheet();
  }
  function resetError(id) { setError(id, ''); }
  function renderForgotSheet() {
    const s = forgotState;
    if (!s) return;
    if (s.step === 1) {
      openSheet(`
        <h2>${esc(t('resetTitle'))}</h2>
        <p style="font-size:12px;color:var(--ink-3);margin:0 0 12px;line-height:1.5">${esc(t('resetBody'))}</p>
        <div style="display:grid;gap:10px">
          <div class="field"><label for="fpId">${esc(t('phoneOrUsername'))}</label><input class="input" id="fpId" autocomplete="username" placeholder="${esc(t('phoneOrUsernamePh'))}"></div>
          <div class="field"><label for="fpEmail">${esc(t('email'))}</label><input class="input" id="fpEmail" type="email" inputmode="email" autocomplete="email" placeholder="${esc(t('emailPh'))}"></div>
          <p class="form-error" id="fpError" role="alert" hidden></p>
          <button class="btn btn--dark btn--full" type="button" data-action="fp-send">${esc(t('sendReset'))}</button>
          <p class="auth__note">${esc(t('supportReset'))}</p>
          <button class="btn btn--ghost btn--full" type="button" data-close>${esc(t('back'))}</button>
        </div>`);
      const idInput = $('#fpId');
      if (idInput && s.method) idInput.value = s.method === 'phone' ? s.phone : s.username;
      const emailInput = $('#fpEmail');
      if (emailInput && s.email) emailInput.value = s.email;
      return;
    }
    if (s.step === 2) {
      openSheet(`
        <h2>${esc(t('checkEmail'))}</h2>
        <p style="font-size:12px;color:var(--ink-3);margin:0 0 10px;line-height:1.5">${esc(t('resetSent'))}</p>
        <p class="auth__note" style="margin-bottom:10px"><span>${esc(t('sentTo'))}</span> <strong>${esc(s.email)}</strong></p>
        <div class="otp-row" id="fpOtpRow" role="group" aria-label="Verification code">
          ${otpBoxes()}
        </div>
        <p class="form-error" id="fpError2" role="alert" hidden style="margin-top:10px"></p>
        <div style="display:grid;gap:8px;margin-top:12px">
          <button class="btn btn--primary btn--full" type="button" data-action="fp-verify">${esc(t('verifyReset'))}</button>
          <button class="btn btn--ghost btn--full" type="button" data-action="fp-resend" id="fpResend">${esc(t('resend'))}</button>
          <button class="btn btn--ghost btn--full" type="button" data-action="fp-back">${esc(t('back'))}</button>
        </div>
        <p class="auth__note" style="margin-top:10px">${esc(t('spam'))}</p>
        <p class="auth__note">${esc(t('supportReset'))}</p>`);
      focusOtp('fpOtpRow', 0);
      const resend = $('#fpResend');
      if (resend && s.resendLeft > 0) beginCooldown(resend, s.resendLeft, t('resend'));
      return;
    }
    openSheet(`
      <h2>${esc(t('resetPassword'))}</h2>
      <p style="font-size:12px;color:var(--ink-3);margin:0 0 12px">${esc(t('resetBody'))}</p>
      <div style="display:grid;gap:10px">
        <div class="field"><label for="fpPass">${esc(t('newPassword'))}</label><input class="input" id="fpPass" type="password" autocomplete="new-password" minlength="8" placeholder="${esc(t('regPassPh'))}"></div>
        <div class="field"><label for="fpPass2">${esc(t('confirmPassword'))}</label><input class="input" id="fpPass2" type="password" autocomplete="new-password" minlength="8" placeholder="${esc(t('confirmPassword'))}"></div>
        <p class="form-error" id="fpError3" role="alert" hidden></p>
        <button class="btn btn--primary btn--full" type="button" data-action="fp-reset">${esc(t('resetPassword'))}</button>
        <button class="btn btn--ghost btn--full" type="button" data-action="fp-back">${esc(t('back'))}</button>
      </div>`);
  }
  async function sendForgotCode(button) {
    const id = String(($('#fpId') || {}).value || '').trim();
    const email = String(($('#fpEmail') || {}).value || '').trim();
    setError('fpError', '');
    if (!id) { setError('fpError', t('phoneOrUsername')); return; }
    if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) { setError('fpError', t('enterValidEmail')); return; }
    const isPhone = /^[6-9]\d{9}$/.test(id);
    forgotState.phone = isPhone ? id : '';
    forgotState.username = isPhone ? '' : id;
    forgotState.method = isPhone ? 'phone' : 'username';
    forgotState.email = email;
    setButton(button, true, t('sending'));
    try {
      const r = await request('/api/forgot-password', {
        method: 'POST', auth: false,
        body: { phone: forgotState.phone || undefined, username: forgotState.username || undefined, email },
      });
      forgotState.step = 2;
      forgotState.resendLeft = r.resend_after_seconds || 60;
      renderForgotSheet();
      toast(t('resetSent'));
    } catch (e) {
      setError('fpError', e.message);
    } finally {
      setButton(button, false, t('sendReset'));
    }
  }
  async function verifyForgotCode(button) {
    const code = readOtp('fpOtpRow');
    setError('fpError2', '');
    if (code.length !== 6) { setError('fpError2', t('enterCode')); return; }
    setButton(button, true, t('verifying'));
    try {
      const r = await request('/api/verify-reset-otp', {
        method: 'POST', auth: false,
        body: {
          phone: forgotState.phone || undefined,
          username: forgotState.username || undefined,
          email: forgotState.email,
          otp: code,
        },
      });
      forgotState.token = r.reset_token;
      forgotState.step = 3;
      renderForgotSheet();
    } catch (e) {
      setError('fpError2', e.message);
      if (e.data && e.data.code === 'OTP_INVALID') { clearOtp('fpOtpRow'); focusOtp('fpOtpRow', 0); }
    } finally {
      setButton(button, false, t('verifyReset'));
    }
  }
  async function resetForgotPassword(button) {
    const next = String(($('#fpPass') || {}).value || '');
    const confirm = String(($('#fpPass2') || {}).value || '');
    setError('fpError3', '');
    if (next.length < 8) { setError('fpError3', t('weakPassword')); return; }
    if (next !== confirm) { setError('fpError3', t('passwordMismatch')); return; }
    setButton(button, true, t('saving'));
    try {
      await request('/api/reset-password', {
        method: 'POST', auth: false,
        body: { reset_token: forgotState.token, new_password: next },
      });
      const phone = forgotState.phone;
      forgotState = null;
      prefillLoginPhone = phone || '';
      closeSheet();
      $$('[data-auth-tab]').forEach((b) => b.classList.toggle('is-active', b.dataset.authTab === 'login'));
      $('#loginForm').style.display = 'grid';
      $('#registerForm').style.display = 'none';
      if (phone) $('#loginPhone').value = phone;
      toast(t('resetDone'));
    } catch (e) {
      setError('fpError3', e.message);
    } finally {
      setButton(button, false, t('resetPassword'));
    }
  }

  // ------------------------------------------------------------------ app
  function showApp() {
    authRoot.hidden = true;
    appRoot.hidden = false;
    appRoot.innerHTML = `
      <div id="viewRoot"></div>
      <nav class="bottom-nav" aria-label="Main navigation">
        <button class="nav-item" data-nav="home" data-action="go" data-to="home">${icon('home')}<span>Home</span></button>
        <button class="nav-item" data-nav="matches" data-action="go" data-to="matches/ongoing">${icon('calendar')}<span>Matches</span></button>
        <button class="nav-item" data-nav="earn" data-action="go" data-to="earn">${icon('gift')}<span>Earn</span></button>
        <button class="nav-item" data-nav="leaderboard" data-action="go" data-to="leaderboard">${icon('trophy')}<span>Leaderboard</span></button>
        <button class="nav-item" data-nav="menu" data-action="go" data-to="menu">${icon('menu')}<span>Menu</span></button>
      </nav>`;
    setupPullToRefresh();
  }

  function parseHash() {
    const raw = (location.hash || '#home').replace(/^#\/?/, '');
    const [pathPart, queryPart] = raw.split('?');
    const parts = pathPart.split('/').filter(Boolean);
    const query = new URLSearchParams(queryPart || '');
    return { path: parts[0] || 'home', param: parts[1] || '', query };
  }
  function navigate(to) {
    const target = '#' + to;
    if (location.hash === target) { route(); return; }
    location.hash = target;
  }
  function setNavActive(path) {
    const map = { home: 'home', game: 'home', match: 'matches', results: 'matches', lobby: 'matches', matches: 'matches', earn: 'earn', leaderboard: 'leaderboard', menu: 'menu', page: 'menu' };
    const active = map[path] || '';
    $$('.nav-item').forEach((b) => b.classList.toggle('is-active', b.dataset.nav === active));
  }

  function showFatal(container, message, retryAction = 'retry') {
    container.innerHTML = `<div class="view view--dark">
      <div class="top"><button class="top__back" data-action="back" aria-label="Back">${icon('back')}</button><h1>Something went wrong</h1></div>
      <div class="empty">
        <div class="empty__icon">${icon('alert')}</div>
        <h3>Could not load this screen</h3>
        <p>${esc(message)}</p>
        <button class="btn btn--primary" data-action="${retryAction}">Try again</button>
      </div>
    </div>`;
  }

  async function route() {
    if (!token || !user) { renderAuth(); return; }
    appRoot.hidden = false;
    authRoot.hidden = true;
    if (!appRoot.querySelector('#viewRoot')) showApp();
    const seq = ++renderSeq;
    if (slideTimer) { clearInterval(slideTimer); slideTimer = null; }
    if (lobbyTimer) { clearInterval(lobbyTimer); lobbyTimer = null; }
    if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
    if (sentinelObserver) { sentinelObserver.disconnect(); sentinelObserver = null; }
    const { path, param, query } = parseHash();
    const viewRoot = $('#viewRoot');
    setNavActive(path);
    window.scrollTo(0, 0);
    appRoot.classList.remove('is-forced');
    if (user && user.must_change_password && !(path === 'page' && param === 'change-password')) {
      try { history.replaceState({ rpForced: true }, '', '#page/change-password'); } catch { /* file url */ }
      renderChangePassword(viewRoot, seq, true);
      return;
    }
    if (user && user.must_add_email && !user.allow_email_skip) {
      if (!(path === 'page' && param === 'add-email')) {
        try { history.replaceState({ rpForced: true }, '', '#page/add-email'); } catch { /* file url */ }
      }
      emailFlow.forced = true;
      appRoot.classList.add('is-forced');
      renderAddEmail(viewRoot, seq, true);
      return;
    }

    try {
      if (path === 'home') await renderHome(viewRoot, seq);
      else if (path === 'game') await renderGame(viewRoot, seq, param);
      else if (path === 'match') await renderMatchDetail(viewRoot, seq, param);
      else if (path === 'results') await renderResultsDetail(viewRoot, seq, param);
      else if (path === 'lobby') await renderLobby(viewRoot, seq, param);
      else if (path === 'matches') await renderMatches(viewRoot, seq, param || matchesTab);
      else if (path === 'earn') await renderEarn(viewRoot, seq);
      else if (path === 'leaderboard') await renderLeaderboard(viewRoot, seq);
      else if (path === 'menu') await renderMenu(viewRoot, seq);
      else if (path === 'page') await renderPage(viewRoot, seq, param, query);
      else { navigate('home'); }
    } catch (e) {
      if (seq !== renderSeq) return;
      if (e.status === 401) return;
      showFatal(viewRoot, e.message || 'Could not load this screen.');
    }
  }

  // --------------------------------------------------------------- skeletons
  function skeletonHome() {
    return `<div class="view">
      <header class="home-head"><div class="home-head__row">
        <div class="skeleton" style="width:40px;height:40px;border-radius:50%"></div>
        <div class="sk-row" style="flex:1"><div class="skeleton sk-line" style="width:54%"></div><div class="skeleton sk-line" style="width:36%;height:16px"></div></div>
        <div class="skeleton" style="width:76px;height:34px;border-radius:999px"></div>
        <div class="skeleton" style="width:40px;height:40px;border-radius:50%"></div>
      </div></header>
      <div style="margin:16px"><div class="skeleton" style="height:54px"></div></div>
      <div style="margin:16px"><div class="skeleton banner-skeleton"></div></div>
      <div class="page-pad"><div class="skeleton sk-line" style="width:120px;height:18px;margin-bottom:12px"></div>
        <div class="quick">${'<div class="skeleton" style="height:86px"></div>'.repeat(3)}</div></div>
      <div class="page-pad" style="margin-top:24px"><div class="skeleton sk-line" style="width:140px;height:18px;margin-bottom:12px"></div>
        <div class="game-grid" style="padding:0">${'<div class="skeleton" style="aspect-ratio:4/3"></div>'.repeat(4)}</div></div>
    </div>`;
  }
  function skeletonList(title) {
    return `<div class="view">
      <div class="top"><div class="skeleton" style="width:40px;height:40px;border-radius:50%"></div><div class="sk-row" style="flex:1"><div class="skeleton sk-line" style="width:50%;height:18px"></div><div class="skeleton sk-line" style="width:30%"></div></div></div>
      <div class="match-list">${'<div class="skeleton sk-card"></div>'.repeat(2)}</div>
    </div>`;
  }
  function ptrHtml() { return `<div class="ptr" id="ptr"><span class="ptr__label">Pull to refresh</span></div>`; }

  // ---------------------------------------------------------------- images
  function attachImageFallbacks(root) {
    $$('img[data-fallback]', root).forEach((img) => {
      img.addEventListener('error', () => {
        img.style.display = 'none';
        const fb = img.parentElement && img.parentElement.querySelector('.fallback');
        if (fb) fb.hidden = false;
      }, { once: true });
    });
  }

  // ------------------------------------------------------------------ HOME
  async function renderHome(root, seq) {
    const cached = S.settings && S.games && S.banners && S.contests;
    if (!cached) root.innerHTML = skeletonHome();
    const [settings, banners, games, contests, notifs] = await Promise.all([
      getSettings(false), getBanners(false), getGames(false),
      getContests(false).catch(() => S.contests || []),
      getNotifs(false).catch(() => S.notifs || []),
    ]);
    if (seq !== renderSeq) return;
    S.notifs = notifs;

    const counts = { ongoing: 0, upcoming: 0, done: 0 };
    for (const t of contests || []) {
      if (t.status === 'ongoing') counts.ongoing++;
      else if (t.status === 'upcoming') counts.upcoming++;
      else counts.done++;
    }
    const unread = computeUnread();
    const notice = String(settings.announcementText || '').trim();

    root.innerHTML = `<div class="view">
      ${ptrHtml()}
      <header class="home-head">
        <div class="home-head__row">
          <div class="avatar">${esc(initials(user.username))}</div>
          <div class="home-head__name"><span>Player</span><strong>${esc(user.username || 'Player')}</strong></div>
          <button class="coin-chip num" data-action="go" data-to="page/wallet" aria-label="Wallet balance"><span>${money(user.wallet_balance)}</span></button>
          <button class="bell" data-action="go" data-to="page/notifications" aria-label="Notifications">${icon('bell')}${unread ? '<span class="bell__dot"></span>' : ''}</button>
        </div>
      </header>

      ${notice ? `<div class="notice" role="status">
        <div class="notice__icon">${icon('megaphone')}</div>
        <div class="notice__body"><strong>Announcement</strong><div class="notice__viewport"><div class="notice__track"><span class="notice__text">${esc(notice)}</span></div></div></div>
      </div>` : ''}

      ${banners.length ? `<div class="banner-wrap">
        <div class="banner" id="banner" aria-label="Promotions">
          <div class="banner__track" id="bannerTrack">
            ${banners.map((b, i) => `<div class="banner__slide">
              <img src="${esc(imgUrl(b.imageUrl, 900))}" alt="Real-Play promotion ${i + 1}" loading="${i === 0 ? 'eager' : 'lazy'}" decoding="async" data-fallback>
              <div class="fallback banner__fallback" hidden><span>Real-Play</span></div>
              <div class="banner__shade"></div>
              ${b.linkUrl ? `<button class="banner__more" data-action="banner-link" data-url="${esc(b.linkUrl)}">More details ${icon('chev')}</button>` : ''}
            </div>`).join('')}
          </div>
          <div class="banner__dots" id="bannerDots">${banners.map((_, i) => `<span class="banner__dot${i === 0 ? ' is-active' : ''}"></span>`).join('')}</div>
        </div>
      </div>` : ''}

      <h2 class="section-title page-pad">My Matches</h2>
      <div class="quick">
        <button class="quick__card quick__card--ongoing" data-action="go" data-to="matches/ongoing">${icon('refresh')}<strong>Ongoing</strong><small class="num">${counts.ongoing} match${counts.ongoing === 1 ? '' : 'es'}</small></button>
        <button class="quick__card quick__card--upcoming" data-action="go" data-to="matches/upcoming">${icon('calendar')}<strong>Upcoming</strong><small class="num">${counts.upcoming} match${counts.upcoming === 1 ? '' : 'es'}</small></button>
        <button class="quick__card quick__card--done" data-action="go" data-to="matches/completed">${icon('check-circle')}<strong>Completed</strong><small class="num">${counts.done} match${counts.done === 1 ? '' : 'es'}</small></button>
      </div>

      <h2 class="section-title page-pad">Esports Games</h2>
      ${games.length ? `<div class="game-grid">
        ${games.map((g) => {
          const openCount = Number(g.upcomingCount || 0);
          const countLabel = openCount > 0 ? `${openCount} open` : 'No matches';
          return `<button class="game-card" data-action="open-game" data-id="${esc(g.id)}" aria-label="${esc(g.title)} contests">
          <img src="${esc(imgUrl(g.imageUrl, 500))}" alt="${esc(g.title)}" loading="lazy" decoding="async" data-fallback>
          <div class="fallback game-card__fallback" hidden>${esc(g.title)}</div>
          <div class="game-card__shade"></div>
          <span class="game-card__name">${esc(g.title)}</span>
          <span class="game-card__live">${openCount > 0 ? '<span class="game-card__dot"></span>' : ''}<span class="num">${countLabel}</span></span>
        </button>`;
        }).join('')}
      </div>` : `<div class="empty"><div class="empty__icon">${icon('gamepad')}</div><h3>No games yet</h3><p>Games added by the admin will appear here.</p></div>`}

      <div style="height:16px"></div>
    </div>`;

    if (seq !== renderSeq) return;
    attachImageFallbacks(root);
    initBannerSlider(root, banners.length);
    initMarquee(root);
  }

  function computeUnread() {
    if (!S.notifs || !S.notifs.length) return false;
    const last = Number(localStorage.getItem('rp_last_notif') || 0);
    const newest = Math.max(...S.notifs.map((n) => (toDate(n.created_at) || new Date(0)).getTime()));
    return newest > last;
  }

  function initBannerSlider(root, count) {
    const banner = $('#banner', root);
    const track = $('#bannerTrack', root);
    const dots = $$('#bannerDots .banner__dot', root);
    if (!banner || !track || count < 1) return;
    let index = 0;
    const go = (i) => {
      index = (i + count) % count;
      track.style.transform = `translateX(-${index * 100}%)`;
      dots.forEach((d, di) => d.classList.toggle('is-active', di === index));
    };
    if (count > 1) {
      slideTimer = setInterval(() => go(index + 1), 4000);
      let startX = null;
      banner.addEventListener('pointerdown', (e) => { startX = e.clientX; });
      banner.addEventListener('pointerup', (e) => {
        if (startX == null) return;
        const dx = e.clientX - startX;
        startX = null;
        if (Math.abs(dx) > 40) {
          go(index + (dx < 0 ? 1 : -1));
          if (slideTimer) clearInterval(slideTimer);
          slideTimer = setInterval(() => go(index + 1), 4000);
        }
      });
    }
  }

  function initMarquee(root) {
    const viewport = $('.notice__viewport', root);
    const track = $('.notice__track', root);
    const text = $('.notice__text', root);
    if (!viewport || !track || !text) return;
    if (text.scrollWidth > viewport.clientWidth + 2) {
      const clone = text.cloneNode(true);
      clone.setAttribute('aria-hidden', 'true');
      track.appendChild(clone);
      track.classList.add('is-scrolling');
    }
  }

  // --------------------------------------------------------- MATCH DETAIL
  function fmtIST(value) {
    return fmtDateTime(value);
  }
  function rulesInline(text) {
    // Escape first, then apply a tiny safe bold transform.
    let s = esc(String(text || ''));
    s = s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    return s;
  }
  function rulesToBullets(text) {
    const raw = String(text || '').replace(/\r\n/g, '\n').trim();
    if (!raw) return '<p class="rules-empty">Rules will be shared before the match.</p>';
    const lines = raw.split('\n');
    let html = '';
    let inList = false;
    const closeList = () => { if (inList) { html += '</ul>'; inList = false; } };
    for (let i = 0; i < lines.length; i++) {
      const line = String(lines[i] || '').trim();
      if (!line) { closeList(); continue; }
      // Skip duplicate top title (card already shows it).
      if (i === 0 && /^#\s+rules and regulations\s*$/i.test(line)) continue;
      const h3 = line.match(/^###\s+(.+)/);
      if (h3) { closeList(); html += '<h4 class="rules-h">' + rulesInline(h3[1]) + '</h4>'; continue; }
      const h2 = line.match(/^##\s+(.+)/);
      if (h2) { closeList(); html += '<h4 class="rules-h">' + rulesInline(h2[1]) + '</h4>'; continue; }
      const h1 = line.match(/^#\s+(.+)/);
      if (h1) { closeList(); html += '<h4 class="rules-h">' + rulesInline(h1[1]) + '</h4>'; continue; }
      const bullet = line.match(/^[-•]\s+(.+)/);
      if (bullet) {
        if (!inList) { html += '<ul class="rules-list">'; inList = true; }
        html += '<li>' + rulesInline(bullet[1]) + '</li>';
        continue;
      }
      closeList();
      html += '<p class="rules-p">' + rulesInline(line) + '</p>';
    }
    closeList();
    return html || '<p class="rules-empty">Rules will be shared before the match.</p>';
  }
  function detailPrizeRows(t) {
    const list = Array.isArray(t.rank_prizes) && t.rank_prizes.length
      ? t.rank_prizes
      : (Array.isArray(t.position_prizes) ? t.position_prizes.map((p) => ({ rank: p.position, prize: p.amount })) : []);
    if (!list.length) {
      return `<div class="prize-row"><span>Winner</span><b class="num">${money(t.prize_pool)}</b></div>`;
    }
    return list.map((p) => `<div class="prize-row"><span>Rank ${esc(p.rank)}</span><b class="num">${money(p.prize)}</b></div>`).join('');
  }
  function detailAction(t, joined) {
    if (t.status === 'cancelled') return { label: 'Match Cancelled', disabled: true };
    if (t.status === 'result') return { label: 'Result Published', action: 'go', to: 'matches/completed' };
    if (joined) return { label: 'Joined', disabled: true };
    const max = Number(t.slots_total || 0);
    const joinedCount = Number(t.slots_joined || 0);
    if (max > 0 && joinedCount >= max) return { label: 'Joining Full', disabled: true };
    if (t.status === 'ongoing') return { label: 'Match Started', disabled: true };
    return { label: 'Join Now', action: 'open-join', id: t.id };
  }
  function renderDetailAction() {
    const btn = $('#detailAction');
    if (!btn || !matchDetail) return;
    const a = detailAction(matchDetail, matchDetailJoined);
    btn.textContent = a.label;
    btn.disabled = !!a.disabled;
    btn.dataset.action = a.action || '';
    if (a.to) btn.dataset.to = a.to;
    if (a.id) btn.dataset.id = a.id;
  }
  function startDetailCountdown(t, offset) {
    if (countdownTimer) clearInterval(countdownTimer);
    const target = toDate(t.match_time);
    if (!target) return;
    let refreshed = false;
    const tick = () => {
      const el = $('#detailCountdown');
      if (!el || seqChanged()) return;
      const left = target.getTime() - (Date.now() + offset);
      if (left <= 0) {
        el.textContent = 'Match started';
        clearInterval(countdownTimer);
        countdownTimer = null;
        if (!refreshed) {
          refreshed = true;
          request('/api/tournaments/' + encodeURIComponent(t.id), { auth: false })
            .then((fresh) => {
              if (fresh && seqChanged() === false) {
                matchDetail = Object.assign({}, matchDetail, fresh);
                renderDetailAction();
                const card = $('#detailStatusCard');
                if (card && fresh.status === 'cancelled') card.textContent = 'Match cancelled';
                if (card && fresh.status === 'result') card.textContent = 'Result published';
              }
            })
            .catch(() => {});
        }
        return;
      }
      const days = Math.floor(left / 86400000);
      const hours = Math.floor((left % 86400000) / 3600000);
      const mins = Math.floor((left % 3600000) / 60000);
      const secs = Math.floor((left % 60000) / 1000);
      el.textContent = `Time Left: ${days}d ${hours}h ${mins}m ${secs}s`;
    };
    tick();
    if (!countdownTimer) countdownTimer = setInterval(tick, 1000);
  }
  function seqChanged() {
    return typeof matchDetailSeq === 'number' && matchDetailSeq !== renderSeq;
  }
  let matchDetailSeq = 0;
  async function openJoiningsSheet(id) {
    openSheet('<h2>Players in this match</h2><div class="player-empty">Loading…</div>');
    try {
      const d = await request('/api/tournaments/' + encodeURIComponent(id) + '/lobby', { auth: false });
      const players = Array.isArray(d.joined_players || d.players) ? (d.joined_players || d.players) : [];
      const total = Number(d.slots_total || 0);
      const empty = Math.max(0, total - players.length);
      const rows = players.map((p) => {
        const name = esc(p.in_game_name || p.game_id || p.username || 'Player');
        const you = p.username && user && String(p.username) === String(user.username);
        return `<div class="joinings-row${you ? ' is-you' : ''}">${name}${you ? ' <span class="joinings-you">You</span>' : ''}</div>`;
      }).join('');
      const waiting = Array.from({ length: Math.min(empty, 50) }, () => '<div class="joinings-row is-empty">Waiting for player</div>').join('');
      overlayRoot.innerHTML = `<div class="scrim is-open" data-scrim><div class="sheet" role="dialog" aria-modal="true">
        <h2>Players in this match</h2>
        <div class="joinings-list">${rows}${waiting || (players.length ? '' : '<div class="joinings-row is-empty">Waiting for player</div>')}</div>
        <div class="sheet__actions"><button class="btn btn--ghost btn--full" data-close>Close</button></div>
      </div></div>`;
    } catch (_) {
      overlayRoot.innerHTML = `<div class="scrim is-open" data-scrim><div class="sheet" role="dialog" aria-modal="true">
        <h2>Players in this match</h2><div class="player-empty">Could not load players. Try again.</div>
        <div class="sheet__actions"><button class="btn btn--ghost btn--full" data-close>Close</button></div>
      </div></div>`;
    }
  }
  async function renderMatchDetail(root, seq, id) {
    if (!id) { navigate('matches/upcoming'); return; }
    matchDetailSeq = seq;
    root.innerHTML = `<div class="view view--match-detail">${ptrHtml()}
      <div class="detail-head"><button class="top__back" data-action="back" aria-label="Back">${icon('back')}</button><div><h1>Contest Details #${esc(String(id).slice(-6).toUpperCase())}</h1><p>Match information</p></div></div>
      <div class="detail-skeleton"><div class="skeleton" style="height:160px;border-radius:16px"></div><div class="skeleton sk-line" style="width:60%;height:18px;margin-top:16px"></div><div class="skeleton" style="height:80px;border-radius:12px;margin-top:12px"></div></div>
    </div>`;
    try {
      const [fresh, timeRes, joinedRes, games] = await Promise.all([
        request('/api/tournaments/' + encodeURIComponent(id), { auth: false, cache: 'no-store' }),
        request('/api/server-time', { auth: false, cache: 'no-store' }).catch(() => ({ now: Date.now() })),
        request('/api/tournaments/' + encodeURIComponent(id) + '/joined').catch(() => ({ joined: false })),
        getGames(false).catch(() => []),
      ]);
      if (seq !== renderSeq) return;
      matchDetail = fresh;
      matchDetailJoined = !!joinedRes.joined;
      matchDetailOffset = Number(timeRes.now || Date.now()) - Date.now();
      const game = games.find((g) => String(g.id) === String(fresh.game_id));
      const rules = fresh.rules || (game && game.defaultRules) || '';
      const team = fresh.type || fresh.match_type || 'Solo';
      const mode = fresh.match_type || fresh.type || 'Classic';
      const statusCard = fresh.status === 'cancelled' ? 'Match cancelled'
        : fresh.status === 'result' ? 'Result published'
          : 'Time Left: calculating…';
      const a = detailAction(fresh, matchDetailJoined);
      root.innerHTML = `<div class="view view--match-detail">${ptrHtml()}
        <div class="detail-head"><button class="top__back" data-action="back" aria-label="Back">${icon('back')}</button><div><h1>Contest Details #${esc(fresh.match_no || String(fresh.id || id).slice(-6).toUpperCase())}</h1><p>Match information</p></div></div>
        <div class="detail-body">
          <div class="detail-banner"><img src="${esc(imgUrl(fresh.image_url || matchCover(fresh), 900))}" alt="${esc(fresh.title || 'Match banner')}" loading="lazy" decoding="async" data-fallback><div class="fallback detail-banner__fallback" hidden>${esc(fresh.title || 'REAL PLAY')}</div></div>
          <div class="detail-status" id="detailStatusCard"><span id="detailCountdown">${esc(statusCard)}</span></div>
          <h2 class="detail-title">${esc(fresh.title || 'Match')} <span>#${esc(fresh.match_no || String(fresh.id || id).slice(-6).toUpperCase())}</span></h2>
          <div class="detail-info">
            <div class="info-box"><small>Team</small><strong>${esc(team)}</strong></div>
            <div class="info-box"><small>Mode</small><strong>${esc(mode)}</strong></div>
            <div class="info-box"><small>Map</small><strong>${esc(fresh.map || 'TBA')}</strong></div>
            <div class="info-box"><small>Match Type</small><strong>${Number(fresh.entry_fee || 0) > 0 ? 'Paid' : 'Free'}</strong></div>
            <div class="info-box"><small>Entry Fee</small><strong class="num">${icon('coin')} ${Number(fresh.entry_fee || 0).toLocaleString('en-IN')}</strong></div>
          </div>
          <div class="detail-schedule"><span>Match Schedule</span><strong>${esc(fmtIST(fresh.match_time))}</strong></div>
          <h2 class="detail-section-title">Prize Details</h2>
          <div class="prize-table">${detailPrizeRows(fresh)}<div class="prize-row prize-row--kill"><span>Per kill</span><b class="num">${money(fresh.per_kill)}</b></div></div>
          <h2 class="detail-section-title">About this Match</h2>
          <div class="rules-card"><h3>Rules and Regulations</h3><div class="rules-divider"></div><ul>${rulesToBullets(rules)}</ul></div>
          <button class="joinings-btn" data-action="view-joinings" data-id="${esc(fresh.id || id)}">VIEW ALL JOININGS</button>
          <div class="room-block">
            ${matchDetailJoined && fresh.room_visible && fresh.room_id
              ? `<div class="room-row"><span>Room ID</span><b>${esc(fresh.room_id)}</b><button class="room-copy" data-action="copy" data-copy="${esc(fresh.room_id)}">${icon('copy')} Copy</button></div>
                 <div class="room-row"><span>Password</span><b>${esc(fresh.room_password || '')}</b><button class="room-copy" data-action="copy" data-copy="${esc(fresh.room_password || '')}">${icon('copy')} Copy</button></div>
                 <p class="room-note">Shared 5-10 minutes before the scheduled time</p>`
              : '<p class="room-note">Room details will be shared before the match</p>'}
          </div>
          <div class="detail-spacer"></div>
          <div class="detail-action-wrap"><button id="detailAction" class="btn btn--primary detail-action" ${a.disabled ? 'disabled' : ''}>${esc(a.label)}</button></div>
        </div>
      </div>`;
      attachImageFallbacks(root);
      renderDetailAction();
      if (fresh.status !== 'cancelled' && fresh.status !== 'result') startDetailCountdown(fresh, matchDetailOffset);
    } catch (e) {
      if (seq !== renderSeq) return;
      showFatal(root, e.message || 'Could not load this match.', 'retry');
    }
  }

  // ----------------------------------------------------------- GAME CONTESTS
  async function renderGame(root, seq, gameId) {
    if (!gameId) { navigate('home'); return; }
    if (!gState || gState.id !== gameId) {
      gState = { id: gameId, game: null, tab: 'upcoming', pages: {}, loading: false };
    }
    if (!gState.game) {
      const games = await getGames(false);
      gState.game = games.find((g) => String(g.id) === String(gameId));
    }
    if (seq !== renderSeq) return;
    if (!gState.game) {
      showFatal(root, 'That game is no longer available.', 'retry');
      return;
    }
    const g = gState.game;
    root.innerHTML = `<div class="view">
      ${ptrHtml()}
      <div class="top">
        <button class="top__back" data-action="back" aria-label="Back">${icon('back')}</button>
        <div><h1>${esc(g.title)} Contests</h1><p>${esc(g.subtitle || 'Pick a match and lock your slot')}</p></div>
      </div>
      <div class="tabs" role="tablist">
        <span class="tabs__pill" id="gameTabPill"></span>
        <button role="tab" data-action="game-tab" data-tab="ongoing" class="${gState.tab === 'ongoing' ? 'is-active' : ''}">Ongoing</button>
        <button role="tab" data-action="game-tab" data-tab="upcoming" class="${gState.tab === 'upcoming' ? 'is-active' : ''}">Upcoming</button>
        <button role="tab" data-action="game-tab" data-tab="resulted" class="${gState.tab === 'resulted' ? 'is-active' : ''}">Resulted</button>
      </div>
      <div id="gameList" class="match-list"></div>
      <div id="gameSentinel" style="height:8px"></div>
    </div>`;
    updateGameTabPill();
    await loadGameTab(gState.tab, false, seq);
  }

  function updateGameTabPill() {
    const pill = $('#gameTabPill');
    if (!pill || !gState) return;
    const order = ['ongoing', 'upcoming', 'resulted'];
    const i = Math.max(0, order.indexOf(gState.tab));
    pill.style.transform = `translateX(${i * 100}%)`;
    $$('.tabs button').forEach((b) => b.classList.toggle('is-active', b.dataset.tab === gState.tab));
  }

  function gameListSkeleton() {
    const el = $('#gameList');
    if (el) el.innerHTML = `${'<div class="skeleton sk-card"></div>'.repeat(2)}`;
  }

  async function loadGameTab(tab, more, seq) {
    if (!gState || gState.loading) return;
    const page = gState.pages[tab] || { items: [], next: null };
    if (more && !page.next) return;
    gState.loading = true;
    if (!more) gameListSkeleton();
    else {
      const sentinel = $('#gameSentinel');
      if (sentinel) sentinel.innerHTML = '<div class="spinner" style="margin:10px auto"></div>';
    }
    try {
      const q = new URLSearchParams({ status: tab, limit: '10' });
      if (more && page.next) q.set('cursor', page.next);
      const res = await request(`/api/games/${gState.id}/tournaments?${q}`);
      if (seq !== undefined && seq !== renderSeq) return;
      gState.pages[tab] = {
        items: more ? page.items.concat(res.items || []) : (res.items || []),
        next: res.nextCursor || null,
      };
      renderGameList();
    } catch (e) {
      if (e.status === 401) return;
      const list = $('#gameList');
      if (list) list.innerHTML = `<div class="empty"><div class="empty__icon">${icon('alert')}</div><h3>Could not load matches</h3><p>${esc(e.message)}</p><button class="btn btn--primary" data-action="game-retry">Try again</button></div>`;
    } finally {
      gState.loading = false;
    }
  }

  function renderGameList() {
    const list = $('#gameList');
    const sentinel = $('#gameSentinel');
    if (!list || !gState) return;
    const page = gState.pages[gState.tab] || { items: [], next: null };
    if (!page.items.length) {
      const copy = {
        ongoing: ['No live matches right now', 'Matches appear here as soon as the admin starts them.'],
        upcoming: ['No upcoming matches', 'New matches for this game will show up here. Pull down to refresh.'],
        resulted: ['No results yet', 'Completed matches and winners appear here after the admin declares results.'],
      }[gState.tab];
      list.innerHTML = `<div class="empty"><div class="empty__icon">${icon('gamepad')}</div><h3>${copy[0]}</h3><p>${copy[1]}</p><button class="btn btn--primary" data-action="game-retry">Refresh</button></div>`;
    } else {
      list.innerHTML = page.items.map((t) => matchCardHtml(t, gState.tab)).join('');
      attachImageFallbacks(list);
    }
    if (sentinel) sentinel.innerHTML = '';
    if (page.next && sentinel) {
      sentinelObserver = new IntersectionObserver((entries) => {
        if (entries.some((e) => e.isIntersecting)) loadGameTab(gState.tab, true);
      }, { rootMargin: '120px' });
      sentinelObserver.observe(sentinel);
    }
  }

  function matchCover(t) {
    if (t.image_url) return t.image_url;
    const list = S.games || [];
    const g = list.find((x) => String(x.id) === String(t.game_id));
    return g ? (g.imageUrl || '') : '';
  }

  function statusLabel(t) {
    if (t.joined) return 'Joined';
    if (t.status !== 'upcoming') return 'Closed';
    const max = Number(t.slots_total || 0);
    const joined = Number(t.slots_joined || 0);
    if (max > 0 && joined >= max) return 'Joining Full';
    return 'Join';
  }

  function matchCardHtml(t, tab) {
    const max = Number(t.slots_total || 0);
    const joined = Number(t.slots_joined || 0);
    const left = Math.max(0, max - joined);
    const pct = max > 0 ? Math.min(100, Math.round((joined / max) * 100)) : 0;
    const label = statusLabel(t);
    const joinedDisabled = label !== 'Join';
    const btnClass = label === 'Join' ? 'btn--primary' : 'btn--ghost';
    const title = `${esc(t.title || 'Match')} <span style="color:var(--ink-3);font-weight:600">#${esc(t.match_no || String(t.id || '').slice(-6).toUpperCase())}</span>`;
    const isResulted = tab === 'resulted' || t.status === 'result';
    const cover = matchCover(t);

    return `<article class="match" data-match="${esc(t.id)}">
      <div class="match__banner" data-action="open-match-detail" data-id="${esc(t.id)}" role="button" tabindex="0">
        ${cover ? `<img src="${esc(imgUrl(cover, 700))}" alt="${esc(t.title || 'Match banner')}" loading="lazy" decoding="async" data-fallback>` : ''}
        <span class="match__id">#${esc(t.match_no || String(t.id || '').slice(-6).toUpperCase())}</span>
      </div>
      <div class="match__body">
        <h3 class="match__title" data-action="open-match-detail" data-id="${esc(t.id)}">${title}</h3>
        <div class="match__time">${icon('clock')}<span>Time : ${esc(fmtDateTime(t.match_time))}</span></div>
        <div class="stat-row">
          <div class="stat stat--coin"><small>PRIZE POOL</small><strong><span class="coin">${icon('coin')}</span>${Number(t.prize_pool || 0).toLocaleString('en-IN')}</strong></div>
          <div class="stat stat--coin"><small>PER KILL</small><strong><span class="coin">${icon('coin')}</span>${Number(t.per_kill || 0).toLocaleString('en-IN')}</strong></div>
          <div class="stat stat--coin"><small>ENTRY FEE</small><strong><span class="coin">${icon('coin')}</span>${Number(t.entry_fee || 0).toLocaleString('en-IN')}</strong></div>
        </div>
        <div class="stat-row stat-row--meta">
          <div class="stat"><small>TYPE</small><strong>${esc(t.match_type || 'Solo')}</strong></div>
          <div class="stat"><small>ENTRY PER PLAYER</small><strong>${esc(money(t.entry_fee))}</strong></div>
          <div class="stat"><small>MAP</small><strong>${esc(t.map || 'TBA')}</strong></div>
        </div>
        <div class="progress">
          <div class="progress__bar"><div class="progress__fill${pct >= 85 ? ' progress__fill--hot' : ''}" style="width:${pct}%"></div></div>
          <div class="progress__meta"><b>${max > 0 ? (left > 0 ? `Only ${left} ${left === 1 ? 'Spot' : 'Spots'} Left` : 'Joining Full') : 'Open slots'}</b><span class="num">${joined}/${max}</span></div>
        </div>
        ${t.room_id ? `<div class="room">
          <div class="room__row"><span>Room ID</span><strong>${esc(t.room_id)}</strong><button class="room__copy" data-action="copy" data-copy="${esc(t.room_id)}">${icon('copy')}Copy</button></div>
          <div class="room__row"><span>Password</span><strong>${esc(t.room_password || '')}</strong><button class="room__copy" data-action="copy" data-copy="${esc(t.room_password || '')}">${icon('copy')}Copy</button></div>
        </div>` : ''}
        ${isResulted && t.result_summary && t.result_summary.length ? `<div class="winners">
          ${t.result_summary.map((w, i) => `<div class="winners__row"><span>#${w.rank || i + 1} ${esc(w.username)} · ${Number(w.kills || 0)} kills</span><b>${money(w.winnings)}</b></div>`).join('')}
        </div>` : ''}
        ${t.my_result && isResulted ? `<div class="own-result"><span>Your result: Rank ${t.my_result.position || '—'} · ${Number(t.my_result.kills || 0)} kills</span><b>${money(t.my_result.prize_won)}</b></div>` : ''}
        <div class="match__actions">
          <span class="subtle">${esc(t.game || '')}</span>
          ${t.joined
            ? `${isResulted ? `<button class="btn btn--sm btn--ghost" data-action="view-results" data-id="${esc(t.id)}">View results</button>` : ''}
               <button class="btn btn--sm btn--primary" data-action="go" data-to="lobby/${esc(t.id)}">Live lobby</button>`
            : `<button class="btn btn--sm ${btnClass}" ${joinedDisabled ? 'disabled' : ''} data-action="open-join" data-id="${esc(t.id)}">${label}</button>`}
        </div>
      </div>
    </article>`;
  }

  let joinState = null;

  function joinBalanceRowHtml(label, valueHtml, extraClass) {
    return `<div class="join-sum__row${extraClass ? ' ' + extraClass : ''}"><span>${label}</span><b class="num">${valueHtml}</b></div>`;
  }

  function joinSummaryHtml(st) {
    if (!st || st.loading) {
      return `<div class="join-sum join-sum--loading" aria-busy="true">
        <div class="join-sum__row"><span>Wallet balance</span><span class="skeleton sk-line" style="width:66px;height:14px"></span></div>
        <div class="join-sum__row"><span>Entry fee</span><span class="skeleton sk-line" style="width:48px;height:14px"></span></div>
        <div class="join-sum__row"><span>Balance after joining</span><span class="skeleton sk-line" style="width:58px;height:14px"></span></div>
      </div>`;
    }
    const bal = Number(st.balance || 0);
    const fee = Number(st.fee || 0);
    const hasBal = st.balance !== null && st.balance !== undefined;
    const free = fee <= 0;
    const enough = hasBal && (free || bal >= fee);
    const short = fee - bal;
    return `<div class="join-sum">
      ${joinBalanceRowHtml('<span class="join-sum__coin">' + icon('coin') + '</span>Wallet balance', hasBal ? money(bal) : 'Unavailable', 'join-sum__row--balance')}
      ${Number(st.teamSize || 1) > 1 ? joinBalanceRowHtml('Slots chosen', (st.picks || []).length ? (st.picks || []).map((n) => '#' + n).join(', ') : 'Select ' + st.teamSize + ' slots', 'join-sum__row--slots') : ''}
      ${joinBalanceRowHtml('Entry fee', free ? 'Free entry' : '− ' + money(fee), 'join-sum__row--fee')}
      ${joinBalanceRowHtml('Balance after joining', !hasBal ? 'Unavailable' : (free ? money(bal) : (enough ? money(bal - fee) : 'Not enough balance')), 'join-sum__row--after')}
      ${hasBal && !enough ? `<p class="join-sum__short">You need ${money(short)} more</p>` : ''}
    </div>`;
  }

  function joinSlotsHtml(st) {
    const slots = Array.isArray(st.slots) ? st.slots : [];
    const team = Number(st.teamSize || 1);
    if (!slots.length) return '<div class="join-slots-empty">Loading slots…</div>';
    return `<div class="join-slots-head"><span>Slots · ${team === 1 ? 'Solo' : team === 2 ? 'Duo' : 'Squad'} (${team} per team)</span><button type="button" class="btn btn--mini" data-action="join-pick-free">Pick for me</button></div>
      <div class="join-slots">${slots.map(function (s) {
        const taken = !!s.taken;
        const n = Number(s.slot);
        const picked = (st.picks || []).indexOf(n) >= 0;
        return `<button type="button" class="slot${taken ? ' is-taken' : ''}${picked ? ' is-picked' : ''}" ${taken ? 'disabled' : `data-action="join-pick-slot" data-slot="${n}"`} title="${esc(s.in_game_name || '')}"><b>${n}</b><small>${picked ? 'Selected' : (taken ? esc(s.in_game_name || 'Taken') : 'Free')}</small></button>`;
      }).join('')}</div>`;
  }

  function joinNamesHtml(st) {
    const team = Number(st.teamSize || 1);
    return `<div class="field" style="margin-top:14px"><label for="joinIgn">${team === 1 ? 'In-game name' : `In-game names (${team} players)`}</label>
      ${Array.from({ length: team }, (_, i) => `<input class="input join-ign" id="${i === 0 ? 'joinIgn' : 'joinIgn' + i}" data-join-ign="${i}" maxlength="24" autocomplete="off" placeholder="Slot ${(st.picks || [])[i] || i + 1} in-game name" value="${esc((st.names || [])[i] || '')}">`).join('')}
    </div>`;
  }

  function joinMoneyActionHtml() {
    return depositsEnabled()
      ? `<button class="btn btn--gold btn--full" data-action="add-money-from-join">${icon('plus')}Add coins</button>`
      : `<button class="btn btn--ghost btn--full" disabled>Coins coming soon</button>`;
  }

  function joinBlockReason(st) {
    if (!st || !st.match) return '';
    if (st.blockedReason) return st.blockedReason;
    const m = st.match;
    if (m.status && m.status !== 'upcoming') return 'This match is no longer open.';
    const max = Number(m.slots_total || 0);
    const joined = Number(m.slots_joined || 0);
    if (max > 0 && joined >= max) return 'This match is full.';
    return '';
  }

  function joinActionsHtml(st) {
    if (!st || st.loading) {
      return `<button class="btn btn--primary btn--full" disabled>Checking balance…</button>
        <button class="btn btn--ghost btn--full" data-close>Cancel</button>`;
    }
    const fee = Number(st.fee || 0);
    const bal = Number(st.balance || 0);
    const hasBal = st.balance !== null && st.balance !== undefined;
    const enough = hasBal && (fee <= 0 || bal >= fee);
    const block = joinBlockReason(st);
    const pending = !!st.pending;
    let label = fee > 0 ? `Confirm and spend ${money(fee)}` : 'Confirm free entry';
    if (!hasBal) label = 'Balance unavailable';
    else if (pending) label = 'Joining…';
    else if (block) label = 'Joining closed';
    const team = Number(st.teamSize || 1);
    const picksOk = (st.picks || []).length === team;
    const namesOk = Array.from({ length: team }, (_, i) => String((st.names || [])[i] || '').trim().length >= 3).every(Boolean);
    const disabled = !enough || !!block || pending || !picksOk || !namesOk;
    if (picksOk && !namesOk) label = `Enter ${team} in-game name${team > 1 ? 's' : ''}`;
    else if (!picksOk) label = `Select ${team} slot${team > 1 ? 's' : ''}`;
    return `${st.note ? `<div class="join-note">${icon('alert')}<span>${esc(st.note)}</span></div>` : ''}
      <button class="btn btn--primary btn--full" data-action="confirm-join" data-id="${esc(st.id)}" ${disabled ? 'disabled' : ''}>${esc(label)}</button>
      ${!enough && !block ? joinMoneyActionHtml() : ''}
      <button class="btn btn--ghost btn--full" data-close>Cancel</button>`;
  }

  function paintJoinSheet() {
    if (!joinState) return;
    const sum = document.getElementById('joinSummary');
    const slots = document.getElementById('joinSlots');
    const names = document.getElementById('joinNames');
    const actions = document.getElementById('joinActions');
    if (sum) sum.innerHTML = joinSummaryHtml(joinState);
    if (slots) slots.innerHTML = joinSlotsHtml(joinState);
    if (names) names.innerHTML = joinNamesHtml(joinState);
    if (actions) actions.innerHTML = joinActionsHtml(joinState);
  }

  function paintJoinActions() {
    if (!joinState) return;
    const actions = document.getElementById('joinActions');
    if (actions) actions.innerHTML = joinActionsHtml(joinState);
  }

  function pickJoinSlot(n) {
    const st = joinState;
    if (!st || st.loading || st.pending || st.joined) return;
    const team = Number(st.teamSize || 1);
    const picked = st.picks || [];
    const idx = picked.indexOf(n);
    if (idx >= 0) picked.splice(idx, 1);
    else if (picked.length < team) picked.push(n);
    else { toast(`Unselect a slot first — you can pick ${team}.`, 'error'); return; }
    paintJoinSheet();
  }

  function pickFreeSlots() {
    const st = joinState;
    if (!st || st.loading || st.pending || st.joined) return;
    const team = Number(st.teamSize || 1);
    const free = (st.slots || []).filter((s) => !s.taken).map((s) => Number(s.slot));
    if (free.length < team) { toast('Not enough free slots for your team.', 'error'); return; }
    st.picks = free.slice(0, team);
    paintJoinSheet();
  }

  function paintWalletBalance(bal) {
    const text = money(bal);
    document.querySelectorAll('.coin-chip span, [data-wallet-balance]').forEach((el) => { el.textContent = text; });
  }

  async function openJoinSheet(id) {
    const g = gState && gState.pages[gState.tab] && gState.pages[gState.tab].items.find((x) => String(x.id) === String(id));
    if (!g) return;
    const team = Number(g.team_size || 1);
    joinState = {
      id: g.id,
      match: { ...g, status: g.status, slots_total: g.slots_total, slots_joined: g.slots_joined, entry_fee: g.entry_fee },
      teamSize: team,
      fee: Number(g.entry_fee || 0),
      balance: null,
      slots: [],
      picks: [],
      names: [],
      loading: true,
      pending: false,
      joined: false,
      note: '',
      blockedReason: '',
    };
    openSheet(`
      <h2>Join match</h2>
      <div class="join-head">
        <div class="join-head__title">${esc(g.title || 'Match')}</div>
        <div class="join-head__meta">${esc(fmtDateTime(g.match_time))} · ${esc(g.match_type || 'Solo')} · ${esc(g.map || 'TBA')}</div>
      </div>
      <div id="joinSummary">${joinSummaryHtml(joinState)}</div>
      <div id="joinSlots" style="margin-top:14px">${joinSlotsHtml(joinState)}</div>
      <div id="joinNames">${joinNamesHtml(joinState)}</div>
      <div id="joinActions" class="sheet__actions">${joinActionsHtml(joinState)}</div>`);
    await refreshJoinNumbers(joinState, true);
  }

  // Pulls the balance and the public match state fresh, then repaints in place
  // so the sheet keeps the typed in-game name and its single history entry.
  async function refreshJoinNumbers(st, firstLoad) {
    if (!st || st !== joinState) return;
    if (firstLoad) { st.loading = true; paintJoinSheet(); }
    try {
      const [wallet, fresh, settings, slotData] = await Promise.all([
        getWallet(true),
        request(`/api/tournaments/${encodeURIComponent(st.id)}`).catch(() => null),
        getSettings(false).catch(() => null),
        request(`/api/tournaments/${encodeURIComponent(st.id)}/slots`).catch(() => null),
      ]);
      if (joinState !== st) return;
      if (settings) S.settings = settings;
      if (wallet) st.balance = Number(wallet.balance || 0);
      if (fresh && fresh.id) Object.assign(st.match, fresh);
      if (slotData && Array.isArray(slotData.slots)) {
        st.slots = slotData.slots;
        st.teamSize = Number(slotData.team_size || st.teamSize || 1);
        st.picks = (st.picks || []).filter((n) => st.slots.some((s) => Number(s.slot) === n && !s.taken));
      }
      st.fee = Number(st.match.entry_fee || 0) * Number(st.teamSize || 1);
      st.loading = false;
      paintJoinSheet();
    } catch (e) {
      if (joinState !== st) return;
      st.loading = false;
      st.note = e.message || 'Could not check your balance.';
      paintJoinSheet();
    }
  }

  function joinRaceNote(st, err) {
    const code = (err && err.data && err.data.code) || '';
    const parts = [String((err && err.message) || 'Could not join.')];
    if (code === 'ALREADY_JOINED') parts[0] = 'You have already joined this match.';
    else if (code === 'FULL') parts[0] = 'This match just filled up.';
    else if (code === 'MATCH_STARTED' || code === 'NOT_UPCOMING') parts[0] = 'Joining closed at the start time.';
    else if (code === 'INSUFFICIENT') parts[0] = 'Your balance is too low for this entry fee.';
    return parts.join(' ');
  }

  async function handleJoinRejected(st, err) {
    const before = { balance: Number(st.balance || 0), fee: Number(st.fee || 0) };
    const wasFull = joinBlockReason(st) !== '';
    const code = (err && err.data && err.data.code) || '';
    st.pending = false;
    if (code === 'ALREADY_JOINED') st.blockedReason = 'You have already joined this match.';
    try {
      const [wallet, fresh, slotData] = await Promise.all([
        getWallet(true).catch(() => null),
        request(`/api/tournaments/${encodeURIComponent(st.id)}`).catch(() => null),
        request(`/api/tournaments/${encodeURIComponent(st.id)}/slots`).catch(() => null),
      ]);
      if (joinState !== st) return;
      if (wallet) st.balance = Number(wallet.balance || 0);
      if (fresh && fresh.id) Object.assign(st.match, fresh);
      let lost = [];
      if (slotData && Array.isArray(slotData.slots)) {
        st.slots = slotData.slots;
        lost = (st.picks || []).filter((n) => st.slots.some((s) => Number(s.slot) === n && s.taken));
        st.picks = (st.picks || []).filter((n) => !lost.includes(n));
      }
      st.fee = Number(st.match.entry_fee || 0) * Number(st.teamSize || 1);
      const slotReason = code === 'SLOT_TAKEN' && lost.length
        ? `Slots ${lost.map((n) => '#' + n).join(', ')} were just taken. Pick again.` : '';
      const changes = [];
      if (Number(st.balance) !== before.balance) changes.push(`Wallet balance is now ${money(st.balance)}.`);
      if (Number(st.fee) !== before.fee) changes.push(`Entry fee is now ${money(st.fee)}.`);
      if (!wasFull && joinBlockReason(st)) changes.push(joinBlockReason(st));
      const reason = slotReason || joinRaceNote(st, err);
      const short = Number(st.fee) - Number(st.balance);
      const extra = (!code || code === 'INSUFFICIENT') && short > 0 ? ` You need ${money(short)} more.` : '';
      st.note = [reason, extra, changes.join(' ')].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    } catch {
      st.note = joinRaceNote(st, err);
    }
    if (joinState === st) paintJoinSheet();
  }

  async function confirmJoin(id) {
    const st = joinState;
    if (!st || String(st.id) !== String(id) || st.loading || st.pending || st.joined) return;
    const team = Number(st.teamSize || 1);
    const names = Array.from(document.querySelectorAll('[data-join-ign]')).map((el) => String(el.value || '').trim());
    if ((st.picks || []).length !== team) { toast(`Select exactly ${team} slot${team > 1 ? 's' : ''}.`, 'error'); return; }
    if (names.length < team || names.slice(0, team).some((n) => n.length < 3)) {
      toast(`Enter an in-game name for all ${team} player${team > 1 ? 's' : ''} (at least 3 characters).`, 'error'); return;
    }
    st.names = names;
    const fee = Number(st.fee || 0);
    const bal = Number(st.balance || 0);
    if (fee > 0 && bal < fee) { toast('Your balance is too low for this entry fee.', 'error'); return; }
    const block = joinBlockReason(st);
    if (block) { toast(block, 'error'); return; }
    st.pending = true;
    paintJoinActions();
    try {
      const r = await request(`/api/tournaments/${encodeURIComponent(id)}/join`, {
        method: 'POST',
        body: {
          game_id: names[0],
          team_size: team,
          slots: st.picks.map((slot, i) => ({ slot, inGameName: names[i] })),
        },
      });
      await applyJoinSuccess(st, r);
    } catch (e) {
      await handleJoinRejected(st, e);
    }
  }

  async function applyJoinSuccess(st, r) {
    const charged = Number(r.entry_fee != null ? r.entry_fee : st.fee) || 0;
    const newBal = Number(r.wallet_balance != null ? r.wallet_balance : r.balance) || 0;
    st.pending = false;
    st.joined = true;
    st.charged = charged;
    st.balance = newBal;
    st.note = '';
    if (user) {
      user.wallet_balance = newBal;
      localStorage.setItem('rp_user', JSON.stringify(user));
    }
    paintWalletBalance(newBal);
    if (S.wallet) {
      S.wallet.balance = newBal;
      S.wallet.tx = [{
        id: r.join_id || `${st.id}_${(user && user.id) || ''}`,
        amount: -charged,
        type: 'debit',
        status: 'success',
        method: 'entry_fee',
        tournament_id: st.id,
        match_title: (st.match && st.match.title) || '',
        created_at: new Date().toISOString(),
      }].concat(S.wallet.tx || []);
    }
    S.contests = null;
    cacheDel('contests');
    cacheDel('wallet');
    if (gState) gState.pages = {};

    const free = charged <= 0;
    const line = free
      ? `Joined! Free entry. Balance: ${money(newBal)}`
      : `Joined! ${money(charged)} paid. Balance: ${money(newBal)}`;
    openSheet(`
      <div class="join-success">
        <span class="join-success__tick">${icon('check-circle')}</span>
        <h2>You're in</h2>
        <p class="join-success__line">${esc(line)}</p>
        <p class="join-success__meta">${esc((st.match && st.match.title) || 'Match')} · ${esc(fmtDateTime(st.match && st.match.match_time))}</p>
      </div>
      <div class="sheet__actions">
        <button class="btn btn--primary btn--full" data-action="view-joined-match" data-id="${esc(st.id)}">View match</button>
        <button class="btn btn--ghost btn--full" data-close>Done</button>
      </div>`);
    // Refresh the screen behind the sheet so its card shows Joined on Done.
    try { await route(); } catch { /* keep the success sheet even if the refresh fails */ }
  }

  // ------------------------------------------------------------ MY MATCHES
  async function renderMatches(root, seq, tabParam) {
    matchesTab = ['ongoing', 'upcoming', 'completed'].includes(tabParam) ? tabParam : (matchesTab || 'ongoing');
    root.innerHTML = ptrHtml() + skeletonList('My Matches');
    // keep a stable shell: reuse skeleton inside view
    root.innerHTML = `<div class="view">${ptrHtml()}
      <div class="top"><button class="top__back" data-action="go" data-to="home" aria-label="Back">${icon('back')}</button><div><h1>My Matches</h1><p>Every match you joined, by status</p></div></div>
      <div class="tabs" id="matchTabs" role="tablist"><span class="tabs__pill" id="matchTabPill"></span>
        <button data-action="matches-tab" data-tab="ongoing" class="${matchesTab === 'ongoing' ? 'is-active' : ''}">Ongoing</button>
        <button data-action="matches-tab" data-tab="upcoming" class="${matchesTab === 'upcoming' ? 'is-active' : ''}">Upcoming</button>
        <button data-action="matches-tab" data-tab="completed" class="${matchesTab === 'completed' ? 'is-active' : ''}">Completed</button>
      </div>
      <div id="matchList" class="match-list"><div class="skeleton sk-card"></div><div class="skeleton sk-card"></div></div>
    </div>`;
    const tabIndex = { ongoing: 0, upcoming: 1, completed: 2 }[matchesTab];
    const pill = $('#matchTabPill'); if (pill) pill.style.transform = `translateX(${tabIndex * 100}%)`;
    const [contests, games] = await Promise.all([
      getContests(true),
      getGames(false).catch(() => S.games || []),
    ]);
    if (seq !== renderSeq) return;
    S.games = games;
    const filtered = (contests || []).filter((t) => {
      if (matchesTab === 'ongoing') return t.status === 'ongoing';
      if (matchesTab === 'upcoming') return t.status === 'upcoming';
      return ['result', 'resulted', 'cancelled'].includes(t.status);
    });
    const list = $('#matchList');
    if (!list) return;
    if (!filtered.length) {
      const empty = {
        ongoing: ['No ongoing matches', 'When a match you joined goes live, it appears here with room details after release.'],
        upcoming: ['No upcoming matches', 'Join a match from a game page and it will show up here.'],
        completed: ['No completed matches yet', 'Results and your kills, rank and winnings appear here.'],
      }[matchesTab];
      list.innerHTML = `<div class="empty"><div class="empty__icon">${icon('calendar')}</div><h3>${empty[0]}</h3><p>${empty[1]}</p><button class="btn btn--primary" data-action="go" data-to="home">Browse games</button></div>`;
    } else {
      list.innerHTML = filtered.map((t) => matchCardHtml({ ...t, joined: true }, matchesTab === 'completed' ? 'resulted' : matchesTab)).join('');
      attachImageFallbacks(list);
    }
  }

  // --------------------------------------------------------------- RESULTS
  async function renderResultsDetail(root, seq, id) {
    if (!id) { navigate('matches/completed'); return; }
    root.innerHTML = `<div class="view">${lightTop('Result', 'Match result and winnings')}<div class="content"><div class="skeleton skeleton--light" style="height:160px"></div></div></div>`;
    try {
      const contests = await getContests(true);
      if (seq !== renderSeq) return;
      const match = (contests || []).find((t) => String(t.id) === String(id));
      if (!match) {
        root.innerHTML = `<div class="view">${lightTop('Result', 'Match result and winnings')}<div class="empty"><div class="empty__icon">${icon('trophy')}</div><h3>Result not found</h3><p>This match is not in your history yet.</p><button class="btn btn--primary" data-action="go" data-to="matches/completed">My matches</button></div></div>`;
        return;
      }
      const rows = Array.isArray(match.result_summary) ? match.result_summary : [];
      root.innerHTML = `<div class="view">${lightTop('#' + (match.match_no || String(match.id).slice(-6)), match.title || 'Match result')}<div class="content">
        <div class="profile-card" style="padding:14px">
          <div class="own-result" style="align-items:flex-start"><span>Your rank</span><b class="num">${esc(match.my_rank == null ? '—' : match.my_rank)}</b></div>
          <div class="own-result" style="align-items:flex-start"><span>Your kills</span><b class="num">${Number(match.my_kills || 0)}</b></div>
          <div class="own-result" style="align-items:flex-start"><span>Your reward</span><b class="num">${money(match.my_prize)}</b></div>
          <p class="muted">Payout status: ${esc(match.payout_status || 'PUBLISHED')}</p>
        </div>
        ${rows.length ? `<h2 class="section-title">Top results</h2><div class="tx-list">${rows.map((w, i) => `<div class="tx"><div class="tx__icon">${icon('trophy')}</div><div class="tx__body"><strong>#${esc(w.rank || i + 1)} ${esc(w.username || 'Player')}</strong><small>${Number(w.kills || 0)} kills</small></div><div class="tx__amount num">${money(w.winnings)}</div></div>`).join('')}</div>` : ''}
        <button class="btn btn--ghost btn--full" data-action="go" data-to="matches/completed">Back to my matches</button>
      </div></div>`;
    } catch (e) {
      if (seq !== renderSeq) return;
      showFatal(root, e.message || 'Could not load this result.', 'retry');
    }
  }

  // -------------------------------------------------------------- LIVE LOBBY
  function lobbyShell(title = 'Live Lobby') {
    return `<div class="view view--lobby">
      <div class="lobby__top">
        <button class="lobby__back" data-action="back" aria-label="Back">${icon('back')}</button>
        <div><h1>${esc(title)}</h1><p>${esc(title === 'Live Lobby' ? 'Pre-match room' : 'Match centre')}</p></div>
        <span class="lobby__live">LIVE</span>
      </div>
      <div id="lobbyBody" class="lobby__body">
        <div class="lobby__skeleton"></div>
      </div>
    </div>`;
  }
  function lobbyOffline(root, message) {
    lobbyState = null;
    if (lobbyTimer) { clearInterval(lobbyTimer); lobbyTimer = null; }
    const body = root.querySelector('#lobbyBody');
    if (!body) return;
    body.innerHTML = `<div class="lobby__panel lobby__panel--error">
      <h2>Live updates paused</h2>
      <p>${esc(message || 'We could not refresh this lobby. Any previous slot information may be out of date.')}</p>
      <p class="lobby__subtle">Check your connection, then try again. Nothing here is shown as current while offline.</p>
      <div class="lobby__actions">
        <button class="btn btn--primary" data-action="lobby-retry">Try again</button>
        <button class="btn btn--ghost" data-action="go" data-to="matches/upcoming">All matches</button>
      </div>
    </div>`;
  }
  function renderLobbyBody(root, d) {
    const body = root.querySelector('#lobbyBody');
    if (!body) return;
    if (['result', 'resulted', 'cancelled'].includes(String(d.status || '').toLowerCase())) {
      if (lobbyTimer) { clearInterval(lobbyTimer); lobbyTimer = null; }
      const cancelled = d.status === 'cancelled';
      body.innerHTML = `<div class="lobby__panel">
        <div class="lobby__gold">${esc(d.title || 'Match')}</div>
        <h2>${cancelled ? 'Match cancelled' : 'Match completed'}</h2>
        <p class="lobby__subtle">The pre-match lobby is closed. ${cancelled ? 'Entry fees were refunded to joined players.' : 'Results and winnings are in your match history.'}</p>
        <div class="lobby__actions">
          <button class="btn btn--primary" ${cancelled ? `data-action="go" data-to="match/${esc(d.match_id || d.id)}"` : `data-action="view-results" data-id="${esc(d.match_id || d.id)}"`}>${cancelled ? 'Match details' : 'View results'}</button>
          <button class="btn btn--ghost" data-action="go" data-to="matches/completed">My matches</button>
        </div>
        ${socialStripHtml()}
      </div>`;
      return;
    }
    const slots = d.slots || { total: d.slots_total || 0, joined: d.joined_count || 0, remaining: d.available_slots || 0 };
    const players = Array.isArray(d.joined_players || d.players) ? (d.joined_players || d.players) : [];
    const empty = Math.max(0, Number(slots.remaining || 0));
    const emptySlots = Array.from({ length: Math.min(empty, 100) }, (_, i) =>
      `<div class="lobby__slot lobby__slot--empty"><span>${Number(slots.joined || 0) + i + 1}</span><b>Open slot</b><small>Available</small></div>`).join('');
    const playerSlots = players.map((p) =>
      `<div class="lobby__slot"><span>#${esc(p.slot || '')}</span><b>${esc(p.username || 'Player')}</b><small>${esc(p.game_id || p.in_game_name || 'Joined')}</small></div>`).join('');
    const facts = [
      ['Status', String(d.status || 'upcoming').toUpperCase()],
      ['Start time', fmtDateTime(d.start_time || d.match_time)],
      ['Entry fee', money(d.entry_fee)],
      ['Prize pool', money(d.prize_pool)],
      ['Per kill', money(d.per_kill)],
      ['Game mode', d.game_mode || d.match_type || '—'],
      ['Match ID', '#' + (d.match_no || String(d.match_id || '').slice(-6))],
      ['Slots', `${slots.joined}/${slots.total} · ${empty} open`],
    ];
    body.innerHTML = `<div class="lobby__hero">
        <div class="lobby__gold">${esc(d.title || 'Match')}</div>
        <div class="lobby__hero-meta">${esc(d.game || '')} · ${esc(d.map || '')} · ${esc(d.game_mode || d.match_type || '')}</div>
      </div>
      <div class="lobby__facts">
        ${facts.map(([k, v]) => `<div class="lobby__fact"><small>${esc(k)}</small><strong>${esc(v)}</strong></div>`).join('')}
      </div>
      <div class="lobby__section">
        <div class="lobby__section-head"><h2>Joined players</h2><span class="num">${slots.joined}/${slots.total} · ${empty} available</span></div>
        <div class="lobby__slots">${playerSlots}${emptySlots || '<div class="lobby__slot lobby__slot--empty"><span>—</span><b>No open slots</b><small>Match full</small></div>'}</div>
      </div>
      <div class="lobby__section">
        <div class="lobby__section-head"><h2>Instructions</h2></div>
        <p class="lobby__instructions">${esc(d.instructions || d.rules || 'Join before the match starts.')}</p>
      </div>
      ${socialStripHtml()}
      <div class="lobby__refresh" id="lobbyUpdated">Live · updated ${esc(new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }))} · refreshes every 60s</div>`;
  }
  async function renderLobby(root, seq, id) {
    if (!id) { navigate('matches/upcoming'); return; }
    await getSettings(false).catch(() => null);
    root.innerHTML = lobbyShell();
    const load = async () => {
      try {
        const d = await request('/api/tournaments/' + encodeURIComponent(id) + '/lobby', { auth: false });
        if (seq !== renderSeq) return;
        lobbyState = d;
        renderLobbyBody(root, d);
        const stamp = root.querySelector('#lobbyUpdated');
        if (stamp) stamp.textContent = 'Live · updated ' + new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) + ' · refreshes every 60s';
      } catch (e) {
        if (seq !== renderSeq) return;
        lobbyOffline(root, e.message);
      }
    };
    await load();
    if (seq === renderSeq && lobbyState && lobbyTimer === null) {
      lobbyTimer = setInterval(load, 60000);
    }
  }

  // ------------------------------------------------------------------- MENU
  async function renderMenu(root, seq) {
    root.innerHTML = `<div class="view view--menu">${ptrHtml()}
      <div class="menu-head"><div class="menu-title"><button class="top__back" style="border-color:var(--line);background:#fff;color:var(--ink)" data-action="go" data-to="home" aria-label="Back">${icon('back')}</button><h1>Menu</h1></div></div>
      <div class="menu-profile"><div class="menu-avatar"><div>${esc(initials(user.username))}</div></div><strong>${esc(user.username || 'Player')}</strong><small>${esc(user.phone ? '••••••' + String(user.phone).slice(-4) : 'REAL PLAY player')}</small></div>
      <div class="menu-stats"><div><strong class="num">–</strong><small>Matches Played</small></div><div><strong class="num">–</strong><small>Total Kills</small></div><div><strong class="num">–</strong><small>Total Earning</small></div></div>
      <div class="menu-list">${'<div class="skeleton skeleton--light" style="height:52px;margin:8px"></div>'.repeat(4)}</div>
    </div>`;
    const [contests, settings] = await Promise.all([getContests(false).catch(() => S.contests || []), getSettings(false)]);
    if (seq !== renderSeq) return;
    const stats = userStats();
    const showNotice = localStorage.getItem('rp_notice') === '1';
    const noticeText = String(settings.importanceNotice || '').trim();
    const rows = [
      ['page/profile', 'user', 'My Profile'],
      ['page/wallet', 'wallet', 'My Wallet'],
      ['page/stats', 'chart', 'My Statistics'],
      ['page/change-password', 'shield', 'Change password'],
      ['leaderboard', 'trophy', 'Top Players'],
      ['page/notifications', 'bell', 'Notifications'],
      ['__update', 'refresh', 'Check Updates', 'update'],
      ['page/contact', 'phone', 'Contact Us'],
      ['__notice', 'alert', 'Importance Notice', 'toggle'],
      ['page/faq', 'help', 'FAQ'],
      ['page/about', 'info', 'About Us'],
      ['page/privacy', 'shield', 'Privacy Policy'],
      ['page/terms', 'file', 'Terms & Conditions'],
      ['__logout', 'logout', 'Logout'],
    ];
    root.innerHTML = `<div class="view view--menu">
      ${ptrHtml()}
      <div class="menu-head"><div class="menu-title"><button class="top__back" style="border-color:var(--line);background:#fff;color:var(--ink)" data-action="go" data-to="home" aria-label="Back">${icon('back')}</button><h1>Menu</h1></div></div>
      <div class="menu-profile"><div class="menu-avatar"><div>${esc(initials(user.username))}</div></div><strong>${esc(user.username || 'Player')}</strong><small>${esc(user.phone ? '••••••' + String(user.phone).slice(-4) : 'REAL PLAY player')}</small></div>
      ${showNotice && noticeText ? `<div class="page-pad"><div class="own-result" style="align-items:flex-start"><span>${esc(noticeText)}</span></div></div>` : ''}
      <div class="menu-stats">
        <div><strong class="num">${stats.played}</strong><small>Matches Played</small></div>
        <div><strong class="num">${stats.kills}</strong><small>Total Kills</small></div>
        <div><strong class="num">${money(stats.earning)}</strong><small>Total Earning</small></div>
      </div>
      <div class="menu-list">
        ${rows.map(([to, ic, label, kind]) => `<button class="menu-row" ${kind === 'toggle' ? 'data-action="toggle-notice"' : kind === 'logout' ? 'data-action="logout"' : kind === 'update' ? 'data-action="check-updates"' : `data-action="go" data-to="${to}"`}>
          ${icon(ic)}<span>${label}</span>
          ${kind === 'toggle' ? `<span class="switch${showNotice ? ' is-on' : ''}" id="noticeSwitch" role="switch" aria-checked="${showNotice}"></span>` : icon('chev', 'chev')}
        </button>`).join('')}
      </div>
      <div class="build-stamp" style="padding:10px 16px 18px;font-family:var(--font-mono);font-size:10px;letter-spacing:.08em;color:#7E8A96;text-align:center">build ${esc(window.__RP_BUILD__ || 'dev')}</div>
    </div>`;
    attachImageFallbacks(root);
  }

  // ------------------------------------------------------------------- EARN
  async function renderEarn(root, seq) {
    const cached = S.wallet;
    if (!cached) root.innerHTML = ptrHtml() + skeletonList('Earn');
    const [settings, wallet] = await Promise.all([getSettings(false), getWallet(false).catch(() => S.wallet || { balance: 0, tx: [] })]);
    if (seq !== renderSeq) return;
    const code = user.referral_code || '—';
    const earned = referralEarnings();
    root.innerHTML = `<div class="view">
      ${ptrHtml()}
      <div class="top"><button class="top__back" data-action="go" data-to="home" aria-label="Back">${icon('back')}</button><div><h1>Earn</h1><p>Invite friends, both get wallet bonus</p></div></div>
      <div class="earn-hero">
        ${icon('gift')}
        <h2>Invite. Play. Earn.</h2>
        <p>Share your code. When a friend signs up with it, both wallets get 10 coins.</p>
        <div class="code-box"><strong>${esc(code)}</strong><button class="btn btn--gold btn--sm" data-action="copy" data-copy="${esc(code)}">${icon('copy')}Copy</button></div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:14px">
          <button class="btn btn--primary" data-action="share-referral">${icon('share')}Share code</button>
          <button class="btn btn--dark" data-action="go" data-to="page/wallet">${icon('wallet')}Wallet</button>
        </div>
      </div>
      <div class="page-pad"><div class="own-result" style="background:rgba(34,197,94,.08);border-color:rgba(34,197,94,.3);color:#D8FFE7;justify-content:space-between"><span>Referral bonus earned</span><b class="num">${money(earned)}</b></div></div>
      <h2 class="section-title page-pad">How it works</h2>
      <div class="steps">
        <div class="step"><span class="step__n">1</span><div><strong>Share your code</strong><p>Send your referral code to a friend who plays Free Fire or BGMI.</p></div></div>
        <div class="step"><span class="step__n">2</span><div><strong>They create an account</strong><p>Your friend enters the code on the sign-up screen.</p></div></div>
        <div class="step"><span class="step__n">3</span><div><strong>Both wallets get 10 coins</strong><p>The bonus is credited once per referred account, in a single transaction.</p></div></div>
      </div>
      <div style="height:12px"></div>
    </div>`;
  }

  // ------------------------------------------------------------ LEADERBOARD
  async function renderLeaderboard(root, seq) {
    root.innerHTML = ptrHtml() + skeletonList('Leaderboard');
    let rows;
    try { rows = await request(`/api/leaderboard?by=${encodeURIComponent(lbBy)}&limit=50`, { auth: false }); }
    catch (e) { if (seq === renderSeq) showFatal(root, e.message); return; }
    if (seq !== renderSeq) return;
    const value = (r) => lbBy === 'kills' ? `${Number(r.total_kills || 0).toLocaleString('en-IN')} kills` : money(r.total_winnings);
    const top = rows.slice(0, 3);
    const rest = rows.slice(3, 3 + lbLimit);
    const podium = top.length >= 3 ? [top[1], top[0], top[2]] : top;
    root.innerHTML = `<div class="view">
      ${ptrHtml()}
      <div class="top"><button class="top__back" data-action="go" data-to="home" aria-label="Back">${icon('back')}</button><div><h1>Leaderboard</h1><p>Top players by ${lbBy === 'kills' ? 'kills' : 'earnings'}</p></div></div>
      <div class="tabs tabs--two" id="lbTabs" role="tablist"><span class="tabs__pill" id="lbPill" style="width:calc((100% - 8px) / 2)"></span>
        <button data-action="lb-by" data-by="earnings" class="${lbBy === 'earnings' ? 'is-active' : ''}">Earnings</button>
        <button data-action="lb-by" data-by="kills" class="${lbBy === 'kills' ? 'is-active' : ''}">Kills</button>
      </div>
      ${top.length ? `<div class="podium">
        ${podium.map((r) => `<div class="podium__item podium__item--${r.rank}">
          <div class="podium__avatar">${esc(initials(r.username))}</div>
          <span class="podium__name">${esc(r.username)}</span>
          <span class="podium__value">${value(r)}</span>
          <div class="podium__base">${r.rank}</div>
        </div>`).join('')}
      </div>` : ''}
      ${rows.length ? `<div class="lb-list">
        ${rest.map((r) => `<div class="lb-row"><span class="lb-row__rank num">${r.rank}</span><div class="lb-row__avatar">${esc(initials(r.username))}</div><div><div class="lb-row__name">${esc(r.username)}</div><div class="subtle">${Number(r.tournaments_played || 0)} matches · ${Number(r.total_kills || 0)} kills</div></div><div class="lb-row__value">${value(r)}</div></div>`).join('')}
      </div>` : `<div class="empty"><div class="empty__icon">${icon('trophy')}</div><h3>No ranked players yet</h3><p>Leaderboard fills up after the first declared results.</p></div>`}
      ${rows.length > 3 + lbLimit ? `<div class="page-pad" style="margin-top:12px"><button class="btn btn--ghost btn--full" data-action="lb-more">Load more players</button></div>` : ''}
      <div style="height:16px"></div>
    </div>`;
    const lbPill = $('#lbPill');
    if (lbPill) lbPill.style.transform = lbBy === 'kills' ? 'translateX(100%)' : 'translateX(0)';
  }

  // ------------------------------------------------------------ PAGE VIEWS
  async function renderPage(root, seq, page, query) {
    if (['wallet', 'notifications', 'faq', 'about', 'privacy', 'terms', 'contact', 'profile', 'stats', 'importance', 'change-password', 'add-email'].includes(page)) {
      if (page === 'wallet') return renderWallet(root, seq);
      if (page === 'notifications') return renderNotifications(root, seq);
      if (page === 'faq') return renderFaq(root, seq);
      if (page === 'about') return renderTextPage(root, seq, 'about', 'About Us');
      if (page === 'privacy') return renderTextPage(root, seq, 'privacy', 'Privacy Policy');
      if (page === 'terms') return renderTextPage(root, seq, 'terms', 'Terms & Conditions');
      if (page === 'contact') return renderContact(root, seq);
      if (page === 'profile') return renderProfile(root, seq);
      if (page === 'stats') return renderStats(root, seq);
      if (page === 'importance') return renderTextPage(root, seq, 'importance', 'Importance Notice');
      if (page === 'change-password') return renderChangePassword(root, seq, false);
      if (page === 'add-email') { emailFlow.forced = false; return renderAddEmail(root, seq, false); }
    }
    showFatal(root, 'That page does not exist.');
  }

  function lightTop(title, sub, backTo = 'menu') {
    return `<div class="top top--light"><button class="top__back" data-action="go" data-to="${backTo}" aria-label="Back">${icon('back')}</button><div><h1>${esc(title)}</h1>${sub ? `<p>${esc(sub)}</p>` : ''}</div></div>`;
  }

  async function renderTextPage(root, seq, key, title) {
    root.innerHTML = `<div class="view view--menu">${lightTop(title)}<div class="content"><div class="skeleton skeleton--light" style="height:140px"></div></div></div>`;
    const settings = await getSettings(false);
    if (seq !== renderSeq) return;
    const body = key === 'about' ? settings.aboutUs : key === 'privacy' ? settings.privacyPolicy : key === 'terms' ? settings.terms : settings.importanceNotice;
    const text = String(body || '').trim() || 'This information has not been published yet. Please check back soon.';
    root.innerHTML = `<div class="view view--menu">${lightTop(title)}<div class="content">
      ${text.split(/\n+/).filter(Boolean).map((p) => `<p>${esc(p)}</p>`).join('')}
    </div></div>`;
  }

  async function renderFaq(root, seq) {
    root.innerHTML = `<div class="view view--menu">${lightTop('FAQ', 'Common questions')}<div class="content"><div class="skeleton skeleton--light" style="height:120px"></div></div></div>`;
    const settings = await getSettings(false);
    if (seq !== renderSeq) return;
    const faq = Array.isArray(settings.faq) ? settings.faq : [];
    root.innerHTML = `<div class="view view--menu">${lightTop('FAQ', 'Common questions')}<div class="content">
      ${faq.length ? `<div class="faq">${faq.map((f) => `<div class="faq__item"><button class="faq__q" data-action="faq-toggle">${esc(f.q || 'Question')}${icon('chev', 'chev')}</button><div class="faq__a">${esc(f.a || '')}</div></div>`).join('')}</div>`
        : `<div class="empty"><div class="empty__icon">${icon('help')}</div><h3>No FAQs yet</h3><p>The admin can add questions and answers from the admin app.</p></div>`}
    </div></div>`;
  }

  async function renderContact(root, seq) {
    root.innerHTML = `<div class="view view--menu">${lightTop('Contact Us', 'Reach the REAL PLAY team')}<div class="content"><div class="skeleton skeleton--light" style="height:120px"></div></div></div>`;
    const settings = await getSettings(false);
    if (seq !== renderSeq) return;
    const c = settings.contact || {};
    const rows = [];
    if (c.email) rows.push({ key: 'email', label: 'Email', icon: 'send', href: `mailto:${c.email}`, available: true });
    socialRows().forEach((row) => rows.push(row));
    if (c.whatsapp && !rows.some((r) => r.key === 'whatsapp')) {
      rows.push({
        key: 'whatsapp', label: 'WhatsApp', icon: 'phone',
        href: String(c.whatsapp).startsWith('http') ? c.whatsapp : `https://wa.me/${String(c.whatsapp).replace(/\D/g, '')}`,
        available: true,
      });
    }
    if (c.telegram && !rows.some((r) => r.key === 'telegram')) {
      rows.push({
        key: 'telegram', label: 'Telegram', icon: 'send',
        href: String(c.telegram).startsWith('http') ? c.telegram : `https://t.me/${String(c.telegram).replace(/^@/, '')}`,
        available: true,
      });
    }
    root.innerHTML = `<div class="view view--menu">${lightTop('Contact Us', 'Reach the REAL PLAY team')}<div class="content">
      <div class="menu-list" style="margin:0">${rows.map((r) => r.available
        ? `<button class="menu-row" data-action="open-social" data-url="${esc(r.href)}">${icon(r.icon)}<span>${esc(r.label)}</span>${icon('chev', 'chev')}</button>`
        : `<div class="menu-row is-unavailable">${icon(r.icon)}<span>${esc(r.label)}</span><small>Not available</small></div>`).join('')}</div>
      <p>For match issues include your in-game name, match number and a screenshot of the lobby.</p>
    </div></div>`;
  }

  async function renderChangePassword(root, seq, forced) {
    if (seq !== renderSeq) return;
    root.innerHTML = `<div class="view view--menu">
      <div class="top top--light">
        ${forced ? '' : `<button class="top__back" data-action="back" data-to="page/profile" aria-label="Back">${icon('back')}</button>`}
        <div><h1>Change password</h1><p>${forced ? 'Required after an administrator reset' : 'Keep your account secure'}</p></div>
      </div>
      <div class="content">
        ${forced ? `<div class="own-result" style="align-items:flex-start;margin-bottom:14px"><span>Your password was reset by support. Set a new password before you continue.</span></div>` : ''}
        <div class="field"><label for="cpCur">Current password</label><input class="input" id="cpCur" type="password" autocomplete="current-password" placeholder="Current or temporary password"></div>
        <div class="field"><label for="cpNew">New password</label><input class="input" id="cpNew" type="password" autocomplete="new-password" minlength="8" placeholder="At least 8 characters"></div>
        <div class="field"><label for="cpConfirm">Confirm new password</label><input class="input" id="cpConfirm" type="password" autocomplete="new-password" minlength="8" placeholder="Repeat the new password"></div>
        <button class="btn btn--primary btn--full" data-action="change-password" style="margin-top:6px">Save new password</button>
        ${forced ? `<button class="btn btn--ghost btn--full" data-action="logout" style="margin-top:8px">Sign out</button>` : ''}
        <p class="subtle" style="color:var(--ink-3);font-size:11px;margin-top:12px">Changing your password signs out other devices.</p>
      </div>
    </div>`;
  }

  async function changePassword() {
    const cur = String(($('#cpCur') || {}).value || '');
    const next = String(($('#cpNew') || {}).value || '');
    const confirm = String(($('#cpConfirm') || {}).value || '');
    if (!cur) { toast('Enter your current password.', 'error'); return; }
    if (next.length < 8) { toast('New password must be at least 8 characters.', 'error'); return; }
    if (next !== confirm) { toast('The new passwords do not match.', 'error'); return; }
    const btn = overlayRoot.querySelector('[data-action="change-password"]') || document.querySelector('[data-action="change-password"]');
    if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
    try {
      const r = await request('/api/my/change-password', { method: 'POST', body: { current_password: cur, new_password: next } });
      setSession(r.token, { ...user, must_change_password: false });
      toast('Password changed.');
      if (location.hash === '#page/change-password') navigate('page/profile'); else route();
    } catch (e) {
      toast(e.message, 'error');
      if (btn) { btn.disabled = false; btn.textContent = 'Save new password'; }
    }
  }


  async function renderProfile(root, seq) {
    await refreshUserProfile();
    const contests = await getContests(false).catch(() => S.contests || []);
    if (seq !== renderSeq) return;
    const stats = userStats();
    const verified = !!user.email_verified;
    root.innerHTML = `<div class="view view--menu">${lightTop('My Profile')}<div class="content">
      <div class="profile-card">
        <div class="profile-line"><span>Username</span><strong>${esc(user.username || 'Player')}</strong></div>
        <div class="profile-line"><span>Phone</span><strong class="num">${esc(user.phone || '—')}</strong></div>
        <div class="profile-line"><span>Email</span><strong style="font-size:12px;word-break:break-all;text-align:right">${esc(user.email || 'Not added')}${user.email ? `<span class="email-status${verified ? '' : ' is-pending'}">${verified ? 'Verified' : 'Not verified'}</span>` : ''}</strong></div>
        <div class="profile-line"><span>Player ID</span><strong class="num" style="font-size:11px">${esc(user.id || '—')}</strong></div>
        <div class="profile-line"><span>Referral code</span><strong>${esc(user.referral_code || '—')}</strong></div>
        <div class="profile-line"><span>Wallet balance</span><strong class="num">${money(user.wallet_balance)}</strong></div>
        <div class="profile-line"><span>Matches played</span><strong class="num">${stats.played}</strong></div>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
        <button class="btn btn--primary" data-action="go" data-to="page/stats">${icon('chart')}My statistics</button>
        <button class="btn btn--ghost" data-action="go" data-to="page/wallet">${icon('wallet')}My wallet</button>
        <button class="btn btn--ghost" data-action="profile-email" style="grid-column:1/-1">${verified ? 'Change email' : 'Add email'}</button>
        <button class="btn btn--ghost" data-action="go" data-to="page/change-password" style="grid-column:1/-1">Change password</button>
      </div>
      <div class="build-stamp" style="padding:14px 0 4px;font-family:var(--font-mono);font-size:10px;letter-spacing:.08em;color:#9AA7B3;text-align:center">build ${esc(window.__RP_BUILD__ || 'dev')}</div>
    </div></div>`;
  }

  // --------------------------------------------------------- email ownership
  function refreshAddEmail() {
    const root = $('#viewRoot');
    if (root) renderAddEmail(root, renderSeq, emailFlow.forced);
  }

  function renderAddEmail(root, seq, forced) {
    if (!user) return;
    if (!forced && user.email_verified) { navigate('page/profile'); return; }
    emailFlow.mode = 'add';
    emailFlow.forced = !!forced;
    appRoot.classList.toggle('is-forced', !!forced);
    if (emailFlow.step !== 2) emailFlow.step = 1;
    if (!emailFlow.address) emailFlow.address = user.email || '';
    const top = forced
      ? `<div class="top top--light"><div><h1>${esc(t('addEmailTitle'))}</h1><p>${esc(t('emailRequired'))}</p></div></div>`
      : lightTop(t('addEmailTitle'), t('addEmailBody'));
    root.innerHTML = `<div class="view view--menu">${top}<div class="content">
      <div class="email-hero"><strong>${esc(t('addEmailTitle'))}</strong><span>${esc(t('addEmailBody'))}</span><span>${esc(t('addEmailHero'))}</span></div>
      <div class="field" style="margin-top:14px"><label for="addEmailInput">${esc(t('email'))}</label><input class="input" id="addEmailInput" type="email" inputmode="email" autocomplete="email" maxlength="254" value="${esc(emailFlow.address || '')}" placeholder="${esc(t('emailPh'))}"></div>
      <p class="form-error" id="addEmailError" role="alert" hidden style="margin-top:10px"></p>
      ${emailFlow.step === 2 ? `
        <div style="display:grid;gap:10px;margin-top:14px">
          <p class="auth__note">${esc(t('codeSentTo'))} <strong>${esc(emailFlow.address)}</strong></p>
          <div class="otp-row" id="addEmailOtpRow" role="group" aria-label="Verification code">
            ${otpBoxes()}
          </div>
          <p class="form-error" id="addEmailError2" role="alert" hidden></p>
          <button class="btn btn--primary btn--full" type="button" data-action="add-email-verify">${esc(t('verifyEmail'))}</button>
          <button class="btn btn--ghost btn--full" type="button" data-action="add-email-resend" id="addEmailResend">${esc(t('resend'))}</button>
          <button class="btn btn--ghost btn--full" type="button" data-action="add-email-back">${esc(t('back'))}</button>
          <p class="auth__note">${esc(t('spam'))}</p>
        </div>` : `
        <button class="btn btn--primary btn--full" type="button" data-action="add-email-send" style="margin-top:14px">${esc(t('sendCode'))}</button>
        <p class="auth__note" style="margin-top:10px">${esc(t('spam'))}</p>`}
      ${!forced && user.allow_email_skip ? `<button class="btn btn--ghost btn--full" type="button" data-action="add-email-later" style="margin-top:8px">${esc(t('later'))}</button>` : ''}
      <button class="btn btn--ghost btn--full" type="button" data-action="logout" style="margin-top:8px">${esc(t('signOut'))}</button>
    </div></div>`;
    if (emailFlow.step === 2) {
      focusOtp('addEmailOtpRow', 0);
      const resend = $('#addEmailResend');
      if (resend && emailFlow.resendLeft > 0) beginCooldown(resend, emailFlow.resendLeft, t('resend'));
    }
  }

  async function sendAddEmailCode(button) {
    const address = String(($('#addEmailInput') || {}).value || '').trim();
    setError('addEmailError', '');
    setError('addEmailError2', '');
    if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(address)) { setError('addEmailError', t('enterValidEmail')); return; }
    setButton(button, true, t('sending'));
    try {
      const r = await request('/api/my/email/request-otp', { method: 'POST', body: { email: address } });
      emailFlow.address = address;
      emailFlow.step = 2;
      emailFlow.resendLeft = r.resend_after_seconds || 60;
      refreshAddEmail();
      toast(t('codeSent'));
    } catch (e) {
      setError('addEmailError', e.message);
      const wait = e.data && e.data.retry_after_seconds;
      if (wait) emailFlow.resendLeft = wait;
    } finally {
      setButton(button, false, t('sendCode'));
    }
  }

  async function resendAddEmailCode(button) {
    setError('addEmailError2', '');
    setButton(button, true, t('sending'));
    try {
      const r = await request('/api/my/email/request-otp', { method: 'POST', body: { email: emailFlow.address } });
      clearOtp('addEmailOtpRow');
      focusOtp('addEmailOtpRow', 0);
      beginCooldown(button, r.resend_after_seconds || 60, t('resend'));
      toast(t('codeSent'));
    } catch (e) {
      setError('addEmailError2', e.message);
      const wait = e.data && e.data.retry_after_seconds;
      if (wait) beginCooldown(button, wait, t('resend'));
      else setButton(button, false, t('resend'));
    }
  }

  async function verifyAddEmail(button) {
    const code = readOtp('addEmailOtpRow');
    setError('addEmailError2', '');
    if (code.length !== 6) { setError('addEmailError2', t('enterCode')); return; }
    setButton(button, true, t('verifying'));
    try {
      const r = await request('/api/my/email/verify', { method: 'POST', body: { email: emailFlow.address, code } });
      setSession(token, { ...user, ...r.user });
      emailFlow = { mode: 'add', step: 1, address: '', forced: false, currentPassword: '' };
      appRoot.classList.remove('is-forced');
      toast('Email verified.');
      if (location.hash === '#page/add-email') navigate('page/profile'); else route();
    } catch (e) {
      setError('addEmailError2', e.message);
      if (e.data && e.data.code === 'OTP_INVALID') { clearOtp('addEmailOtpRow'); focusOtp('addEmailOtpRow', 0); }
    } finally {
      setButton(button, false, t('verifyEmail'));
    }
  }

  // ------------------------------------------------------------ change email
  function openChangeEmailSheet() {
    if (!user || !user.email_verified) { navigate('page/add-email'); return; }
    emailFlow = { mode: 'change', step: 1, address: '', forced: false, currentPassword: '' };
    renderChangeEmailSheet();
  }
  function renderChangeEmailSheet() {
    if (!emailFlow || emailFlow.mode !== 'change') return;
    if (emailFlow.step === 1) {
      openSheet(`
        <h2>${esc(t('changeEmailTitle'))}</h2>
        <p style="font-size:12px;color:var(--ink-3);margin:0 0 12px;line-height:1.5">${esc(t('changeEmailBody'))}</p>
        <div style="display:grid;gap:10px">
          <div class="field"><label for="cePass">${esc(t('currentPassword'))}</label><input class="input" id="cePass" type="password" autocomplete="current-password" placeholder="${esc(t('currentPassword'))}"></div>
          <div class="field"><label for="ceEmail">${esc(t('newEmail'))}</label><input class="input" id="ceEmail" type="email" inputmode="email" autocomplete="email" value="${esc(emailFlow.address || '')}" placeholder="${esc(t('emailPh'))}"></div>
          <p class="form-error" id="ceError" role="alert" hidden></p>
          <button class="btn btn--primary btn--full" type="button" data-action="change-email-send">${esc(t('sendChangeCode'))}</button>
          <button class="btn btn--ghost btn--full" type="button" data-close>${esc(t('back'))}</button>
        </div>`);
      return;
    }
    openSheet(`
      <h2>${esc(t('checkEmail'))}</h2>
      <p style="font-size:12px;color:var(--ink-3);margin:0 0 10px;line-height:1.5">${esc(t('codeSentTo'))} <strong>${esc(emailFlow.address)}</strong></p>
      <div class="otp-row" id="ceOtpRow" role="group" aria-label="Verification code">
        ${otpBoxes()}
      </div>
      <p class="form-error" id="ceError2" role="alert" hidden style="margin-top:10px"></p>
      <div style="display:grid;gap:8px;margin-top:12px">
        <button class="btn btn--primary btn--full" type="button" data-action="change-email-verify">${esc(t('verifyEmail'))}</button>
        <button class="btn btn--ghost btn--full" type="button" data-action="change-email-resend" id="ceResend">${esc(t('resend'))}</button>
        <button class="btn btn--ghost btn--full" type="button" data-action="change-email-back">${esc(t('back'))}</button>
      </div>
      <p class="auth__note" style="margin-top:10px">${esc(t('spam'))}</p>`);
    focusOtp('ceOtpRow', 0);
    const resend = $('#ceResend');
    if (resend && emailFlow.resendLeft > 0) beginCooldown(resend, emailFlow.resendLeft, t('resend'));
  }
  async function sendChangeEmailCode(button) {
    const password = String(($('#cePass') || {}).value || '');
    const address = String(($('#ceEmail') || {}).value || '').trim();
    setError('ceError', '');
    if (!password) { setError('ceError', t('enterPassword')); return; }
    if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(address)) { setError('ceError', t('enterValidEmail')); return; }
    setButton(button, true, t('sending'));
    try {
      const r = await request('/api/my/email/change/request-otp', {
        method: 'POST', body: { current_password: password, new_email: address },
      });
      emailFlow.address = address;
      emailFlow.currentPassword = password;
      emailFlow.step = 2;
      emailFlow.resendLeft = r.resend_after_seconds || 60;
      renderChangeEmailSheet();
      toast(t('codeSent'));
    } catch (e) {
      setError('ceError', e.message);
    } finally {
      setButton(button, false, t('sendChangeCode'));
    }
  }
  async function resendChangeEmailCode(button) {
    setError('ceError2', '');
    setButton(button, true, t('sending'));
    try {
      const r = await request('/api/my/email/change/request-otp', {
        method: 'POST', body: { current_password: emailFlow.currentPassword, new_email: emailFlow.address },
      });
      clearOtp('ceOtpRow');
      focusOtp('ceOtpRow', 0);
      beginCooldown(button, r.resend_after_seconds || 60, t('resend'));
      toast(t('codeSent'));
    } catch (e) {
      setError('ceError2', e.message);
      const wait = e.data && e.data.retry_after_seconds;
      if (wait) beginCooldown(button, wait, t('resend'));
      else setButton(button, false, t('resend'));
    }
  }
  async function verifyChangeEmail(button) {
    const code = readOtp('ceOtpRow');
    setError('ceError2', '');
    if (code.length !== 6) { setError('ceError2', t('enterCode')); return; }
    setButton(button, true, t('verifying'));
    try {
      const r = await request('/api/my/email/change/verify', {
        method: 'POST', body: { new_email: emailFlow.address, code },
      });
      setSession(r.token, r.user);
      emailFlow = { mode: 'add', step: 1, address: '', forced: false, currentPassword: '' };
      closeSheet();
      toast(t('changeEmailDone'));
      route();
    } catch (e) {
      setError('ceError2', e.message);
      if (e.data && e.data.code === 'OTP_INVALID') { clearOtp('ceOtpRow'); focusOtp('ceOtpRow', 0); }
    } finally {
      setButton(button, false, t('verifyEmail'));
    }
  }

  async function renderStats(root, seq) {
    root.innerHTML = `<div class="view view--menu">${lightTop('My Statistics')}<div class="content"><div class="skeleton skeleton--light" style="height:120px"></div></div></div>`;
    const contests = await getContests(false).catch(() => S.contests || []);
    if (seq !== renderSeq) return;
    const stats = userStats();
    const played = contests.filter((t) => ['result', 'resulted'].includes(t.status));
    root.innerHTML = `<div class="view view--menu">${lightTop('My Statistics')}<div class="content">
      <div class="menu-stats" style="margin:0">
        <div><strong class="num">${stats.played}</strong><small>Matches Played</small></div>
        <div><strong class="num">${stats.kills}</strong><small>Total Kills</small></div>
        <div><strong class="num">${money(stats.earning)}</strong><small>Total Earning</small></div>
      </div>
      <h2 style="font-family:var(--font-display);font-size:18px;margin-top:4px">Recent results</h2>
      ${played.length ? played.slice(0, 20).map((t) => `<div class="profile-card" style="padding:12px">
        <div style="display:flex;justify-content:space-between;gap:10px"><strong style="font-family:var(--font-display);font-size:15px">${esc(t.title)} <span style="color:var(--ink-3)">#${esc(t.match_no || '')}</span></strong><span class="num" style="font-weight:600">${money(t.my_prize)}</span></div>
        <div class="subtle" style="color:var(--ink-3)">${esc(t.game || '')} · Rank ${t.my_rank || '—'} · ${Number(t.my_kills || 0)} kills · ${esc(fmtDateShort(t.match_time))}</div>
      </div>`).join('') : `<div class="empty"><div class="empty__icon">${icon('chart')}</div><h3>No results yet</h3><p>Play a match and your kills, rank and winnings will be tracked here.</p></div>`}
    </div></div>`;
  }

  async function renderNotifications(root, seq) {
    root.innerHTML = `<div class="view view--menu">${lightTop('Notifications', 'Match updates and announcements')}<div class="content"><div class="skeleton skeleton--light" style="height:120px"></div></div></div>`;
    let list;
    try { list = await getNotifs(true); } catch (e) { if (seq === renderSeq) showFatal(root, e.message); return; }
    if (seq !== renderSeq) return;
    localStorage.setItem('rp_last_notif', String(Date.now()));
    S.notifs = list;
    root.innerHTML = `<div class="view view--menu">${lightTop('Notifications', 'Match updates and announcements')}<div class="content">
      ${list.length ? list.map((n) => `<button class="profile-card notif-card" style="padding:12px;gap:4px;text-align:left" data-action="open-notif" data-screen="${esc(n.screen || '')}" data-match="${esc(n.target_match_id || '')}">
        <div style="display:flex;justify-content:space-between;gap:10px;align-items:baseline"><strong style="font-size:13px">${esc(n.title || 'Notification')}</strong><span class="subtle" style="color:var(--ink-3);white-space:nowrap">${esc(fmtDateShort(n.created_at))}</span></div>
        <p style="font-size:12px;color:var(--ink-2)">${esc(n.message || '')}</p>
      </button>`).join('') : `<div class="empty"><div class="empty__icon">${icon('bell')}</div><h3>No notifications yet</h3><p>Room releases, match results and admin announcements arrive here.</p></div>`}
    </div></div>`;
  }

  // ----------------------------------------------------------------- WALLET
  async function renderWallet(root, seq) {
    root.innerHTML = `<div class="view">${ptrHtml()}<div class="top"><button class="top__back" data-action="go" data-to="menu" aria-label="Back">${icon('back')}</button><div><h1>My Wallet</h1><p>Balance, deposits and withdrawals</p></div></div><div class="match-list"><div class="skeleton sk-card"></div></div></div>`;
    let wallet;
    try {
      const [w, s] = await Promise.all([
        getWallet(true),
        getSettings(false).catch(() => S.settings || null),
      ]);
      wallet = w;
      if (s) S.settings = s;
    } catch (e) { if (seq === renderSeq) showFatal(root, e.message); return; }
    if (seq !== renderSeq) return;
    const addOn = paymentsEnabled() && paymentsAvailable();
    const txs = wallet.tx || [];
    const methodLabel = {
      referral_bonus: 'Referral bonus', entry_fee: 'Match entry fee', match_winnings: 'Match winnings',
      match_cancelled_refund: 'Match cancelled refund', withdraw_refund: 'Withdrawal refund', upi: 'UPI deposit',
      deposit: 'Coin top-up', test_seed: 'Wallet credit', ocr_screenshot: 'UPI deposit', bank_sms: 'UPI deposit',
      manual_admin: 'Admin verified deposit', manual_adjustment: 'Admin wallet adjustment',
    };
    root.innerHTML = `<div class="view">
      ${ptrHtml()}
      <div class="top"><button class="top__back" data-action="go" data-to="menu" aria-label="Back">${icon('back')}</button><div><h1>My Wallet</h1><p>${addOn ? 'Balance, top-ups and withdrawals' : 'Balance and withdrawals'}</p></div></div>
      <div class="wallet-card">
        <small>Available balance</small>
        <h2 class="num">${money(wallet.balance)}</h2>
        <div class="wallet-card__actions"${addOn ? '' : ' style="grid-template-columns:1fr"'}>
          ${addOn ? `<button class="btn btn--gold" data-action="wallet-add">${icon('plus')}Add coins</button>` : ''}
          <button class="btn btn--dark" data-action="wallet-withdraw">${icon('arrow-down')}Withdraw</button>
        </div>
      </div>
      ${addOn ? '' : `<div class="soon-note" role="status">${icon('clock')}<div><strong>Adding coins is coming soon</strong><span>Online top-ups are being set up. Withdrawals and match winnings work as usual.</span></div></div>`}
      <h2 class="section-title page-pad">Transactions</h2>
      ${txs.length ? `<div class="tx-list">${txs.map((t) => `<div class="tx ${t.type === 'debit' ? 'tx--debit' : ''}">
        <div class="tx__icon">${icon(t.method === 'manual_adjustment' ? 'wallet' : (t.type === 'debit' ? 'arrow-down' : 'plus'))}</div>
        <div class="tx__body"><strong>${esc(methodLabel[t.method] || (t.type === 'debit' ? 'Debit' : 'Credit'))}${t.match_title ? ` · ${esc(t.match_title)}` : ''}${t.status !== 'success' ? ` · ${esc(t.status)}` : ''}</strong><small>${esc(fmtDateTime(t.created_at))}${t.utr ? ` · UTR ${esc(t.utr)}` : ''}${t.reason ? ` · ${esc(t.reason)}` : ''}</small></div>
        <div class="tx__amount num">${t.type === 'debit' ? '−' : '+'}${money(Math.abs(Number(t.amount || 0)))}</div>
      </div>`).join('')}</div>`
        : `<div class="empty"><div class="empty__icon">${icon('wallet')}</div><h3>No transactions yet</h3><p>Join a match and the ledger will show it here.</p></div>`}
      <div style="height:16px"></div>
    </div>`;
  }

  function openAddMoney() {
    payActiveOrder = null;
    payBusy = false;
    if (!paymentsEnabled() || !paymentsAvailable()) {
      openSheet(`
        ${payTestBanner()}
        <h2>Adding coins is coming soon</h2>
        <p style="font-size:13px;color:var(--ink-2)">Online top-ups are being set up. You can still withdraw your winnings from the wallet.</p>
        <div class="sheet__actions"><button class="btn btn--ghost btn--full" data-close>Close</button></div>`, { center: true });
      return;
    }
    const amounts = paymentAmounts();
    if (!amounts.includes(paySelectedAmount)) paySelectedAmount = amounts[0];
    openSheet(`
      ${payTestBanner()}
      <h2>Add coins</h2>
      <p style="font-size:12px;color:var(--ink-3);margin-bottom:10px">Choose a top-up amount. You will confirm the payment on the secure payment page.</p>
      ${payWaitNotice()}
      <div class="pay-amounts">${amounts.map((a) => `<button class="btn ${a === paySelectedAmount ? 'btn--primary' : 'btn--ghost'} pay-amount" data-action="select-pay-amount" data-amt="${a}">${a} coins</button>`).join('')}</div>
      <div class="field"><label for="payCustom">Other amount (${paymentMin()}–${paymentMax()} coins)</label><input class="input" id="payCustom" type="number" min="${paymentMin()}" max="${paymentMax()}" step="1" inputmode="numeric" placeholder="Enter coin amount"></div>
      <button class="btn btn--ghost btn--full" data-action="apply-custom-amount">Use this amount</button>
      <div id="paySummaryBox">${paySummary(paySelectedAmount)}</div>
      <div class="sheet__actions">
        <button class="btn btn--primary btn--full" data-action="create-payment">Continue to payment</button>
        <button class="btn btn--ghost btn--full" data-close>Cancel</button>
      </div>`);
  }

  function selectPayAmount(amount) {
    const a = Number(amount);
    if (!paymentAmounts().includes(a)) return;
    paySelectedAmount = a;
    $$('.pay-amount').forEach((b) => b.className = 'btn pay-amount ' + (Number(b.dataset.amt) === a ? 'btn--primary' : 'btn--ghost'));
    const box = $('#paySummaryBox');
    if (box) box.innerHTML = paySummary(a);
  }

  function applyCustomAmount() {
    const input = $('#payCustom');
    const amount = Number((input || {}).value || 0);
    if (!Number.isInteger(amount) || amount < paymentMin() || amount > paymentMax()) {
      toast('Enter a whole amount between ' + paymentMin() + ' and ' + paymentMax() + ' coins.', 'error');
      return;
    }
    paySelectedAmount = amount;
    $$('.pay-amount').forEach((b) => b.className = 'btn btn--ghost pay-amount');
    const box = $('#paySummaryBox');
    if (box) box.innerHTML = paySummary(amount);
    toast('Amount set to ' + amount + ' coins.');
  }

  function openPaymentPage(url) {
    if (!url) return;
    try { localStorage.setItem('rp_pay_order', JSON.stringify(payActiveOrder || { order_id: currentOrderFromUrl(url) })); }
    catch (_) { /* storage unavailable */ }
    // Keep the REAL PLAY SPA alive so polling/visibility checks continue.
    // Navigating the main WebView to the provider page kills JS polling and makes
    // the QR look "stuck" until the user presses Back (reported bug).
    notePaymentStatus('Waiting for payment…');
    // Prefer opening outside the WebView so our app stays visible and can auto-verify on return.
    try {
      if (window.RPAndroid && window.RPAndroid.openExternal) {
        window.RPAndroid.openExternal(url);
        return;
      }
    } catch (_) {}
    try {
      const w = window.open(url, '_blank', 'noopener,noreferrer');
      if (w) { try { w.opener = null; } catch (_) {} return; }
    } catch (_) {}
    // Last resort: same-tab navigation — resume will recover on return.
    window.location.assign(url);
  }
  function currentOrderFromUrl(url) {
    try { return String(url).split('/').pop().split('?')[0]; } catch (_) { return ''; }
  }

  function showPaymentPending(r, resuming = false) {
    payActiveOrder = r;
    try { localStorage.setItem('rp_pay_order', JSON.stringify(r)); } catch (_) { /* ignore */ }
    payBusy = false;
    payLastCheck = Date.now();
    openSheet(`
      ${payTestBanner()}
      <h2>Complete your payment</h2>
      <p style="font-size:13px;color:var(--ink-2)">${resuming
        ? 'We are checking your payment automatically. Keep this screen open - coins will be added after confirmation.'
        : 'Scan/pay on the payment page below. After you pay, return here - this screen checks automatically and credits your coins.'}</p>
      <div class="pay-summary">
        <div><span>Order</span><b class="mono">${esc(String(r.order_id || '').slice(-10))}</b></div>
        <div><span>Amount</span><b class="num">${money(r.amount)}</b></div>
        <div><span>Status</span><b id="payPollStatus">Waiting for payment…</b></div>
      </div>
      <div style="margin-top:12px;padding:14px;border:1px solid var(--line);border-radius:14px;background:#F7FAFC">
        <div style="font-size:13px;color:var(--ink-2);line-height:1.5">Pay on the Tranz UPI page, then return to REAL PLAY. This screen will detect your payment automatically.</div>
        <div style="margin-top:10px">
          <button class="btn btn--primary btn--full" data-action="open-payment-external">Open payment page (QR)</button>
        </div>
      </div>
      <div class="sheet__actions">
        <button class="btn btn--ghost btn--full" data-action="check-payment">Check status now</button>
        <button class="btn btn--ghost btn--full" data-action="cancel-payment">Cancel payment</button>
        <button class="btn btn--ghost btn--full" data-close>Back to wallet</button>
      </div>`);
    startPaymentPolling();
  }

  // Resume with backoff: 1s, then growing to at most 5s, for up to 3 minutes.
  // One pending order is never replaced by a second order during this window.
  function startPaymentPolling() {
    stopPaymentPolling();
    payPollDelay = 1000;
    payPollUntil = Date.now() + PAY_POLL_WINDOW_MS;
    scheduleNextPoll();
  }
  function scheduleNextPoll() {
    if (payPollTimer) { clearTimeout(payPollTimer); payPollTimer = null; }
    if (!payActiveOrder || Date.now() >= payPollUntil) return;
    payPollTimer = setTimeout(async () => {
      payPollTimer = null;
      if (!payActiveOrder) return;
      await checkPaymentStatus({ silent: true, fromPoll: true });
      scheduleNextPoll();
    }, payPollDelay);
    payPollDelay = Math.min(5000, Math.round(payPollDelay * 1.5));
  }
  function stopPaymentPolling() {
    if (payPollTimer) { clearTimeout(payPollTimer); payPollTimer = null; }
  }
  function notePaymentStatus(text) {
    const el = document.getElementById('payPollStatus');
    if (el) el.textContent = text;
  }

  async function createPaymentOrder() {
    if (payBusy) return;
    // One pending order is reused across resumes and retries — no second order.
    if (payActiveOrder && payActiveOrder.order_id) {
      if (payActiveOrder.payment_url) openPaymentPage(payActiveOrder.payment_url);
      else showPaymentPending(payActiveOrder, true);
      return;
    }
    if (!Number.isInteger(paySelectedAmount) || paySelectedAmount < paymentMin() || paySelectedAmount > paymentMax()) {
      toast('Choose an amount between ' + paymentMin() + ' and ' + paymentMax() + ' coins.', 'error');
      return;
    }
    payBusy = true;
    const btn = overlayRoot.querySelector('[data-action="create-payment"]');
    if (btn) { btn.disabled = true; btn.textContent = 'Opening payment…'; }
    try {
      const requestId = 'rp' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      const r = await request('/api/payments/create-order', {
        method: 'POST', body: { amount: paySelectedAmount, request_id: requestId },
      });
      showPaymentPending(r);
      if (r.payment_url) openPaymentPage(r.payment_url);
    } catch (e) {
      toast('We could not start the payment. Please try again.', 'error');
      payBusy = false;
      if (btn) { btn.disabled = false; btn.textContent = 'Continue to payment'; }
    }
  }

  async function checkPaymentStatus({ silent = false, force = false, fromPoll = false } = {}) {
    if (!payActiveOrder || (payBusy && !fromPoll) || (!force && !fromPoll && Date.now() - payLastCheck < 3000)) return;
    const orderId = payActiveOrder.order_id;
    payBusy = true;
    payLastCheck = Date.now();
    const btn = overlayRoot.querySelector('[data-action="check-payment"]');
    if (btn && !silent) { btn.disabled = true; btn.textContent = 'Checking…'; }
    try {
      const r = await request('/api/payments/' + encodeURIComponent(orderId) + '/check', { method: 'POST', body: {} });
      if (r.status === 'credited') {
        stopPaymentPolling();
        payActiveOrder = null;
        localStorage.removeItem('rp_pay_order');
        S.wallet = null; cacheDel('wallet');
        notePaymentStatus('Payment successful - coins added');
        toast('Payment successful. Your coins have been added to your wallet.', 'success');
        await getWallet(true);
        paintWalletBalance(Number((S.wallet && S.wallet.balance) || 0));
        closeSheet();
        await route();
      } else if (r.status === 'cancelled' || r.status === 'failed') {
        stopPaymentPolling();
        payActiveOrder = null;
        localStorage.removeItem('rp_pay_order');
        notePaymentStatus(r.status === 'failed' ? 'Payment failed' : 'Payment cancelled');
        closeSheet();
        if (!silent) toast('This payment was not completed. No coins were added.', 'error');
      } else if (r.status === 'flagged') {
        notePaymentStatus('Under review');
        if (!silent) toast('Your payment is under review. No coins were added yet.', 'info');
      } else {
        notePaymentStatus('Waiting for payment confirmation...');
        if (!silent) toast('Payment is still being confirmed. We will keep checking automatically.', 'info');
      }
    } catch (_) {
      notePaymentStatus('Checking again...');
      if (!silent) toast('We could not check the payment right now. Retrying shortly.', 'error');
    } finally {
      payBusy = false;
      if (btn && !silent) { btn.disabled = false; btn.textContent = 'Check status now'; }
    }
  }

  async function cancelPayment() {
    if (!payActiveOrder || payBusy) return;
    if (!(await confirmSheet('Cancel this payment? No coins will be added. If you already paid, contact support.', 'Cancel payment', 'Cancel payment'))) return;
    stopPaymentPolling();
    payBusy = true;
    try {
      await request('/api/payments/' + encodeURIComponent(payActiveOrder.order_id) + '/cancel', { method: 'POST', body: {} });
      localStorage.removeItem('rp_pay_order');
      payActiveOrder = null;
      S.wallet = null; cacheDel('wallet');
      closeSheet();
      toast('Payment cancelled. No coins were added.', 'success');
      await getWallet(true);
      await route();
    } catch (_) {
      toast('Could not cancel this payment. Try again.', 'error');
    } finally {
      payBusy = false;
    }
  }

  function openWithdraw() {
    const bal = Number((S.wallet && S.wallet.balance) || 0);
    openSheet(`
      <h2>Withdraw</h2>
      <p style="font-size:12px;color:var(--ink-3);margin-bottom:10px">Minimum withdrawal 50 coins. The admin transfers to your UPI ID and marks the request paid.</p>
      <div style="display:grid;gap:10px">
        <div class="field"><label for="wdAmt">Amount (coins)</label><input class="input" id="wdAmt" type="number" min="50" inputmode="numeric" placeholder="Available: ${money(bal)}"></div>
        <div class="field"><label for="wdUpi">UPI ID</label><input class="input" id="wdUpi" autocapitalize="off" placeholder="yourname@bank"></div>
        <button class="btn btn--primary btn--full" data-action="submit-withdraw">Request withdrawal</button>
        <button class="btn btn--ghost btn--full" data-close>Cancel</button>
      </div>`);
  }

  async function createWalletOrder() {
    const amt = Number(($('#addAmt') || {}).value || 0);
    if (!amt || amt < 10) { toast('Enter an amount of at least 10 coins.', 'error'); return; }
    const btn = overlayRoot.querySelector('[data-action="create-order"]');
    if (btn) { btn.disabled = true; btn.textContent = 'Creating…'; }
    try {
      const r = await request('/api/wallet/create-order', { method: 'POST', body: { amount: amt } });
      const box = $('#orderBox');
      if (!box) return;
      box.innerHTML = `<div class="sheet__meta" style="margin-top:14px">
          <div><span>Order</span><b class="num">${esc(r.order_id)}</b></div>
          <div><span>Pay to UPI</span><b>${esc(r.upi_id)}</b></div>
          <div><span>Amount</span><b class="num">${money(amt)}</b></div>
        </div>
        <div style="display:grid;gap:8px;margin-top:12px">
          <a class="btn btn--gold btn--full" href="${esc(r.upi_intent)}">Open UPI app to pay</a>
          <button class="btn btn--ghost btn--full" data-action="copy" data-copy="${esc(r.upi_id)}">${icon('copy')}Copy UPI ID</button>
          <div class="field"><label for="verifyUtr">12-digit UTR from your UPI app</label><input class="input" id="verifyUtr" inputmode="numeric" maxlength="12" placeholder="Transaction ID / UTR"></div>
          <button class="btn btn--primary btn--full" data-action="verify-utr" data-order="${esc(r.order_id)}">Verify payment</button>
        </div>`;
      box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (e) {
      toast(e.message, 'error');
      if (btn) { btn.disabled = false; btn.textContent = 'Create payment request'; }
    }
  }

  async function verifyUtr(orderId) {
    const utr = String(($('#verifyUtr') || {}).value || '').trim();
    if (!/^\d{12}$/.test(utr)) { toast('Enter the 12-digit UTR from your UPI app.', 'error'); return; }
    const btn = overlayRoot.querySelector('[data-action="verify-utr"]');
    if (btn) { btn.disabled = true; btn.textContent = 'Verifying…'; }
    try {
      const r = await request('/api/wallet/verify-order', { method: 'POST', body: { order_id: orderId, utr } });
      toast(r.message || 'Payment status updated.');
      if (r.success) {
        S.wallet = null; cacheDel('wallet');
        closeSheet();
        await route();
      } else if (btn) { btn.disabled = false; btn.textContent = 'Verify payment'; }
    } catch (e) {
      toast(e.message, 'error');
      if (btn) { btn.disabled = false; btn.textContent = 'Verify payment'; }
    }
  }

  async function submitWithdraw() {
    const amount = Number(($('#wdAmt') || {}).value || 0);
    const upi = String(($('#wdUpi') || {}).value || '').trim();
    if (!(amount >= 50)) { toast('Minimum withdrawal is 50 coins.', 'error'); return; }
    if (!upi) { toast('Enter your UPI ID.', 'error'); return; }
    const btn = overlayRoot.querySelector('[data-action="submit-withdraw"]');
    if (btn) { btn.disabled = true; btn.textContent = 'Submitting…'; }
    try {
      const r = await request('/api/wallet/withdraw', { method: 'POST', body: { amount, upi_id: upi } });
      closeSheet();
      toast(r.message || 'Withdrawal requested.');
      S.wallet = null; cacheDel('wallet');
      await route();
    } catch (e) {
      toast(e.message, 'error');
      if (btn) { btn.disabled = false; btn.textContent = 'Request withdrawal'; }
    }
  }

  // ------------------------------------------------------- pull to refresh
  let ptrStart = null;
  function setupPullToRefresh() {
    if (setupPullToRefresh.done) return;
    setupPullToRefresh.done = true;
    // Prefetch contests data when a game card is touched (perf: warm cache before navigation).
  document.addEventListener('pointerdown', (e) => {
    const card = e.target && e.target.closest ? e.target.closest('[data-action="open-game"]') : null;
    if (!card) return;
    getContests(false).catch(() => {});
  }, { passive: true });

  document.addEventListener('touchstart', (e) => {
      const ptr = document.querySelector('.ptr');
      if (!ptr || window.scrollY > 0 || e.touches.length !== 1) { ptrStart = null; return; }
      ptrStart = e.touches[0].clientY;
    }, { passive: true });
    document.addEventListener('touchmove', (e) => {
      const ptr = document.querySelector('.ptr');
      if (!ptr || ptrStart == null) return;
      const dy = e.touches[0].clientY - ptrStart;
      if (dy > 16) {
        ptr.classList.add('is-pulling');
        const label = ptr.querySelector('.ptr__label');
        if (label) label.textContent = dy > 64 ? 'Release to refresh' : 'Pull to refresh';
      }
    }, { passive: true });
    document.addEventListener('touchend', (e) => {
      const ptr = document.querySelector('.ptr');
      if (!ptr || ptrStart == null) return;
      const dy = (e.changedTouches && e.changedTouches[0] ? e.changedTouches[0].clientY : ptrStart) - ptrStart;
      ptrStart = null;
      if (dy > 64) {
        const label = ptr.querySelector('.ptr__label');
        if (label) label.textContent = 'Refreshing…';
        S.settings = null; S.games = null; S.banners = null; S.contests = null; S.wallet = null; S.notifs = null;
        mem.clear();
        route();
      } else {
        ptr.classList.remove('is-pulling');
      }
    }, { passive: true });
  }

  // --------------------------------------------------------------- events
  document.addEventListener('click', async (e) => {
    const closeEl = e.target.closest('[data-close]');
    if (closeEl) { closeSheet(); return; }
    if (e.target.matches('[data-scrim]')) { if (updateMandatory) return; closeSheet(); return; }

    const authTab = e.target.closest('[data-auth-tab]');
    if (authTab) {
      const which = authTab.dataset.authTab;
      $$('[data-auth-tab]').forEach((b) => b.classList.toggle('is-active', b === authTab));
      $('#loginForm').style.display = which === 'login' ? 'grid' : 'none';
      $('#registerForm').style.display = which === 'register' ? 'grid' : 'none';
      clearErrors();
      if (which === 'register') showRegStep(regState.step || 1);
      return;
    }

    const el = e.target.closest('[data-action]');
    if (!el) return;
    const action = el.dataset.action;

    if (action === 'toggle-lang') {
      authLang = authLang === 'hi' ? 'en' : 'hi';
      localStorage.setItem('rp_lang', authLang);
      applyAuthLang();
      const active = $('[data-auth-tab].is-active');
      if (active && active.dataset.authTab === 'register') showRegStep(regState.step || 1);
      return;
    }
    if (action === 'go') { closeSheet(); navigate(el.dataset.to); return; }
    if (action === 'back') { if (history.length > 1) history.back(); else navigate('home'); return; }
    if (action === 'retry' || action === 'lobby-retry') { route(); return; }
    if (action === 'open-social') { openSocial(el.dataset.url); return; }
    if (action === 'check-updates') { checkUpdates(true); return; }
    if (action === 'update-now') {
      updateMandatory = false;
      closeSheet();
      openWebsiteDownload();
      return;
    }
    if (action === 'update-later') { updateMandatory = false; closeSheet(); return; }
    if (action === 'logout') { confirmSheet('Log out?', 'You will need your phone number and password to sign in again.', 'Log out', () => logout()); return; }
    if (action === 'forgot') { openForgot(); return; }
    if (action === 'reg-send' || action === 'reg-resend') { await sendRegisterCode(el); return; }
    if (action === 'reg-back') { setError('regError2', ''); showRegStep(1); return; }
    if (action === 'fp-send') { await sendForgotCode(el); return; }
    if (action === 'fp-verify') { await verifyForgotCode(el); return; }
    if (action === 'fp-resend') {
      const email = forgotState.email;
      setError('fpError2', '');
      setButton(el, true, t('sending'));
      try {
        const r = await request('/api/forgot-password', {
          method: 'POST', auth: false,
          body: { phone: forgotState.phone || undefined, username: forgotState.username || undefined, email },
        });
        clearOtp('fpOtpRow');
        focusOtp('fpOtpRow', 0);
        beginCooldown(el, r.resend_after_seconds || 60, t('resend'));
        toast(t('resetSent'));
      } catch (err) {
        setError('fpError2', err.message);
        const wait = err.data && err.data.retry_after_seconds;
        if (wait) beginCooldown(el, wait, t('resend'));
        else setButton(el, false, t('resend'));
      }
      return;
    }
    if (action === 'fp-back') {
      if (forgotState && forgotState.step === 3) forgotState.step = 2; else if (forgotState) forgotState.step = 1;
      renderForgotSheet();
      return;
    }
    if (action === 'fp-reset') { await resetForgotPassword(el); return; }
    if (action === 'profile-email') { openChangeEmailSheet(); return; }
    if (action === 'add-email-send') { await sendAddEmailCode(el); return; }
    if (action === 'add-email-resend') { await resendAddEmailCode(el); return; }
    if (action === 'add-email-verify') { await verifyAddEmail(el); return; }
    if (action === 'add-email-back') { emailFlow.step = 1; refreshAddEmail(); return; }
    if (action === 'add-email-later') { navigate('home'); return; }
    if (action === 'change-email-send') { await sendChangeEmailCode(el); return; }
    if (action === 'change-email-resend') { await resendChangeEmailCode(el); return; }
    if (action === 'change-email-verify') { await verifyChangeEmail(el); return; }
    if (action === 'change-email-back') { emailFlow.step = 1; renderChangeEmailSheet(); return; }
    if (action === 'open-game') { navigate('game/' + el.dataset.id); return; }
    if (action === 'game-tab') {
      if (!gState || gState.tab === el.dataset.tab) return;
      gState.tab = el.dataset.tab;
      updateGameTabPill();
      if (gState.pages[gState.tab]) renderGameList(); else loadGameTab(gState.tab, false);
      return;
    }
    if (action === 'game-retry') { if (gState) { const tab = gState.tab; gState.pages[tab] = undefined; loadGameTab(tab, false); } return; }
    if (action === 'matches-tab') { matchesTab = el.dataset.tab; navigate('matches/' + matchesTab); return; }
    if (action === 'view-results') { navigate('results/' + el.dataset.id); return; }
    if (action === 'open-match-detail') { navigate('match/' + el.dataset.id); return; }
    if (action === 'view-joinings') { await openJoiningsSheet(el.dataset.id); return; }
    if (action === 'open-join') { await openJoinSheet(el.dataset.id); return; }
    if (action === 'open-notif') {
      const to = notificationRoute(el.dataset.screen, { match_id: el.dataset.match });
      closeSheet({ fromPop: true });
      navigate(to);
      return;
    }
    if (action === 'confirm-join') { await confirmJoin(el.dataset.id); return; }
    if (action === 'join-pick-slot') { pickJoinSlot(Number(el.dataset.slot)); return; }
    if (action === 'join-pick-free') { pickFreeSlots(); return; }
    if (action === 'view-joined-match') {
      const id = el.dataset.id;
      closeSheet();
      navigate('lobby/' + id);
      return;
    }
    if (action === 'add-money-from-join' || action === 'go-wallet-add') {
      // Pop the sheet's history entry first, then move to the wallet once the
      // pop has landed; pushing the hash immediately races the traversal.
      let moved = false;
      const go = () => {
        if (moved) return;
        moved = true;
        if (location.hash !== '#page/wallet') location.hash = '#page/wallet';
        setTimeout(openAddMoney, 300);
      };
      if (sheetOpen) {
        window.addEventListener('popstate', go, { once: true });
        closeSheet();
        setTimeout(go, 180);
      } else {
        go();
      }
      return;
    }
    if (action === 'copy') {
      const text = el.dataset.copy || '';
      try { await navigator.clipboard.writeText(text); toast('Copied.'); }
      catch { toast('Copy not available. Select and copy manually.', 'error'); }
      return;
    }
    if (action === 'share-referral') {
      const text = `Join REAL PLAY with my referral code ${user.referral_code || ''} and we both get 10 coins in our wallet.`;
      if (navigator.share) { try { await navigator.share({ title: 'REAL PLAY', text }); } catch {} }
      else { try { await navigator.clipboard.writeText(text); toast('Invite message copied.'); } catch { toast('Sharing is not available here.', 'error'); } }
      return;
    }
    if (action === 'banner-link') {
      const url = el.dataset.url || '';
      if (/^https?:\/\//i.test(url) || url.startsWith('/')) window.open(url, '_blank', 'noopener');
      return;
    }
    if (action === 'toggle-notice') {
      const on = localStorage.getItem('rp_notice') !== '1';
      localStorage.setItem('rp_notice', on ? '1' : '0');
      route();
      return;
    }
    if (action === 'faq-toggle') { const item = el.closest('.faq__item'); if (item) item.classList.toggle('is-open'); return; }
    if (action === 'lb-by') { lbBy = el.dataset.by; lbLimit = 10; route(); return; }
    if (action === 'lb-more') { lbLimit += 10; route(); return; }
    if (action === 'wallet-add') { openAddMoney(); return; }
    if (action === 'wallet-withdraw') { openWithdraw(); return; }
    if (action === 'select-pay-amount') { selectPayAmount(el.dataset.amt); return; }
    if (action === 'apply-custom-amount') { applyCustomAmount(); return; }
    if (action === 'create-payment') { await createPaymentOrder(); return; }
    if (action === 'open-payment-page') {
      if (payActiveOrder && payActiveOrder.payment_url) openPaymentPage(payActiveOrder.payment_url);
      return;
    }
    if (action === 'open-payment-external') {
      if (payActiveOrder && payActiveOrder.payment_url) {
        const url = payActiveOrder.payment_url;
        try { const w = window.open(url, '_blank', 'noopener,noreferrer'); if (w) { try { w.opener = null; } catch (_) {} return; } } catch (_) {}
        try { if (window.RPAndroid && window.RPAndroid.openExternal) { window.RPAndroid.openExternal(url); return; } } catch (_) {}
        window.location.assign(url);
      }
      return;
    }
    if (action === 'check-payment') { await checkPaymentStatus(); return; }
    if (action === 'cancel-payment') { await cancelPayment(); return; }
    if (action === 'add-amt') { const inp = $('#addAmt'); if (inp) inp.value = el.dataset.amt; return; }
    if (action === 'create-order') { await createWalletOrder(); return; }
    if (action === 'verify-utr') { await verifyUtr(el.dataset.order); return; }
    if (action === 'submit-withdraw') { await submitWithdraw(); return; }
    if (action === 'change-password') { await changePassword(); return; }
  });

  document.addEventListener('input', (e) => {
    const ign = e.target.closest('[data-join-ign]');
    if (ign && joinState) {
      const i = Number(ign.dataset.joinIgn || 0);
      joinState.names = joinState.names || [];
      joinState.names[i] = ign.value;
      paintJoinActions();
      return;
    }
    const box = e.target.closest('.otp-box');
    if (!box) return;
    const row = box.closest('.otp-row');
    const digits = box.value.replace(/\D/g, '');
    if (digits.length > 1) { fillOtp(row.id, digits); return; }
    box.value = digits.slice(-1);
    if (box.value) {
      const boxes = $$('.otp-box', row);
      const i = boxes.indexOf(box);
      if (i >= 0 && i < boxes.length - 1) boxes[i + 1].focus({ preventScroll: true });
    }
  });
  document.addEventListener('paste', (e) => {
    const box = e.target.closest('.otp-box');
    if (!box) return;
    e.preventDefault();
    const text = (e.clipboardData || window.clipboardData).getData('text');
    fillOtp(box.closest('.otp-row').id, text);
  });
  document.addEventListener('keydown', (e) => {
    const box = e.target.closest('.otp-box');
    if (!box) return;
    if (e.key === 'Backspace' && !box.value) {
      const boxes = $$('.otp-box', box.closest('.otp-row'));
      const i = boxes.indexOf(box);
      if (i > 0) boxes[i - 1].focus({ preventScroll: true });
    }
  });

  document.addEventListener('submit', (e) => {
    const form = e.target.closest('form[data-form]');
    if (!form) return;
    e.preventDefault();
    if (form.dataset.form === 'login') doLogin(form);
    else if (form.dataset.form === 'register') doRegister(form);
  });

  window.addEventListener('hashchange', route);

  // When the app is minimized/resumed (or the payment page returns here),
  // re-check the durable pending order even if Android recreated the WebView.
  const maybeRecheckPayment = () => {
    if (document.hidden) return;
    if (!user) return;
    if (!payActiveOrder) {
      try { if (localStorage.getItem('rp_pay_order')) restorePendingPayment(); } catch (_) { /* ignore */ }
    }
    if (!payActiveOrder) return;
    // Do not reload the page on resume: keep the current screen state and
    // simply check the one pending order again.
    checkPaymentStatus({ silent: true, force: true });
  };
  document.addEventListener('visibilitychange', maybeRecheckPayment);
  window.addEventListener('focus', maybeRecheckPayment);
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) maybeRecheckPayment();
  });
  // Native resume hook. The current WebView does not reload on resume, so no
  // APK change is needed; older shells may call this to trigger a re-check.
  window.RPPaymentResume = function () { maybeRecheckPayment(); };

  function restorePendingPayment() {
    if (user && (user.must_change_password || (user.must_add_email && !user.allow_email_skip))) return;
    try {
      const raw = localStorage.getItem('rp_pay_order');
      if (!raw) return;
      const order = JSON.parse(raw);
      if (!order || !order.order_id) return;
      // Reuse the stored order id. Never create a second order for it.
      showPaymentPending(order, true);
    } catch (_) { /* ignore malformed saved state */ }
  }

  // Android hardware back: sheets first, then the screen stack, then exit.
  window.RPBack = function () {
    if (updateMandatory && sheetOpen) return 'handled';
    if (sheetOpen) { closeSheet(); return 'handled'; }
    if (location.hash && location.hash !== '#home') {
      if (history.length > 1) history.back();
      else navigate('home');
      return 'handled';
    }
    return 'exit';
  };

  // Map a notification's screen tag to a concrete in-app route. Match and result
  // notifications carry an id so the tap lands on that match's full detail page
  // instead of a generic list.
  function notificationRoute(raw, extra) {
    const value = String(raw || '').trim();
    const [base, id] = value.split(/[:/]/, 2);
    const matchId = String((extra && extra.match_id) || (extra && extra.matchId) || id || '').trim();
    if (base === 'match' || base === 'matches') {
      return matchId ? `match/${encodeURIComponent(matchId)}` : 'matches/ongoing';
    }
    if (base === 'result' || base === 'results' || base === 'completed') {
      return matchId ? `results/${encodeURIComponent(matchId)}` : 'matches/completed';
    }
    if (base === 'lobby') return matchId ? `lobby/${encodeURIComponent(matchId)}` : 'matches/ongoing';
    if (base === 'wallet' || base === 'payment' || base === 'payments' || base === 'coins') return 'page/wallet';
    if (base === 'profile' || base === 'account') return 'page/profile';
    if (base === 'notification' || base === 'notifications') return 'page/notifications';
    if (base === 'stats' || base === 'statistics') return 'page/stats';
    if (base === 'leaderboard') return 'leaderboard';
    if (base === 'earn' || base === 'referral') return 'earn';
    if (base === 'menu') return 'menu';
    if (base === 'home') return 'home';
    return value.indexOf('/') >= 0 ? value : 'page/notifications';
  }

  // FCM tap routing. The native shell calls this with a screen name; it never
  // sees or forwards the device token.
  window.RPOpenPush = function (screen, extra) {
    const raw = String(screen || '').toLowerCase();
    const to = notificationRoute(raw, extra);
    if (!token || !user) { pendingPushScreen = to; return 'login'; }
    closeSheet({ fromPop: true });
    navigate(to);
    return 'handled';
  };

  // ---------------------------------------------------------------- boot
  if (token && user) {
    showApp();
    syncPushAuth();
    checkUpdates();
    if (!location.hash) location.hash = '#home'; else route();
    restorePendingPayment();
    (async () => {
      const p = await refreshUserProfile();
      if (!p) return;
      if (p.must_change_password) navigate('page/change-password');
      else if (p.must_add_email && !p.allow_email_skip) navigate('page/add-email');
      else if (location.hash === '#page/profile' || location.hash === '#menu') route();
    })();
  } else {
    renderAuth();
  }
  const bootSplash = document.getElementById('bootSplash');
  if (bootSplash) bootSplash.remove();
})();
