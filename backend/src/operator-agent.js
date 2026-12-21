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
const MAX_SESSIONS = 3;
const SESSION_TTL_MS = 20 * 60 * 1000;

async function closeSession(session) {
  sessions.delete(session.id);
  session.state = 'stopped';
  await session.browser.close().catch(() => {});
}

async function pruneSessions() {
  const now = Date.now();
  for (const session of sessions.values()) {
    if (now - Date.parse(session.startedAt) > SESSION_TTL_MS) await closeSession(session);
  }
}

function safeStatus(session) {
  return {
    id: session.id,
    supplier: session.supplier,
    state: session.state,
    url: session.url || null,
    title: session.title || null,
    message: session.message,
    startedAt: session.startedAt
  };
}

async function startSupplierSession({ supplier, username, password }) {
  if (process.env.OPERATOR_BROWSER_ENABLED !== 'true') {
    throw new Error('اپراتور مرورگر هنوز روی سرور فعال نشده است.');
  }
  await pruneSessions();
  if (sessions.size >= MAX_SESSIONS) throw new Error('حداکثر سه نشست هم‌زمان مجاز است.');
  const config = SUPPLIERS[supplier];
  if (!config) throw new Error('تأمین‌کننده ناشناخته است.');
  if (typeof username !== 'string' || !username.trim() ||
      typeof password !== 'string' || !password) {
    throw new Error('نام کاربری و رمز عبور الزامی است.');
  }
  if ([...sessions.values()].some(s => s.supplier === supplier && s.state === 'running')) {
    throw new Error('برای این تأمین‌کننده یک نشست فعال وجود دارد.');
  }

  let browser;
  let session;
  try {
    browser = await getChromium().launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    const context = await browser.newContext();
    const page = await context.newPage();
    const id = require('node:crypto').randomUUID();
    session = { id, supplier, browser, context, page, state: 'running',
      message: 'در حال باز کردن صفحه ورود تأمین‌کننده.', startedAt: new Date().toISOString() };
    sessions.set(id, session);
    await page.goto(config.loginUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    const passwordField = page.locator('input[type="password"]').first();
    await passwordField.waitFor({ state: 'visible', timeout: 12000 });
    const userField = page.locator(
      'input:not([type="password"]):not([type="hidden"]):not([type="submit"]):not([type="button"])'
    ).filter({ visible: true }).first();
    await userField.fill(username, { timeout: 5000 });
    await passwordField.fill(password, { timeout: 5000 });

    // Submit only a conventional login form. CAPTCHA/OTP are never bypassed.
    const submit = page.locator(
      'button[type="submit"], input[type="submit"], button:has-text("ورود"), button:has-text("Login")'
    ).first();
    if (await submit.count()) {
      await submit.click({ timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(2500);
    }
    session.url = page.url();
    session.title = await page.title().catch(() => '');
    session.message = 'اطلاعات ورود وارد شد؛ وضعیت ورود و درخواست کد تأیید باید بررسی شود.';
    return safeStatus(session);
  } catch (error) {
    if (!session) { if (browser) await browser.close().catch(() => {}); throw new Error('مرورگر تأمین‌کننده اجرا نشد؛ تنظیمات سرور را بررسی کنید.'); }
    session.state = 'needs_attention';
    session.url = session.page.url();
    session.title = await session.page.title().catch(() => '');
    session.message = 'ورود خودکار با ساختار فعلی صفحه کامل نشد؛ بررسی انسانی لازم است.';
    return safeStatus(session);
  } finally {
    // Drop references to credentials immediately; they are not retained.
    username = '';
    password = '';
  }
}

async function getOperatorSession(id) {
  const session = sessions.get(id);
  if (!session) return null;
  session.url = session.page.url();
  session.title = await session.page.title().catch(() => '');
  return safeStatus(session);
}

async function inspectOperatorSession(id) {
  const session = sessions.get(id);
  if (!session) return null;
  const url = new URL(session.page.url());
  const allowedHosts = Object.values(SUPPLIERS).map(item => new URL(item.loginUrl).hostname);
  if (!allowedHosts.includes(url.hostname)) throw new Error('صفحه از دامنه مجاز تأمین‌کننده خارج شده است.');
  const details = await session.page.evaluate(() => ({
    title: document.title,
    text: (document.body?.innerText || '').slice(0, 12000),
    inputs: Array.from(document.querySelectorAll('input,select,textarea')).slice(0, 40).map((el, index) => ({
      index, tag: el.tagName.toLowerCase(), type: el.type || '',
      name: el.name || '', id: el.id || '', placeholder: el.getAttribute('placeholder') || '',
      label: el.labels?.[0]?.innerText || ''
    }))
  })).catch(() => ({ title: '', text: '', inputs: [] }));
  const screenshot = await session.page.screenshot({ type: 'jpeg', quality: 55, fullPage: false }).catch(() => null);
  return { ...safeStatus(session), ...details, screenshot: screenshot ? screenshot.toString('base64') : null };
}

async function performOperatorAction(id, action) {
  const session = sessions.get(id);
  if (!session) throw new Error('نشست اپراتور پیدا نشد.');
  const url = new URL(session.page.url());
  const allowedHosts = Object.values(SUPPLIERS).map(item => new URL(item.loginUrl).hostname);
  if (!allowedHosts.includes(url.hostname)) throw new Error('صفحه از دامنه مجاز تأمین‌کننده خارج شده است.');
  if (!action || typeof action.selector !== 'string' || !action.selector.trim() || action.selector.length > 300)
    throw new Error('انتخابگر صفحه معتبر نیست.');
  const target = session.page.locator(action.selector).first();
  if (action.type === 'click') {
    const safety = await target.evaluate(el => {
      const control = el.closest('button,a,input[type="submit"],[role="button"]') || el;
      const label = [control.innerText, control.getAttribute('aria-label'), control.getAttribute('title'), control.value]
        .filter(Boolean).join(' ').toLowerCase();
      const href = control.getAttribute('href') || '';
      const formAction = control.form?.getAttribute('action') || '';
      return { label, href, formAction };
    }).catch(() => ({ label: '', href: '', formAction: '' }));
    if (/(رزرو|خرید|پرداخت|صدور|کنسل|لغو|book|pay|purchase|issue|cancel|ticket)/i.test(safety.label))
      throw new Error('کلیک روی دکمه‌های رزرو، خرید، پرداخت، صدور یا لغو توسط اپراتور مسدود است.');
    for (const destination of [safety.href, safety.formAction].filter(Boolean)) {
      const resolved = new URL(destination, url.origin);
      if (resolved.hostname !== url.hostname)
        throw new Error('ارسال فرم یا انتقال به دامنه دیگر مجاز نیست.');
    }
    await target.click({ timeout: 8000 });
  } else if (action.type === 'fill') {
    if (typeof action.value !== 'string' || action.value.length > 500)
      throw new Error('مقدار ورودی نامعتبر است.');
    await target.fill(action.value, { timeout: 8000 });
  } else if (action.type === 'press') {
    if (!['Enter','Tab','Escape','ArrowDown','ArrowUp'].includes(action.value))
      throw new Error('کلید مجاز نیست.');
    await target.press(action.value, { timeout: 8000 });
  } else {
    throw new Error('نوع عملیات پشتیبانی نمی‌شود.');
  }
  await session.page.waitForTimeout(700);
  return safeStatus(session);
}

async function stopOperatorSession(id) {
  const session = sessions.get(id);
  if (!session) return false;
  sessions.delete(id);
  session.state = 'stopped';
  await session.browser.close().catch(() => {});
  return true;
}

module.exports = { SUPPLIERS, startSupplierSession, getOperatorSession, inspectOperatorSession, performOperatorAction, stopOperatorSession };
