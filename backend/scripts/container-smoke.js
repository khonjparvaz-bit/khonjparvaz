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
    await context.addCookies([{ name: 'kp_admin_session', value: 'smoke-test-session', url: base, httpOnly: true, sameSite: 'Strict' }]);
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.route('**/api/admin/me', route => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ authenticated: true, username: 'khonjparvaz' })
    }));

    let activeSession = null;
    await page.route('**/api/admin/operator/active/inspect', route => route.fulfill({
      status: activeSession ? 200 : 404,
      contentType: 'application/json',
      body: JSON.stringify(activeSession
        ? { ...activeSession, message: 'test session inspected after refresh', title: 'Fake supplier test page', text: 'safe mocked page' }
        : { error: 'نشست فعالی برای به‌روزرسانی وجود ندارد.' })
    }));
    await page.route('**/api/admin/operator/active', route => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify(activeSession || { active: false, state: 'idle', message: 'نشست فعالی وجود ندارد.' })
    }));

    let stopRequests = 0;
    let stopPath = '';
    await page.route('**/api/admin/operator/stop', async route => {
      stopRequests += 1;
      stopPath = new URL(route.request().url()).pathname;
      activeSession = null;
      return route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ stopped: true, active: false, message: 'نشست مرورگر بسته شد.' })
      });
    });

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
      } else if (startCount === 3) {
        return route.abort('failed');
      }
      activeSession = {
        active: true,
        id: 'local-test-session-' + startCount,
        supplier: 'parto',
        state: 'awaiting_login',
        message: 'test-only operator session started'
      };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(activeSession) });
    });

    let loginRequests = 0;
    await page.route('**/api/admin/operator/*/login', async route => {
      loginRequests++;
      const body = route.request().postDataJSON();
      assert.equal(body.username, 'fake-test-user');
      assert.equal(body.password, 'fake-test-password');
      activeSession = { ...activeSession, state: 'running', message: 'test-only login submitted' };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(activeSession) });
    });

    await page.goto(base + '/admin', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.locator('#op-start').waitFor({ state: 'visible', timeout: 5000 });
    assert.match(await page.title(), /خنج پرواز/);
    await page.waitForFunction(() => document.querySelector('#op-start').disabled === false);

    // Both Jalali and Gregorian modes must be available in the admin supplier search.
    await page.locator('#ali-date-display').click();
    await page.locator('#ali-date-pop .calendar-modes button').filter({ hasText: 'میلادی' }).click();
    await page.locator('#ali-date-pop .jalali-days button:not(:disabled)').first().click();
    assert.match(await page.locator('#ali-date').inputValue(), /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/);
    assert.match(await page.locator('#ali-date-display').inputValue(), /[|]/);

    await page.locator('#op-username').fill('fake-test-user');
    await page.locator('#op-password').fill('fake-test-password');
    const firstClick = page.locator('#op-start').click();
    await firstStartSeen;
    assert.equal(await page.locator('#op-start').isEnabled(), false, 'start button stays disabled while request is pending');
    assert.match(await page.locator('#op-message').innerText(), /درخواست به سرور ارسال شد/);
    assert.equal(firstStartRequest.method(), 'POST');
    assert.equal(new URL(firstStartRequest.url()).pathname, '/api/admin/operator/start');
    const requestBody = firstStartRequest.postDataJSON();
    assert.equal(requestBody.supplier, 'parto');
    assert.deepEqual(requestBody, { supplier: 'parto' }, 'opening a session sends no credentials');
    assert.match(firstStartRequest.headers().cookie || '', /kp_admin_session=smoke-test-session/);

    releaseFirstStart();
    await firstClick;
    await page.waitForFunction(() => document.querySelector('#op-stop').disabled === false);
    assert.equal(await page.locator('#op-stop').isEnabled(), true);
    await page.locator('#op-password').fill('fake-test-password');
    await page.locator('#op-login').click();
    await page.waitForFunction(() => document.querySelector('#op-message').textContent.includes('test-only login submitted'));
    assert.equal(loginRequests, 1);
    assert.equal(await page.locator('#op-password').inputValue(), '');

    // A full page refresh loses all JavaScript memory; the mocked server status restores the session.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('#op-stop').disabled === false);
    assert.equal(await page.locator('#op-start').isEnabled(), false);
    assert.match(await page.locator('#op-message').innerText(), /test session inspected after refresh/);

    await page.locator('#op-inspect').click();
    await page.waitForFunction(() => document.querySelector('#op-message').textContent.includes('test session inspected after refresh'));
    assert.equal(await page.locator('#op-shot').isVisible(), false, 'mocked inspection needs no supplier screenshot');

    await page.locator('#op-stop').click();
    await page.waitForFunction(() => document.querySelector('#op-start').disabled === false);
    assert.equal(stopRequests, 1);
    assert.equal(stopPath, '/api/admin/operator/stop', 'stop request does not depend on an in-memory session id');
    assert.equal(await page.locator('#op-start').isEnabled(), true);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('#op-start').disabled === false);
    assert.equal(await page.locator('#op-stop').isEnabled(), false, 'refresh shows no active server session after stop');

    await page.locator('#op-username').fill('fake-test-user');
    await page.locator('#op-password').fill('fake-test-password');
    await page.locator('#op-start').click();
    await page.waitForFunction(() => document.querySelector('#op-stop').disabled === false);
    assert.equal(startCount, 2, 'a new session can start after the previous session is stopped');

    await page.locator('#op-stop').click();
    await page.waitForFunction(() => document.querySelector('#op-start').disabled === false);
    await page.locator('#op-username').fill('fake-test-user');
    await page.locator('#op-password').fill('fake-test-password');
    await page.locator('#op-start').click();
    await page.waitForFunction(() => document.querySelector('#op-message').textContent.includes('ارتباط شروع نشست قطع شد'));
    assert.equal(await page.locator('#op-start').isEnabled(), true, 'start button is re-enabled after network failure');

    // Customer quote request uses a mocked API; no database or live supplier is contacted.
    let quoteCreateCount = 0;
    let quoteCreateBody = null;
    await page.route('**/api/quote-requests', async route => {
      quoteCreateCount++;
      quoteCreateBody = route.request().postDataJSON();
      return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({
        trackingCode: 'KP-0123456789ABCDEF0123456789ABCDEF',
        request: { id: 7, status: 'new' }
      }) });
    });
    await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
    await page.locator('input[name="trip"][value="one"]').check();
    await page.locator('#origin').fill('تهران');
    await page.locator('#destination').fill('شیراز');
    await page.locator('#phone').fill('09121234567');
    await page.locator('#routeType').selectOption('domestic');
    await page.evaluate(() => {
      document.querySelector('#depart').value = '2027-01-15';
      document.querySelector('#departDisplay').value = '۱۴۰۵/۱۰/۲۵ | 2027-01-15';
    });
    assert.equal(await page.locator('#depart').inputValue(), '2027-01-15');
    assert.match(await page.locator('#departDisplay').inputValue(), /[|]/);
    // Dispatch the submit event directly: this smoke test verifies the submit handler/API
    // without depending on browser-native constraint validation for the custom date picker.
    await page.locator('#flightForm').evaluate(form => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    await page.waitForFunction(() => {
      const text = document.querySelector('#notice')?.textContent || '';
      return text.includes('درخواست شما ثبت شد') || (text && !text.includes('در حال ثبت درخواست'));
    }, { timeout: 10000 }).catch(() => {});
    assert.equal(quoteCreateCount, 1,
      `quote API was not called; notice=${await page.locator('#notice').innerText()}; pageErrors=${pageErrors.join(' | ')}`);
    await page.waitForFunction(() => document.querySelector('#notice').textContent.includes('درخواست شما ثبت شد'));
    assert.equal(quoteCreateBody.origin, 'تهران');
    assert.equal(quoteCreateBody.destination, 'شیراز');
    assert.equal(quoteCreateBody.phone, '09121234567');
    assert.equal(quoteCreateBody.tripType, 'one');
    assert.equal(quoteCreateBody.routeType, 'domestic');
    assert.match(await page.locator('#notice').innerText(), /KP-0123456789ABCDEF0123456789ABCDEF/);
    assert.equal(await page.locator('#notice .request-whatsapp').getAttribute('href'), '/my-requests.html');
    assert.equal(await page.locator('#supplier-preview').count(), 0, 'supplier preview is not exposed publicly');

    // Customer tracking page reveals only the approved reply and price after approval.
    await page.route('**/api/quote-requests/lookup', route => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ found: true, request: {
        status: 'answered', origin: 'تهران', destination: 'شیراز',
        departureDate: '2027-01-15', returnDate: null, passengers: 1,
        tripType: 'one', routeType: 'domestic',
        adminReply: 'پرواز تأیید شد.', approvedPriceToman: 12500000
      } })
    }));
    await page.goto(base + '/my-requests.html', { waitUntil: 'domcontentloaded' });
    await page.locator('#phone').fill('09121234567');
    await page.locator('#code').fill('KP-0123456789ABCDEF0123456789ABCDEF');
    await page.locator('#submit').click();
    await page.waitForFunction(() => document.querySelector('#result').textContent.includes('قیمت تأییدشده'));
    assert.match(await page.locator('#result').innerText(), /۱۲٬۵۰۰٬۰۰۰/);
    assert.match(await page.locator('#result').innerText(), /پرواز تأیید شد/);

    process.stdout.write('container smoke passed: local auth, active status restore, inspect, id-less stop, restart and network error' + String.fromCharCode(10));
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.kill('SIGTERM');
  }
}

main().catch(error => {
  process.stderr.write((error && error.stack) || (error && error.message) || 'container smoke failed');
  process.stderr.write('\n');
  process.exitCode = 1;
});
