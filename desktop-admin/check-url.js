const DEFAULT_ADMIN_URL = 'https://realplay-5cui.onrender.com/admin/';

async function checkOnce(url, label) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 RealPlayDesktop/1.0' },
    redirect: 'follow',
  });
  const body = await res.text();
  const ok = res.status === 200 && /REAL PLAY Admin|id="loginPage"|Admin/i.test(body);
  console.log(label, res.status, ok ? 'OK' : 'BAD');
  return { ok, status: res.status };
}

async function checkWithRetry(url, label, retries) {
  let last;
  for (let i = 0; i < retries; i++) {
    try {
      last = await checkOnce(url, label);
      if (last.ok) return;
    } catch (e) {
      last = { ok: false, status: e.message || e };
      console.log(label, 'error', e.message || e);
    }
    if (i < retries - 1) await new Promise(r => setTimeout(r, 5000));
  }
  throw new Error(label + ' failed: status=' + (last && last.status));
}

(async () => {
  const url = process.env.ADMIN_URL || DEFAULT_ADMIN_URL;
  console.log('Checking', url);

  // local must pass
  let localOk = false;
  try {
    const local = url.replace('https://realplay-5cui.onrender.com', 'http://localhost:3000');
    if (local !== url) {
      await checkWithRetry(local, 'local', 2);
      localOk = true;
    }
  } catch (e) {
    console.log('local check failed:', e.message);
    throw e;
  }

  // live (retry for Render wake); may be 404 until deploy
  try {
    await checkWithRetry(url, 'live', 6);
  } catch (e) {
    console.log('live check failed (may need redeploy):', e.message);
    if (!localOk) throw e;
  }

  console.log('PASS: admin URL self-check');
})().catch((e) => { console.error(e.message || e); process.exit(1); });
