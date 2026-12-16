import json, pathlib
from playwright.sync_api import sync_playwright
root = pathlib.Path(__file__).resolve().parent
s = json.loads((root / 'session.json').read_text())
base = 'http://127.0.0.1:3111'
UA = 'Mozilla/5.0 (Linux; Android 13) RealPlayAndroid/1.6 UserApp/8 Chrome/120 Mobile Safari/537.36 ; wv)'
fake_user = json.dumps({'id': s['uid'], 'username': 'QaPlayer', 'phone': '9999900001',
                        'wallet_balance': 5000, 'email_verified': True,
                        'must_change_password': False, 'must_add_email': False})
results = []
def check(name, cond, detail=''):
    results.append((name, bool(cond)))
    print(('PASS: ' if cond else 'FAIL: ') + name + ((' -> ' + detail) if detail and not cond else ''))

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    ctx = b.new_context(viewport={'width': 390, 'height': 844}, user_agent=UA)
    ctx.add_init_script("localStorage.setItem('rp_token', %s); localStorage.setItem('rp_user', %s);" % (
        json.dumps(s['userToken']), json.dumps(fake_user)))
    page = ctx.new_page()
    page.set_default_timeout(10000)
    page.goto(base + '/user/#page/wallet', wait_until='networkidle')
    page.wait_for_timeout(500)
    page.locator('[data-action="wallet-add"]').first.click()
    page.wait_for_timeout(400)
    notice = page.locator('.pay-notice')
    check('notice visible on top-up screen', notice.count() == 1 and notice.is_visible())
    text = notice.inner_text() if notice.count() else ''
    check('warning is bold and explicit', 'Coins may take some time' in text and 'do not press back' in text, text)
    check('notice before amount buttons', page.evaluate("""() => {
      const n=document.querySelector('.pay-notice'), a=document.querySelector('.pay-amounts');
      return !!n && !!a && n.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING;
    }"""))
    b.close()

failed = [n for n, ok in results if not ok]
print('\n%d passed, %d failed' % (len(results) - len(failed), len(failed)))
raise SystemExit(1 if failed else 0)
