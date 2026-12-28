'use strict';

// Browser operator foundation. Credentials are used only in-memory and are
// never written to logs, files, browser storage, or a database.
function getChromium() { return require('playwright').chromium; }

const {
  normalizeSupplierText, cityAliasValues, visibleResultsMatchRoute, cityCandidateInfo,
  cityMatchScore, scoreRouteField, detectRouteFields, extractPricedFlightBlocks, routeRepairOrder
} = require('./supplier-search-utils');
const { setSupplierDate } = require('./supplier-date');

const SUPPLIERS = Object.freeze({
  alibaba: { name: 'Alibaba Seller', loginUrl: 'https://seller.alibaba.ir/' },
  parto: { name: 'Parto CRS', loginUrl: 'https://www.partocrs.ir/Authenticate?ReturnUrl=%2FDashboard%2FHome' },
  irantkt: { name: 'IranTicket', loginUrl: 'https://www.irantkt.ir/Systems/Login.aspx' }
});

const sessions = new Map();
let startInProgress = false;
const requestedSessionLimit = Number.parseInt(process.env.OPERATOR_MAX_SESSIONS || '1', 10);
const MAX_SESSIONS = Number.isInteger(requestedSessionLimit) ? Math.min(3, Math.max(1, requestedSessionLimit)) : 1;
const HUMAN_VERIFICATION = /captcha|recaptcha|hcaptcha|کپچا|کد امنیتی|رمز یک.?بار مصرف|otp|one.?time password|security code|verify code|two.?factor|authenticator/i;
const TRANSACTION_ACTION = /رزرو|خرید|پرداخت|صدور|کنسل|لغو|استرداد|book|reserve|purchase|pay|payment|checkout|issue|cancel|refund|ticket/i;
const SAFE_CLICK_ACTION = /(?:ورود|log\s?in|sign\s?in|جست(?:جو|‌وجو)|search|بلیط\s*هواپیما|پرواز(?:\s*(?:داخلی|خارجی))?|تأیید کد|تایید کد|verify|captcha|کد امنیتی|otp|متوجه شدم|فهمیدم|باشه|dismiss|close)/i;

function hasHumanVerificationText(value) {
  return HUMAN_VERIFICATION.test(String(value || ''));
}

function isTransactionAction(value) {
  return TRANSACTION_ACTION.test(String(value || ''));
}

function isSafeClickLabel(value) {
  return SAFE_CLICK_ACTION.test(String(value || ''));
}

async function closeSession(session) {
  if (session.closePromise) return session.closePromise;
  if (session.expiryTimer) clearTimeout(session.expiryTimer);
  session.cancelRequested = true;
  session.state = 'stopping';
  session.message = 'در حال بستن نشست مرورگر…';
  session.closePromise = (async () => {
    if (session.context) await session.context.close().catch(() => {});
    if (session.browser) await session.browser.close().catch(() => {});
    const stillConnected = typeof session.browser?.isConnected === 'function' && session.browser.isConnected();
    if (stillConnected) {
      session.state = 'needs_attention';
      session.message = 'بستن Chromium کامل نشد؛ دوباره تلاش کنید.';
      session.closePromise = null;
      return false;
    }
    if (sessions.get(session.id) === session) sessions.delete(session.id);
    session.state = 'stopped';
    session.message = 'نشست مرورگر بسته شد.';
    return true;
  })();
  return session.closePromise;
}

async function pruneSessions() {
  const now = Date.now();
  for (const session of [...sessions.values()]) {
    const disconnected = typeof session.browser?.isConnected === 'function' && !session.browser.isConnected();
    const closedPage = typeof session.page?.isClosed === 'function' && session.page.isClosed();
    if (disconnected || closedPage) {
      await closeSession(session);
    }
  }
}

function expireSessionLater(session) {
  // Supplier sessions remain open until the supplier invalidates access,
  // the browser disconnects, the page closes, or the administrator stops it.
  // Process restarts still end in-memory browser sessions.
}

async function isHumanVerificationRequired(page) {
  const evidence = await page.evaluate(() => ({
    text: (document.body?.innerText || '').slice(0, 5000),
    frames: Array.from(document.querySelectorAll('iframe')).map(frame => frame.src || '').join(' '),
    fields: Array.from(document.querySelectorAll('input')).map(input => [input.name, input.id,
      input.getAttribute('placeholder'), input.getAttribute('aria-label')].filter(Boolean).join(' ')).join(' ')
  })).catch(() => ({ text: '', frames: '', fields: '' }));
  return hasHumanVerificationText(evidence.text + ' ' + evidence.frames + ' ' + evidence.fields);
}

async function refreshHumanVerification(session) {
  // Inspection must never acquire or release the login submission lock.
  if (session.loginPending) return;
  if (await isHumanVerificationRequired(session.page)) {
    session.state = 'needs_human';
    session.message = 'تأیید انسانی لازم است؛ CAPTCHA یا OTP را مدیر در همین صفحه تکمیل کند.';
    return;
  }
  if (session.state === 'needs_human') {
    const loginVisible = await session.page.locator('input[type="password"]').first().isVisible().catch(() => false);
    session.state = loginVisible ? 'awaiting_login' : 'running';
    session.message = loginVisible ? 'فرم ورود آماده است؛ اطلاعات را وارد کنید.' : 'صفحه پس از تأیید انسانی آماده بررسی است.';
  }
}

function assertSupplierOrigin(session) {
  const expectedHost = new URL(SUPPLIERS[session.supplier].loginUrl).hostname;
  const current = new URL(session.page.url());
  if (current.protocol !== 'https:' || current.hostname !== expectedHost) {
    throw new Error('صفحه از دامنه HTTPS مجاز همین تأمین‌کننده خارج شده است.');
  }
}

function safeStatus(session) {
  return {
    active: true,
    id: session.id,
    supplier: session.supplier,
    state: session.state,
    url: session.url ? (() => { try { const u = new URL(session.url); return u.origin + u.pathname; } catch { return null; } })() : null,
    title: session.title || null,
    message: session.message,
    startedAt: session.startedAt
  };
}

async function startSupplierSession({ supplier }, options = {}) {
  if (process.env.OPERATOR_BROWSER_ENABLED !== 'true') {
    throw new Error('اپراتور مرورگر هنوز روی سرور فعال نشده است.');
  }
  if (startInProgress) throw new Error('یک نشست مرورگر در حال راه‌اندازی است؛ کمی صبر کنید.');
  startInProgress = true;
  let browser;
  let context;
  let session;
  try {
    await pruneSessions();
    const config = SUPPLIERS[supplier];
    if (!config) throw new Error('تأمین‌کننده ناشناخته است.');

    // Reuse an existing live supplier session instead of opening a second
    // browser/context and losing the administrator's authenticated page.
    const existing = [...sessions.values()].find(item =>
      item.supplier === supplier && !item.cancelRequested &&
      item.state !== 'stopped' && item.state !== 'stopping' &&
      item.browser?.isConnected?.() && item.page && !item.page.isClosed()
    );
    if (existing) {
      return safeStatus(existing);
    }

    if (sessions.size >= MAX_SESSIONS) throw new Error('حداکثر ' + MAX_SESSIONS + ' نشست مرورگر هم‌زمان مجاز است.');

    const id = require('node:crypto').randomUUID();
    session = { id, supplier, browser: null, context: null, page: null, state: 'starting',
      cancelRequested: false, message: 'در حال باز کردن صفحه ورود تأمین‌کننده.',
      startedAt: new Date().toISOString(), startedAtMs: Date.now() };
    sessions.set(id, session);
    expireSessionLater(session);

    const chromium = options.chromium || getChromium();
    browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    session.browser = browser;
    if (session.cancelRequested) {
      await browser.close().catch(() => {});
      sessions.delete(id);
      session.state = 'stopped';
      return { active: false, state: 'stopped', message: 'نشست هنگام راه‌اندازی بسته شد.' };
    }

    context = await browser.newContext();
    session.context = context;
    if (session.cancelRequested) {
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
      sessions.delete(id);
      session.state = 'stopped';
      return { active: false, state: 'stopped', message: 'نشست هنگام راه‌اندازی بسته شد.' };
    }

    const page = await context.newPage();
    session.page = page;
    if (session.cancelRequested) {
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
      sessions.delete(id);
      session.state = 'stopped';
      return { active: false, state: 'stopped', message: 'نشست هنگام راه‌اندازی بسته شد.' };
    }

    await page.goto(config.loginUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    assertSupplierOrigin(session);
    session.url = new URL(page.url()).origin + new URL(page.url()).pathname;
    session.title = await page.title().catch(() => '');
    if (await isHumanVerificationRequired(page)) {
      session.state = 'needs_human';
      session.message = 'تأیید انسانی لازم است؛ CAPTCHA یا OTP را مدیر در همین صفحه تکمیل کند.';
    } else {
      session.state = 'awaiting_login';
      session.message = 'صفحه ورود تأمین‌کننده باز شد؛ برای ورود، اطلاعات را وارد و فرم را ارسال کنید.';
    }
    return safeStatus(session);
  } catch (error) {
    if (session?.cancelRequested) {
      if (context) await context.close().catch(() => {});
      if (browser) await browser.close().catch(() => {});
      if (sessions.get(session.id) === session) sessions.delete(session.id);
      session.state = 'stopped';
      return { active: false, state: 'stopped', message: 'نشست هنگام راه‌اندازی بسته شد.' };
    }
    if (!session) {
      if (browser) await browser.close().catch(() => {});
      throw new Error(error.message || 'مرورگر تأمین‌کننده اجرا نشد؛ تنظیمات سرور را بررسی کنید.');
    }
    session.state = 'needs_attention';
    session.url = session.page?.url?.() || null;
    session.title = await session.page?.title?.().catch(() => '') || '';
    session.message = 'ورود خودکار با ساختار فعلی صفحه کامل نشد؛ بررسی انسانی لازم است.';
    return safeStatus(session);
  } finally {
    startInProgress = false;
  }
}

// The authenticated administrator explicitly submits the supplier's normal login form.
// Credentials exist only for this request and are never included in status or logs.
async function submitSupplierLogin(id, credentials) {
  // Acquire synchronously before any await, including session pruning and page inspection.
  const session = sessions.get(id);
  if (!session || !session.page || session.cancelRequested) throw new Error('نشست فعال پیدا نشد.');
  if (session.loginPending) throw new Error('درخواست ورود دیگری در حال انجام است.');
  session.loginPending = true;
  let userField, passwordField;
  try {
    await pruneSessions();
    if (sessions.get(id) !== session || session.cancelRequested) throw new Error('نشست فعال پیدا نشد.');
    if (session.state !== 'awaiting_login') throw new Error('نشست برای ارسال فرم ورود آماده نیست.');
    if (!credentials || typeof credentials.username !== 'string' || !credentials.username.trim() ||
        credentials.username.length > 256 || typeof credentials.password !== 'string' ||
        !credentials.password || credentials.password.length > 500) throw new Error('اطلاعات ورود معتبر نیست.');
    assertSupplierOrigin(session);
    if (await isHumanVerificationRequired(session.page)) {
      session.state = 'needs_human';
      session.message = 'تأیید انسانی لازم است؛ CAPTCHA یا OTP را مدیر تکمیل کند.';
      return safeStatus(session);
    }
    const page = session.page;
    passwordField = page.locator('input[type="password"]').first();
    await passwordField.waitFor({ state: 'visible', timeout: 12000 });
    userField = page.locator('input:not([type="password"]):not([type="hidden"]):not([type="submit"]):not([type="button"])')
      .filter({ visible: true }).first();
    const submit = page.locator('button[type="submit"], input[type="submit"], button:has-text("ورود"), button:has-text("Login")').first();
    if (!await submit.count()) throw new Error('فرم ورود پیدا نشد.');
    const label = await submit.evaluate(el => [el.innerText, el.value, el.getAttribute('aria-label'), el.getAttribute('title')].filter(Boolean).join(' '));
    if (!/(?:ورود|log\s?in|sign\s?in)/i.test(label) || isTransactionAction(label))
      throw new Error('دکمه ورود قابل تأیید نیست.');
    assertSupplierOrigin(session);
    await userField.fill(credentials.username, { timeout: 5000 });
    await passwordField.fill(credentials.password, { timeout: 5000 });
    assertSupplierOrigin(session);
    await submit.click({ timeout: 8000 });
    await page.waitForTimeout(1500);
    assertSupplierOrigin(session);
    if (await isHumanVerificationRequired(page)) {
      session.state = 'needs_human';
      session.message = 'تأیید انسانی لازم است؛ CAPTCHA یا OTP را مدیر تکمیل کند.';
    } else if (await passwordField.isVisible()) {
      session.state = 'awaiting_login';
      session.message = 'فرم ورود همچنان نمایش داده می‌شود؛ پیام سایت و اطلاعات ورود را بررسی کنید.';
    } else {
      session.state = 'running';
      session.message = 'فرم ورود ارسال شد؛ تصویر صفحه را برای بررسی نتیجه تازه‌سازی کنید.';
    }
    session.url = new URL(page.url()).origin + new URL(page.url()).pathname;
    session.title = await page.title().catch(() => '');
    return safeStatus(session);
  } catch (error) {
    if (!passwordField) throw error;
    session.state = 'awaiting_login';
    session.message = 'ارسال فرم ورود کامل نشد؛ تصویر صفحه را بررسی کنید.';
    throw new Error(session.message);
  } finally {
    if (passwordField) await passwordField.fill('', { timeout: 1000 }).catch(() => {});
    if (userField) await userField.fill('', { timeout: 1000 }).catch(() => {});
    if (credentials && typeof credentials === 'object') { credentials.username = ''; credentials.password = ''; }
    session.loginPending = false;
  }
}

async function getOperatorSession(id) {
  await pruneSessions();
  const session = sessions.get(id);
  if (!session) return null;
  if (session.state !== 'starting' && session.state !== 'stopping') {
    session.url = session.page.url();
    session.title = await session.page.title().catch(() => '');
  }
  return safeStatus(session);
}

async function getActiveOperatorSession() {
  await pruneSessions();
  const session = [...sessions.values()].at(-1);
  if (!session) return null;
  return getOperatorSession(session.id);
}

async function inspectActiveOperatorSession() {
  const session = await getActiveOperatorSession();
  if (!session) return null;
  if (session.state === 'starting' || session.state === 'stopping') {
    throw new Error('نشست هنوز آمادهٔ بررسی نیست؛ کمی صبر کنید.');
  }
  return inspectOperatorSession(session.id);
}

async function inspectOperatorSession(id) {
  await pruneSessions();
  const session = sessions.get(id);
  if (!session) return null;
  await refreshHumanVerification(session);
  assertSupplierOrigin(session);
  const details = await session.page.evaluate(() => ({
    title: document.title,
    text: (document.body?.innerText || '').slice(0, 12000),
    inputs: Array.from(document.querySelectorAll('input,select,textarea')).slice(0, 40).map((el, index) => ({
      index, tag: el.tagName.toLowerCase(), type: el.type || '',
      name: el.name || '', id: el.id || '', placeholder: el.getAttribute('placeholder') || '',
      label: el.labels?.[0]?.innerText || ''
    }))
  })).catch(() => ({ title: '', text: '', inputs: [] }));
  const screenshot = await session.page.screenshot({ type: 'jpeg', quality: 55, fullPage: false, mask: [session.page.locator('input,textarea')] }).catch(() => null);
  return { ...safeStatus(session), ...details, viewport: typeof session.page.viewportSize === 'function' ? session.page.viewportSize() : null, screenshot: screenshot ? screenshot.toString('base64') : null };
}

async function performOperatorAction(id, action) {
  await pruneSessions();
  const session = sessions.get(id);
  if (!session) throw new Error('نشست اپراتور پیدا نشد.');
  assertSupplierOrigin(session);
  const url = new URL(session.page.url());
  if (!action || typeof action !== 'object') throw new Error('نوع اقدام معتبر نیست.');
  if (action.type === 'clickAt') {
    const viewport = typeof session.page.viewportSize === 'function' ? session.page.viewportSize() : null;
    const x = Number(action.x);
    const y = Number(action.y);
    if (!viewport || !Number.isFinite(x) || !Number.isFinite(y) ||
        x < 0 || y < 0 || x >= viewport.width || y >= viewport.height) {
      throw new Error('مختصات کلیک خارج از محدوده تصویر است.');
    }
    // Alibaba can place its acknowledgement dialog inside a same-host iframe.
    // Inspect the clicked screenshot coordinate in the main page and permitted frames.
    let safety = null;
    const expectedHost = new URL(SUPPLIERS[session.supplier].loginUrl).hostname;
    for (const frame of session.page.frames()) {
      let localX = x, localY = y;
      if (frame !== session.page.mainFrame()) {
        let frameHost = '';
        try { frameHost = new URL(frame.url()).hostname; } catch {}
        if (frameHost !== expectedHost) continue;
        const frameElement = await frame.frameElement().catch(() => null);
        const frameBox = frameElement ? await frameElement.boundingBox().catch(() => null) : null;
        if (!frameBox || x < frameBox.x || y < frameBox.y ||
            x >= frameBox.x + frameBox.width || y >= frameBox.y + frameBox.height) continue;
        localX = x - frameBox.x;
        localY = y - frameBox.y;
      }
      const found = await frame.evaluate(({ x: pointX, y: pointY }) => {
        const hit = document.elementFromPoint(pointX, pointY);
        if (!hit) return null;
        const control = hit.closest('button,a,input[type="submit"],input[type="button"],[role="button"]') || hit;
        const label = [control.innerText, control.textContent, control.getAttribute('aria-label'),
          control.getAttribute('title'), control.value].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().slice(0, 500);
        const href = control.getAttribute('href') || '';
        const formAction = control.form?.getAttribute('action') || '';
        return { label, href, formAction, tag: control.tagName.toLowerCase(),
          role: control.getAttribute('role') || '', clickable: control.matches('button,a,input,[role="button"]') ||
            control.hasAttribute('onclick') || getComputedStyle(control).cursor === 'pointer' };
      }, { x: localX, y: localY }).catch(() => null);
      if (found?.clickable) { safety = { ...found, frameUrl: frame.url() }; break; }
    }
    if (!safety) throw new Error('در مختصات انتخاب‌شده دکمه قابل‌کلیک در صفحه یا قاب مجاز پیدا نشد.');
    if (isTransactionAction([safety.label, safety.href, safety.formAction].join(' ')))
      throw new Error('رزرو، خرید، پرداخت، صدور، استرداد و لغو از اپراتور مرورگر مجاز نیستند.');
    if (!isSafeClickLabel(safety.label))
      throw new Error('متن دکمه شناسایی شد اما برای کلیک مجاز نیست: «' + (safety.label || 'بدون عنوان') + '».');
    for (const destination of [safety.href, safety.formAction].filter(Boolean)) {
      const resolved = new URL(destination, safety.frameUrl || url.origin);
      if (resolved.protocol !== 'https:' || resolved.hostname !== expectedHost)
        throw new Error('ارسال فرم یا انتقال به دامنه دیگر مجاز نیست.');
    }
    await session.page.mouse.click(x, y);
  } else {
    if (typeof action.selector !== 'string' || !action.selector.trim() || action.selector.length > 300)
      throw new Error('انتخابگر صفحه معتبر نیست.');
    const target = session.page.locator(action.selector).first();
    if (action.type === 'click') {
      const safety = await target.evaluate(el => {
      const control = el.closest('button,a,input[type="submit"],[role="button"]') || el;
      const label = [control.innerText, control.getAttribute('aria-label'), control.getAttribute('title'), control.value]
        .filter(Boolean).join(' ').toLowerCase();
      const href = control.getAttribute('href') || '';
      const formAction = control.form?.getAttribute('action') || '';
      return { label, href, formAction, name: control.getAttribute('name') || '', id: control.id || '',
        type: (control.getAttribute('type') || '').toLowerCase() };
      }).catch(() => ({ label: '', href: '', formAction: '', name: '', id: '' }));
      if (isTransactionAction([safety.label, safety.href, safety.formAction, safety.name, safety.id].join(' ')))
      throw new Error('رزرو، خرید، پرداخت، صدور، استرداد و لغو از اپراتور مرورگر مجاز نیستند.');
    if (!isSafeClickLabel(safety.label))
      throw new Error('کلیک فقط برای ورود، جست‌وجو یا تکمیل تأیید انسانی مجاز است.');
    for (const destination of [safety.href, safety.formAction].filter(Boolean)) {
      const resolved = new URL(destination, url.origin);
      if (resolved.protocol !== 'https:' || resolved.hostname !== url.hostname)
        throw new Error('ارسال فرم یا انتقال به دامنه دیگر مجاز نیست.');
    }
    await target.click({ timeout: 8000 });
  } else if (action.type === 'fill') {
    if (typeof action.value !== 'string' || action.value.length > 500)
      throw new Error('مقدار ورودی نامعتبر است.');
    await target.fill(action.value, { timeout: 8000 });
  } else if (action.type === 'press') {
    if (!['Tab','Escape','ArrowDown','ArrowUp'].includes(action.value))
      throw new Error('کلید مجاز نیست.');
    await target.press(action.value, { timeout: 8000 });
    } else {
      throw new Error('نوع عملیات پشتیبانی نمی‌شود.');
    }
  }
  await session.page.waitForTimeout(700);
  await refreshHumanVerification(session);
  session.url = session.page.url();
  session.title = await session.page.title().catch(() => '');
  assertSupplierOrigin(session);
  return safeStatus(session);
}

async function stopOperatorSession(id) {
  await pruneSessions();
  const session = sessions.get(id);
  if (!session) return false;
  return closeSession(session);
}

async function stopActiveOperatorSession() {
  await pruneSessions();
  const active = [...sessions.values()];
  if (!active.length) return false;
  let stopped = true;
  for (const session of active) stopped = await closeSession(session) && stopped;
  return stopped;
}


async function searchAlibabaFlights(query) {
  await pruneSessions();
  const session = [...sessions.values()].find(item => item.supplier === 'alibaba' && item.state === 'running');
  if (!session || !session.page || session.cancelRequested) throw new Error('نشست فعال علی‌بابا پیدا نشد؛ ابتدا اتصال علی‌بابا را برقرار کنید.');
  assertSupplierOrigin(session);
  if (await isHumanVerificationRequired(session.page)) {
    session.state = 'needs_human';
    session.message = 'تأیید انسانی لازم است؛ مدیر باید CAPTCHA یا OTP را در همان صفحه تکمیل کند.';
    throw new Error(session.message);
  }

  const page = session.page;
  const routeType = String(query?.routeType || '').trim().toLowerCase();
  if (!['domestic', 'international'].includes(routeType)) {
    throw new Error('نوع پرواز در درخواست مشخص یا معتبر نیست؛ جست‌وجو برای جلوگیری از انتخاب بخش اشتباه متوقف شد.');
  }
  // Keep each input's own label/container text separate. A whole-form parent
  // used to make both origin and destination match the same input.
  let supplierFrame = page.mainFrame();
  const readFields = () => supplierFrame.evaluate(() => Array.from(document.querySelectorAll('input,select,textarea'))
    .map((el, domIndex) => {
      const labels = el.labels ? Array.from(el.labels).map(x => x.innerText).join(' ') : '';
      const labelledBy = (el.getAttribute('aria-labelledby') || '').split(/\s+/)
        .map(id => document.getElementById(id)?.innerText || '').join(' ');
      // Alibaba labels its route wrappers with data-test=origin/destination;
      // the actual inputs have generated IDs and no placeholder/ARIA label.
      // Capture that stable supplier-owned identity before any index fallback.
      const supplierField = el.closest('[data-test="origin"],[data-test="destination"]');
      const supplierRole = supplierField?.getAttribute('data-test') || '';
      const supplierText = supplierField && supplierField.querySelectorAll('input,select,textarea').length === 1
        ? (supplierField.innerText || '') : '';
      const root = el.closest('label,.ant-form-item,.el-form-item,.form-group,.form-field,[class*="field"],[class*="Field"]');
      const rootText = root && root.querySelectorAll('input,select,textarea').length === 1 ? root.innerText : '';
      const parentText = el.parentElement?.querySelectorAll('input,select,textarea').length === 1
        ? (el.parentElement?.innerText || '') : '';
      const primary = [el.name, el.id, el.placeholder, el.getAttribute('aria-label'), labels, labelledBy]
        .filter(Boolean).join(' ');
      const idCount = el.id ? document.querySelectorAll('input[id="' + CSS.escape(el.id) + '"],select[id="' + CSS.escape(el.id) + '"],textarea[id="' + CSS.escape(el.id) + '"]').length : 0;
      const nameCount = el.name ? document.querySelectorAll('input[name="' + CSS.escape(el.name) + '"],select[name="' + CSS.escape(el.name) + '"],textarea[name="' + CSS.escape(el.name) + '"]').length : 0;
      return { domIndex, tag: el.tagName.toLowerCase(), type: el.type || '', value: el.value || '',
        name: el.name || '', id: el.id || '', idCount, nameCount, placeholder: el.getAttribute('placeholder') || '',
        ariaLabel: el.getAttribute('aria-label') || '', autocomplete: el.getAttribute('autocomplete') || '',
        supplierRole, label: [labels, labelledBy].filter(Boolean).join(' '),
        visible: Boolean(el.getClientRects().length), disabled: el.disabled, readonly: Boolean(el.readOnly || el.hasAttribute('readonly')),
        text: [primary, supplierRole, supplierText, rootText, rootText ? '' : parentText].filter(Boolean).join(' ').toLowerCase() };
    }));
  const getRouteFields = fields => detectRouteFields(fields);

  let fields = await readFields();
  let routeFields = getRouteFields(fields);

  // Select the requested flight tab using the visible tab label, then
  // positively verify its active state before touching route fields.
  // Never infer that a click succeeded merely because inputs still exist.
  const tabSelection = await (async () => {
    const wanted = routeType;
    const phrases = wanted === 'international'
      ? [/^پرواز\s*خارجی$/, /^پروازهای\s*خارجی$/, /^international\s*flight$/i, /^international$/i, /^خارجی$/]
      : [/^پرواز\s*داخلی$/, /^پروازهای\s*داخلی$/, /^domestic\s*flight$/i, /^domestic$/i, /^داخلی$/];
    const inspectTab = frame => frame.evaluate(({ phrasesSource }) => {
      const visible = el => {
        const r = el.getBoundingClientRect(), s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
      };
      const norm = v => String(v || '').replace(/[\s\u00a0]+/g, ' ').trim().toLowerCase();
      const phraseList = phrasesSource.map(source => new RegExp(source.source, source.flags));
      const selector = 'a,button,[role="tab"],[role="button"],[aria-controls],[data-tab],[data-testid],[onclick],li,div,span';
      const visibleNodes = Array.from(document.querySelectorAll(selector)).filter(visible);
      const candidates = [];
      for (const el of visibleNodes) {
        const label = norm(el.innerText || el.textContent);
        if (!label || label.length > 50 || !phraseList.some(rx => rx.test(label))) continue;
        let control = el;
        for (let depth = 0; depth < 6 && control; depth++, control = control.parentElement) {
          const cls = typeof control.className === 'string' ? control.className : '';
          if (control.matches('a,button,[role="tab"],[role="button"],[onclick]') ||
              control.hasAttribute('aria-controls') || control.hasAttribute('data-tab') ||
              /tab|nav-item|menu-item/i.test(cls) || getComputedStyle(control).cursor === 'pointer') break;
        }
        if (!control || !visible(control)) continue;
        const chain = [];
        for (let node = control, depth = 0; node && depth < 4; node = node.parentElement, depth++) {
          const cls = typeof node.className === 'string' ? node.className : '';
          const state = [node.getAttribute('aria-selected'), node.getAttribute('aria-pressed'),
            node.getAttribute('data-state'), node.getAttribute('aria-current')].filter(Boolean).join(' ');
          const style = getComputedStyle(node);
          const border = style.borderBottomColor;
          const active = /active|selected|current|is-active/i.test(cls) ||
            /^(true|active|page)$/i.test(state) ||
            (style.borderBottomStyle !== 'none' && parseFloat(style.borderBottomWidth) >= 2 &&
             border && !/rgba?\(0,\s*0,\s*0,\s*0\)/.test(border));
          chain.push({ tag: node.tagName.toLowerCase(), cls: cls.slice(0,100), state, active });
        }
        const attrs = [control.getAttribute('aria-label'), control.getAttribute('title'),
          control.getAttribute('data-tab'), control.getAttribute('data-testid')].filter(Boolean).join(' ');
        candidates.push({ control, label, active: chain.some(x => x.active), chain,
          tag: control.tagName.toLowerCase(), attrs });
      }
      const unique = [];
      for (const item of candidates) {
        if (!unique.some(x => x.control === item.control)) unique.push(item);
      }
      unique.sort((a,b) => Number(b.active)-Number(a.active));
      const chosen = unique[0];
      if (!chosen) return { found:false, visibleLabels:visibleNodes
        .map(el => norm(el.innerText || el.textContent)).filter(x => x && x.length <= 45).slice(0,35) };
      return { found:true, label:chosen.label, active:chosen.active, tag:chosen.tag,
        attrs:chosen.attrs, chain:chosen.chain, element:chosen.control };
    }, { phrasesSource: phrases.map(rx => ({ source:rx.source, flags:rx.flags })) }).catch(error =>
      ({ found:false, error:String(error).slice(0,250) }));
    let selectedFrame = null;
    let selected = null;
    const diagnostics = [];
    for (const frame of page.frames()) {
      const result = await inspectTab(frame);
      if (result.found) {
        selectedFrame = frame;
        selected = result;
        break;
      }
      if (diagnostics.length < 5) diagnostics.push({ frameUrl:frame.url(), ...result });
    }
    if (!selected || !selectedFrame) return { found:false, diagnostics };
    if (!selected.active) {
      await selectedFrame.evaluate(({ label, wanted }) => {
        const norm = v => String(v || '').replace(/[\s\u00a0]+/g, ' ').trim().toLowerCase();
        const visible = el => { const r=el.getBoundingClientRect(),s=getComputedStyle(el);
          return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'; };
        const candidates = Array.from(document.querySelectorAll('a,button,[role="tab"],[role="button"],[aria-controls],[data-tab],[data-testid],[onclick],li,div,span'))
          .filter(visible).filter(el => norm(el.innerText || el.textContent) === label);
        const targets = candidates.map(el => {
          let node=el;
          for(let depth=0;depth<6&&node;depth++,node=node.parentElement) {
            const cls=typeof node.className==='string'?node.className:'';
            if(node.matches('a,button,[role="tab"],[role="button"],[onclick]') ||
              node.hasAttribute('aria-controls') || node.hasAttribute('data-tab') ||
              /tab|nav-item|menu-item/i.test(cls) || getComputedStyle(node).cursor==='pointer') return node;
          }
          return null;
        }).filter(Boolean);
        const unique = [...new Set(targets)];
        // Prefer the smallest clearly interactive tab control when nested
        // text wrappers resolve to more than one ancestor. If two controls
        // are equally plausible (for example duplicated responsive tabs),
        // fail closed rather than clicking an arbitrary one.
        const semantic = unique.filter(node =>
          node.matches('a,button,[role="tab"],[role="button"],[onclick]') ||
          node.hasAttribute('aria-controls') || node.hasAttribute('data-tab') ||
          /tab|nav-item|menu-item/i.test(typeof node.className === 'string' ? node.className : '')
        );
        // Alibaba renders the visible international tab as an anchor nested
        // inside li[role=tab]. Both share one rectangle, so area ranking
        // incorrectly reports two equal controls. Prefer only the exact
        // observed supplier link; do not guess among duplicate links.
        const routeSpecific = wanted === 'international'
          ? unique.filter(node => node.matches('a[href="/iranout"]'))
          : [];
        if (routeSpecific.length > 1) throw new Error('پیوند دقیق تب خارجی تکراری است؛ کلیک انجام نشد.');
        const pool = routeSpecific.length === 1 ? routeSpecific : (semantic.length ? semantic : unique);
        const ranked = pool.map(node => {
          const r = node.getBoundingClientRect();
          return { node, area: r.width * r.height };
        }).sort((a,b) => a.area - b.area);
        if (!ranked.length) throw new Error('کنترل قابل کلیک تب پیدا نشد');
        if (ranked.length > 1 && ranked[0].area >= ranked[1].area * 0.8) {
          const candidates = ranked.slice(0, 8).map(({node, area}) => {
            const rect = node.getBoundingClientRect();
            return {
              tag: node.tagName.toLowerCase(),
              role: node.getAttribute('role') || '',
              label: String(node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 100),
              className: typeof node.className === 'string' ? node.className.slice(0, 140) : '',
              id: node.id || '',
              ariaControls: node.getAttribute('aria-controls') || '',
              dataTab: node.getAttribute('data-tab') || '',
              area: Math.round(area),
              rect: {x:Math.round(rect.x), y:Math.round(rect.y), width:Math.round(rect.width), height:Math.round(rect.height)},
              html: node.outerHTML.slice(0, 500)
            };
          });
          throw new Error('چند کنترل هم‌ارز برای تب پیدا شد؛ برای جلوگیری از کلیک اشتباه متوقف شد. تشخیص: ' +
            JSON.stringify({label, candidates}).slice(0, 3500));
        }
        ranked[0].node.scrollIntoView({block:'center',inline:'nearest'});
        ranked[0].node.click();
      }, { label:selected.label, wanted:routeType });
      await page.waitForTimeout(900);
      const verified = await inspectTab(selectedFrame);
      if (!verified.found || !verified.active) {
        return { found:true, clicked:true, active:false, label:selected.label,
          frameUrl:selectedFrame.url(), verification:verified };
      }
      selected = verified;
    }
    return { found:true, clicked:!selected.active, active:selected.active,
      label:selected.label, frameUrl:selectedFrame.url(), chain:selected.chain };
  })();

  if (!tabSelection.found || !tabSelection.active) {
    throw new Error('تب ' + (routeType === 'international' ? 'پرواز خارجی' : 'پرواز داخلی') +
      ' انتخاب یا فعال‌شدنش در علی‌بابا تأیید نشد؛ جست‌وجو اجرا نشد. جزئیات: ' +
      JSON.stringify(tabSelection).slice(0, 3500));
  }
  supplierFrame = page.frames().find(frame => frame.url() === tabSelection.frameUrl) || page.mainFrame();
  assertSupplierOrigin(session);
  fields = await readFields();
  routeFields = getRouteFields(fields);
  if (!routeFields.origin || !routeFields.destination) {
    throw new Error('تب پرواز انتخاب شد، اما دو فیلد مستقل مبدأ و مقصد شناسایی نشدند؛ جست‌وجو اجرا نشد.');
  }

  // Prefer a stable supplier DOM identity over a positional index. Alibaba
  // replaces/reorders autocomplete inputs after committing a city; an old
  // nth() locator can silently point at the other route field (e.g. origin
  // airport becomes the destination). Fall back to the live index only when
  // the field has no stable id/name, and require uniqueness for stable keys.
  const locatorFor = async field => {
    // IDs and names are not reliable identities on supplier pages: responsive
    // tabs sometimes duplicate them. Use a semantic selector only when the
    // live DOM snapshot proved it unique; otherwise use the freshly detected
    // position in the combined control list.
    const tag = ['input','select','textarea'].includes(field?.tag) ? field.tag : 'input';
    if (['origin','destination'].includes(field?.supplierRole)) {
      const scoped = supplierFrame.locator(`[data-test="${field.supplierRole}"] ${tag}`);
      if (await scoped.count().catch(() => 0) === 1) return scoped;
    }
    if (field?.id && field.idCount === 1) {
      return supplierFrame.locator(`${tag}[id=${JSON.stringify(String(field.id))}]`);
    }
    if (field?.name && field.nameCount === 1) {
      return supplierFrame.locator(`${tag}[name=${JSON.stringify(String(field.name))}]`);
    }
    return supplierFrame.locator('input,select,textarea').nth(field.domIndex);
  };
  const findField = (fieldsNow, pattern, excludedIndex) =>
    fieldsNow.find(f => f.visible && !f.disabled && f.domIndex !== excludedIndex && pattern.test(f.text));
  const fillCity = async (field, city, role) => {
    let lastDiagnostics = {};
    for (let attempt = 0; attempt < 3; attempt++) {
      // Always re-detect the input immediately before typing. Alibaba replaces
      // autocomplete inputs during tab changes and after committing a city.
      const freshFields = await readFields();
      const detected = getRouteFields(freshFields);
      const currentField = detected[role] ||
        freshFields.find(x => x.domIndex === field.domIndex);
      if (!currentField || !currentField.visible || currentField.disabled || currentField.readonly) {
        throw new Error('فیلد ' + role + ' در فرم زنده قابل استفاده نیست؛ جست‌وجو متوقف شد.');
      }
      const input = await locatorFor(currentField);
      await input.waitFor({ state: 'visible', timeout: 5000 });
      await input.fill(city, { timeout: 8000 });

      // Prefer the listbox explicitly connected to this input. A page-wide
      // autocomplete search can accidentally select a stale/hidden option
      // belonging to another field.
      // Alibaba reuses one dropdown id for both route fields. Keep the
      // exact route input focused and commit only the suggestion made active
      // by that input; never click a page-wide or stale suggestion locator.
      await input.click({ timeout: 4000 });
      const focusState = await input.evaluate(el => ({
        focused: document.activeElement === el,
        field: el.closest('[data-test="origin"],[data-test="destination"]')?.getAttribute('data-test') || '',
        dropdownId: el.getAttribute('data-dropdown-id') || '',
        value: el.value || ''
      })).catch(() => ({ focused:false, field:'', dropdownId:'', value:'' }));
      if (!focusState.focused || focusState.field !== role ||
          normalizeSupplierText(focusState.value) !== normalizeSupplierText(city)) {
        throw new Error('فوکوس یا هویت فیلد ' + role + ' پس از ورود شهر تأیید نشد؛ جست‌وجو متوقف شد. ' +
          JSON.stringify({ role, focusState }));
      }
      const scope = 'focused-input-keyboard';
      const linkage = focusState;
      let clickedLabel = '';
      const dropdown = focusState.dropdownId
        ? supplierFrame.locator('[id=' + JSON.stringify(focusState.dropdownId) + ']')
        : null;
      let optionCount = 0;
      if (dropdown) {
        for (let wait = 0; wait < 20; wait++) {
          optionCount = await dropdown.locator('[role="option"],li,[data-value],.a-dropdown__item,.a-select-option').count().catch(() => 0);
          if (optionCount) break;
          await page.waitForTimeout(250);
        }
      }
      const optionDiagnostics = [];
      let committed = false;
      // First inspect only visible options inside the popup linked to the
      // currently focused route input. Alibaba's popup can render clickable
      // rows without aria-selected/active classes, so keyboard active-state
      // inspection alone can miss valid suggestions and leave the input text
      // uncommitted. A DOM click is allowed only for one unique best city
      // match inside this exact linked popup, while the same route input is
      // still focused; the selected input value is verified afterwards.
      if (dropdown && optionCount) {
        const optionSelector = '[role="option"],li,[data-value],.a-dropdown__item,.a-select-option';
        const popupOptions = await dropdown.locator(optionSelector).evaluateAll(nodes =>
          nodes.map((node, index) => {
            const rect = node.getBoundingClientRect();
            const style = getComputedStyle(node);
            const text = String(node.innerText || node.textContent || '').replace(/\\s+/g, ' ').trim();
            const hasCandidateChild = Array.from(node.querySelectorAll(optionSelector)).some(child =>
              String(child.innerText || child.textContent || '').replace(/\\s+/g, ' ').trim() === text);
            return { index, text, visible: rect.width > 0 && rect.height > 0 &&
              style.display !== 'none' && style.visibility !== 'hidden', hasCandidateChild,
              tag: node.tagName.toLowerCase(), className: typeof node.className === 'string' ? node.className.slice(0,100) : '' };
          })
        ).catch(() => []);
        const candidates = popupOptions.filter(item => item.visible && item.text && !item.hasCandidateChild)
          .map(item => ({ ...item, score: cityMatchScore(item.text, city) }))
          .filter(item => item.score >= 90);
        const bestScore = candidates.length ? Math.max(...candidates.map(item => item.score)) : -1;
        const best = candidates.filter(item => item.score === bestScore);
        if (best.length === 1) {
          const stillFocused = await input.evaluate((el, expectedRole) =>
            document.activeElement === el &&
            el.closest('[data-test="origin"],[data-test="destination"]')?.getAttribute('data-test') === expectedRole
          , role).catch(() => false);
          if (stillFocused) {
            const option = dropdown.locator(optionSelector).nth(best[0].index);
            await option.click({ timeout: 3000 }).catch(() => {});
            await page.waitForTimeout(500);
            const committedFields = await readFields();
            const committedField = getRouteFields(committedFields)[role];
            const committedValue = normalizeSupplierText(committedField
              ? await (await locatorFor(committedField)).inputValue().catch(() => '') : '');
            if (committedField?.supplierRole === role &&
                cityMatchScore(committedValue, city) >= 90) {
              committed = true;
              clickedLabel = normalizeSupplierText(best[0].text);
            }
          }
        }
        if (!committed) {
          optionDiagnostics.push(...popupOptions.filter(item => item.visible).slice(0,12)
            .map(item => item.text + (item.className ? ' [' + item.className + ']' : '')));
        }
      }
      // Keyboard fallback still operates only through the focused route input.
      // It is used when the linked popup did not expose one unique exact match.
      for (let step = 0; !committed && step < Math.min(Math.max(optionCount, 1), 20); step++) {
        const stillFocused = await input.evaluate((el, expectedRole) =>
          document.activeElement === el &&
          el.closest('[data-test="origin"],[data-test="destination"]')?.getAttribute('data-test') === expectedRole
        , role).catch(() => false);
        if (!stillFocused) break;
        await input.press('ArrowDown', { timeout: 2000 }).catch(() => {});
        const activeText = await input.evaluate(el => {
          const clean = node => String(node?.innerText || node?.textContent || '')
            .replace(/\s+/g, ' ').trim();
          const popupId = el.getAttribute('data-dropdown-id') || '';
          const activeId = el.getAttribute('aria-activedescendant') || '';
          const byId = activeId ? el.ownerDocument.getElementById(activeId) : null;
          const popup = popupId ? el.ownerDocument.getElementById(popupId) : null;
          const active = popup?.querySelector(
            '[aria-selected="true"],[aria-current="true"],[data-active="true"],.is-active,.active'
          );
          return clean(byId || active);
        }).catch(() => '');
        if (activeText) optionDiagnostics.push(activeText.slice(0,120));
        if (activeText && cityMatchScore(activeText, city) >= 90) {
          await input.press('Enter', { timeout: 2500 });
          await page.waitForTimeout(500);
          const committedFields = await readFields();
          const committedField = getRouteFields(committedFields)[role];
          const committedValue = normalizeSupplierText(committedField
            ? await (await locatorFor(committedField)).inputValue().catch(() => '') : '');
          const committedRole = committedField?.supplierRole || '';
          if (committedValue === normalizeSupplierText(city) && committedRole === role) {
            committed = true;
            clickedLabel = normalizeSupplierText(activeText);
            break;
          }
        }
      }
      if (!committed) {
        lastDiagnostics = { requested:city, role, focusState, optionCount,
          activeOptions:optionDiagnostics.slice(0,12) };
      }
      // The DOM node may have been replaced by the autocomplete commit.
      // Re-detect by semantic role, never trust the pre-click index.
      const afterFields = await readFields();
      const afterField = getRouteFields(afterFields)[role];
      const selectedValue = normalizeSupplierText(afterField
        ? await (await locatorFor(afterField)).inputValue().catch(() => '') : '');
      lastDiagnostics = {
        requested: city, role, attempt: attempt + 1, scope, linkage,
        clickedSuggestion: clickedLabel, selected: selectedValue,
        options: optionDiagnostics.slice(0, 12),
        currentField: afterField ? { index: afterField.domIndex, id: afterField.id,
          name: afterField.name, label: afterField.text } : null
      };
      if (afterField && cityMatchScore(selectedValue, city) >= 90) return;
      if (afterField) await (await locatorFor(afterField)).fill('', { timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(300);
    }
    throw new Error('انتخاب واقعی شهر در فهرست متصل به فیلد تأیید نشد؛ جست‌وجو متوقف شد. ' +
      JSON.stringify(lastDiagnostics).slice(0, 2600));
  };

  const routeAttemptDiagnostics = [];
  const inspectRouteDom = async () => supplierFrame.evaluate(() => {
    const visible = el => { const r=el.getBoundingClientRect(),s=getComputedStyle(el);
      return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'; };
    return Array.from(document.querySelectorAll('input,select,textarea'))
      .filter(el => visible(el) && /(مبدا|مبدأ|مقصد|origin|destination)/i.test([
        el.name,el.id,el.placeholder,el.getAttribute('aria-label'),
        el.labels ? Array.from(el.labels).map(x=>x.innerText).join(' ') : ''
      ].join(' '))).slice(0,8).map((el,index) => {
        let root=el;
        for(let depth=0;depth<5&&root.parentElement;depth++) {
          const parent=root.parentElement;
          if(parent.querySelectorAll('input,select,textarea').length>1) break;
          root=parent;
        }
        const attrs={};
        for(const name of ['aria-controls','aria-owns','aria-activedescendant','aria-expanded','role','data-value'])
          attrs[name]=el.getAttribute(name)||'';
        return {index,id:el.id||'',name:el.name||'',placeholder:el.getAttribute('placeholder')||'',
          value:el.value||'',attrs,rootTag:root.tagName.toLowerCase(),
          rootClass:typeof root.className==='string'?root.className.slice(0,160):'',
          rootText:String(root.innerText||root.textContent||'').replace(/\s+/g,' ').trim().slice(0,350),
          rootHtml:String(root.outerHTML||'').slice(0,900),
          locatorIdCount:el.id?document.querySelectorAll('input[id="'+CSS.escape(el.id)+'"]').length:null,
          locatorNameCount:el.name?document.querySelectorAll('input[name="'+CSS.escape(el.name)+'"]').length:null};
      });
  }).catch(error => ({inspectionError:String(error).slice(0,250)}));
  // Alibaba exposes the same data-dropdown-id on both city inputs.
  // Commit destination first and origin last, then verify both values.
  await fillCity(routeFields.destination, query.destination, 'destination');
  routeAttemptDiagnostics.push({step:'destination-initial',fields:await inspectRouteDom()});
  fields = await readFields();
  routeFields = getRouteFields(fields);
  if (!routeFields.origin || !routeFields.destination ||
      routeFields.origin.domIndex === routeFields.destination.domIndex) {
    throw new Error('پس از انتخاب مقصد، دو فیلد مستقل مسیر در فرم تأمین‌کننده پیدا نشد؛ جست‌وجو اجرا نشد.');
  }
  await fillCity(routeFields.origin, query.origin, 'origin');
  routeAttemptDiagnostics.push({step:'origin-initial',fields:await inspectRouteDom()});

  fields = await readFields();
  const departure = findField(fields, /تاریخ.*رفت|رفت.*تاریخ|departure.?date|start.?date|تاریخ پرواز/, -1) ||
    fields.find(f => f.visible && !f.disabled && f.type === 'date');
  const returning = findField(fields, /تاریخ.*برگشت|برگشت.*تاریخ|return.?date/, departure?.domIndex);
  if (!departure) throw new Error('فیلد تاریخ رفت در فرم علی‌بابا شناسایی نشد؛ جست‌وجو اجرا نشد.');
  await setSupplierDate(page, departure, query.departureDate, readFields, locatorFor);
  if (query.tripType === 'round') {
    fields = await readFields();
    const refreshedDeparture = findField(fields, /تاریخ.*رفت|رفت.*تاریخ|departure.?date|start.?date|تاریخ پرواز/, -1) ||
      fields.find(f => f.visible && !f.disabled && f.type === 'date');
    const refreshedReturn = findField(fields, /تاریخ.*برگشت|برگشت.*تاریخ|return.?date/, refreshedDeparture?.domIndex);
    if (!query.returnDate || !refreshedReturn) throw new Error('فیلد تاریخ برگشت در فرم علی‌بابا پیدا نشد؛ جست‌وجوی رفت‌وبرگشت اجرا نشد.');
    await setSupplierDate(page, refreshedReturn, query.returnDate, readFields, locatorFor);
  }

  fields = await readFields();
  const passenger = fields.find(f => f.visible && !f.disabled && !f.readonly &&
    /مسافر|passenger|adult/.test(f.text));
  if (passenger && query.passengers) {
    const p = await locatorFor(passenger);
    // Re-check the live element immediately before interaction: Alibaba can
    // re-render controls and expose readonly display inputs for passenger count.
    const editable = await p.evaluate(el => !el.disabled && !el.readOnly &&
      !el.hasAttribute('readonly') && ['number','text'].includes(el.type) ||
      (!el.disabled && el.tagName === 'SELECT')).catch(() => false);
    if (editable) {
      if (passenger.tag === 'select') await p.selectOption(String(query.passengers), { timeout: 4000 });
      else await p.fill(String(query.passengers), { timeout: 4000 });
    }
  }

  // Re-verify both route fields after date/passenger widgets have finished
  // re-rendering. Some supplier autocomplete components clear the first city
  // when the second city is selected. Repair the destination first and the
  // origin last, then read both live values again before submitting.
  const routeValue = async field => normalizeSupplierText(await (await locatorFor(field)).inputValue().catch(() => ''));
  const cityMatches = (actual, requested) => cityMatchScore(actual, requested) >= 90;

  let originValue = '';
  let destinationValue = '';
  let originMatches = false;
  let destinationMatches = false;
  let formRouteVerified = false;

  for (let repairAttempt = 0; repairAttempt < 3; repairAttempt++) {
    fields = await readFields();
    routeFields = getRouteFields(fields);
    if (!routeFields.origin || !routeFields.destination ||
        routeFields.origin.domIndex === routeFields.destination.domIndex) {
      throw new Error('پیش از جست‌وجو، فیلدهای مستقل مبدأ و مقصد قابل تأیید نیستند؛ جست‌وجو اجرا نشد.');
    }

    originValue = await routeValue(routeFields.origin);
    destinationValue = await routeValue(routeFields.destination);
    originMatches = cityMatches(originValue, query.origin);
    destinationMatches = cityMatches(destinationValue, query.destination);
    if (originMatches && destinationMatches) {
      formRouteVerified = true;
      break;
    }

    // Repair only the field that is currently wrong when the other field
    // already matches. Alibaba's shared autocomplete can clear the first
    // selection when the second field is committed; re-selecting a correct
    // field last was causing a loop where Tehran survived and Istanbul became
    // blank on every attempt. Preserve the good value and repair the missing
    // one last. If both are wrong, use the conservative two-field sequence.
    const repairOrder = routeRepairOrder(originMatches, destinationMatches);
    for (const role of repairOrder) {
      fields = await readFields();
      routeFields = getRouteFields(fields);
      if (!routeFields.origin || !routeFields.destination ||
          routeFields.origin.domIndex === routeFields.destination.domIndex) {
        throw new Error('پیش از اصلاح مسیر، فیلدهای مستقل مبدأ و مقصد دوباره قابل شناسایی نبودند؛ جست‌وجو اجرا نشد.');
      }
      originValue = await routeValue(routeFields.origin);
      destinationValue = await routeValue(routeFields.destination);
      originMatches = cityMatches(originValue, query.origin);
      destinationMatches = cityMatches(destinationValue, query.destination);
      if (role === 'origin' && !originMatches) {
        await fillCity(routeFields.origin, query.origin, 'origin');
      } else if (role === 'destination' && !destinationMatches) {
        await fillCity(routeFields.destination, query.destination, 'destination');
      }
      routeAttemptDiagnostics.push({step:'after-'+role+'-repair',attempt:repairAttempt+1,
        repairOrder,fields:await inspectRouteDom()});
    }

    await page.waitForTimeout(500);
    fields = await readFields();
    routeFields = getRouteFields(fields);
    if (!routeFields.origin || !routeFields.destination ||
        routeFields.origin.domIndex === routeFields.destination.domIndex) {
      throw new Error('پس از انتخاب مبدأ، فیلدهای مستقل مسیر قابل تأیید نیستند؛ جست‌وجو اجرا نشد.');
    }

    originValue = await routeValue(routeFields.origin);
    destinationValue = await routeValue(routeFields.destination);
    originMatches = cityMatches(originValue, query.origin);
    destinationMatches = cityMatches(destinationValue, query.destination);
    formRouteVerified = originMatches && destinationMatches;
    if (formRouteVerified) break;
  }

  if (!formRouteVerified) {
    const routeDiagnostics = {
      requested: { origin: String(query.origin || ''), destination: String(query.destination || '') },
      selected: { origin: originValue, destination: destinationValue },
      matches: { origin: originMatches, destination: destinationMatches },
      repairAttempts: 3,
      liveDom: await inspectRouteDom(),
      sequence: routeAttemptDiagnostics.slice(-8),
      fields: {
        origin: { index: routeFields?.origin?.domIndex ?? null, label: routeFields?.origin?.text || '' },
        destination: { index: routeFields?.destination?.domIndex ?? null, label: routeFields?.destination?.text || '' }
      }
    };
    throw new Error('مبدأ یا مقصد انتخاب‌شده در فرم تأمین‌کننده با درخواست شما تطبیق ندارد؛ جست‌وجو اجرا نشد. جزئیات تشخیصی: ' + JSON.stringify(routeDiagnostics).slice(0, 1800));
  }

  // Find the smallest shared form container for the two verified route inputs.
  // Never fall back to a page-wide search button when the form is ambiguous.
  const submitDiagnostics = await supplierFrame.evaluate(({ originIndex, destinationIndex }) => {
    const visible = el => {
      const r = el.getBoundingClientRect(), s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
    };
    const inputs = Array.from(document.querySelectorAll('input,select,textarea'));
    const origin = inputs[originIndex], destination = inputs[destinationIndex];
    if (!origin || !destination || origin === destination || !visible(origin) || !visible(destination)) {
      return { clicked:false, reason:'verified-route-inputs-not-found', originIndex, destinationIndex };
    }
    const searchPattern = /(جست.?وجو|جستجو|search)/i;
    const transactionPattern = /(رزرو|خرید|پرداخت|صدور|کنسل|لغو|استرداد|book|reserve|purchase|pay|payment|checkout|issue|cancel|refund|ticket)/i;
    const matches = el => {
      const label = [el.innerText, el.textContent, el.value, el.getAttribute('aria-label'),
        el.getAttribute('title')].filter(Boolean).join(' ').replace(/\s+/g,' ').trim();
      return { label, safe:searchPattern.test(label) && !transactionPattern.test(label),
        tag:el.tagName.toLowerCase(), type:el.getAttribute('type') || '',
        id:el.id || '', name:el.getAttribute('name') || '' };
    };
    let container = origin.parentElement;
    let selected = null;
    let depth = 0;
    while (container && container !== document.body && container !== document.documentElement && depth < 12) {
      if (container.contains(destination)) {
        const controls = Array.from(container.querySelectorAll('button,input[type="submit"],[role="button"]'))
          .filter(visible).map(el => ({ el, ...matches(el) })).filter(item => item.safe);
        const textLength = String(container.innerText || '').length;
        if (controls.length === 1 && textLength <= 30000) {
          selected = { container, control:controls[0], textLength };
          break;
        }
      }
      container = container.parentElement;
      depth++;
    }
    if (!selected) {
      return { clicked:false, reason:'no-unique-search-control-in-smallest-shared-form-container',
        origin:{tag:origin.tagName.toLowerCase(),name:origin.name || '',id:origin.id || ''},
        destination:{tag:destination.tagName.toLowerCase(),name:destination.name || '',id:destination.id || ''},
        checkedAncestors:depth };
    }
    const form = selected.container.closest('form');
    const before = {
      containerTag:selected.container.tagName.toLowerCase(),
      containerId:selected.container.id || '',
      containerClass:typeof selected.container.className === 'string' ? selected.container.className.slice(0,160) : '',
      containerTextLength:selected.textLength,
      formPresent:Boolean(form),
      formAction:form ? (form.getAttribute('action') || '') : '',
      originName:origin.name || '', destinationName:destination.name || '',
      control:{label:selected.control.label,tag:selected.control.tag,type:selected.control.type,
        id:selected.control.id,name:selected.control.name}
    };
    selected.control.el.scrollIntoView({block:'center',inline:'nearest'});
    selected.control.el.click();
    return { clicked:true, before, url:location.href };
  }, { originIndex:routeFields.origin.domIndex, destinationIndex:routeFields.destination.domIndex })
    .catch(error => ({ clicked:false, reason:'form-submit-inspection-failed', error:String(error).slice(0,300) }));

  if (!submitDiagnostics.clicked) {
    throw new Error('دکمه جست‌وجو در فرم دقیقِ مبدأ و مقصد پیدا نشد یا مبهم بود؛ برای جلوگیری از کلیک اشتباه متوقف شد. جزئیات: ' +
      JSON.stringify(submitDiagnostics).slice(0,2200));
  }

  // Capture what the supplier did after the click: URL, visible page state,
  // and any validation/error text. This is diagnostic only; it is not proof
  // of flight availability and never fabricates a result.
  await page.waitForTimeout(1200);
  assertSupplierOrigin(session);
  const submittedFrameUrl = new URL(supplierFrame.url());
  const approvedHostForFrame = new URL(SUPPLIERS.alibaba.loginUrl).hostname;
  if (submittedFrameUrl.protocol !== 'https:' || submittedFrameUrl.hostname !== approvedHostForFrame) {
    throw new Error('قاب فرم پس از جست‌وجو به مبدأ تأییدنشده منتقل شد؛ بررسی متوقف شد.');
  }
  const postSubmitDiagnostics = await supplierFrame.evaluate(() => {
    const clean = value => String(value || '').replace(/\s+/g,' ').trim();
    const visible = el => {
      const r=el.getBoundingClientRect(), s=getComputedStyle(el);
      return r.width>0 && r.height>0 && s.display!=='none' && s.visibility!=='hidden';
    };
    const body = clean(document.body?.innerText).slice(0,5000);
    const buttons = Array.from(document.querySelectorAll('button,input[type="submit"],[role="button"]'))
      .filter(visible).map(el => clean([el.innerText,el.textContent,el.value,el.getAttribute('aria-label')].filter(Boolean).join(' ')))
      .filter(Boolean).slice(0,25);
    const alerts = Array.from(document.querySelectorAll('[role="alert"],[aria-live],.error,.el-form-item__error,.ant-form-item-explain-error'))
      .filter(visible).map(el => clean(el.innerText || el.textContent)).filter(Boolean).slice(0,15);
    return { url:location.href, title:document.title, body, buttons, alerts,
      visibleInputCount:Array.from(document.querySelectorAll('input,select,textarea')).filter(visible).length };
  }).catch(error => ({ error:String(error).slice(0,300) }));
  assertSupplierOrigin(session);
  const readVisibleResults = frame => frame.evaluate(() => {
    const clean = value => String(value || '').replace(/\s+/g, ' ').trim();
    const isVisible = el => {
      const r = el.getBoundingClientRect(), s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
    };
    const body = clean(document.body?.innerText).slice(0, 40000);
    // Route verification must come from visible result/page text, never from
    // input values: those only prove what was typed into the search form.
    // Remove form controls and form subtrees before collecting route evidence.
    const routeEvidenceRoot = document.body?.cloneNode(true);
    if (routeEvidenceRoot) {
      // Remove each individual field wrapper too, since some supplier forms
      // render the selected city as a sibling label rather than an input value.
      const controls = Array.from(routeEvidenceRoot.querySelectorAll('input,select,textarea'));
      for (const control of controls) {
        let fieldRoot = control;
        for (let depth = 0; depth < 6 && fieldRoot.parentElement &&
             fieldRoot.parentElement.querySelectorAll('input,select,textarea').length === 1; depth++) {
          fieldRoot = fieldRoot.parentElement;
        }
        fieldRoot.remove();
      }
      routeEvidenceRoot.querySelectorAll('form,button,[contenteditable="true"]')
        .forEach(el => el.remove());
    }
    const routeText = clean(routeEvidenceRoot?.innerText || routeEvidenceRoot?.textContent).slice(0, 40000);
    const candidates = Array.from(document.querySelectorAll('body *')).filter(isVisible)
      .map(el => clean(el.innerText || el.textContent))
      .filter(value => value.length > 25 && value.length < 1800);
    return { title: document.title, text: body, routeText, blocks: candidates, url: location.href };
  });

  // Results may render in the original tab, a sibling frame, or a popup.
  // Inspect only pages that remain on the exact approved HTTPS supplier host.
  // Never follow or inspect a popup on an unapproved host.
  let visible = null;
  let pricedFlightBlocks = [];
  let diagnostics = [];
  const approvedHost = new URL(SUPPLIERS.alibaba.loginUrl).hostname;
  for (let attempt = 0; attempt < 60; attempt++) {
    assertSupplierOrigin(session);
    if (await isHumanVerificationRequired(page)) {
      session.state = 'needs_human';
      session.message = 'علی‌بابا تأیید انسانی درخواست کرده است؛ جست‌وجو متوقف شد.';
      throw new Error(session.message);
    }
    diagnostics = [];
    const openPages = session.context ? session.context.pages() : [page];
    for (const candidatePage of openPages) {
      if (candidatePage.isClosed()) continue;
      let pageUrl;
      try { pageUrl = new URL(candidatePage.url()); } catch { continue; }
      if (pageUrl.protocol !== 'https:' || pageUrl.hostname !== approvedHost) {
        diagnostics.push({ url: pageUrl.origin, skipped: 'unapproved-origin' });
        continue;
      }
      for (const frame of candidatePage.frames()) {
        let frameUrl;
        try { frameUrl = new URL(frame.url()); } catch { continue; }
        if (frameUrl.protocol !== 'https:' || frameUrl.hostname !== approvedHost) {
          diagnostics.push({ url:frameUrl.origin, skipped:'unapproved-frame-origin' });
          continue;
        }
        const candidate = await readVisibleResults(frame).catch(() => null);
        if (!candidate) continue;
        const blocks = extractPricedFlightBlocks(candidate.blocks || []);
        // Only text outside the search form can verify the route. Input values
        // are deliberately not returned by readVisibleResults and are never
        // mixed into this evidence.
        const frameText = normalizeSupplierText(candidate.routeText || '');
        const routeEvidence = visibleResultsMatchRoute(frameText, query.origin, query.destination);
        const { originInResults, destinationInResults, hasRoute } = routeEvidence;
        diagnostics.push({ url: candidate.url, hasRoute, originInResults, destinationInResults,
          blockCount: blocks.length, text: candidate.text.slice(0, 500) });
        if (blocks.length && hasRoute) {
          visible = candidate;
          pricedFlightBlocks = blocks;
          break;
        }
      }
      if (visible) break;
    }
    if (visible) break;
    await page.waitForTimeout(1000);
  }

  if (!visible || pricedFlightBlocks.length === 0) {
    throw new Error('جست‌وجوی علی‌بابا ارسال شد، اما در هیچ قاب قابل مشاهده‌ای نتیجه‌ای شامل ساعت پرواز و مبلغ معتبر پیدا نشد؛ داشبورد یا اطلاعات ناقص نمایش داده نشد. جزئیات: ' +
      JSON.stringify({ routeVerifiedInForm: formRouteVerified, submit: submitDiagnostics,
        postSubmit: postSubmitDiagnostics, frames: diagnostics }).slice(0, 5500));
  }

  session.url = new URL(visible.url).origin + new URL(visible.url).pathname;
  session.title = visible.title;
  return { supplier: 'alibaba', live: true, searchedAt: new Date().toISOString(),
    resultText: visible.text, resultBlocks: pricedFlightBlocks,
    url: new URL(visible.url).origin + new URL(visible.url).pathname };
}

module.exports = { searchAlibabaFlights, SUPPLIERS, hasHumanVerificationText, isTransactionAction, isSafeClickLabel, normalizeSupplierText, extractPricedFlightBlocks, cityMatchScore, visibleResultsMatchRoute, detectRouteFields, scoreRouteField,
  startSupplierSession, submitSupplierLogin, getOperatorSession, getActiveOperatorSession, inspectOperatorSession,
  inspectActiveOperatorSession, performOperatorAction, stopOperatorSession, stopActiveOperatorSession };
