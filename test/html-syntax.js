// Static checks for the two web frontends.
//
// Why this test exists: admin/index.html previously shipped six `try { ... }`
// blocks with no `catch`. A single syntax error in an inline <script> stops the
// whole block from parsing, so `adminLogin` was never defined and the Sign In
// button silently did nothing. This test fails the build on that class of bug.
//
// Checks:
//   1. Every inline <script> parses as valid JavaScript.
//   2. Every on*="..." handler in the HTML resolves to a function defined in the page.
//   3. No default admin credentials are hardcoded in the markup.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const FILES = ['admin/index.html', 'user-app/index.html'];

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    passed++;
    console.log('PASS: ' + name);
  } catch (e) {
    failed++;
    console.log('FAIL: ' + name + ' -> ' + e.message);
  }
}

function readHtml(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function inlineScripts(html) {
  const out = [];
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) out.push(m[1]);
  return out;
}

function definedFunctions(js) {
  const names = new Set();
  for (const m of js.matchAll(/(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  for (const m of js.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function|\()/g)) names.add(m[1]);
  return names;
}

function handlerExpressions(html) {
  const out = [];
  const re = /\son(?:click|change|input|submit|load|error|focus|blur)\s*=\s*"([^"]*)"/gi;
  let m;
  while ((m = re.exec(html))) out.push(m[1]);
  return out;
}

const NON_PAGE_GLOBALS = new Set(['document', 'window', 'this', 'event', 'location', 'history', 'console']);

for (const rel of FILES) {
  const html = readHtml(rel);

  check(rel + ' - every inline script parses', () => {
    const scripts = inlineScripts(html);
    if (!scripts.length) throw new Error('no inline script found');
    scripts.forEach((src, i) => {
      try {
        new vm.Script(src, { filename: rel + '#script' + (i + 1) });
      } catch (e) {
        throw new Error('script#' + (i + 1) + ': ' + e.message);
      }
    });
  });

  check(rel + ' - every on* handler is defined', () => {
    const js = inlineScripts(html).join('\n');
    const defined = definedFunctions(js);
    const missing = [];
    for (const expr of handlerExpressions(html)) {
      const m = expr.trim().match(/^([A-Za-z_$][\w$]*)\s*\(/);
      if (!m) continue;
      const name = m[1];
      if (!defined.has(name) && !NON_PAGE_GLOBALS.has(name)) {
        if (!missing.includes(name)) missing.push(name);
      }
    }
    if (missing.length) throw new Error('undefined handler(s): ' + missing.join(', '));
  });
}

check('admin/index.html - no hardcoded default credentials', () => {
  const html = readHtml('admin/index.html');
  if (/value\s*=\s*"admin123"/i.test(html)) throw new Error('password prefilled with admin123');
  if (/value\s*=\s*"admin"/i.test(html)) throw new Error('username prefilled with admin');
});

check('user-app/index.html - OTP is not shown through a native dialog', () => {
  const html = readHtml('user-app/index.html');
  if (/alert\s*\(\s*`OTP/.test(html)) throw new Error('OTP still shown via alert()');
  if (/otp_debug/.test(html)) throw new Error('OTP debug value still present');
  if (!/regOtpRow/.test(html)) throw new Error('missing in-page OTP boxes');
  if (!/autocomplete="one-time-code"/.test(html)) throw new Error('missing one-time-code autocomplete');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
