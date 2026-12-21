'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { chromium } = require('playwright');

async function main() {
  const port = 18787;
  const base = 'http://127.0.0.1:' + port;
  const server = spawn(process.execPath, [path.join(__dirname, '../src/server.js')], {
    cwd: path.resolve(__dirname, '..', '..'),
    env: { ...process.env, PORT: String(port), NODE_ENV: 'production' },
    stdio: 'ignore'
  });
  let browser;
  try {
    let ready = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      if (server.exitCode !== null) throw new Error('Application process exited before health check.');
      try {
        const response = await fetch(base + '/health');
        if (response.ok) { ready = true; break; }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    assert.equal(ready, true, 'container application should become healthy');

    browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    const context = await browser.newContext();
    const cookieValue = 'smoke-test-session';
    await context.addCookies([{ name: 'kp_admin_session', value: cookieValue, url: base, httpOnly: true, sameSite: 'Strict' }]);
    const page = await context.newPage();
    await page.route('**/api/admin/me', route => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ authenticated: true, username: 'khonjparvaz' })
    }));

    let releaseFirstStart;
    const firstStartGate = new Promise(resolve => { releaseFirstStart = resolve; });
    let markFirstStart;
    const firstStartSeen = new Promise(resolve => { markFirstStart = resolve; });
    let firstStartRequest;
    let startCount = 0;
    await page.route('**/api/admin/operator/start', async route => {
      startCount += 1;
      if (startCount === 1) {
        firstStartRequest = route.request();
        markFirstStart();
        await firstStartGate;
        return route.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({ id: 'local-test-session', state: 'running', message: 'test-only operator session started' })
        });
      }
      return route.abort('failed');
    });

    await page.goto(base + '/admin', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.locator('#op-start').waitFor({ state: 'visible', timeout: 5000 });
    assert.match(await page.title(), /خنج پرواز/);

    await page.locator('#op-username').fill('fake-test-user');
    await page.locator('#op-password').fill('fake-test-password');
    const firstClick = page.locator('#op-start').click();
    await firstStartSeen;
    assert.equal(await page.locator('#op-start').isEnabled(), false, 'start button stays disabled while request is pending');
    assert.match(await page.locator('#op-message').innerText(), /درخواست به سرور ارسال شد/);
    assert.equal(await page.locator('#op-password').inputValue(), '', 'password field clears immediately');
    assert.equal(firstStartRequest.method(), 'POST');
    assert.equal(new URL(firstStartRequest.url()).pathname, '/api/admin/operator/start');
    const requestBody = firstStartRequest.postDataJSON();
    assert.equal(requestBody.supplier, 'parto');
    assert.equal(requestBody.username, 'fake-test-user');
    assert.equal(requestBody.password, 'fake-test-password');
    assert.match(firstStartRequest.headers().cookie || '', /kp_admin_session=smoke-test-session/);
    assert.match(firstStartRequest.headers()['x-kp-operator-request-id'] || '', /^[a-zA-Z0-9._-]{1,80}$/);

    releaseFirstStart();
    await page.waitForFunction(() => document.querySelector('#op-message').textContent === 'test-only operator session started');
    await firstClick;

    await page.locator('#op-username').fill('fake-test-user');
    await page.locator('#op-password').fill('fake-test-password');
    await page.locator('#op-start').click();
    await page.waitForFunction(() => document.querySelector('#op-message').textContent.includes('شناسه پیگیری'));
    assert.equal(await page.locator('#op-password').inputValue(), '', 'password field clears after network failure');
    assert.equal(await page.locator('#op-start').isEnabled(), true, 'start button is re-enabled after network failure');
    process.stdout.write('container smoke passed: /health, /admin, mocked operator POST, cookie, progress and network error' + String.fromCharCode(10));
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.kill('SIGTERM');
  }
}

main().catch(error => {
  process.stderr.write((error && error.message) || 'container smoke failed');
  process.stderr.write('\n');
  process.exitCode = 1;
});
