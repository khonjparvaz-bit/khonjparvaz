'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');

async function startServer(t, appEnv, demoEnabled) {
  const port = 40000 + Math.floor(Math.random() * 15000);
  const base = 'http://127.0.0.1:' + port;
  const server = spawn(process.execPath, [path.join(__dirname, '../src/server.js')], {
    cwd: path.join(__dirname, '../..'),
    env: { ...process.env, PORT: String(port), NODE_ENV: 'production',
      APP_ENV: appEnv, SEARCH_DEMO_ENABLED: demoEnabled, OPERATOR_BROWSER_ENABLED: 'false' },
    stdio: 'ignore'
  });
  t.after(() => server.kill());
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/health')).ok) return base; } catch {}
    if (server.exitCode !== null) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('Test server failed to start');
}

async function search(base, overrides = {}) {
  return fetch(base + '/api/flights/search', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ origin: 'THR', destination: 'SYZ', departureDate: '2027-01-15',
      tripType: 'one', passengers: 1, ...overrides })
  });
}

test('demo inventory is blocked outside explicitly enabled staging', async t => {
  const production = await startServer(t, 'production', 'true');
  const response = await search(production);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).dataMode, 'unavailable');
  const disabled = await startServer(t, 'staging', 'false');
  assert.equal((await search(disabled)).status, 503);
});

test('staging preview is clearly marked and validates search inputs', async t => {
  const base = await startServer(t, 'staging', 'true');
  const response = await search(base);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.dataMode, 'demo');
  assert.equal(data.results.length, 2);
  assert.ok(data.results.every(item => item.isDemo && Number.isSafeInteger(item.amountDueToman)));
  const otherDate = await search(base, { departureDate: '2027-01-16' });
  assert.deepEqual((await otherDate.json()).results, []);
  assert.equal((await search(base, { departureDate: '2027-02-30' })).status, 400);
  assert.equal((await search(base, { passengers: 0 })).status, 400);
  assert.equal((await search(base, { tripType: 'round' })).status, 422);
});
