import json, pathlib
from playwright.sync_api import sync_playwright, expect

root = pathlib.Path(__file__).resolve().parent
s = json.loads((root / 'session.json').read_text())
base = 'http://127.0.0.1:3111'
UA = 'Mozilla/5.0 (Linux; Android 13) RealPlayAndroid/1.6 UserApp/8 Chrome/120 Mobile Safari/537.36 ; wv)'
results = []
def check(name, cond, detail=''):
    results.append((name, bool(cond), detail))
    print(('PASS: ' if cond else 'FAIL: ') + name + ((' -> ' + detail) if detail and not cond else ''))

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    ctx = b.new_context(viewport={'width': 390, 'height': 844}, user_agent=UA)
    ctx.add_init_script("localStorage.setItem('rp_token', %s); localStorage.setItem('rp_user', %s);" % (
        json.dumps(s['userToken']),
        json.dumps(json.dumps({'id': s['uid'], 'username': 'QaPlayer', 'phone': '9999900001',
                               'wallet_balance': 5000, 'email_verified': True,
                               'must_change_password': False, 'must_add_email': False}))))
    page = ctx.new_page()
    page.set_default_timeout(10000)
    errs = []
    page.on('pageerror', lambda e: errs.append(str(e)))
    page.goto(base + '/user/', wait_until='networkidle')
    page.evaluate("location.hash = '#game/" + s['gameId'] + "'")
    page.wait_for_timeout(600)
    page.locator('[data-action="open-join"][data-id="' + s['duoId'] + '"]').first.click()
    page.wait_for_timeout(600)
    check('join sheet opens for duo match', page.locator('.join-slots .slot').count() == 4)
    check('no slots taken initially', page.locator('.join-slots .slot.is-taken').count() == 0)
    page.locator('[data-action="join-pick-free"]').click()
    page.wait_for_timeout(200)
    check('Pick for me selects 2 slots', page.locator('.join-slots .slot.is-picked').count() == 2)
    check('2 name inputs shown', page.locator('[data-join-ign]').count() == 2)
    check('confirm disabled before names', page.locator('[data-action="confirm-join"]').is_disabled())
    page.locator('[data-join-ign="0"]').fill('Ryan')
    page.locator('[data-join-ign="1"]').fill('Zoro')
    page.wait_for_timeout(200)
    check('confirm enabled after names', not page.locator('[data-action="confirm-join"]').is_disabled())
    before = page.request.get(base + '/api/my/wallet', headers={'Authorization': 'Bearer ' + s['userToken']}).json()['balance']
    summary = page.locator('#joinSummary').inner_text()
    check('summary shows 2 slots and total fee 60', '#1' in summary and '#2' in summary and '60' in summary, summary)
    page.locator('[data-action="confirm-join"]').click()
    page.wait_for_timeout(900)
    body = page.locator('body').inner_text()
    check('success confirmation shown', "You're in" in body, body[:200])
    line = page.locator('.join-success__line').inner_text() if page.locator('.join-success__line').count() else ''
    stored = page.evaluate("JSON.parse(localStorage.rp_user).wallet_balance")
    expected = int(before) - 60
    check('charged 60 with correct balance', ('60' in line and str(expected) in line) or stored == expected,
          line + ' stored=' + str(stored) + ' expected=' + str(expected))
    check('no page errors', len(errs) == 0, '; '.join(errs)[:200])
    b.close()

failed = [n for n, ok, _ in results if not ok]
print('\n%d passed, %d failed' % (len(results) - len(failed), len(failed)))
raise SystemExit(1 if failed else 0)
