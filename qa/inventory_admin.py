import json, pathlib
from playwright.sync_api import sync_playwright

root = pathlib.Path(__file__).resolve().parent
s = json.loads((root / 'session.json').read_text())
base = 'http://127.0.0.1:3111'
routes = ['dash', 'tournaments', 'games', 'banners', 'announcement', 'socials', 'push', 'users',
          'withdraws', 'refunds', 'payments', 'deposits', 'leaderboard', 'settings', 'admins', 'audit']
modals = {
    'result': f"window.openResults && window.openResults('{s['tid']}')",
    'player': f"window.viewUser && window.viewUser('{s['uid']}')",
    'wallet': f"window.openWalletAdjust && window.openWalletAdjust('{s['uid']}')",
    'game': 'window.openGameModal && window.openGameModal()',
    'banner': 'window.openBannerModal && window.openBannerModal()',
    'tournament': 'window.openTournamentModal && window.openTournamentModal()',
    'finance': "window.openFinance && window.openFinance('entry')",
}
selectors = 'button, a[href], [role="button"], [data-action], [onclick], input[type="button"], input[type="submit"]'
out = {}
errors = []
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    ctx = browser.new_context(viewport={'width': 390, 'height': 844}, user_agent='Mozilla/5.0 (Linux; Android 13) RealPlayAndroid/1.7 AdminApp/9 Chrome/120 Mobile Safari/537.36 ; wv)')
    ctx.add_init_script("localStorage.setItem('rp_admin_token', %s);" % json.dumps(s['ownerToken']))
    page = ctx.new_page()
    page.set_default_timeout(8000)
    page.on('console', lambda m: errors.append('console:' + m.text) if m.type == 'error' else None)
    page.on('pageerror', lambda e: errors.append('pageerror:' + str(e)))
    for route in routes:
        try:
            page.goto(base + '/admin/#' + route, wait_until='domcontentloaded')
            page.wait_for_load_state('networkidle')
            page.evaluate(f"window.switchTab && window.switchTab('{route}')")
            page.wait_for_timeout(300)
            items = page.eval_on_selector_all(selectors, '(els) => els.filter(e => e.offsetParent !== null).map(e => ({tag:e.tagName, text:(e.innerText||e.getAttribute("aria-label")||"").trim().slice(0,60), action:e.dataset.action||e.getAttribute("onclick")||"", href:e.getAttribute("href")||""}))')
            overflow = page.evaluate('document.documentElement.scrollWidth > window.innerWidth')
            out[route] = {'count': len(items), 'overflow': overflow, 'items': items}
        except Exception as e:
            out[route] = {'error': str(e)[:200]}
    for name, script in modals.items():
        try:
            page.goto(base + '/admin/#dash', wait_until='domcontentloaded')
            page.wait_for_load_state('networkidle')
            page.evaluate(script)
            page.wait_for_timeout(400)
            items = page.eval_on_selector_all('.modal.active ' + selectors, '(els) => els.filter(e => e.offsetParent !== null).map(e => ({text:(e.innerText||e.getAttribute("aria-label")||"").trim().slice(0,60), action:e.dataset.action||e.getAttribute("onclick")||""}))')
            out['modal:' + name] = {'count': len(items), 'items': items}
            page.evaluate('window.history.back && window.history.back()')
        except Exception as e:
            out['modal:' + name] = {'error': str(e)[:200]}
    ctx.close()
    browser.close()
(root / 'buttons-admin.json').write_text(json.dumps(out, indent=2))
(root / 'console-admin.txt').write_text('\n'.join(errors))
print('ADMIN_ROUTES=' + str(len(routes)) + ' MODALS=' + str(len(modals)) + ' CLICKABLES=' + str(sum(v.get('count', 0) for v in out.values())) + ' ERRORS=' + str(len(errors)))
