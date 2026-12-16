import json, pathlib, sys
from playwright.sync_api import sync_playwright

root = pathlib.Path(__file__).resolve().parent
s = json.loads((root / 'session.json').read_text())
base = 'http://127.0.0.1:3111'
routes = ['home', 'game/' + s['gameId'], 'matches/upcoming', 'matches/ongoing', 'matches/completed',
          'earn', 'leaderboard', 'menu', 'page/wallet', 'page/profile', 'page/stats',
          'page/notifications', 'page/contact', 'page/faq', 'page/about', 'page/privacy',
          'page/terms', 'page/change-password', 'page/add-email']
selectors = 'button, a[href], [role="button"], [data-action], [onclick], input[type="button"], input[type="submit"]'
out = {}
errors = []
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    for width, height in [(390, 844), (360, 740)]:
        ctx = browser.new_context(viewport={'width': width, 'height': height}, user_agent='Mozilla/5.0 (Linux; Android 13) RealPlayAndroid/1.6 UserApp/8 Chrome/120 Mobile Safari/537.36 ; wv)')
        fake_user = json.dumps({'id': s['uid'], 'username': 'QaPlayer', 'phone': '9999900001', 'wallet_balance': 5000, 'email_verified': True, 'must_change_password': False, 'must_add_email': False})
        ctx.add_init_script("localStorage.setItem('rp_token', %s); localStorage.setItem('rp_user', %s);" % (json.dumps(s['userToken']), json.dumps(fake_user)))
        page = ctx.new_page()
        page.set_default_timeout(8000)
        page.on('console', lambda m: errors.append('console:' + m.text) if m.type == 'error' else None)
        page.on('pageerror', lambda e: errors.append('pageerror:' + str(e)))
        for route in routes:
            try:
                page.goto(base + '/user/#' + route, wait_until='domcontentloaded')
                page.wait_for_load_state('networkidle')
                items = page.eval_on_selector_all(selectors, '(els) => els.filter(e => e.offsetParent !== null).map(e => ({tag:e.tagName, text:(e.innerText||e.getAttribute("aria-label")||"").trim().slice(0,60), action:e.dataset.action||e.getAttribute("onclick")||"", href:e.getAttribute("href")||""}))')
                overflow = page.evaluate('document.documentElement.scrollWidth > window.innerWidth')
                out[f'{route}@{width}'] = {'count': len(items), 'overflow': overflow, 'items': items}
            except Exception as e:
                out[f'{route}@{width}'] = {'error': str(e)[:200]}
        ctx.close()
    browser.close()
(root / 'buttons-user.json').write_text(json.dumps(out, indent=2))
(root / 'console-user.txt').write_text('\n'.join(errors))
print('USER_ROUTES=' + str(len(routes)) + ' SIZES=2 CLICKABLES=' + str(sum(v.get('count', 0) for v in out.values())) + ' ERRORS=' + str(len(errors)))
