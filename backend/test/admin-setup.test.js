'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const path = require('node:path');

test('one-time web setup is token-gated and returns only an scrypt hash', async t => {
  const setupToken = crypto.randomBytes(32).toString('hex');
  const password = 'a-strong-test-password-2026';
  const port = 24000 + Math.floor(Math.random() * 15000);
  const base = 'http://127.0.0.1:' + port;
  const server = spawn(process.execPath, [path.join(__dirname, '../src/server.js')], {
    cwd: path.join(__dirname, '../..'),
    env: { ...process.env, PORT: String(port), NODE_ENV: 'production', ADMIN_USERNAME: 'khonjparvaz', ADMIN_PASSWORD_HASH: '', ADMIN_SETUP_TOKEN: setupToken },
    stdio: 'ignore'
  });
  t.after(() => server.kill());

  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      if ((await fetch(base + '/health')).ok) { ready = true; break; }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(ready, true, 'server should start');

  const page = await fetch(base + '/admin/setup');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /ساخت رمز مدیر/);

  const invalidToken = await fetch(base + '/api/admin/setup', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ setupToken: 'wrong-token', password, confirmation: password })
  });
  assert.equal(invalidToken.status, 401);

  const weakPassword = await fetch(base + '/api/admin/setup', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ setupToken, password: 'short', confirmation: 'short' })
  });
  assert.equal(weakPassword.status, 400);

  const mismatch = await fetch(base + '/api/admin/setup', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ setupToken, password, confirmation: password + 'x' })
  });
  assert.equal(mismatch.status, 400);

  const setup = await fetch(base + '/api/admin/setup', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ setupToken, password, confirmation: password })
  });
  assert.equal(setup.status, 200);
  const data = await setup.json();
  assert.equal(data.ok, true);
  assert.equal(data.username, 'khonjparvaz');
  assert.match(data.passwordHash, /^scrypt\$[a-f0-9]+\$[a-f0-9]{128}$/);
  const [, salt, digest] = data.passwordHash.split('$');
  assert.equal(crypto.scryptSync(password, salt, 64).toString('hex'), digest);
  assert.equal(JSON.stringify(data).includes(password), false);
});
