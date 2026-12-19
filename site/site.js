(function () {
  'use strict';

  var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var lowEnd = (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 4) || (navigator.deviceMemory && navigator.deviceMemory <= 4);
  var saveData = navigator.connection && (navigator.connection.saveData || /2g/.test(navigator.connection.effectiveType || ''));
  var allowMotion = !reduce && !lowEnd && !saveData;

  var $ = function (s, c) { return (c || document).querySelector(s); };
  var $$ = function (s, c) { return Array.prototype.slice.call((c || document).querySelectorAll(s)); };

  // ---------- release / download ----------
  var dlStatus = $('#dlStatus');
  var dlError = $('#dlError');
  var version = '—';
  var size = '—';
  var date = '—';
  var pkg = 'com.realplay.user';
  var apkUrl = '';
  var sha = '';
  var ogai = '';

  function setText(id, value) { var el = document.getElementById(id); if (el) el.textContent = value; }
  function setMeta() {
    setText('heroVersion', version); setText('heroSize', size);
    setText('metaVersion', version); setText('metaSize', size); setText('metaDate', date); setText('metaPackage', pkg);
    setText('bottomVersion', version); setText('bottomSize', size);
    setText('stickyMeta', 'v' + version + (size && size !== '—' ? ' · ' + size : ''));
    if (sha) { setText('metaSha', sha); } else { setText('metaSha', 'Not published'); }
    if (ogai) { setText('metaOgai', ogai); } else { setText('metaOgai', 'Not published'); }
  }
  function wireDownloads(url) {
    apkUrl = url;
    $$('[data-download-link]').forEach(function (a) {
      a.setAttribute('href', url);
      a.setAttribute('rel', 'noopener');
      a.addEventListener('click', function (e) {
        // Let normal navigation happen for the actual APK URL
        if (!apkUrl) { e.preventDefault(); var t = $('#download'); if (t) t.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth' }); }
      });
    });
  }
  function showDlError(message) {
    if (dlStatus) { dlStatus.textContent = 'Download details are temporarily unavailable.'; dlStatus.style.color = '#A33B3B'; }
    if (dlError) {
      dlError.style.display = 'block';
      dlError.textContent = message + ' ';
      var retry = document.createElement('button');
      retry.type = 'button';
      retry.textContent = 'Retry';
      retry.style.textDecoration = 'underline';
      retry.style.marginLeft = '6px';
      retry.addEventListener('click', function () { dlError.style.display = 'none'; dlError.textContent = ''; loadRelease(); });
      dlError.appendChild(retry);
    }
  }
  async function loadRelease() {
    try {
      if (dlStatus) { dlStatus.style.color = ''; dlStatus.textContent = 'Checking release…'; }
      var res = await fetch('/api/app-download', { cache: 'no-store' });
      if (!res.ok) throw new Error('Server did not return download info.');
      var info = await res.json();
      if (!info || !info.available || !info.apk_url) throw new Error('No APK is published right now.');
      version = (info.version_name || info.version || '—') + (info.version_code ? ' (' + info.version_code + ')' : '');
      size = info.file_size ? (Number(info.file_size) / 1048576).toFixed(1) + ' MB' : '—';
      date = info.release_date || '—';
      pkg = info.package_id || 'com.realplay.user';
      sha = info.sha256 || info.sha_256 || '';
      ogai = info.ogai_registration || info.ogai || '';
      setMeta();
      wireDownloads(info.apk_url);
      if (dlStatus) dlStatus.textContent = 'Signed release · ' + pkg;
    } catch (e) {
      setMeta();
      showDlError(e && e.message ? e.message : 'Please try again shortly.');
      // keep links pointing to #download
      $$('[data-download-link]').forEach(function (a) { a.setAttribute('href', '#download'); });
    }
  }

  // ---------- preloader ----------
  var preloader = $('#preloader');
  var preCount = $('#preCount');
  var preFill = $('#preFill');
  var preLabel = $('#preLabel');
  var preDone = false;

  function setPre(pct, label) {
    var p = Math.max(0, Math.min(100, Math.round(pct)));
    if (preCount) preCount.textContent = String(p).padStart(3, '0');
    if (preFill) preFill.style.width = p + '%';
    if (preLabel && label) preLabel.textContent = label;
  }
  function hidePreloader() {
    if (preDone || !preloader) return;
    preDone = true;
    setPre(100, 'Ready');
    preloader.classList.add('is-done');
    setTimeout(function () { if (preloader && preloader.parentNode) preloader.parentNode.removeChild(preloader); }, 450);
    sessionStorage.setItem('rp_preloaded', '1');
    document.body.style.overflow = '';
  }
  function runPreloader() {
    if (!preloader || sessionStorage.getItem('rp_preloaded') === '1') {
      if (preloader && preloader.parentNode) preloader.parentNode.removeChild(preloader);
      document.body.style.overflow = '';
      return Promise.resolve();
    }
    document.body.style.overflow = 'hidden';
    var started = Date.now();
    var minTime = 500;
    var maxExtra = 1200;
    var progress = 0;
    var assetsDone = false;

    function tick(target, label) { progress = Math.max(progress, target); setPre(progress, label); }

    tick(5, 'Loading assets');

    var waits = [];
    // hero image
    waits.push(new Promise(function (resolve) {
      var img = $('#heroPoster');
      if (!img) return resolve();
      if (img.complete && img.naturalWidth) { tick(55, 'Loading artwork'); return resolve(); }
      img.addEventListener('load', function () { tick(55, 'Loading artwork'); resolve(); }, { once: true });
      img.addEventListener('error', function () { tick(55, 'Loading artwork'); resolve(); }, { once: true });
    }));
    // fonts
    waits.push((document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve()).then(function () { tick(85, 'Loading fonts'); }).catch(function () { tick(85, 'Loading fonts'); }));

    // animate counter toward current progress
    var raf = null;
    var shown = 0;
    function animate() {
      shown += Math.max(1, (progress - shown) * 0.18);
      if (shown > progress) shown = progress;
      setPre(shown, null);
      if (!preDone) raf = requestAnimationFrame(animate);
    }
    raf = requestAnimationFrame(animate);

    var all = Promise.all(waits).then(function () { assetsDone = true; tick(100, 'Ready'); });
    var maxWait = new Promise(function (resolve) { setTimeout(resolve, minTime + maxExtra); });

    return Promise.race([all.then(function () {
      var elapsed = Date.now() - started;
      var wait = Math.max(0, minTime - elapsed);
      return new Promise(function (resolve) { setTimeout(resolve, wait); });
    }), maxWait]).then(function () {
      progress = 100; setPre(100, 'Ready');
      return new Promise(function (resolve) { setTimeout(function () { if (raf) cancelAnimationFrame(raf); hidePreloader(); resolve(); }, 120); });
    });
  }

  // ---------- accordions ----------
  function setupAccordions(root) {
    $$('.acc__item', root || document).forEach(function (item) {
      var btn = item.querySelector('.acc__head');
      var body = item.querySelector('.acc__body');
      if (!btn || !body) return;
      btn.addEventListener('click', function () {
        var open = item.classList.contains('is-open');
        // close siblings
        var parent = item.parentElement;
        $$('.acc__item.is-open', parent).forEach(function (other) {
          if (other === item) return;
          other.classList.remove('is-open');
          var b = other.querySelector('.acc__head');
          var bd = other.querySelector('.acc__body');
          if (b) b.setAttribute('aria-expanded', 'false');
          if (bd) bd.style.maxHeight = '0px';
        });
        item.classList.toggle('is-open', !open);
        btn.setAttribute('aria-expanded', String(!open));
        body.style.maxHeight = !open ? (body.scrollHeight + 'px') : '0px';
      });
    });
  }

  // ---------- scroll progress + sticky bar + nav ----------
  function setupScrollUI() {
    var bar = $('#progressBar');
    var sticky = $('#stickyDl');
    var hero = $('.hero');
    var nav = $('#siteNav');
    var sections = $$('[data-section][id]');
    var navLinks = $$('.nav__link[data-nav]');

    function onScroll() {
      var y = window.scrollY || window.pageYOffset;
      var h = document.documentElement.scrollHeight - window.innerHeight;
      var p = h > 0 ? y / h : 0;
      if (bar) bar.style.transform = 'scaleX(' + Math.max(0, Math.min(1, p)) + ')';
      if (nav) nav.classList.toggle('is-solid', y > 24);
      if (sticky && hero) {
        var heroBottom = hero.getBoundingClientRect().bottom;
        var nearBottom = (window.innerHeight + y) >= (document.documentElement.scrollHeight - 120);
        var show = heroBottom < 80 && !nearBottom;
        sticky.classList.toggle('is-visible', show);
        sticky.setAttribute('aria-hidden', show ? 'false' : 'true');
      }
    }

    // scroll spy
    if ('IntersectionObserver' in window) {
      var spy = new IntersectionObserver(function (entries) {
        entries.forEach(function (e) {
          if (!e.isIntersecting) return;
          var id = e.target.getAttribute('data-section');
          navLinks.forEach(function (l) { l.classList.toggle('is-active', l.getAttribute('data-nav') === id); });
        });
      }, { rootMargin: '-30% 0px -55% 0px', threshold: 0 });
      sections.forEach(function (s) { spy.observe(s); });
    }

    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
  }

  // ---------- custom cursor (desktop only) ----------
  function setupCursor() {
    if (window.matchMedia('(pointer: coarse)').matches) return;
    var dot = document.createElement('div');
    dot.style.cssText = 'position:fixed;top:0;left:0;width:10px;height:10px;border-radius:50%;background:#B8E14A;pointer-events:none;z-index:999;mix-blend-mode:difference;transform:translate(-50%,-50%);transition:width .15s ease,height .15s ease;will-change:transform';
    document.body.appendChild(dot);
    var x = 0, y = 0, tx = 0, ty = 0;
    window.addEventListener('pointermove', function (e) { tx = e.clientX; ty = e.clientY; }, { passive: true });
    function loop() { x += (tx - x) * 0.22; y += (ty - y) * 0.22; dot.style.left = x + 'px'; dot.style.top = y + 'px'; requestAnimationFrame(loop); }
    requestAnimationFrame(loop);
    document.addEventListener('mouseover', function (e) { var t = e.target.closest('a,button'); dot.style.width = t ? '28px' : '10px'; dot.style.height = t ? '28px' : '10px'; });
  }

  // ---------- motion ----------
  function setupMotion() {
    var hasGsap = typeof window.gsap !== 'undefined';
    var hasST = typeof window.ScrollTrigger !== 'undefined';
    var hasLenis = typeof window.Lenis !== 'undefined';

    // simple reveal fallback
    function simpleReveal() {
      $$('.reveal').forEach(function (el) { el.style.opacity = '1'; el.style.transform = 'none'; });
      $$('.word').forEach(function (el) { el.style.opacity = '1'; });
    }

    if (!allowMotion || !hasGsap) { simpleReveal(); return; }

    gsap.registerPlugin(ScrollTrigger);

    // Lenis smooth scroll
    var lenis = null;
    if (hasLenis) {
      lenis = new Lenis({ duration: 1.05, smoothWheel: true, wheelMultiplier: 0.9, touchMultiplier: 1, syncTouch: false });
      lenis.on('scroll', ScrollTrigger.update);
      gsap.ticker.add(function (time) { lenis.raf(time * 1000); });
      gsap.ticker.lagSmoothing(0);
      // anchor links
      $$('a[href^="#"]').forEach(function (a) {
        a.addEventListener('click', function (e) {
          var id = a.getAttribute('href');
          var target = id ? document.querySelector(id) : null;
          if (!target) return;
          e.preventDefault();
          lenis.scrollTo(target, { offset: -70 });
        });
      });
    }

    // basic reveals
    $$('.reveal').forEach(function (el) {
      gsap.to(el, { opacity: 1, y: 0, duration: 0.7, ease: 'power2.out', scrollTrigger: { trigger: el, start: 'top 88%', once: true } });
    });

    // stacking feature cards
    var cards = $$('[data-stack-card]');
    cards.forEach(function (card, i) {
      ScrollTrigger.create({
        trigger: card,
        start: 'top ' + (90 + i * 18),
        endTrigger: '#statement',
        end: 'top 80%',
        pin: false,
        onUpdate: function () {}
      });
      // simple scale/stack effect
      gsap.to(card, {
        scale: 1 - ((cards.length - 1 - i) * 0.015),
        transformOrigin: 'top center',
        ease: 'none',
        scrollTrigger: { trigger: '#statement', start: 'top 95%', end: 'top 40%', scrub: 0.4 }
      });
    });

    // word-by-word statement
    var words = $$('#statementText .word');
    if (words.length) {
      gsap.to(words, {
        opacity: 1,
        stagger: 0.08,
        ease: 'none',
        scrollTrigger: { trigger: '#statementText', start: 'top 75%', end: 'bottom 45%', scrub: 0.3 }
      });
    }

    // expand image
    var expand = $('#expandMedia');
    var expandImg = $('#expandImg');
    if (expand && expandImg) {
      gsap.fromTo(expand,
        { width: Math.min(window.innerWidth * 0.72, 920) },
        { width: Math.min(window.innerWidth - 40, 1180), ease: 'none', scrollTrigger: { trigger: expand, start: 'top 80%', end: 'top 20%', scrub: 0.4 } }
      );
      gsap.fromTo(expandImg, { scale: 1.08 }, { scale: 1, ease: 'none', scrollTrigger: { trigger: expand, start: 'top 80%', end: 'bottom 30%', scrub: 0.4 } });
    }

    // horizontal timeline
    var track = $('#horizTrack');
    var pin = $('#horizPin');
    if (track && pin && window.innerWidth >= 700) {
      var getDistance = function () { return Math.max(0, track.scrollWidth - window.innerWidth + 40); };
      gsap.to(track, {
        x: function () { return -getDistance(); },
        ease: 'none',
        scrollTrigger: {
          trigger: pin,
          start: 'top 15%',
          end: function () { return '+=' + getDistance(); },
          scrub: 0.4,
          pin: true,
          invalidateOnRefresh: true,
          anticipatePin: 1
        }
      });
    }
  }

  // ---------- init ----------
  function init() {
    var y = document.getElementById('year'); if (y) y.textContent = String(new Date().getFullYear());
    setupAccordions(document);
    setupScrollUI();
    setupCursor();
    setMeta();
    wireDownloads('#download');
    loadRelease();
    runPreloader().then(function () {
      setupMotion();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
