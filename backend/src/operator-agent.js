'use strict';

// Browser operator foundation. Credentials are used only in-memory and are
// never written to logs, files, browser storage, or a database.
function getChromium() { return require('playwright').chromium; }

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
          control.getAttribute('title'), control.value].filter(Boolean).join(' ').replace(/\\s+/g, ' ').trim().slice(0, 500);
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


function normalizeSupplierText(value) {
  return String(value || '').normalize('NFKC').replace(/[يى]/g, 'ی').replace(/ك/g, 'ک')
    .replace(/[\u064B-\u065F\u0670]/g, '').replace(/[\u200c\u200f\u202a-\u202e]/g, '')
    .replace(/\s+/g, ' ').trim().toLocaleLowerCase('fa');
}

const CITY_ALIASES = Object.freeze({
  'تهران': ['tehran'], 'استانبول': ['istanbul', 'constantinople'],
  'آنکارا': ['ankara'], 'ازمیر': ['izmir'], 'آنتالیا': ['antalya'],
  'دبی': ['dubai'], 'دوحه': ['doha'], 'مسقط': ['muscat'],
  'باکو': ['baku'], 'تفلیس': ['tbilisi'], 'ایروان': ['yerevan'],
  'پاریس': ['paris'], 'لندن': ['london'], 'فرانکفورت': ['frankfurt'],
  'مونیخ': ['munich'], 'رم': ['rome'], 'میلان': ['milan'],
  'بارسلون': ['barcelona'], 'مادرید': ['madrid'], 'آمستردام': ['amsterdam'],
  'نیویورک': ['new york'], 'تورنتو': ['toronto'], 'کوالالامپور': ['kuala lumpur']
});
const ORIGIN_CUES = /مبدأ|مبدا|از شهر|شهر حرکت|شهر مبدأ|شهر مبدا|origin|from|departure.?city|departing|source/i;
const DESTINATION_CUES = /مقصد|به شهر|شهر مقصد|شهر ورود|destination|to.?city|arrival.?city|going to/i;
const NON_CITY_CUES = /تاریخ|رفت|برگشت|مسافر|بزرگسال|کودک|نوزاد|تلفن|موبایل|ایمیل|نام|نام خانوادگی|کد ملی|date|return|passenger|adult|child|infant|phone|mobile|email|passenger.?name|first.?name|last.?name|passport/i;

function cityAliasValues(value) {
  const normalized = normalizeSupplierText(value);
  const aliases = CITY_ALIASES[normalized] || [];
  const reverse = Object.entries(CITY_ALIASES).find(([, values]) => values.some(alias =>
    normalizeSupplierText(alias) === normalized))?.[0];
  return [normalized, ...aliases.map(normalizeSupplierText), ...(reverse ? [reverse] : [])].filter(Boolean);
}

// The caller must pass text extracted outside the search form. Never pass input
// values here: they describe the request, not the supplier's visible results.
function visibleResultsMatchRoute(resultText, origin, destination) {
  const visibleText = normalizeSupplierText(resultText || '');
  const originInResults = cityAliasValues(origin).some(city => city && visibleText.includes(city));
  const destinationInResults = cityAliasValues(destination).some(city => city && visibleText.includes(city));
  return { originInResults, destinationInResults, hasRoute: originInResults && destinationInResults };
}

// Supplier suggestions often append a country or an airport code. Compare the
// city portion only, while explicitly refusing airport-only choices when the
// request is for a city.
function cityCandidateInfo(value) {
  const normalized = normalizeSupplierText(value)
    .replace(/\s*\((?:[a-z]{3}|[a-z0-9-]{4,})\)\s*$/i, '')
    .replace(/\s+\[[^\]]+\]\s*$/g, '')
    .trim();
  const airport = /\b(?:airport|international airport|airfield)\b|فرودگاه/i.test(normalized);
  const core = normalized
    .replace(/\s*\([^)]*\)\s*$/g, '')
    .replace(/\s+(?:airport|international airport|airfield)\b/gi, '')
    .replace(/\s*[-–—,،|]\s*[^,،|–—-]+$/u, '')
    .replace(/\s+/g, ' ').trim();
  return { normalized, core, airport };
}

function cityMatchScore(candidate, requested) {
  const wanted = normalizeSupplierText(requested);
  if (!wanted) return 0;
  const info = cityCandidateInfo(candidate);
  if (!info.core) return 0;
  const candidateForms = cityAliasValues(info.core);
  const requestedForms = cityAliasValues(wanted);
  const exact = candidateForms.some(a => requestedForms.some(b => a === b));
  if (exact) return info.airport ? 55 : 100;

  // Require a complete normalized city/airport alias. Substring token
  // matches can confuse distinct places (for example, York vs New York).
  return 0;
}
function scoreRouteField(field, role) {
  if (!field?.visible || field.disabled || !['input','select','textarea'].includes(field.tag)) return -Infinity;
  const text = normalizeSupplierText([field.text, field.name, field.id, field.placeholder, field.ariaLabel,
    field.label, field.autocomplete].filter(Boolean).join(' '));
  if (NON_CITY_CUES.test(text)) return -20;
  const positive = role === 'origin' ? ORIGIN_CUES : DESTINATION_CUES;
  const opposite = role === 'origin' ? DESTINATION_CUES : ORIGIN_CUES;
  let score = 0;
  if (positive.test(text)) score += 12;
  if (opposite.test(text)) score -= 15;
  if (/autocomplete|combobox|city|airport|location|شهر|فرودگاه/i.test(text)) score += 3;
  if (field.tag === 'select') score += 2;
  if (field.type === 'text' || field.type === 'search') score += 1;
  if (field.value && cityMatchScore(field.value, field.value) === 100) score += 0;
  return score;
}

function detectRouteFields(fields) {
  const usable = fields.filter(f => f.visible && !f.disabled);
  const origins = usable.map(field => ({ field, score: scoreRouteField(field, 'origin') }))
    .filter(x => x.score >= 10).sort((a,b) => b.score-a.score);
  const destinations = usable.map(field => ({ field, score: scoreRouteField(field, 'destination') }))
    .filter(x => x.score >= 10).sort((a,b) => b.score-a.score);
  const origin = origins[0]?.field;
  const destination = destinations.find(x => x.field.domIndex !== origin?.domIndex)?.field;
  if (origin && destination) return { origin, destination, method: 'semantic-labels' };

  // Adaptive fallback: use the pair of visible city-like controls only when
  // their labels do not indicate dates, passengers, or personal information.
  const candidates = usable.filter(field => {
    const text = normalizeSupplierText([field.text, field.name, field.id, field.placeholder,
      field.ariaLabel, field.autocomplete].filter(Boolean).join(' '));
    if (NON_CITY_CUES.test(text)) return false;
    const type = String(field.type || '').toLowerCase();
    return field.tag === 'select' || ['text','search',''].includes(type) ||
      /autocomplete|combobox|city|airport|location|شهر|فرودگاه/i.test(text);
  }).map(field => ({ field, generic: /autocomplete|combobox|city|airport|location|شهر|فرودگاه/i
    .test([field.text,field.name,field.id,field.placeholder,field.autocomplete].join(' ')) ? 2 : 0 }));
  if (candidates.length === 2) {
    const ordered = candidates.sort((a,b) => a.field.domIndex-b.field.domIndex);
    return { origin: origin || ordered[0].field,
      destination: destination || ordered.find(x => x.field.domIndex !== (origin || ordered[0].field).domIndex)?.field,
      method: 'two-control-layout-fallback' };
  }
  return { origin: null, destination: null, method: 'ambiguous', candidates: candidates.length };
}

function extractPricedFlightBlocks(blocks) {
  const timeMatches = value => value.match(/(?:^|\s)[0-9۰-۹٠-٩]{1,2}:[0-9۰-۹٠-٩]{2}(?=\s|$)/g) || [];
  const hasPrice = value => /[0-9۰-۹٠-٩,٬،]{5,}\s*(?:تومان|ریال|rial|irr)|(?:تومان|ریال|rial|irr)\s*[0-9۰-۹٠-٩,٬،]{5,}|(?:^|\s)[0-9۰-۹٠-٩][0-9۰-۹٠-٩,٬،]{5,}(?:\s|$)/i.test(value);
  const hasFlightClue = value => /پرواز|هواپیم|flight|airline|آسمان|ماهان|ایران\s*ایر|قشم\s*ایر|زاگرس|کاسپین|کیش\s*ایر|وارش|تابان|معراج|پویا|فلای|بوئینگ|ایرباس|boeing|airbus|[a-z]{2}\s?[0-9۰-۹٠-٩]{2,}/i.test(value);
  const unavailable = /تکمیل\s*ظرفیت|ظرفیت\s*تکمیل|کنسل\s*شده|لغو\s*شده|ناموجود|sold\s*out|cancelled|canceled|unavailable/i;
  const hasOneSelection = value => (value.match(/انتخاب\s*پرواز|select\s*flight/gi) || []).length <= 1;
  const cleanCardText = value => value
    .replace(/^تا\s*کنون\s*[0-9۰-۹٠-٩]+\s*نتیجه\s*یافت\s*شده\s*است\s*[:：-]?\s*/i, '')
    .replace(/\s+بلیط\s+هواپیما\b[\s\S]*$/i, '')
    .replace(/\s+/g, ' ').trim();

  const candidates = (blocks || []).map(value => cleanCardText(String(value || '')))
    .filter(value => value.length > 25 && value.length < 1800)
    .filter(value => {
      const normalized = normalizeSupplierText(value);
      const times = timeMatches(normalized).length;
      return times >= 2 && times <= 4 && hasOneSelection(normalized) &&
        !unavailable.test(normalized) && hasPrice(normalized) && hasFlightClue(normalized);
    })
    .sort((a, b) => a.length - b.length);

  // Nested DOM nodes may expose the same card with a result-count prefix or SEO footer.
  // Keep the shortest clean card for each flight identity.
  const seenFlights = new Set();
  const unique = [];
  for (const card of candidates) {
    const normalized = normalizeSupplierText(card);
    const times = timeMatches(normalized).map(value => normalizeSupplierText(value).trim()).join('|');
    const prices = (normalized.match(/[0-9۰-۹٠-٩,٬،]{5,}/g) || [])
      .map(value => value.replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
        .replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).replace(/[,٬،]/g, ''))
      .join('|');
    const carrier = (normalized.match(/نسیم\s*ایر|معراج|زاگرس|آسمان|ماهان|ایران\s*ایر|قشم\s*ایر|کاسپین|کیش\s*ایر|وارش|تابان|پویا|فلای\s*پرشیا|آساجت|رایمون|boeing|airbus|بوئینگ|ایرباس/i) || [''])[0];
    const flightCode = (normalized.match(/\b[a-z]{2}\s?[0-9۰-۹٠-٩]{2,}\b/i) || [''])[0];
    const key = [times, prices, normalizeSupplierText(carrier), normalizeSupplierText(flightCode)].join('::');
    if (seenFlights.has(key)) continue;
    seenFlights.add(key);
    unique.push(card);
  }
  return unique.slice(0, 40);
}
async function setSupplierDate(page, field, dateValue, readFields, locatorFor) {
  const input = locatorFor(field);
  const readonly = await input.evaluate(el => el.readOnly || el.hasAttribute('readonly')).catch(() => false);
  if (!readonly) {
    await input.fill(dateValue, { timeout: 5000 });
    return;
  }

  // Alibaba displays the selected date in both Gregorian and Jalali forms.
  // If the readonly field already represents the exact requested Gregorian
  // date, do not reopen the calendar or risk selecting a duplicate day cell.
  const normalizeDateDigits = value => String(value || '')
    .replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
  const currentValue = normalizeDateDigits(await input.inputValue().catch(() => ''));
  const [requestedYear, requestedMonth, requestedDay] = dateValue.split('-');
  const requestedDate = new Date(Date.UTC(Number(requestedYear), Number(requestedMonth) - 1, Number(requestedDay), 12));
  const jalaliParts = new Intl.DateTimeFormat('fa-IR-u-ca-persian', {
    year: 'numeric', month: '2-digit', day: '2-digit', numberingSystem: 'latn'
  }).formatToParts(requestedDate);
  const jalaliPart = type => jalaliParts.find(p => p.type === type)?.value || '';
  const jalaliYear = normalizeDateDigits(jalaliPart('year'));
  const jalaliMonth = normalizeDateDigits(jalaliPart('month'));
  const jalaliDay = normalizeDateDigits(jalaliPart('day'));
  const dateForms = [
    dateValue,
    requestedYear + '/' + requestedMonth + '/' + requestedDay,
    requestedDay + '/' + requestedMonth + '/' + requestedYear,
    jalaliYear + '/' + jalaliMonth + '/' + jalaliDay,
    jalaliDay + '/' + jalaliMonth + '/' + jalaliYear
  ];
  if (dateForms.some(form => currentValue.includes(form))) return;

  await input.click({ timeout: 5000 });
  await page.waitForTimeout(350);
  const selected = await page.evaluate(({ dateValue, currentValue }) => {
    const visible = el => {
      const r = el.getBoundingClientRect(), s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
    };
    const normalize = value => String(value || '').normalize('NFKC')
      .replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
      .replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
      .replace(/\s+/g, ' ').trim().toLowerCase();
    const [gy, gm, gd] = dateValue.split('-').map(Number);
    const target = new Date(Date.UTC(gy, gm - 1, gd, 12));
    const persian = new Intl.DateTimeFormat('fa-IR-u-ca-persian', {
      year: 'numeric', month: 'long', day: 'numeric', numberingSystem: 'latn'
    }).formatToParts(target);
    const part = type => persian.find(p => p.type === type)?.value || '';
    const pYear = normalize(part('year'));
    const pMonth = normalize(part('month'));
    const pDay = normalize(part('day'));
    const monthAliases = {
      'فروردین':1,'اردیبهشت':2,'خرداد':3,'تیر':4,'مرداد':5,'شهریور':6,
      'مهر':7,'آبان':8,'آذر':9,'دی':10,'بهمن':11,'اسفند':12
    };
    const monthNum = monthAliases[part('month').replace(/\s+/g,'')] || 0;

    const allVisible = Array.from(document.querySelectorAll('body *')).filter(visible);
    const popupRoots = allVisible.filter(el => {
      const c = String(el.className || '');
      const role = el.getAttribute('role') || '';
      return /calendar|datepicker|date-picker|datepick|picker|popover|dropdown/i.test(c) ||
        ['dialog','grid','application'].includes(role);
    }).sort((a,b) => (a.innerText || '').length - (b.innerText || '').length);
    const root = popupRoots.find(el => {
      const text = normalize(el.innerText || el.textContent);
      return text.length > 10 && /[۰-۹0-9]/.test(text);
    }) || popupRoots.find(el => (el.innerText || '').length > 0) || document.body;
    const rootText = normalize(root.innerText || root.textContent);
    // Calendar headers and the day grid can be rendered in sibling containers.
    // Validate the target month/year against all visible popup regions, while
    // keeping day-cell selection scoped to the actual calendar grid.
    const popupText = popupRoots.map(el => normalize(el.innerText || el.textContent)).join(' ');
    const pageCalendarText = normalize(document.body?.innerText || '');
    const jalaliCalendar = allVisible.find(el => el.classList?.contains('calendar') && el.classList?.contains('is-jalali'));
    const jalaliCalendarText = normalize(jalaliCalendar?.innerText || '');
    const gregorianYear = dateValue.slice(0, 4);
    const inputConfirmsYear = normalize(currentValue).includes(pYear) ||
      normalize(currentValue).includes(gregorianYear);
    // Alibaba's Jalali calendar header exposes the month but not the year.
    // The requested Gregorian date is converted to Jalali above; we scope the
    // click to that calendar's own grid and verify the resulting input value
    // against the full requested date immediately after selection.
    const monthVisible = jalaliCalendarText.includes(pMonth) ||
      (rootText.includes(pMonth) && (rootText.includes(pYear) || inputConfirmsYear)) ||
      (popupText.includes(pMonth) && (popupText.includes(pYear) || inputConfirmsYear)) ||
      (pageCalendarText.includes(pMonth) && (pageCalendarText.includes(pYear) || inputConfirmsYear));

    const digitForms = new Set([pDay, String(Number(pDay)), String(Number(pDay)).padStart(2,'0')]);
    const cellRoot = jalaliCalendar?.querySelector('.calendar-grid') || root;
    // Convert the target Gregorian date to its weekday and derive the exact
    // calendar-grid slot for that Jalali day. This prevents clicking a
    // duplicate day number belonging to the previous/next month.
    const firstOfTargetMonth = new Date(target);
    firstOfTargetMonth.setUTCDate(firstOfTargetMonth.getUTCDate() - (Number(pDay) - 1));
    const firstDayOffset = (firstOfTargetMonth.getUTCDay() + 1) % 7; // Saturday = 0
    const expectedSlot = firstDayOffset + Number(pDay) - 1;
    const gridChildren = Array.from(cellRoot.children);
    const expectedGridCell = gridChildren[expectedSlot] || null;
    // Alibaba renders day numbers as plain nested divs. Find exact text leaves,
    // but prefer only the cell at the mathematically correct month/day position.
    const cells = Array.from(cellRoot.querySelectorAll('*'))
      .filter(visible)
      .filter(el => digitForms.has(normalize(el.innerText || el.textContent)))
      .filter(el => {
        const c = String(el.className || '');
        const hasExactChild = Array.from(el.children).some(child =>
          digitForms.has(normalize(child.innerText || child.textContent)));
        return !hasExactChild && !/disabled|outside|other|prev|next|adjacent|muted|unavailable/i.test(c) &&
          el.getAttribute('aria-disabled') !== 'true' && !el.disabled;
      });
    const candidates = cells;
    // Do not assume the supplier's DOM column order is Saturday-first.
    // Read the visible weekday header and match the requested weekday by its
    // actual screen column. This avoids a one-column shift when the supplier
    // renders its calendar Sunday-first or reverses the grid for RTL.
    const weekdayNames = {
      'شنبه': 6, 'ش': 6, 'یکشنبه': 0, 'ی': 0, 'یک': 0,
      'دوشنبه': 1, 'د': 1, 'سهشنبه': 2, 'سه شنبه': 2, 'س': 2,
      'چهارشنبه': 3, 'چ': 3, 'پنجشنبه': 4, 'پ': 4,
      'جمعه': 5, 'ج': 5
    };
    const headerRoot = jalaliCalendar || root;
    const weekdayHeaders = Array.from(headerRoot.querySelectorAll('*'))
      .filter(visible)
      .filter(el => el.children.length === 0)
      .map(el => ({ el, label: normalize(el.innerText || el.textContent),
        rect: el.getBoundingClientRect() }))
      .filter(x => Object.prototype.hasOwnProperty.call(weekdayNames, x.label) &&
        x.rect.width > 0 && x.rect.height > 0);
    const targetWeekday = target.getUTCDay();
    const matchingHeaders = weekdayHeaders.filter(x => weekdayNames[x.label] === targetWeekday);
    const headerColumn = matchingHeaders.length
      ? matchingHeaders.sort((a,b) => a.rect.top - b.rect.top)[0].rect.left +
        matchingHeaders.sort((a,b) => a.rect.top - b.rect.top)[0].rect.width / 2
      : null;
    const positionedCandidates = candidates.map(el => {
      const r = el.getBoundingClientRect();
      return { el, x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    let selectedCell = candidates.length === 1 ? candidates[0] : null;
    let selectionMethod = candidates.length === 1 ? 'unique-day-leaf' : null;
    if (!selectedCell && headerColumn !== null) {
      const sameColumn = positionedCandidates
        .map(x => ({ ...x, distance: Math.abs(x.x - headerColumn) }))
        .sort((a,b) => a.distance - b.distance);
      if (sameColumn.length && (sameColumn.length === 1 ||
          sameColumn[0].distance + 3 < sameColumn[1].distance)) {
        selectedCell = sameColumn[0].el;
        selectionMethod = 'weekday-header-column';
      }
    }
    if (selectedCell && monthVisible) {
      const clickable = selectedCell.closest('button,[role="gridcell"],[role="button"],td') || selectedCell;
      clickable.click();
      return { clicked: true, method: selectionMethod,
        day: pDay, month: pMonth, year: pYear, weekday: targetWeekday, expectedSlot,
        headerColumnFound: headerColumn !== null, candidateCount: candidates.length };
    }

    // Some calendar widgets expose a Gregorian ISO date on a descendant even
    // when the outer day cell has no accessibility metadata.
    const iso = Array.from(root.querySelectorAll('[data-date],[data-value],[datetime],[aria-label],[title]'))
      .filter(visible).find(el => [el.getAttribute('data-date'),el.getAttribute('data-value'),
        el.getAttribute('datetime'),el.getAttribute('aria-label'),el.getAttribute('title')]
        .some(v => normalize(v).includes(normalize(dateValue))));
    if (iso) {
      (iso.closest('button,[role="gridcell"],[role="button"],td') || iso).click();
      return { clicked: true, method: 'iso-attribute' };
    }
    const sample = normalize(root.innerText || root.textContent).slice(0, 500);
    const visibleHints = allVisible.map(el => {
      const text = normalize(el.innerText || el.textContent);
      const attrs = ['aria-label','title','datetime','data-date','data-value','data-month','data-year']
        .map(name => el.getAttribute(name)).filter(Boolean).join(' ');
      return { tag: el.tagName.toLowerCase(), cls: String(el.className || '').slice(0,100),
        text: text.slice(0,100), attrs: normalize(attrs).slice(0,160) };
    }).filter(x => (x.text + ' ' + x.attrs).length > 0 &&
      (x.text.includes(pMonth) || x.text.includes(pYear) || x.attrs.includes(pMonth) ||
       x.attrs.includes(pYear) || /month|year|calendar|datepicker|date-picker|header|title/i.test(x.cls)))
      .slice(0,25);
    const rootAncestors = [];
    for (let el = root; el && rootAncestors.length < 5; el = el.parentElement) {
      rootAncestors.push({ tag: el.tagName.toLowerCase(), cls: String(el.className || '').slice(0,160),
        text: normalize(el.innerText || el.textContent).slice(0,300) });
    }
    return { clicked: false, monthVisible, expected: { day:pDay, month:pMonth, year:pYear, monthNum },
      calendarText: sample, candidates: candidates.length, visibleHints, rootAncestors };
  }, { dateValue, currentValue }).catch(error => ({ clicked: false, error: String(error) }));

  if (!selected.clicked) {
    throw new Error('تقویم علی‌بابا باز شد، اما روز موردنظر در ماه صحیح پیدا نشد؛ ' +
      'برای جلوگیری از انتخاب تاریخ اشتباه متوقف شد. ' +
      JSON.stringify({ expected: selected.expected, monthVisible: selected.monthVisible,
        candidates: selected.candidates, calendarText: selected.calendarText,
        visibleHints: selected.visibleHints, rootAncestors: selected.rootAncestors,
        error: selected.error }).slice(0, 6500));
  }
  await page.waitForTimeout(300);
  const actual = normalizeDateDigits(await input.inputValue().catch(() => ''));
  if (actual && !dateForms.some(form => actual.includes(form))) {
    throw new Error('تاریخ انتخاب‌شده با تاریخ درخواستی مطابقت ندارد؛ مقدار نمایش‌داده‌شده: ' + actual);
  }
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
      const root = el.closest('label,.ant-form-item,.el-form-item,.form-group,.form-field,[class*="field"],[class*="Field"]');
      const rootText = root && root.querySelectorAll('input,select,textarea').length === 1 ? root.innerText : '';
      const parentText = el.parentElement?.querySelectorAll('input,select,textarea').length === 1
        ? (el.parentElement?.innerText || '') : '';
      const primary = [el.name, el.id, el.placeholder, el.getAttribute('aria-label'), labels, labelledBy]
        .filter(Boolean).join(' ');
      return { domIndex, tag: el.tagName.toLowerCase(), type: el.type || '', value: el.value || '',
        name: el.name || '', id: el.id || '', placeholder: el.getAttribute('placeholder') || '',
        ariaLabel: el.getAttribute('aria-label') || '', autocomplete: el.getAttribute('autocomplete') || '',
        label: [labels, labelledBy].filter(Boolean).join(' '),
        visible: Boolean(el.getClientRects().length), disabled: el.disabled, readonly: Boolean(el.readOnly || el.hasAttribute('readonly')),
        text: [primary, rootText, rootText ? '' : parentText].filter(Boolean).join(' ').toLowerCase() };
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
              label: String(node.innerText || node.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 100),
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
  const locatorFor = field => {
    const tag = ['input','select','textarea'].includes(field?.tag) ? field.tag : 'input';
    if (field?.id) {
      const byId = supplierFrame.locator(`${tag}[id=${JSON.stringify(String(field.id))}]`);
      return byId;
    }
    if (field?.name) {
      const byName = supplierFrame.locator(`${tag}[name=${JSON.stringify(String(field.name))}]`);
      return byName;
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
      const input = locatorFor(currentField);
      await input.waitFor({ state: 'visible', timeout: 5000 });
      await input.fill(city, { timeout: 8000 });

      // Prefer the listbox explicitly connected to this input. A page-wide
      // autocomplete search can accidentally select a stale/hidden option
      // belonging to another field.
      const linkage = await input.evaluate(el => ({
        id: el.id || '',
        name: el.name || '',
        controls: (el.getAttribute('aria-controls') || '').split(/\\s+/).filter(Boolean),
        owns: (el.getAttribute('aria-owns') || '').split(/\\s+/).filter(Boolean),
        active: el.getAttribute('aria-activedescendant') || '',
        expanded: el.getAttribute('aria-expanded') || '',
        role: el.getAttribute('role') || '',
        value: el.value || ''
      })).catch(() => ({}));
      const linkedIds = [...new Set([...(linkage.controls || []), ...(linkage.owns || [])])];
      let suggestions = null;
      let scope = 'linked-listbox';
      for (const id of linkedIds) {
        const list = supplierFrame.locator('[id=' + JSON.stringify(id) + ']');
        if (await list.count().catch(() => 0)) {
          const options = list.locator('[role="option"],li,[data-value]');
          if (await options.count().catch(() => 0)) { suggestions = options; break; }
        }
      }
      if (!suggestions) {
        scope = 'visible-role-options-fallback';
        suggestions = supplierFrame.locator('[role="option"]:visible,[role="listbox"] [role="option"]:visible');
      }

      // Wait for the suggestion set to appear and stop changing before ranking.
      let count = 0, previousCount = -1, stable = 0;
      for (let wait = 0; wait < 16; wait++) {
        count = await suggestions.count().catch(() => 0);
        if (count > 0 && count === previousCount) stable++;
        else stable = 0;
        if (stable >= 2) break;
        previousCount = count;
        await page.waitForTimeout(250);
      }
      const ranked = [];
      const optionDiagnostics = [];
      for (let i = 0; i < Math.min(count, 40); i++) {
        const option = suggestions.nth(i);
        const info = await option.evaluate(el => ({
          text: (el.innerText || el.textContent || '').replace(/\\s+/g,' ').trim(),
          tag: el.tagName.toLowerCase(),
          role: el.getAttribute('role') || '',
          selected: el.getAttribute('aria-selected') || '',
          value: el.getAttribute('data-value') || ''
        })).catch(() => null);
        if (!info || !info.text || info.text.length > 180) continue;
        optionDiagnostics.push(info);
        const score = cityMatchScore(info.text, city);
        if (score >= 90) ranked.push({ option, label: info.text, score });
      }
      ranked.sort((a,b) => b.score-a.score || a.label.length-b.label.length);

      let clickedLabel = '';
      if (ranked.length === 1 || (ranked.length > 1 &&
          (ranked[0].score > ranked[1].score ||
           normalizeSupplierText(ranked[0].label) === normalizeSupplierText(ranked[1].label)))) {
        const target = ranked[0].option;
        const clicked = await target.scrollIntoViewIfNeeded({ timeout: 3000 })
          .then(() => target.click({ timeout: 5000 })).then(() => true).catch(() => false);
        if (clicked) {
          clickedLabel = normalizeSupplierText(ranked[0].label);
          await page.waitForTimeout(450);
        }
      } else if (linkage.active) {
        // Only use the active-descendant when it belongs to the exact requested city.
        const active = supplierFrame.locator('[id=' + JSON.stringify(linkage.active) + ']');
        const activeText = await active.innerText().catch(() => '');
        if (cityMatchScore(activeText, city) >= 90) {
          await active.click({ timeout: 4000 }).catch(() => {});
          clickedLabel = normalizeSupplierText(activeText);
        }
      }

      // The DOM node may have been replaced by the autocomplete commit.
      // Re-detect by semantic role, never trust the pre-click index.
      const afterFields = await readFields();
      const afterField = getRouteFields(afterFields)[role];
      const selectedValue = normalizeSupplierText(afterField
        ? await locatorFor(afterField).inputValue().catch(() => '') : '');
      lastDiagnostics = {
        requested: city, role, attempt: attempt + 1, scope, linkage,
        clickedSuggestion: clickedLabel, selected: selectedValue,
        options: optionDiagnostics.slice(0, 12),
        currentField: afterField ? { index: afterField.domIndex, id: afterField.id,
          name: afterField.name, label: afterField.text } : null
      };
      if (afterField && cityMatchScore(selectedValue, city) >= 90) return;
      if (afterField) await locatorFor(afterField).fill('', { timeout: 3000 }).catch(() => {});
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
          rootText:String(root.innerText||root.textContent||'').replace(/\\s+/g,' ').trim().slice(0,350),
          rootHtml:String(root.outerHTML||'').slice(0,900),
          locatorIdCount:el.id?document.querySelectorAll('input[id="'+CSS.escape(el.id)+'"]').length:null,
          locatorNameCount:el.name?document.querySelectorAll('input[name="'+CSS.escape(el.name)+'"]').length:null};
      });
  }).catch(error => ({inspectionError:String(error).slice(0,250)}));
  await fillCity(routeFields.origin, query.origin, 'origin');
  routeAttemptDiagnostics.push({step:'origin-initial',fields:await inspectRouteDom()});
  // Re-read after the first autocomplete selection; supplier widgets may
  // re-render and change input indexes.
  fields = await readFields();
  routeFields = getRouteFields(fields);
  if (!routeFields.destination || routeFields.destination.domIndex === routeFields.origin.domIndex) {
    throw new Error('پس از انتخاب مبدأ، فیلد مقصد در فرم تأمین‌کننده پیدا نشد؛ جست‌وجو اجرا نشد.');
  }
  await fillCity(routeFields.destination, query.destination, 'destination');
  routeAttemptDiagnostics.push({step:'destination-initial',fields:await inspectRouteDom()});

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
    const p = locatorFor(passenger);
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
  const routeValue = async field => normalizeSupplierText(await locatorFor(field).inputValue().catch(() => ''));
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

    // Alibaba's live form has shown the destination being cleared when the
    // origin autocomplete commits. Preserve the observed dependency order:
    // select/repair origin first, then destination, and verify both afterward.
    if (!originMatches) {
      await fillCity(routeFields.origin, query.origin, 'origin');
    }
    routeAttemptDiagnostics.push({step:'after-origin-repair',attempt:repairAttempt+1,fields:await inspectRouteDom()});

    fields = await readFields();
    routeFields = getRouteFields(fields);
    if (!routeFields.origin || !routeFields.destination ||
        routeFields.origin.domIndex === routeFields.destination.domIndex) {
      throw new Error('پس از انتخاب مبدأ، فیلدهای مستقل مسیر دوباره قابل شناسایی نبودند؛ جست‌وجو اجرا نشد.');
    }

    originValue = await routeValue(routeFields.origin);
    destinationValue = await routeValue(routeFields.destination);
    originMatches = cityMatches(originValue, query.origin);
    destinationMatches = cityMatches(destinationValue, query.destination);

    // Commit destination last so the origin selection cannot erase it.
    if (!destinationMatches) {
      await fillCity(routeFields.destination, query.destination, 'destination');
    }
    routeAttemptDiagnostics.push({step:'after-destination-repair',attempt:repairAttempt+1,fields:await inspectRouteDom()});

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
