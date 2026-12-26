'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const path = require('node:path');

test('operator start requests are traceable without recording supplier credentials', async t => {
  const adminPassword = 'local-admin-test-password';
  const salt = crypto.randomBytes(16).toString('hex');
  const digest = crypto.scryptSync(adminPassword, salt, 64).toString('hex');
  const port = 40000 + Math.floor(Math.random() * 15000);
  const base = 'http://127.0.0.1:' + port;
  const server = spawn(process.execPath, [path.join(__dirname, '../src/server.js')], {
    cwd: path.join(__dirname, '../..'),
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: 'production',
      ADMIN_USERNAME: 'khonjparvaz',
      ADMIN_PASSWORD_HASH: 'scrypt$' + salt + '$' + digest,
      OPERATOR_BROWSER_ENABLED: 'false'
    },
    stdio: ['ignore', 'pipe', 'ignore']
  });
  let output = '';
  server.stdout.on('data', chunk => { output += chunk.toString(); });
  t.after(() => server.kill());

  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      if ((await fetch(base + '/health')).ok) { ready = true; break; }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(ready, true, 'server should start');

  const login = await fetch(base + '/api/admin/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'khonjparvaz', password: adminPassword })
  });
  assert.equal(login.status, 200);
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];

  const connectivity = await fetch(base + '/api/admin/operator/check', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: '{}'
  });
  assert.equal(connectivity.status, 200);
  assert.equal((await connectivity.json()).ok, true, 'safe connectivity probe responds without starting a supplier session');
  const emptyStatusResponse = await fetch(base + '/api/admin/operator/active', {
    headers: { cookie }
  });
  assert.equal(emptyStatusResponse.status, 200);
  const emptyStatus = await emptyStatusResponse.json();
  assert.equal(emptyStatus.active, false, 'server reports idle after a fresh page load');

  const emptyInspect = await fetch(base + '/api/admin/operator/active/inspect', {
    headers: { cookie }
  });
  assert.equal(emptyInspect.status, 404, 'inspection reports that no active session exists');

  const emptyStop = await fetch(base + '/api/admin/operator/stop', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: '{}'
  });
  assert.equal(emptyStop.status, 200);
  const emptyStopData = await emptyStop.json();
  assert.equal(emptyStopData.stopped, false);
  assert.equal(emptyStopData.active, false);

  const requestId = 'operator-start-test-1';
  const supplierUsername = 'fake-test-supplier-user';
  const supplierPassword = 'fake-test-supplier-password';
  const response = await fetch(base + '/api/admin/operator/start', {
    method: 'POST',
    headers: {
      cookie,
      'content-type': 'application/json',
      'x-kp-operator-request-id': requestId
    },
    body: JSON.stringify({ supplier: 'alibaba', username: supplierUsername, password: supplierPassword })
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /فعال نشده/);

  for (let attempt = 0; attempt < 50 && !output.includes(requestId); attempt++)
    await new Promise(resolve => setTimeout(resolve, 10));

  const events = output.split('\n').flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  }).filter(item => item.event === 'operator_start' && item.requestId === requestId);
  assert.equal(events[0]?.phase, 'received');
  assert.equal(events.at(-1)?.phase, 'disabled');
  assert.equal(events.at(-1)?.status, 400);
  assert.equal(events.at(-1)?.supplier, 'alibaba');
  assert.equal(output.includes(supplierUsername), false);
  assert.equal(output.includes(supplierPassword), false);

  const statusAfterFailedStart = await fetch(base + '/api/admin/operator/active', {
    headers: { cookie }
  });
  assert.equal((await statusAfterFailedStart.json()).active, false);
  const stopAfterFailedStart = await fetch(base + '/api/admin/operator/stop', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: '{}'
  });
  assert.equal((await stopAfterFailedStart.json()).message, 'نشست فعالی وجود ندارد.');
});

