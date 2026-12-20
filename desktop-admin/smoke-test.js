const assert = require('assert');
const path = require('path');
const fs = require('fs');

const main = require('./main.js');

// allowlist
assert.strictEqual(main.isAllowedUrl('https://realplay-5cui.onrender.com/admin/'), true);
assert.strictEqual(main.isAllowedUrl('https://realplay-5cui.onrender.com/admin/#dash'), true);
assert.strictEqual(main.isAllowedUrl('https://evil.example.com/admin/'), false);
assert.strictEqual(main.isAllowedUrl('https://realplay-5cui.onrender.com/user/'), false);
assert.strictEqual(main.isAllowedUrl('file:///etc/passwd'), false);
assert.strictEqual(main.isAllowedUrl('javascript:alert(1)'), false);

// required files
for (const f of ['main.js','preload.js','offline.html','package.json','assets/icon.ico']) {
  assert.ok(fs.existsSync(path.join(__dirname, f)), 'missing ' + f);
}
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname,'package.json'),'utf8'));
assert.strictEqual(pkg.build.nsis.artifactName, 'RealPlay-Admin-Setup.exe');

console.log('PASS: desktop-admin smoke test');
