'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

test('admin API login, protected routes, session and logout work together', async t => {
  const password = 'test-only-password-123';
  const salt = crypto.randomBytes(16).toString('hex');
  const digest = crypto.scryptSync(password, salt, 64).toString('hex');
  const port = 20000 + Math.floor(Math.random() * 5000);
  const base = 'http://127.0.0.1:' + port;
  const server = spawn(process.execPath, [path.join(__dirname, '../src/server.js')], {
    cwd: path.join(__dirname, '../..'),
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: 'production',
      ADMIN_USERNAME: 'khonjparvaz',
      ADMIN_PASSWORD_HASH: 'scrypt$' + salt + '$' + digest
    },
    stdio: 'ignore'
  });
  t.after(() => server.kill());

  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const response = await fetch(base + '/health');
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(ready, true, 'server should start');

  const loginPage = await fetch(base + '/admin');
  assert.equal(loginPage.status, 200);
  const servedAdminHtml = await loginPage.text();
  assert.match(servedAdminHtml, /<form id="login">/);
  assert.match(servedAdminHtml, /id="dashboard-preview" hidden/);

  const adminPage = fs.readFileSync(path.join(__dirname, '../../admin/index.html'), 'utf8');
  assert.match(adminPage, /fetch\(API_BASE \+ '\/api\/admin\/login'/);
  assert.match(adminPage, /fetch\(API_BASE \+ '\/api\/admin\/me'/);
  assert.match(adminPage, /fetch\(API_BASE \+ '\/api\/admin\/logout'/);
  assert.match(adminPage, /credentials: 'include'/);
  assert.match(adminPage, /window\.setInterval\(checkSession, 60000\)/);

  const protectedResponse = await fetch(base + '/api/admin/orders');
  assert.equal(protectedResponse.status, 401);

  // Quote-management endpoints must be covered by the same admin authentication guard.
  const quoteListUnauthorized = await fetch(base + '/api/admin/quote-requests');
  assert.equal(quoteListUnauthorized.status, 401);
  const quoteReplyUnauthorized = await fetch(base + '/api/admin/quote-requests/1/reply', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'answered', adminReply: 'test', approvedPriceToman: 1000 })
  });
  assert.equal(quoteReplyUnauthorized.status, 401);
  const operatorUnauthorized = await fetch(base + '/api/admin/operator/active');
  assert.equal(operatorUnauthorized.status, 401);

  const wrongLogin = await fetch(base + '/api/admin/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'khonjparvaz', password: 'wrong-password' })
  });
  assert.equal(wrongLogin.status, 401);

  const login = await fetch(base + '/api/admin/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'khonjparvaz', password })
  });
  assert.equal(login.status, 200);
  const setCookie = login.headers.get('set-cookie') || '';
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /Secure/i);
  assert.match(setCookie, /SameSite=Strict/i);
  assert.match(setCookie, /Max-Age=2592000/i);
  const cookie = setCookie.split(';')[0];

  const me = await fetch(base + '/api/admin/me', { headers: { cookie } });
  assert.equal(me.status, 200);
  assert.deepEqual(await me.json(), { authenticated: true, username: 'khonjparvaz' });

  const authenticatedUnknownRoute = await fetch(base + '/api/admin/orders', { headers: { cookie } });
  assert.equal(authenticatedUnknownRoute.status, 404);

  const logout = await fetch(base + '/api/admin/logout', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: '{}'
  });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie') || '', /Max-Age=0/i);

  const afterLogout = await fetch(base + '/api/admin/me');
  assert.equal(afterLogout.status, 401);

  const malformedCookie = await fetch(base + '/api/admin/me', {
    headers: { cookie: 'kp_admin_session=%' }
  });
  assert.equal(malformedCookie.status, 401);
});
