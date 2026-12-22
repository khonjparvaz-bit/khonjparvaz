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
const SAFE_CLICK_ACTION = /(?:ورود|log\s?in|sign\s?in|جست(?:جو|‌وجو)|search|تأیید کد|تایید کد|verify|captcha|کد امنیتی|otp|متوجه شدم|فهمیدم|باشه|dismiss|close)/i;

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
    if (sessions.size >= MAX_SESSIONS) throw new Error('حداکثر ' + MAX_SESSIONS + ' نشست مرورگر هم‌زمان مجاز است.');
    const config = SUPPLIERS[supplier];
    if (!config) throw new Error('تأمین‌کننده ناشناخته است.');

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
    const safety = await session.page.evaluate(({ x, y }) => {
      const hit = document.elementFromPoint(x, y);
      if (!hit) return null;
      const control = hit.closest('button,a,input[type="submit"],input[type="button"],[role="button"]') || hit;
      const label = [control.innerText, control.textContent, control.getAttribute('aria-label'),
        control.getAttribute('title'), control.value].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().slice(0, 500);
      const href = control.getAttribute('href') || '';
      const formAction = control.form?.getAttribute('action') || '';
      return { label, href, formAction, tag: control.tagName.toLowerCase(),
        role: control.getAttribute('role') || '', clickable: control.matches('button,a,input,[role="button"]') ||
          control.hasAttribute('onclick') || getComputedStyle(control).cursor === 'pointer' };
    }, { x, y }).catch(() => null);
    if (!safety || !safety.clickable) throw new Error('در این نقطه دکمه قابل کلیکی پیدا نشد.');
    if (isTransactionAction([safety.label, safety.href, safety.formAction].join(' ')))
      throw new Error('رزرو، خرید، پرداخت، صدور، استرداد و لغو از اپراتور مرورگر مجاز نیستند.');
    if (!isSafeClickLabel(safety.label))
      throw new Error('کلیک فقط برای ورود، جست‌وجو یا تکمیل تأیید انسانی مجاز است.');
    for (const destination of [safety.href, safety.formAction].filter(Boolean)) {
      const resolved = new URL(destination, url.origin);
      if (resolved.protocol !== 'https:' || resolved.hostname !== url.hostname)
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
  const readFields = () => page.evaluate(() => Array.from(document.querySelectorAll('input,select,textarea'))
    .map((el, domIndex) => {
      const labelled = el.labels ? Array.from(el.labels).map(x => x.innerText).join(' ') : '';
      const labelledBy = (el.getAttribute('aria-labelledby') || '').split(/\s+/)
        .map(id => document.getElementById(id)?.innerText || '').join(' ');
      const parentText = el.parentElement?.innerText || '';
      return { domIndex, tag: el.tagName.toLowerCase(), type: el.type || '',
        visible: Boolean(el.getClientRects().length), disabled: el.disabled,
        text: [el.name, el.id, el.placeholder, el.getAttribute('aria-label'), labelled, labelledBy,
          parentText.slice(0, 180)].filter(Boolean).join(' ').toLowerCase() };
    }));
  let fields = await readFields();
  const hasRouteFields = () => fields.some(f => f.visible && /مبدأ|مبدا|origin|from|departure.?city/.test(f.text)) &&
    fields.some(f => f.visible && /مقصد|destination|to.?city/.test(f.text));
  if (!hasRouteFields()) {
    // Look beyond ordinary anchors: Alibaba's dashboard tiles may be clickable divs/spans.
    const clicked = await page.evaluate(() => {
      const visible = el => {
        const r = el.getBoundingClientRect(), s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
      };
      const nodes = Array.from(document.querySelectorAll('a,button,[role="button"],[onclick],div,span,li'))
        .filter(visible);
      const matches = nodes.map(el => {
        const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        const own = text.length <= 90 && /پروازهای?\s*داخلی|پرواز\s*داخلی|داخلی/.test(text);
        const clickable = el.matches('a,button,[role="button"],[onclick]') ||
          getComputedStyle(el).cursor === 'pointer' ||
          Boolean(el.closest('a,button,[role="button"],[onclick]'));
        return {el, text, own, clickable};
      }).filter(x => x.own && x.clickable)
        .sort((a,b) => a.text.length - b.text.length);
      const target = matches[0]?.el;
      if (!target) return false;
      (target.closest('a,button,[role="button"],[onclick]') || target).click();
      return true;
    }).catch(() => false);
    if (!clicked) throw new Error('بخش «پرواز داخلی» در داشبورد علی‌بابا پیدا نشد؛ هیچ جست‌وجویی اجرا نشد.');
    await page.waitForTimeout(1800);
    assertSupplierOrigin(session);
    fields = await readFields();
  }
  if (!hasRouteFields()) throw new Error('وارد بخش پرواز شدیم، اما فرم مبدأ و مقصد قابل شناسایی نیست؛ از نمایش داشبورد به‌عنوان نتیجه جلوگیری شد.');

  const find = pattern => fields.find(f => f.visible && !f.disabled && pattern.test(f.text));
  let originField = find(/مبدأ|مبدا|origin|from|departure.?city/);
  let destinationField = find(/مقصد|destination|to.?city/);
  // Some supplier forms omit accessible labels; use the first two visible text-like controls.
  const textFields = fields.filter(f => f.visible && !f.disabled &&
    ['text','search',''].includes(f.type) && !/نام|کاربر|رمز|email|phone|passenger/.test(f.text));
  if (!originField && textFields.length) originField = textFields[0];
  if (!destinationField && textFields.length > 1) destinationField = textFields.find(f => f.domIndex !== originField.domIndex);
  if (!originField || !destinationField) throw new Error('فیلدهای مبدأ و مقصد پرواز پیدا نشدند.');

  const locatorFor = field => page.locator('input,select,textarea').nth(field.domIndex);
  const fillCity = async (field, city) => {
    const input = locatorFor(field);
    await input.fill(city, { timeout: 8000 });
    await page.waitForTimeout(650);
    // If Alibaba exposes its own airport/city autocomplete, choose the matching suggestion.
    const suggestions = page.locator('[role="option"]:visible, li:visible, [class*="suggest"]:visible, [class*="autocomplete"]:visible');
    const count = await suggestions.count().catch(() => 0);
    for (let i = 0; i < Math.min(count, 20); i++) {
      const option = suggestions.nth(i);
      const label = (await option.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      if (label && label.length < 180 && label.toLowerCase().includes(city.toLowerCase())) {
        await option.click({ timeout: 3000 }).catch(() => {});
        return;
      }
    }
    // Leave typed city in place when the supplier has no autocomplete.
  };
  await fillCity(originField, query.origin);
  await fillCity(destinationField, query.destination);

  const departure = find(/تاریخ.*رفت|رفت.*تاریخ|departure.?date|start.?date/) ||
    fields.find(f => f.visible && f.type === 'date');
  const returning = find(/تاریخ.*برگشت|برگشت.*تاریخ|return.?date/);
  if (departure) await locatorFor(departure).fill(query.departureDate, { timeout: 5000 }).catch(() => {});
  if (query.tripType === 'round' && returning && query.returnDate)
    await locatorFor(returning).fill(query.returnDate, { timeout: 5000 }).catch(() => {});
  const passenger = find(/مسافر|passenger|adult/);
  if (passenger && query.passengers) {
    const p = locatorFor(passenger);
    if (passenger.tag === 'select') await p.selectOption(String(query.passengers)).catch(() => {});
    else await p.fill(String(query.passengers)).catch(() => {});
  }

  const searchButtons = page.locator('button:visible, input[type="submit"]:visible, [role="button"]:visible');
  let clicked = false;
  for (let i = 0; i < await searchButtons.count(); i++) {
    const button = searchButtons.nth(i);
    const label = await button.evaluate(el => [el.innerText, el.value, el.getAttribute('aria-label'), el.title].filter(Boolean).join(' ')).catch(() => '');
    if (/(جست.?وجو|جستجو|search)/i.test(label) && !isTransactionAction(label)) {
      await button.click({ timeout: 8000 });
      clicked = true;
      break;
    }
  }
  if (!clicked) throw new Error('فرم پرواز باز شد اما دکمه جست‌وجو پیدا نشد؛ هیچ نتیجه‌ای ساخته نشد.');
  await page.waitForTimeout(3500);
  assertSupplierOrigin(session);
  if (await isHumanVerificationRequired(page)) {
    session.state = 'needs_human';
    throw new Error('علی‌بابا تأیید انسانی درخواست کرده است؛ جست‌وجو متوقف شد.');
  }
  const visible = await page.evaluate(() => {
    const clean = value => String(value || '').replace(/\s+/g, ' ').trim();
    const text = clean(document.body?.innerText).slice(0, 30000);
    const blocks = Array.from(document.querySelectorAll('tr,[class*="flight"],[class*="Flight"],[class*="result"],[class*="Result"]'))
      .filter(el => el.getClientRects().length)
      .map(el => clean(el.innerText)).filter(value => value.length > 35 && value.length < 1800)
      .filter((value, index, all) => all.indexOf(value) === index).slice(0, 80);
    return { title: document.title, text, blocks };
  });
  const normalizeRouteText = value => String(value || '').trim()
    .replace(/[يى]/g, 'ی').replace(/ك/g, 'ک').toLocaleLowerCase('fa');
  const pageText = normalizeRouteText(visible.text);
  const routeVisible = [query.origin, query.destination].every(city =>
    pageText.includes(normalizeRouteText(city)));
  const pricedFlightBlocks = visible.blocks.filter(block => {
    const value = normalizeRouteText(block);
    const hasTime = /(?:^|\s)[0-9۰-۹٠-٩]{1,2}:[0-9۰-۹٠-٩]{2}(?:\s|$)/.test(value);
    const hasPrice = /[0-9۰-۹٠-٩,٬،]{5,}\s*(?:تومان|ریال)|(?:تومان|ریال)\s*[0-9۰-۹٠-٩,٬،]{5,}/.test(value);
    const hasFlightClue = /پرواز|هواپیم|[0-9۰-۹٠-٩]{2,}/.test(value);
    return hasTime && hasPrice && hasFlightClue;
  });
  if (!routeVisible || pricedFlightBlocks.length === 0) {
    throw new Error('علی‌بابا هنوز نتیجه‌ای شامل مسیر انتخابی، ساعت پرواز و قیمت قابل تشخیص ارائه نکرده است؛ اطلاعات عمومی یا داشبورد به‌عنوان نتیجه پرواز نمایش داده نمی‌شود.');
  }
  session.url = page.url();
  session.title = visible.title;
  return { supplier: 'alibaba', live: true, searchedAt: new Date().toISOString(),
    resultText: visible.text, resultBlocks: pricedFlightBlocks, url: new URL(page.url()).origin + new URL(page.url()).pathname };
}

module.exports = { searchAlibabaFlights, SUPPLIERS, hasHumanVerificationText, isTransactionAction, isSafeClickLabel,
  startSupplierSession, submitSupplierLogin, getOperatorSession, getActiveOperatorSession, inspectOperatorSession,
  inspectActiveOperatorSession, performOperatorAction, stopOperatorSession, stopActiveOperatorSession };
