'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  SUPPLIERS, hasHumanVerificationText, isTransactionAction, isSafeClickLabel,
  startSupplierSession, submitSupplierLogin, getActiveOperatorSession, inspectActiveOperatorSession,
  stopActiveOperatorSession, normalizeSupplierText, extractPricedFlightBlocks,
  cityMatchScore, visibleResultsMatchRoute, detectRouteFields
} = require('../src/operator-agent');
const { routeRepairOrder } = require('../src/supplier-search-utils');

function makeFakeChromium(options = {}) {
  const state = { connected: true, contextCloseCount: 0, browserCloseCount: 0, gotoCount: 0 };
  let currentUrl = 'about:blank';
  const page = {
    async goto(url) {
      currentUrl = url;
      state.gotoCount += 1;
      options.onGoto?.();
      if (options.gotoGate) await options.gotoGate;
    },
    url: () => currentUrl,
    title: async () => 'Fake supplier test page',
    isClosed: () => false,
    async screenshot() { return Buffer.from('fake-screenshot'); },
    async evaluate() { return { title: 'Fake supplier test page', text: options.human ? 'CAPTCHA' : '', frames: '', fields: '', inputs: [] }; },
    locator(selector) {
      const locator = {
        first() { return this; },
        filter() { return this; },
        async waitFor() {},
        async fill(value) { if (value) state.fills = (state.fills || 0) + 1; },
        async count() { return 1; },
        async evaluate() { return 'Login'; },
        async click() { state.clicks = (state.clicks || 0) + 1; },
        async isVisible() { return Boolean(options.invalidLogin); }
      };
      return locator;
    },
    async waitForTimeout() {}
  };
  const context = {
    async newPage() { return page; },
    async close() { state.contextCloseCount += 1; }
  };
  const browser = {
    async newContext() { return context; },
    isConnected() { return state.connected; },
    async close() {
      state.browserCloseCount += 1;
      if (options.closeFailsOnce && state.browserCloseCount === 1) throw new Error('mock close failure');
      state.connected = false;
    }
  };
  const chromium = { async launch() { return browser; } };
  return { chromium, state, page };
}

function credentials(supplier = 'parto') {
  return { supplier, username: 'fake-local-user', password: 'fake-local-password' };
}

test('only approved supplier origins are configured', () => {
  assert.deepEqual(Object.keys(SUPPLIERS).sort(), ['alibaba', 'irantkt', 'parto']);
  for (const supplier of Object.values(SUPPLIERS)) {
    assert.equal(new URL(supplier.loginUrl).protocol, 'https:');
  }
});

test('CAPTCHA and OTP indicators trigger a human attention state', () => {
  assert.equal(hasHumanVerificationText('Please complete the CAPTCHA'), true);
  assert.equal(hasHumanVerificationText('رمز یک بار مصرف را وارد کنید'), true);
  assert.equal(hasHumanVerificationText('Select a flight and continue'), false);
});

test('browser action policy blocks transactions and allows only safe click labels', () => {
  assert.equal(isTransactionAction('POST /supplier/checkout'), true);
  assert.equal(isTransactionAction('خرید بلیط'), true);
  assert.equal(isSafeClickLabel('جستجوی پرواز'), true);
  assert.equal(isSafeClickLabel('متوجه شدم'), true);
  assert.equal(isSafeClickLabel('Purchase'), false);
});

test('browser operator stays disabled unless explicitly enabled', async () => {
  const previous = process.env.OPERATOR_BROWSER_ENABLED;
  delete process.env.OPERATOR_BROWSER_ENABLED;
  try {
    await assert.rejects(
      startSupplierSession(credentials(), { chromium: makeFakeChromium().chromium }),
      /هنوز روی سرور فعال نشده/
    );
  } finally {
    if (previous === undefined) delete process.env.OPERATOR_BROWSER_ENABLED;
    else process.env.OPERATOR_BROWSER_ENABLED = previous;
  }
});

test('unknown supplier is rejected before browser launch', async () => {
  const previous = process.env.OPERATOR_BROWSER_ENABLED;
  process.env.OPERATOR_BROWSER_ENABLED = 'true';
  try {
    const fake = makeFakeChromium();
    await assert.rejects(startSupplierSession(credentials('unknown'), { chromium: fake.chromium }), /تأمین‌کننده ناشناخته/);
    assert.equal(fake.state.gotoCount, 0);
  } finally {
    if (previous === undefined) delete process.env.OPERATOR_BROWSER_ENABLED;
    else process.env.OPERATOR_BROWSER_ENABLED = previous;
  }
});

test('active session is recovered after refresh, closed without its id, and can be restarted', async t => {
  const previous = process.env.OPERATOR_BROWSER_ENABLED;
  process.env.OPERATOR_BROWSER_ENABLED = 'true';
  const first = makeFakeChromium();
  const second = makeFakeChromium();
  t.after(async () => {
    await stopActiveOperatorSession();
    if (previous === undefined) delete process.env.OPERATOR_BROWSER_ENABLED;
    else process.env.OPERATOR_BROWSER_ENABLED = previous;
  });

  const started = await startSupplierSession(credentials(), { chromium: first.chromium });
  assert.equal(started.active, true);
  assert.equal(started.state, 'awaiting_login');

  // A refreshed panel has no id in its JavaScript memory; the server resolves it.
  const recovered = await getActiveOperatorSession();
  assert.equal(recovered.id, started.id);
  assert.equal(recovered.supplier, 'parto');
  const inspected = await inspectActiveOperatorSession();
  assert.equal(inspected.id, started.id);
  assert.equal(inspected.screenshot, Buffer.from('fake-screenshot').toString('base64'));

  const stopped = await stopActiveOperatorSession();
  assert.equal(stopped, true);
  assert.equal(first.state.contextCloseCount, 1);
  assert.equal(first.state.browserCloseCount, 1);
  assert.equal(await getActiveOperatorSession(), null);

  const restarted = await startSupplierSession(credentials(), { chromium: second.chromium });
  assert.equal(restarted.active, true);
  assert.notEqual(restarted.id, started.id);
  assert.equal(await stopActiveOperatorSession(), true);
  assert.equal(second.state.browserCloseCount, 1);
});

test('a failed Chromium close remains visible and can be retried', async t => {
  const previous = process.env.OPERATOR_BROWSER_ENABLED;
  process.env.OPERATOR_BROWSER_ENABLED = 'true';
  const fake = makeFakeChromium({ closeFailsOnce: true });
  t.after(async () => {
    await stopActiveOperatorSession();
    if (previous === undefined) delete process.env.OPERATOR_BROWSER_ENABLED;
    else process.env.OPERATOR_BROWSER_ENABLED = previous;
  });

  await startSupplierSession(credentials(), { chromium: fake.chromium });
  assert.equal(await stopActiveOperatorSession(), false);
  const status = await getActiveOperatorSession();
  assert.equal(status.active, true);
  assert.equal(status.state, 'needs_attention');
  assert.match(status.message, /دوباره تلاش/);

  assert.equal(await stopActiveOperatorSession(), true);
  assert.equal(await getActiveOperatorSession(), null);
  assert.equal(fake.state.browserCloseCount, 2);
});

test('concurrent starts are rejected and a disconnected session is cleaned safely', async t => {
  const previous = process.env.OPERATOR_BROWSER_ENABLED;
  process.env.OPERATOR_BROWSER_ENABLED = 'true';
  let releaseGoto;
  let markGoto;
  const gotoGate = new Promise(resolve => { releaseGoto = resolve; });
  const gotoStarted = new Promise(resolve => { markGoto = resolve; });
  const first = makeFakeChromium({ gotoGate, onGoto: markGoto });
  const duplicate = makeFakeChromium();
  t.after(async () => {
    releaseGoto();
    await stopActiveOperatorSession();
    if (previous === undefined) delete process.env.OPERATOR_BROWSER_ENABLED;
    else process.env.OPERATOR_BROWSER_ENABLED = previous;
  });

  const startPromise = startSupplierSession(credentials(), { chromium: first.chromium });
  await gotoStarted;
  await assert.rejects(
    startSupplierSession(credentials('alibaba'), { chromium: duplicate.chromium }),
    /در حال راه‌اندازی/
  );
  assert.equal(duplicate.state.gotoCount, 0);
  releaseGoto();
  await startPromise;

  first.state.connected = false;
  assert.equal(await getActiveOperatorSession(), null);
  assert.equal(first.state.browserCloseCount, 1);

  const recovered = makeFakeChromium();
  const restarted = await startSupplierSession(credentials('alibaba'), { chromium: recovered.chromium });
  assert.equal(restarted.active, true);
  await stopActiveOperatorSession();
});

test('opening a session does not submit credentials; explicit login is required', async t => {
  const previous = process.env.OPERATOR_BROWSER_ENABLED;
  process.env.OPERATOR_BROWSER_ENABLED = 'true';
  const fake = makeFakeChromium();
  t.after(async () => {
    await stopActiveOperatorSession();
    if (previous === undefined) delete process.env.OPERATOR_BROWSER_ENABLED;
    else process.env.OPERATOR_BROWSER_ENABLED = previous;
  });
  const session = await startSupplierSession({ supplier: 'alibaba' }, { chromium: fake.chromium });
  assert.equal(session.state, 'awaiting_login');
  assert.equal(fake.state.clicks || 0, 0);
  assert.equal(fake.state.fills || 0, 0);
  await assert.rejects(submitSupplierLogin(session.id, { username: '', password: '' }), /معتبر نیست/);
  const input = { username: 'fake-user', password: 'fake-password' };
  const result = await submitSupplierLogin(session.id, input);
  assert.equal(result.state, 'running');
  assert.equal(fake.state.clicks, 1);
  assert.equal(input.password, '');
  assert.equal(JSON.stringify(result).includes('fake-password'), false);
  await assert.rejects(submitSupplierLogin(session.id, { username: 'fake-user', password: 'fake-password' }), /آماده نیست/);
});

test('a rejected supplier login remains actionable and can be retried', async t => {
  const previous = process.env.OPERATOR_BROWSER_ENABLED;
  process.env.OPERATOR_BROWSER_ENABLED = 'true';
  const fake = makeFakeChromium({ invalidLogin: true });
  t.after(async () => {
    await stopActiveOperatorSession();
    if (previous === undefined) delete process.env.OPERATOR_BROWSER_ENABLED;
    else process.env.OPERATOR_BROWSER_ENABLED = previous;
  });
  const session = await startSupplierSession({ supplier: 'parto' }, { chromium: fake.chromium });
  const result = await submitSupplierLogin(session.id, { username: 'fake-user', password: 'fake-password' });
  assert.equal(result.state, 'awaiting_login');
  assert.match(result.message, /همچنان نمایش/);
});

test('human verification pauses login without filling or clicking', async t => {
  const previous = process.env.OPERATOR_BROWSER_ENABLED;
  process.env.OPERATOR_BROWSER_ENABLED = 'true';
  const fake = makeFakeChromium({ human: true });
  t.after(async () => {
    await stopActiveOperatorSession();
    if (previous === undefined) delete process.env.OPERATOR_BROWSER_ENABLED;
    else process.env.OPERATOR_BROWSER_ENABLED = previous;
  });
  const session = await startSupplierSession({ supplier: 'alibaba' }, { chromium: fake.chromium });
  assert.equal(session.state, 'needs_human');
  await assert.rejects(submitSupplierLogin(session.id, { username: 'fake-user', password: 'fake-password' }), /آماده نیست/);
  assert.equal(fake.state.fills || 0, 0);
  assert.equal(fake.state.clicks || 0, 0);
});

test('refresh without human verification leaves login available', async t => {
  const previous = process.env.OPERATOR_BROWSER_ENABLED;
  process.env.OPERATOR_BROWSER_ENABLED = 'true';
  const fake = makeFakeChromium();
  t.after(async () => {
    await stopActiveOperatorSession();
    if (previous === undefined) delete process.env.OPERATOR_BROWSER_ENABLED;
    else process.env.OPERATOR_BROWSER_ENABLED = previous;
  });
  const session = await startSupplierSession({ supplier: 'alibaba' }, { chromium: fake.chromium });
  await inspectActiveOperatorSession();
  await inspectActiveOperatorSession();
  const result = await submitSupplierLogin(session.id, { username: 'fake-user', password: 'fake-password' });
  assert.equal(result.state, 'running');
  assert.equal(fake.state.clicks, 1);
});

test('concurrent login requests acquire the lock before awaiting page inspection', async t => {
  const previous = process.env.OPERATOR_BROWSER_ENABLED;
  process.env.OPERATOR_BROWSER_ENABLED = 'true';
  const fake = makeFakeChromium();
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const enteredGate = new Promise(resolve => { entered = resolve; });
  t.after(async () => {
    release();
    await stopActiveOperatorSession();
    if (previous === undefined) delete process.env.OPERATOR_BROWSER_ENABLED;
    else process.env.OPERATOR_BROWSER_ENABLED = previous;
  });
  const session = await startSupplierSession({ supplier: 'parto' }, { chromium: fake.chromium });
  const evaluate = fake.page.evaluate.bind(fake.page);
  fake.page.evaluate = async (...args) => { entered(); await gate; return evaluate(...args); };
  const first = submitSupplierLogin(session.id, { username: 'fake-user', password: 'fake-password' });
  await enteredGate;
  await assert.rejects(submitSupplierLogin(session.id, { username: 'fake-user', password: 'fake-password' }), /در حال انجام است/);
  release();
  assert.equal((await first).state, 'running');
  assert.equal(fake.state.clicks, 1);
});


test('supplier text normalization matches Persian and Arabic city spellings', () => {
  assert.equal(normalizeSupplierText('تهران كرج يزد'), 'تهران کرج یزد');
  assert.equal(normalizeSupplierText('يَزد'), 'یزد');
});

test('only visible-text blocks with a time, currency price, and flight clue are accepted', () => {
  const blocks = extractPricedFlightBlocks([
    'پرواز ایران ایر تهران مشهد 07:30 09:00 ۱,۲۳۴,۵۰۰ تومان',
    'Flight IR 123 09:45 12:15 2,345,000 Rial',
    '07:30 1,234,000 تومان',
    'پرواز ایران ایر 1,234,000 تومان',
    'داشبورد فروش و گزارش مالی'
  ]);
  assert.equal(blocks.length, 2);
  assert.ok(blocks.some(value => /پرواز ایران ایر/.test(value)));
  assert.ok(blocks.some(value => /Flight IR 123/.test(value)));
});

test('Alibaba Qeshm Air English carrier label allows visible fare and commission text to be extracted', () => {
  const raw = 'چارترکی اکونومی Qeshm Air 18:30 03:16 21:16 تهران IKA استانبول IST 30 KG قوانین پرواز 19,080,000 تومان بار 920,000 تومان کمیسیون 4.6% 20,000,000 تومان فروش انتخاب بلیط و ادامه';
  const blocks = extractPricedFlightBlocks([raw]);
  assert.equal(blocks.length, 1);
  assert.match(blocks[0], /19,080,000 تومان/);
  assert.match(blocks[0], /920,000 تومان کمیسیون/);
});


test('Alibaba route verification ignores search-form values and requires both cities in visible page text', () => {
  // The form contains both requested cities, but the supplier page itself
  // says only that no results were found. Form values must never verify results.
  assert.deepEqual(visibleResultsMatchRoute('پرواز خارجی مبدا مقصد نتیجه‌ای یافت نشد', 'تهران', 'استانبول'), {
    originInResults: false, destinationInResults: false, hasRoute: false
  });
  assert.deepEqual(visibleResultsMatchRoute('نتایج پرواز تهران به استانبول', 'تهران', 'استانبول'), {
    originInResults: true, destinationInResults: true, hasRoute: true
  });
  assert.equal(visibleResultsMatchRoute('پرواز تهران به اهواز', 'تهران', 'استانبول').hasRoute, false);
});

test('live supplier city labels match across languages and country suffixes without fuzzy city guesses', () => {
  assert.equal(cityMatchScore('Istanbul, Turkey (IST)', 'استانبول'), 100);
  assert.equal(cityMatchScore('استانبول - ترکیه', 'Istanbul'), 100);
  assert.equal(cityMatchScore('تهران (فرودگاه مهرآباد)', 'Tehran'), 100);
  assert.equal(cityMatchScore('Dubai International Airport', 'دبی'), 100);
  assert.equal(cityMatchScore('Istanbul Airport (IST)', 'استانبول'), 100);
  assert.equal(cityMatchScore('New York, USA', 'York'), 0);
  assert.equal(cityMatchScore('York, UK', 'New York'), 0);
  assert.equal(cityMatchScore('Ankara, Turkey', 'استانبول'), 0);
  assert.equal(cityMatchScore('Izmir - Turkey', 'Istanbul'), 0);
});

test('Alibaba route repair preserves the already-correct field and repairs only the missing field last', () => {
  assert.deepEqual(routeRepairOrder(true, false), ['destination']);
  assert.deepEqual(routeRepairOrder(false, true), ['origin']);
  assert.deepEqual(routeRepairOrder(false, false), ['destination', 'origin']);
  assert.deepEqual(routeRepairOrder(true, true), ['destination', 'origin']);
});

test('semantic route detection ignores field order and uses independent labels', () => {
  const fields = [
    { domIndex: 0, tag: 'input', type: 'text', visible: true, disabled: false,
      text: 'مقصد شهر مقصد', name: 'arrivalCity', placeholder: 'مقصد' },
    { domIndex: 1, tag: 'input', type: 'date', visible: true, disabled: false,
      text: 'تاریخ رفت', name: 'departureDate' },
    { domIndex: 2, tag: 'input', type: 'text', visible: true, disabled: false,
      text: 'مبدأ شهر حرکت', name: 'originCity', placeholder: 'از شهر' }
  ];
  const result = detectRouteFields(fields);
  assert.equal(result.origin.domIndex, 2);
  assert.equal(result.destination.domIndex, 0);
  assert.equal(result.method, 'semantic-labels');
});

test('adaptive route detection falls back only to an unambiguous pair of city controls', () => {
  const fields = [
    { domIndex: 0, tag: 'input', type: 'text', visible: true, disabled: false, text: '', autocomplete: 'off' },
    { domIndex: 1, tag: 'input', type: 'text', visible: true, disabled: false, text: '', autocomplete: 'off' },
    { domIndex: 2, tag: 'input', type: 'date', visible: true, disabled: false, text: 'تاریخ رفت' }
  ];
  const result = detectRouteFields(fields);
  assert.equal(result.origin.domIndex, 0);
  assert.equal(result.destination.domIndex, 1);
  assert.equal(result.method, 'two-control-layout-fallback');
});

test('ambiguous city controls are not guessed', () => {
  const fields = [
    { domIndex: 0, tag: 'input', type: 'text', visible: true, disabled: false, text: 'نام مسافر' },
    { domIndex: 1, tag: 'input', type: 'text', visible: true, disabled: false, text: 'ایمیل' },
    { domIndex: 2, tag: 'input', type: 'text', visible: true, disabled: false, text: 'تلفن' }
  ];
  const result = detectRouteFields(fields);
  assert.equal(result.origin, null);
  assert.equal(result.destination, null);
});
