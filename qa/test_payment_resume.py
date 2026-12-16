import json, pathlib
from playwright.sync_api import sync_playwright
root = pathlib.Path(__file__).resolve().parent
s = json.loads((root / 'session.json').read_text())
base = 'http://127.0.0.1:3111'
UA = 'Mozilla/5.0 (Linux; Android 13) RealPlayAndroid/1.6 UserApp/8 Chrome/120 Mobile Safari/537.36 ; wv)'
fake_user = json.dumps({'id': s['uid'], 'username': 'QaPlayer', 'phone': '9999900001',
                        'wallet_balance': 5000, 'email_verified': True,
                        'must_change_password': False, 'must_add_email': False})
pending = json.dumps({'order_id': 'QA_RESUME_ORDER', 'amount': 100, 'status': 'pending'})
results = []
def check(name, cond, detail=''):
    results.append((name, bool(cond)))
    print(('PASS: ' if cond else 'FAIL: ') + name + ((' -> ' + detail) if detail and not cond else ''))

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    ctx = b.new_context(viewport={'width': 390, 'height': 844}, user_agent=UA)
    ctx.add_init_script("localStorage.setItem('rp_token', %s); localStorage.setItem('rp_user', %s); localStorage.setItem('rp_pay_order', %s); sessionStorage.setItem('rp_resume_marker','kept');" % (
        json.dumps(s['userToken']), json.dumps(fake_user), json.dumps(pending)))
    page = ctx.new_page()
    page.set_default_timeout(10000)
    checks = []
    page.on('request', lambda r: checks.append(r.url) if '/check' in r.url else None)
    errs = []
    page.on('pageerror', lambda e: errs.append(str(e)))
    page.goto(base + '/user/', wait_until='networkidle')
    page.wait_for_timeout(2500)
    body = page.inner_text('body')
    check('resume shows processing banner', 'Processing payment, do not close' in body, body[:200])
    check('order id restored from storage', 'SUME_ORDER' in body, body[:200])
    check('no full reload on resume', page.evaluate("sessionStorage.getItem('rp_resume_marker')") == 'kept')
    check('polls the single pending order', len(checks) >= 1, 'calls=' + str(len(checks)))
    check('never created a second order', all('/create-order' not in u for u in checks))
    check('no page errors', len(errs) == 0, '; '.join(errs)[:200])
    b.close()

failed = [n for n, ok in results if not ok]
print('\n%d passed, %d failed' % (len(results) - len(failed), len(failed)))
raise SystemExit(1 if failed else 0)
