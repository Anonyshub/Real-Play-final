'use strict';
const http = require('http');
const assert = require('assert');
process.env.DATA_BACKEND = 'memory';
process.env.JWT_SECRET = 'ping-test-secret';
process.env.EMAIL_TRANSPORT = 'test';
const { app } = require('../backend/app-firestore.js');

const server = app.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  http.get({ hostname: '127.0.0.1', port, path: '/api/ping' }, (res) => {
    let body = '';
    res.on('data', (c) => { body += c; });
    res.on('end', () => {
      let failed = 0;
      try {
        assert.strictEqual(res.statusCode, 200);
        assert.strictEqual(JSON.parse(body).ping, true);
        console.log('PASS: /api/ping is ready');
      } catch (e) {
        failed = 1;
        console.log('FAIL: /api/ping -> ' + e.message);
      }
      server.close(() => process.exit(failed));
    });
  });
});
