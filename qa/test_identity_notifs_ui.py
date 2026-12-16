import json, pathlib
from playwright.sync_api import sync_playwright
root = pathlib.Path(__file__).resolve().parent
s = json.loads((root / 'session.json').read_text())
base = 'http://127.0.0.1:3111'
UA_ADMIN = 'Mozilla/5.0 (Linux; Android 13) RealPlayAndroid/1.7 AdminApp/9 Chrome/120 Mobile Safari/537.36 ; wv)'
UA_USER = 'Mozilla/5.0 (Linux; Android 13) RealPlayAndroid/1.6 UserApp/8 Chrome/120 Mobile Safari/537.36 ; wv)'
fake_user = json.dumps({'id': s['uid'], 'username': 'QaPlayer', 'phone': '9999900001',
                        'wallet_balance': 5000, 'email_verified': True,
                        'must_change_password': False, 'must_add_email': False})
results = []
def check(name, cond, detail=''):
    results.append((name, bool(cond)))
    print(('PASS: ' if cond else 'FAIL: ') + name + ((' -> ' + detail) if detail and not cond else ''))

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)

    ctx = b.new_context(viewport={'width': 390, 'height': 844}, user_agent=UA_ADMIN)
    ctx.add_init_script("localStorage.setItem('rp_admin_token', %s);" % json.dumps(s['ownerToken']))
    page = ctx.new_page()
    page.goto(base + '/admin/#push', wait_until='networkidle')
    page.evaluate("window.switchTab && window.switchTab('push')")
    page.wait_for_timeout(400)
    page.select_option('#pushTarget', 'match')
    page.wait_for_timeout(300)
    check('game filter present', page.locator('#pushGameSelect option').count() >= 2)
    page.select_option('#pushMatchSelect', s['tid'])
    page.wait_for_timeout(500)
    check('joined player list populated', page.locator('#pushMatchPlayers input').count() >= 1, page.locator('#pushMatchPlayers').inner_html()[:200])
    page.locator('[onclick="clearPushMatchPlayers()"]').click()
    check('clear unchecks all', page.locator('#pushMatchPlayers input:checked').count() == 0)
    page.locator('[onclick="selectAllPushMatchPlayers()"]').click()
    check('select all checks all', page.locator('#pushMatchPlayers input:checked').count() >= 1)
    ctx.close()

    ctx = b.new_context(viewport={'width': 390, 'height': 844}, user_agent=UA_USER)
    ctx.add_init_script("localStorage.setItem('rp_token', %s); localStorage.setItem('rp_user', %s);" % (
        json.dumps(s['userToken']), json.dumps(fake_user)))
    page = ctx.new_page()
    page.goto(base + '/user/#home', wait_until='networkidle')
    page.wait_for_timeout(400)
    page.evaluate("window.RPOpenPush && window.RPOpenPush('match:%s')" % s['tid'])
    page.wait_for_timeout(300)
    check('match push opens match detail', page.evaluate('location.hash') == '#match/' + s['tid'], page.evaluate('location.hash'))
    page.evaluate("window.RPOpenPush && window.RPOpenPush('wallet')")
    page.wait_for_timeout(300)
    check('wallet push opens wallet', page.evaluate('location.hash') == '#page/wallet')
    ctx.close()
    b.close()

failed = [n for n, ok in results if not ok]
print('\n%d passed, %d failed' % (len(results) - len(failed), len(failed)))
raise SystemExit(1 if failed else 0)
