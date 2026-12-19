'use strict';
const assert = require('assert');
const fs = require('fs');

function read(p) { return fs.readFileSync(p, 'utf8'); }

(() => {
  const appJs = read('user-app/app.js');
  const userCss = read('user-app/styles.css');
  const adminCss = read('admin/admin.css');
  const server = read('backend/app-firestore.js');

  // No lobby polling under 60s
  assert(!/lobbyTimer\s*=\s*setInterval\(load,\s*([0-9]{1,4}|[1-5][0-9]{4})\)/.test(appJs), 'lobby polling must be >= 60s');
  assert(appJs.includes('refreshes every 60s'), 'lobby UI must reflect 60s refresh');

  // No transition:all
  assert(!/transition\s*:\s*all/i.test(userCss), 'user-app must not use transition:all');
  assert(!/transition\s*:\s*all/i.test(adminCss), 'admin must not use transition:all');

  // SWR cache markers
  assert(appJs.includes('cacheGetStale'), 'user-app must have SWR cache');
  assert(appJs.includes('rp_cache_'), 'user-app must persist cache in localStorage');

  // Server perf headers/compression
  assert(server.includes("Cache-Control', 'public, max-age=31536000, immutable'"), 'static assets must be long-cache immutable');
  assert(server.includes("Cache-Control', 'no-store, no-cache, must-revalidate'"), 'HTML/API sensitive must be no-store');
  assert(server.includes('zlib') && server.includes('Content-Encoding'), 'compression middleware must exist');
  assert(server.includes('etag: true'), 'static etag must be enabled');

  // Image optimization helper
  assert(appJs.includes('f_auto,q_auto'), 'cloudinary image optimization helper required');

  console.log('PASS: perf guard (polling/cache/headers/compression/transitions)');
})();
