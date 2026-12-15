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
    return '₹' + v.toLocaleString('en-IN', { maximumFractionDigits: 2 });
  }
  function initials(name) {
    const s = String(name || 'RP').trim().split(/\s+/).map((x) => x[0]).join('').slice(0, 2).toUpperCase();
    return s || 'RP';
  }
  function toDate(value) {
    if (!value) return null;
    if (value instanceof Date) return value;
    const d = new Date(String(value).replace(' ', 'T'));
    return isNaN(d.getTime()) ? null : d;
  }
  function fmtDateTime(value) {
    const d = toDate(value);
    if (!d) return 'Time to be announced';
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const yyyy = d.getFullYear();
    let h = d.getHours();
    const ampm = h >= 12 ? 'PM' : 'AM';
    h = h % 12 || 12;
    return `${dd}/${mm}/${yyyy} at ${String(h).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} ${ampm}`;
  }
  function fmtDateShort(value) {
    const d = toDate(value);
    if (!d) return '';
    return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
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

  function cacheGet(key) {
    const hit = mem.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at > 60000) { mem.delete(key); return null; }
    return hit.value;
  }
  function cacheSet(key, value) { mem.set(key, { at: Date.now(), value }); return value; }
  function cacheDel(prefix) {
    for (const k of [...mem.keys()]) if (k.startsWith(prefix)) mem.delete(k);
  }

  async function getSettings(force) {
    if (!force && S.settings) return S.settings;
    if (!force && cacheGet('settings')) return (S.settings = cacheGet('settings'));
    return (S.settings = cacheSet('settings', await request('/api/settings', { auth: false })));
  }
  async function getGames(force) {
    if (!force && S.games) return S.games;
    if (!force && cacheGet('games')) return (S.games = cacheGet('games'));
    return (S.games = cacheSet('games', await request('/api/games', { auth: false })));
  }
  function depositsEnabled() {
    return !!(S.settings && S.settings.features && S.settings.features.manualDeposits === true);
  }
  async function getBanners(force) {
    if (!force && S.banners) return S.banners;
    if (!force && cacheGet('banners')) return (S.banners = cacheGet('banners'));
    return (S.banners = cacheSet('banners', await request('/api/banners', { auth: false })));
  }
  async function getContests(force) {
    if (!force && S.contests) return S.contests;
    return (S.contests = await request('/api/my/contests'));
  }
  async function getWallet(force) {
    if (!force && S.wallet) return S.wallet;
    const w = await request('/api/my/wallet');
    S.wallet = w;
    if (user) {
      user.wallet_balance = Number(w.balance || 0);
      localStorage.setItem('rp_user', JSON.stringify(user));
    }
    return w;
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
    if (e.key === 'Escape' && sheetOpen) closeSheet();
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
  function clearSession() {
    token = '';
    user = null;
    S.settings = null; S.games = null; S.banners = null; S.contests = null; S.wallet = null; S.notifs = null;
    mem.clear();
    localStorage.removeItem('rp_token');
    localStorage.removeItem('rp_user');
    syncPushAuth();
  }
  function logout() {
    clearSession();
    renderAuth();
  }

  function renderAuth() {
    appRoot.hidden = true;
    appRoot.innerHTML = '';
    authRoot.hidden = false;
    closeSheet();
    // The auth markup lives in index.html so it paints before app.js loads.
    const loginForm = $('#loginForm');
    const regForm = $('#registerForm');
    if (loginForm) { loginForm.reset(); loginForm.style.display = 'grid'; }
    if (regForm) { regForm.reset(); regForm.style.display = 'none'; }
    const info = $('#regOtpInfo');
    if (info) { info.classList.remove('is-on'); info.textContent = ''; }
    const tabs = $$('[data-auth-tab]');
    tabs.forEach((b) => b.classList.toggle('is-active', b.dataset.authTab === 'login'));
  }

  let pendingPushScreen = '';

  async function doLogin(form) {
    const fd = new FormData(form);
    const btn = form.querySelector('button[type="submit"]');
    btn.disabled = true; btn.textContent = 'Logging in…';
    try {
      const r = await request('/api/login', { method: 'POST', auth: false, body: { phone: String(fd.get('phone') || '').trim(), password: String(fd.get('password') || '') } });
      setSession(r.token, r.user);
      authRoot.hidden = true;
      showApp();
      if (r.user && r.user.must_change_password) {
        navigate('page/change-password');
        toast('Set a new password to continue.');
      } else if (pendingPushScreen) {
        const to = pendingPushScreen;
        pendingPushScreen = '';
        navigate(to);
      } else if (!location.hash || location.hash === '#login') location.hash = '#home';
      else route();
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      btn.disabled = false; btn.textContent = 'Log in';
    }
  }

  async function sendRegisterOtp() {
    const phone = String(($('#regPhone') || {}).value || '').trim();
    const box = $('#regOtpInfo');
    if (phone.length < 10) { toast('Enter a 10-digit phone number first.', 'error'); return; }
    try {
      const r = await request('/api/send-otp', { method: 'POST', auth: false, body: { phone, purpose: 'register' } });
      box.classList.add('is-on');
      box.textContent = r.otp_debug ? `OTP sent. Debug code: ${r.otp_debug}` : `OTP sent to ${phone}. Enter the 6-digit code.`;
      toast('OTP sent.');
    } catch (e) { toast(e.message, 'error'); }
  }

  async function doRegister(form) {
    const fd = new FormData(form);
    const btn = form.querySelector('button[type="submit"]');
    btn.disabled = true; btn.textContent = 'Creating account…';
    try {
      const r = await request('/api/register', {
        method: 'POST', auth: false,
        body: {
          phone: String(fd.get('phone') || '').trim(),
          username: String(fd.get('username') || '').trim(),
          password: String(fd.get('password') || ''),
          referral_code: String(fd.get('referral_code') || '').trim() || undefined,
          otp: String(fd.get('otp') || '').trim(),
        },
      });
      setSession(r.token, { id: r.user.id, phone: r.user.phone, username: String(fd.get('username') || '').trim(), wallet_balance: r.user.wallet_balance, referral_code: r.user.referral_code });
      authRoot.hidden = true;
      showApp();
      if (!location.hash) location.hash = '#home'; else route();
      toast('Account created.');
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      btn.disabled = false; btn.textContent = 'Create account';
    }
  }

  function openForgot() {
    openSheet(`
      <h2>Reset password</h2>
      <p style="font-size:12px;color:var(--ink-3);margin-bottom:12px">We send an OTP to your registered phone number.</p>
      <div style="display:grid;gap:10px">
        <div class="field"><label for="fpPhone">Phone number</label><input class="input" id="fpPhone" inputmode="numeric" maxlength="10" placeholder="10-digit mobile number"></div>
        <button class="btn btn--dark btn--full" data-action="fp-send" style="background:#0B4A7D;border-color:#0B4A7D">Send reset OTP</button>
        <div class="field"><label for="fpOtp">OTP</label><input class="input" id="fpOtp" inputmode="numeric" maxlength="6" placeholder="6-digit code"></div>
        <div class="field"><label for="fpPass">New password</label><input class="input" id="fpPass" type="password" minlength="6" placeholder="At least 6 characters"></div>
        <button class="btn btn--primary btn--full" data-action="fp-reset">Reset password</button>
        <button class="btn btn--ghost btn--full" data-close>Cancel</button>
      </div>`);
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
    const map = { home: 'home', game: 'home', matches: 'matches', earn: 'earn', leaderboard: 'leaderboard', menu: 'menu', page: 'menu' };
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
    if (sentinelObserver) { sentinelObserver.disconnect(); sentinelObserver = null; }
    const { path, param, query } = parseHash();
    const viewRoot = $('#viewRoot');
    setNavActive(path);
    window.scrollTo(0, 0);
    if (user && user.must_change_password && !(path === 'page' && param === 'change-password')) {
      try { history.replaceState({ rpForced: true }, '', '#page/change-password'); } catch { /* file url */ }
      renderChangePassword(viewRoot, seq, true);
      return;
    }

    try {
      if (path === 'home') await renderHome(viewRoot, seq);
      else if (path === 'game') await renderGame(viewRoot, seq, param);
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
              <img src="${esc(b.imageUrl)}" alt="Real-Play promotion ${i + 1}" loading="${i === 0 ? 'eager' : 'lazy'}" data-fallback>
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
          <img src="${esc(g.imageUrl)}" alt="${esc(g.title)}" loading="lazy" data-fallback>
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
    if (max > 0 && joined >= max) return 'Full';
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
      <div class="match__banner">
        ${cover ? `<img src="${esc(cover)}" alt="${esc(t.title || 'Match banner')}" loading="lazy" data-fallback>` : ''}
        <span class="match__id">#${esc(t.match_no || String(t.id || '').slice(-6).toUpperCase())}</span>
      </div>
      <div class="match__body">
        <h3 class="match__title">${title}</h3>
        <div class="match__time">${icon('clock')}<span>Time : ${esc(fmtDateTime(t.match_time))}</span></div>
        <div class="stat-row">
          <div class="stat stat--coin"><small>PRIZE POOL</small><strong><span class="coin">${icon('rupee')}</span>${Number(t.prize_pool || 0).toLocaleString('en-IN')}</strong></div>
          <div class="stat stat--coin"><small>PER KILL</small><strong><span class="coin">${icon('rupee')}</span>${Number(t.per_kill || 0).toLocaleString('en-IN')}</strong></div>
          <div class="stat stat--coin"><small>ENTRY FEE</small><strong><span class="coin">${icon('rupee')}</span>${Number(t.entry_fee || 0).toLocaleString('en-IN')}</strong></div>
        </div>
        <div class="stat-row stat-row--meta">
          <div class="stat"><small>TYPE</small><strong>${esc(t.match_type || 'Solo')}</strong></div>
          <div class="stat"><small>ENTRY PER PLAYER</small><strong>${esc(money(t.entry_fee))}</strong></div>
          <div class="stat"><small>MAP</small><strong>${esc(t.map || 'TBA')}</strong></div>
        </div>
        <div class="progress">
          <div class="progress__bar"><div class="progress__fill" style="width:${pct}%"></div></div>
          <div class="progress__meta"><b>${max > 0 ? (left > 0 ? `Only ${left} ${left === 1 ? 'Spot' : 'Spots'} Left` : 'Match full') : 'Open slots'}</b><span class="num">${joined}/${max}</span></div>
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
          <button class="btn btn--sm ${btnClass}" ${joinedDisabled ? 'disabled' : ''} data-action="open-join" data-id="${esc(t.id)}">${label}</button>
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
      ${joinBalanceRowHtml('<span class="join-sum__coin">' + icon('rupee') + '</span>Wallet balance', hasBal ? money(bal) : 'Unavailable', 'join-sum__row--balance')}
      ${joinBalanceRowHtml('Entry fee', free ? 'Free entry' : '− ' + money(fee), 'join-sum__row--fee')}
      ${joinBalanceRowHtml('Balance after joining', !hasBal ? 'Unavailable' : (free ? money(bal) : (enough ? money(bal - fee) : 'Not enough balance')), 'join-sum__row--after')}
      ${hasBal && !enough ? `<p class="join-sum__short">You need ${money(short)} more</p>` : ''}
    </div>`;
  }

  function joinMoneyActionHtml() {
    return depositsEnabled()
      ? `<button class="btn btn--gold btn--full" data-action="add-money-from-join">${icon('plus')}Add money</button>`
      : `<button class="btn btn--ghost btn--full" disabled>Add money coming soon</button>`;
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
    let label = fee > 0 ? `Confirm and pay ${money(fee)}` : 'Confirm free entry';
    if (!hasBal) label = 'Balance unavailable';
    else if (pending) label = 'Joining…';
    else if (block) label = 'Joining closed';
    const disabled = !enough || !!block || pending;
    return `${st.note ? `<div class="join-note">${icon('alert')}<span>${esc(st.note)}</span></div>` : ''}
      <button class="btn btn--primary btn--full" data-action="confirm-join" data-id="${esc(st.id)}" ${disabled ? 'disabled' : ''}>${esc(label)}</button>
      ${!enough && !block ? joinMoneyActionHtml() : ''}
      <button class="btn btn--ghost btn--full" data-close>Cancel</button>`;
  }

  function paintJoinSheet() {
    if (!joinState) return;
    const sum = document.getElementById('joinSummary');
    const actions = document.getElementById('joinActions');
    if (sum) sum.innerHTML = joinSummaryHtml(joinState);
    if (actions) actions.innerHTML = joinActionsHtml(joinState);
  }

  function paintWalletBalance(bal) {
    const text = money(bal);
    document.querySelectorAll('.coin-chip span, [data-wallet-balance]').forEach((el) => { el.textContent = text; });
  }

  async function openJoinSheet(id) {
    const g = gState && gState.pages[gState.tab] && gState.pages[gState.tab].items.find((x) => String(x.id) === String(id));
    if (!g) return;
    joinState = {
      id: g.id,
      match: { ...g, status: g.status, slots_total: g.slots_total, slots_joined: g.slots_joined, entry_fee: g.entry_fee },
      fee: Number(g.entry_fee || 0),
      balance: null,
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
      <div class="field" style="margin-top:14px"><label for="joinIgn">In-game name</label><input class="input" id="joinIgn" maxlength="24" autocomplete="off" placeholder="Exact name you use in the lobby"></div>
      <div id="joinActions" class="sheet__actions">${joinActionsHtml(joinState)}</div>`);
    await refreshJoinNumbers(joinState, true);
  }

  // Pulls the balance and the public match state fresh, then repaints in place
  // so the sheet keeps the typed in-game name and its single history entry.
  async function refreshJoinNumbers(st, firstLoad) {
    if (!st || st !== joinState) return;
    if (firstLoad) { st.loading = true; paintJoinSheet(); }
    try {
      const [wallet, fresh, settings] = await Promise.all([
        getWallet(true),
        request(`/api/tournaments/${encodeURIComponent(st.id)}`).catch(() => null),
        getSettings(false).catch(() => null),
      ]);
      if (joinState !== st) return;
      if (settings) S.settings = settings;
      if (wallet) st.balance = Number(wallet.balance || 0);
      if (fresh && fresh.id) Object.assign(st.match, fresh);
      st.fee = Number(st.match.entry_fee || 0);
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
      const [wallet, fresh] = await Promise.all([
        getWallet(true).catch(() => null),
        request(`/api/tournaments/${encodeURIComponent(st.id)}`).catch(() => null),
      ]);
      if (joinState !== st) return;
      if (wallet) st.balance = Number(wallet.balance || 0);
      if (fresh && fresh.id) Object.assign(st.match, fresh);
      st.fee = Number(st.match.entry_fee || 0);
      const changes = [];
      if (Number(st.balance) !== before.balance) changes.push(`Wallet balance is now ${money(st.balance)}.`);
      if (Number(st.fee) !== before.fee) changes.push(`Entry fee is now ${money(st.fee)}.`);
      if (!wasFull && joinBlockReason(st)) changes.push(joinBlockReason(st));
      const reason = joinRaceNote(st, err);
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
    const ign = String((($('#joinIgn') || {}).value) || '').trim();
    if (ign.length < 3) { toast('Enter your in-game name (at least 3 characters).', 'error'); return; }
    const fee = Number(st.fee || 0);
    const bal = Number(st.balance || 0);
    if (fee > 0 && bal < fee) { toast('Your balance is too low for this entry fee.', 'error'); return; }
    const block = joinBlockReason(st);
    if (block) { toast(block, 'error'); return; }
    st.pending = true;
    paintJoinSheet();
    try {
      const r = await request(`/api/tournaments/${encodeURIComponent(id)}/join`, { method: 'POST', body: { game_id: ign } });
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

  // ------------------------------------------------------------------- MENU
  async function renderMenu(root, seq) {
    root.innerHTML = `<div class="view view--menu">${ptrHtml()}
      <div class="menu-head"><div class="menu-title"><button class="top__back" style="border-color:var(--line);background:#fff;color:var(--ink)" data-action="go" data-to="home" aria-label="Back">${icon('back')}</button><h1>Menu</h1></div></div>
      <div class="menu-profile"><div class="menu-avatar"><div>${esc(initials(user.username))}</div></div><strong>${esc(user.username || 'Player')}</strong><small>${esc(user.phone ? '••••••' + String(user.phone).slice(-4) : 'Real-Play player')}</small></div>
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
      <div class="menu-profile"><div class="menu-avatar"><div>${esc(initials(user.username))}</div></div><strong>${esc(user.username || 'Player')}</strong><small>${esc(user.phone ? '••••••' + String(user.phone).slice(-4) : 'Real-Play player')}</small></div>
      ${showNotice && noticeText ? `<div class="page-pad"><div class="own-result" style="align-items:flex-start"><span>${esc(noticeText)}</span></div></div>` : ''}
      <div class="menu-stats">
        <div><strong class="num">${stats.played}</strong><small>Matches Played</small></div>
        <div><strong class="num">${stats.kills}</strong><small>Total Kills</small></div>
        <div><strong class="num">${money(stats.earning)}</strong><small>Total Earning</small></div>
      </div>
      <div class="menu-list">
        ${rows.map(([to, ic, label, kind]) => `<button class="menu-row" ${kind === 'toggle' ? 'data-action="toggle-notice"' : kind === 'logout' ? 'data-action="logout"' : `data-action="go" data-to="${to}"`}>
          ${icon(ic)}<span>${label}</span>
          ${kind === 'toggle' ? `<span class="switch${showNotice ? ' is-on' : ''}" id="noticeSwitch" role="switch" aria-checked="${showNotice}"></span>` : icon('chev', 'chev')}
        </button>`).join('')}
      </div>
      <div style="height:16px"></div>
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
        <p>Share your code. When a friend signs up with it, both wallets get ₹10.</p>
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
        <div class="step"><span class="step__n">3</span><div><strong>Both wallets get ₹10</strong><p>The bonus is credited once per referred account, in a single transaction.</p></div></div>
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
    if (['wallet', 'notifications', 'faq', 'about', 'privacy', 'terms', 'contact', 'profile', 'stats', 'importance', 'change-password'].includes(page)) {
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
    root.innerHTML = `<div class="view view--menu">${lightTop('Contact Us', 'Reach the Real-Play team')}<div class="content"><div class="skeleton skeleton--light" style="height:120px"></div></div></div>`;
    const settings = await getSettings(false);
    if (seq !== renderSeq) return;
    const c = settings.contact || {};
    const rows = [];
    if (c.whatsapp) rows.push(['WhatsApp', String(c.whatsapp).startsWith('http') ? c.whatsapp : `https://wa.me/${String(c.whatsapp).replace(/\D/g, '')}`, 'phone']);
    if (c.email) rows.push(['Email', `mailto:${c.email}`, 'send']);
    if (c.telegram) rows.push(['Telegram', String(c.telegram).startsWith('http') ? c.telegram : `https://t.me/${String(c.telegram).replace(/^@/, '')}`, 'send']);
    root.innerHTML = `<div class="view view--menu">${lightTop('Contact Us', 'Reach the Real-Play team')}<div class="content">
      ${rows.length ? `<div class="menu-list" style="margin:0">${rows.map(([label, href, ic]) => `<a class="menu-row" href="${esc(href)}" target="_blank" rel="noopener">${icon(ic)}<span>${label}</span>${icon('chev', 'chev')}</a>`).join('')}</div>`
        : `<div class="empty"><div class="empty__icon">${icon('phone')}</div><h3>Contact details coming soon</h3><p>The admin has not published support channels yet.</p></div>`}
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
    const contests = await getContests(false).catch(() => S.contests || []);
    if (seq !== renderSeq) return;
    const stats = userStats();
    root.innerHTML = `<div class="view view--menu">${lightTop('My Profile')}<div class="content">
      <div class="profile-card">
        <div class="profile-line"><span>Username</span><strong>${esc(user.username || 'Player')}</strong></div>
        <div class="profile-line"><span>Phone</span><strong class="num">${esc(user.phone || '—')}</strong></div>
        <div class="profile-line"><span>Player ID</span><strong class="num" style="font-size:11px">${esc(user.id || '—')}</strong></div>
        <div class="profile-line"><span>Referral code</span><strong>${esc(user.referral_code || '—')}</strong></div>
        <div class="profile-line"><span>Wallet balance</span><strong class="num">${money(user.wallet_balance)}</strong></div>
        <div class="profile-line"><span>Matches played</span><strong class="num">${stats.played}</strong></div>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
        <button class="btn btn--primary" data-action="go" data-to="page/stats">${icon('chart')}My statistics</button>
        <button class="btn btn--ghost" data-action="go" data-to="page/wallet">${icon('wallet')}My wallet</button>
        <button class="btn btn--ghost" data-action="go" data-to="page/change-password" style="grid-column:1/-1">Change password</button>
      </div>
    </div></div>`;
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
      ${list.length ? list.map((n) => `<div class="profile-card" style="padding:12px;gap:4px">
        <div style="display:flex;justify-content:space-between;gap:10px;align-items:baseline"><strong style="font-size:13px">${esc(n.title || 'Notification')}</strong><span class="subtle" style="color:var(--ink-3);white-space:nowrap">${esc(fmtDateShort(n.created_at))}</span></div>
        <p style="font-size:12px;color:var(--ink-2)">${esc(n.message || '')}</p>
      </div>`).join('') : `<div class="empty"><div class="empty__icon">${icon('bell')}</div><h3>No notifications yet</h3><p>Room releases, match results and admin announcements arrive here.</p></div>`}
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
    const depositsOn = depositsEnabled();
    const txs = wallet.tx || [];
    const methodLabel = {
      referral_bonus: 'Referral bonus', entry_fee: 'Match entry fee', match_winnings: 'Match winnings',
      match_cancelled_refund: 'Match cancelled refund', withdraw_refund: 'Withdrawal refund', upi: 'UPI deposit',
      test_seed: 'Wallet credit', ocr_screenshot: 'UPI deposit', bank_sms: 'UPI deposit', manual_admin: 'Admin verified deposit',
      manual_adjustment: 'Admin wallet adjustment',
    };
    root.innerHTML = `<div class="view">
      ${ptrHtml()}
      <div class="top"><button class="top__back" data-action="go" data-to="menu" aria-label="Back">${icon('back')}</button><div><h1>My Wallet</h1><p>${depositsOn ? 'Balance, deposits and withdrawals' : 'Balance and withdrawals'}</p></div></div>
      <div class="wallet-card">
        <small>Available balance</small>
        <h2 class="num">${money(wallet.balance)}</h2>
        <div class="wallet-card__actions"${depositsOn ? '' : ' style="grid-template-columns:1fr"'}>
          ${depositsOn ? `<button class="btn btn--gold" data-action="wallet-add">${icon('plus')}Add Money</button>` : ''}
          <button class="btn btn--dark" data-action="wallet-withdraw">${icon('arrow-down')}Withdraw</button>
        </div>
      </div>
      ${depositsOn ? '' : `<div class="soon-note" role="status">${icon('clock')}<div><strong>Add money is coming soon</strong><span>Online top-ups are being set up. Withdrawals and match winnings work as usual.</span></div></div>`}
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
    if (!depositsEnabled()) {
      openSheet(`
        <h2>Add money is coming soon</h2>
        <p style="font-size:13px;color:var(--ink-2)">Online top-ups are being set up. You can still withdraw your winnings from the wallet.</p>
        <div class="sheet__actions"><button class="btn btn--ghost btn--full" data-close>Close</button></div>`, { center: true });
      return;
    }
    openSheet(`
      <h2>Add Money</h2>
      <p style="font-size:12px;color:var(--ink-3);margin-bottom:10px">Pay via any UPI app, then verify with the 12-digit UTR from your payment receipt.</p>
      <div style="display:grid;gap:10px">
        <div class="field"><label for="addAmt">Amount (₹)</label><input class="input" id="addAmt" type="number" min="10" step="1" inputmode="numeric" placeholder="Minimum ₹10"></div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">${[50, 100, 200, 500].map((a) => `<button class="btn btn--ghost btn--sm" data-action="add-amt" data-amt="${a}">₹${a}</button>`).join('')}</div>
        <button class="btn btn--primary btn--full" data-action="create-order">Create payment request</button>
        <button class="btn btn--ghost btn--full" data-close>Cancel</button>
      </div>
      <div id="orderBox"></div>`);
  }

  function openWithdraw() {
    const bal = Number((S.wallet && S.wallet.balance) || 0);
    openSheet(`
      <h2>Withdraw</h2>
      <p style="font-size:12px;color:var(--ink-3);margin-bottom:10px">Minimum withdrawal ₹50. The admin transfers to your UPI ID and marks the request paid.</p>
      <div style="display:grid;gap:10px">
        <div class="field"><label for="wdAmt">Amount (₹)</label><input class="input" id="wdAmt" type="number" min="50" inputmode="numeric" placeholder="Available: ${money(bal)}"></div>
        <div class="field"><label for="wdUpi">UPI ID</label><input class="input" id="wdUpi" autocapitalize="off" placeholder="yourname@bank"></div>
        <button class="btn btn--primary btn--full" data-action="submit-withdraw">Request withdrawal</button>
        <button class="btn btn--ghost btn--full" data-close>Cancel</button>
      </div>`);
  }

  async function createWalletOrder() {
    const amt = Number(($('#addAmt') || {}).value || 0);
    if (!amt || amt < 10) { toast('Enter an amount of at least ₹10.', 'error'); return; }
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
    if (!(amount >= 50)) { toast('Minimum withdrawal is ₹50.', 'error'); return; }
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
    if (e.target.matches('[data-scrim]')) { closeSheet(); return; }

    const authTab = e.target.closest('[data-auth-tab]');
    if (authTab) {
      const which = authTab.dataset.authTab;
      $$('[data-auth-tab]').forEach((b) => b.classList.toggle('is-active', b === authTab));
      $('#loginForm').style.display = which === 'login' ? 'grid' : 'none';
      $('#registerForm').style.display = which === 'register' ? 'grid' : 'none';
      return;
    }

    const el = e.target.closest('[data-action]');
    if (!el) return;
    const action = el.dataset.action;

    if (action === 'go') { closeSheet(); navigate(el.dataset.to); return; }
    if (action === 'back') { if (history.length > 1) history.back(); else navigate('home'); return; }
    if (action === 'retry') { route(); return; }
    if (action === 'logout') { confirmSheet('Log out?', 'You will need your phone number and password to sign in again.', 'Log out', () => logout()); return; }
    if (action === 'forgot') { openForgot(); return; }
    if (action === 'send-otp') { sendRegisterOtp(); return; }
    if (action === 'fp-send') {
      const phone = String(($('#fpPhone') || {}).value || '').trim();
      if (phone.length < 10) { toast('Enter your 10-digit phone number.', 'error'); return; }
      try { const r = await request('/api/forgot-password', { method: 'POST', auth: false, body: { phone } }); toast(r.otp_debug ? `OTP sent. Debug code: ${r.otp_debug}` : (r.message || 'OTP sent.')); } catch (err) { toast(err.message, 'error'); }
      return;
    }
    if (action === 'fp-reset') {
      const phone = String(($('#fpPhone') || {}).value || '').trim();
      const otp = String(($('#fpOtp') || {}).value || '').trim();
      const np = String(($('#fpPass') || {}).value || '');
      if (!phone || !otp || np.length < 6) { toast('Fill phone, OTP and a new password of 6+ characters.', 'error'); return; }
      try { const r = await request('/api/reset-password', { method: 'POST', auth: false, body: { phone, otp, new_password: np } }); closeSheet(); toast(r.message || 'Password reset.'); } catch (err) { toast(err.message, 'error'); }
      return;
    }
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
    if (action === 'open-join') { await openJoinSheet(el.dataset.id); return; }
    if (action === 'confirm-join') { await confirmJoin(el.dataset.id); return; }
    if (action === 'view-joined-match') {
      const id = el.dataset.id;
      closeSheet();
      navigate('game/' + id);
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
      const text = `Join Real-Play with my referral code ${user.referral_code || ''} and we both get ₹10 in our wallet.`;
      if (navigator.share) { try { await navigator.share({ title: 'Real-Play', text }); } catch {} }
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
    if (action === 'add-amt') { const inp = $('#addAmt'); if (inp) inp.value = el.dataset.amt; return; }
    if (action === 'create-order') { await createWalletOrder(); return; }
    if (action === 'verify-utr') { await verifyUtr(el.dataset.order); return; }
    if (action === 'submit-withdraw') { await submitWithdraw(); return; }
    if (action === 'change-password') { await changePassword(); return; }
  });

  document.addEventListener('submit', (e) => {
    const form = e.target.closest('form[data-form]');
    if (!form) return;
    e.preventDefault();
    if (form.dataset.form === 'login') doLogin(form);
    else if (form.dataset.form === 'register') doRegister(form);
  });

  window.addEventListener('hashchange', route);

  // Android hardware back: sheets first, then the screen stack, then exit.
  window.RPBack = function () {
    if (sheetOpen) { closeSheet(); return 'handled'; }
    if (location.hash && location.hash !== '#home') {
      if (history.length > 1) history.back();
      else navigate('home');
      return 'handled';
    }
    return 'exit';
  };

  // FCM tap routing. The native shell calls this with a screen name; it never
  // sees or forwards the device token.
  window.RPOpenPush = function (screen, extra) {
    const raw = String(screen || '').toLowerCase();
    const base = raw.split(':')[0];
    const map = {
      notifications: 'page/notifications', notification: 'page/notifications',
      wallet: 'page/wallet', matches: 'matches/ongoing', match: 'matches/ongoing',
      results: 'matches/completed', completed: 'matches/completed',
      earn: 'earn', home: 'home', profile: 'page/profile', stats: 'page/stats',
    };
    const to = map[base] || (raw.indexOf('/') >= 0 ? raw : 'page/notifications');
    if (!token || !user) { pendingPushScreen = to; return 'login'; }
    closeSheet({ fromPop: true });
    navigate(to);
    return 'handled';
  };

  // ---------------------------------------------------------------- boot
  if (token && user) {
    showApp();
    syncPushAuth();
    if (!location.hash) location.hash = '#home'; else route();
    (async () => {
      try {
        const p = await request('/api/my/profile');
        const merged = { ...user, ...p, wallet_balance: p.wallet_balance };
        setSession(token, merged);
        if (p.must_change_password) navigate('page/change-password');
      } catch { /* session problems are handled by request() */ }
    })();
  } else {
    renderAuth();
  }
  const bootSplash = document.getElementById('bootSplash');
  if (bootSplash) bootSplash.remove();
})();
