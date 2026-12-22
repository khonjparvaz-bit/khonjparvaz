'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { demoAdapter } = require('./adapters/demo');
const { searchAcrossSuppliers } = require('./search');
const { verifyPassword, rateLimitKey, createSession, getSession, destroySession, parseCookies } = require('./admin-auth');
const { startSupplierSession, submitSupplierLogin, getOperatorSession, getActiveOperatorSession, inspectOperatorSession, inspectActiveOperatorSession, performOperatorAction, stopOperatorSession, stopActiveOperatorSession, searchAlibabaFlights } = require('./operator-agent');

const PORT = Number(process.env.PORT || 8787);
const MAX_BODY_BYTES = 16 * 1024;
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'khonjparvaz';
const ADMIN_PASSWORD_HASH = process.env.ADMIN_PASSWORD_HASH || '';
const ADMIN_SETUP_TOKEN = process.env.ADMIN_SETUP_TOKEN || '';
const COOKIE_NAME = 'kp_admin_session';
const SECURE_COOKIE = process.env.NODE_ENV !== 'development';
const STATIC_ROOT = path.resolve(process.env.STATIC_ROOT || path.join(__dirname, '..', '..'));
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.ico': 'image/x-icon'
};

function send(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', ...extraHeaders });
  res.end(JSON.stringify(payload));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); } catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function cookieHeader(token, clear = false) {
  const parts = [`${COOKIE_NAME}=${clear ? '' : encodeURIComponent(token)}`, 'Path=/', 'HttpOnly', 'SameSite=Strict'];
  if (SECURE_COOKIE) parts.push('Secure');
  parts.push(clear ? 'Max-Age=0' : 'Max-Age=2592000');
  return parts.join('; ');
}

function currentAdmin(req) {
  const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
  return { token, user: getSession(token, ADMIN_PASSWORD_HASH) };
}

async function serveStatic(req, res, pathname) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return send(res, 400, { error: 'Bad path' }); }
  if (decoded.includes('\\') || decoded.split('/').some(part => part.startsWith('.'))) return send(res, 404, { error: 'Not found' });
  const relative = decoded === '/' ? 'index.html'
    : decoded === '/admin' || decoded === '/admin/' ? 'admin/index.html'
    : decoded === '/admin/setup' || decoded === '/admin/setup/' ? 'admin/setup.html'
    : decoded.replace(/^\/+/, '');
  const first = relative.split('/')[0];
  if (['backend', 'docs', 'node_modules', '.github'].includes(first)) return send(res, 404, { error: 'Not found' });
  const filePath = path.resolve(STATIC_ROOT, relative);
  if (!filePath.startsWith(STATIC_ROOT + path.sep)) return send(res, 404, { error: 'Not found' });
  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) return send(res, 404, { error: 'Not found' });
    const data = await fs.promises.readFile(filePath);
    res.writeHead(200, { 'content-type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'content-length': data.length, 'x-content-type-options': 'nosniff',
      'referrer-policy': 'strict-origin-when-cross-origin',
      'cache-control': path.extname(filePath).toLowerCase() === '.html' ? 'no-cache' : 'public, max-age=3600' });
    return res.end(data);
  } catch { return send(res, 404, { error: 'Not found' }); }
}

function writeOperatorStartLog({ requestId, phase, status, startedAt, supplier }) {
  const record = { event: 'operator_start', requestId, phase, durationMs: Date.now() - startedAt };
  if (Number.isInteger(status)) record.status = status;
  if (supplier) record.supplier = supplier;
  process.stdout.write(JSON.stringify(record) + '\n');
}

let latestAlibabaPreview = null;

const server = http.createServer(async (req, res) => {
  const pathName = (req.url || '').split('?')[0];
  const isOperatorStartRequest = req.method === 'POST' && pathName === '/api/admin/operator/start';
  const suppliedRequestId = req.headers['x-kp-operator-request-id'];
  const operatorRequestId = isOperatorStartRequest && typeof suppliedRequestId === 'string' &&
    /^[a-zA-Z0-9._-]{1,80}$/.test(suppliedRequestId) ? suppliedRequestId : (isOperatorStartRequest ? crypto.randomUUID() : null);
  const operatorStartedAt = isOperatorStartRequest ? Date.now() : 0;
  if (isOperatorStartRequest) writeOperatorStartLog({ requestId: operatorRequestId, phase: 'received', startedAt: operatorStartedAt });
  const publicAdminRoute =
    (req.method === 'POST' && pathName === '/api/admin/login') ||
    (req.method === 'GET' && pathName === '/api/admin/me') ||
    (req.method === 'POST' && pathName === '/api/admin/logout') ||
    (req.method === 'POST' && pathName === '/api/admin/setup');
  if (pathName.startsWith('/api/admin/') && !publicAdminRoute && !currentAdmin(req).user) {
    if (isOperatorStartRequest) writeOperatorStartLog({ requestId: operatorRequestId, phase: 'unauthorized', status: 401, startedAt: operatorStartedAt });
    return send(res, 401, { error: 'Authentication required.' });
  }

  if (req.method === 'GET' && pathName === '/health')
    return send(res, 200, { ok: true, service: 'khonjparvaz-backend' });

  // Read-only, short-lived preview of the latest admin-triggered Alibaba search.
  if (req.method === 'GET' && pathName === '/api/flights/preview') {
    if (process.env.APP_ENV !== 'staging' || !latestAlibabaPreview ||
        Date.now() - Date.parse(latestAlibabaPreview.searchedAt) > 30 * 60 * 1000) {
      return send(res, 404, { available: false, message: 'هنوز نتیجه زنده تازه‌ای برای نمایش وجود ندارد.' });
    }
    return send(res, 200, { available: true, dataMode: 'supplier-preview', ...latestAlibabaPreview });
  }

  // Authenticated connectivity probe only: this route never launches a supplier browser.
  if (req.method === 'POST' && pathName === '/api/admin/operator/check')
    return send(res, 200, { ok: true, message: 'ارتباط مرورگر با سرور برقرار است؛ هیچ تأمین‌کننده‌ای باز نشده است.' });

  if (req.method === 'POST' && pathName === '/api/admin/setup') {
    if (ADMIN_PASSWORD_HASH) return send(res, 409, { error: 'راه‌اندازی قبلاً انجام شده است. از صفحه ورود استفاده کنید.' });
    if (ADMIN_SETUP_TOKEN.length < 32) return send(res, 503, { error: 'راه‌اندازی امن هنوز توسط مدیر سرور فعال نشده است.' });
    const limit = rateLimitKey('setup:' + (req.socket.remoteAddress || 'unknown'));
    if (!limit.allowed) return send(res, 429, { error: 'تعداد تلاش‌ها بیش از حد مجاز است.' }, { 'retry-after': String(limit.retryAfter) });
    try {
      const body = await readJson(req);
      const supplied = typeof body.setupToken === 'string' ? Buffer.from(body.setupToken) : Buffer.alloc(0);
      const expected = Buffer.from(ADMIN_SETUP_TOKEN);
      const tokenOk = supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
      if (!tokenOk) return send(res, 401, { error: 'کد راه‌اندازی صحیح نیست.' });
      if (typeof body.password !== 'string' || body.password.length < 14 || body.password.length > 256)
        return send(res, 400, { error: 'رمز باید حداقل ۱۴ نویسه داشته باشد.' });
      if (body.password !== body.confirmation) return send(res, 400, { error: 'تکرار رمز یکسان نیست.' });
      const salt = crypto.randomBytes(16).toString('hex');
      const digest = crypto.scryptSync(body.password, salt, 64).toString('hex');
      return send(res, 200, { ok: true, username: ADMIN_USERNAME, passwordHash: 'scrypt$' + salt + '$' + digest });
    } catch (error) {
      return send(res, 400, { error: error.message || 'درخواست نامعتبر است.' });
    }
  }

  if (req.method === 'POST' && pathName === '/api/admin/login') {
    if (!ADMIN_PASSWORD_HASH) return send(res, 503, { error: 'Admin authentication is not configured. Set ADMIN_PASSWORD_HASH on the server.' });
    const limit = rateLimitKey(req.socket.remoteAddress || 'unknown');
    if (!limit.allowed) return send(res, 429, { error: 'Too many login attempts. Try again later.' }, { 'retry-after': String(limit.retryAfter) });
    try {
      const body = await readJson(req);
      const usernameOk = typeof body.username === 'string' && body.username === ADMIN_USERNAME;
      const passwordOk = verifyPassword(body.password, ADMIN_PASSWORD_HASH);
      if (!usernameOk || !passwordOk) return send(res, 401, { error: 'نام کاربری یا رمز عبور صحیح نیست.' });
      const token = createSession(ADMIN_USERNAME, ADMIN_PASSWORD_HASH);
      return send(res, 200, { ok: true, username: ADMIN_USERNAME }, { 'set-cookie': cookieHeader(token) });
    } catch (error) { return send(res, 400, { error: error.message || 'Invalid request' }); }
  }

  if (req.method === 'GET' && pathName === '/api/admin/me') {
    const { user } = currentAdmin(req);
    return user ? send(res, 200, { authenticated: true, username: user.username }) : send(res, 401, { authenticated: false });
  }
  if (req.method === 'POST' && pathName === '/api/admin/logout') {
    const { token } = currentAdmin(req);
    destroySession(token);
    return send(res, 200, { ok: true }, { 'set-cookie': cookieHeader('', true) });
  }

  if (isOperatorStartRequest) {
    let supplier = 'unknown';
    try {
      const body = await readJson(req);
      supplier = ['alibaba', 'parto', 'irantkt'].includes(body.supplier) ? body.supplier : 'unknown';
      const result = await startSupplierSession({ supplier: body.supplier });
      writeOperatorStartLog({ requestId: operatorRequestId, phase: 'completed', status: 200,
        startedAt: operatorStartedAt, supplier });
      return send(res, 200, result);
    } catch (error) {
      const phase = error.message === 'اپراتور مرورگر هنوز روی سرور فعال نشده است.' ? 'disabled' : 'failed';
      writeOperatorStartLog({ requestId: operatorRequestId, phase, status: 400,
        startedAt: operatorStartedAt, supplier });
      return send(res, 400, { error: error.message || 'اپراتور نتوانست نشست مرورگر را شروع کند.' });
    }
  }

  if (req.method === 'GET' && pathName === '/api/admin/operator/active') {
    try {
      const session = await getActiveOperatorSession();
      return send(res, 200, session || { active: false, state: 'idle', message: 'نشست فعالی وجود ندارد.' });
    } catch {
      return send(res, 500, { error: 'دریافت وضعیت نشست مرورگر انجام نشد؛ دوباره تلاش کنید.' });
    }
  }
  if (req.method === 'GET' && pathName === '/api/admin/operator/active/inspect') {
    try {
      const session = await inspectActiveOperatorSession();
      return session
        ? send(res, 200, session)
        : send(res, 404, { error: 'نشست فعالی برای به‌روزرسانی وجود ندارد.' });
    } catch (error) {
      return send(res, 409, { error: error.message || 'به‌روزرسانی وضعیت نشست انجام نشد.' });
    }
  }
  if (req.method === 'POST' && pathName === '/api/admin/operator/stop') {
    try {
      const stopped = await stopActiveOperatorSession();
      const session = stopped ? null : await getActiveOperatorSession();
      return send(res, 200, {
        stopped,
        active: Boolean(session),
        session,
        message: stopped
          ? 'نشست مرورگر بسته شد.'
          : session ? 'بستن نشست کامل نشد؛ دوباره تلاش کنید.' : 'نشست فعالی وجود ندارد.'
      });
    } catch {
      return send(res, 500, { error: 'بستن نشست مرورگر انجام نشد؛ وضعیت را تازه‌سازی کنید.' });
    }
  }

  const operatorStatus = pathName.match(/^\/api\/admin\/operator\/([a-f0-9-]+)$/i);
  if (req.method === 'GET' && operatorStatus) {
    const result = await getOperatorSession(operatorStatus[1]);
    return result ? send(res, 200, result) : send(res, 404, { error: 'نشست اپراتور پیدا نشد.' });
  }
  const operatorInspect = pathName.match(/^\/api\/admin\/operator\/([a-f0-9-]+)\/inspect$/i);
  if (req.method === 'GET' && operatorInspect) {
    try {
      const result = await inspectOperatorSession(operatorInspect[1]);
      return result ? send(res, 200, result) : send(res, 404, { error: 'نشست اپراتور پیدا نشد.' });
    } catch (error) { return send(res, 400, { error: error.message || 'بررسی صفحه انجام نشد.' }); }
  }
  const operatorLogin = pathName.match(/^\/api\/admin\/operator\/([a-f0-9-]+)\/login$/i);
  if (req.method === 'POST' && operatorLogin) {
    let body;
    try {
      body = await readJson(req);
      const result = await submitSupplierLogin(operatorLogin[1], body);
      return send(res, 200, result);
    } catch {
      return send(res, 400, { error: 'ارسال فرم ورود کامل نشد؛ وضعیت نشست و صفحه تأمین‌کننده را بررسی کنید.' });
    } finally {
      if (body && typeof body === 'object') { body.username = ''; body.password = ''; }
    }
  }
  const operatorAction = pathName.match(/^\/api\/admin\/operator\/([a-f0-9-]+)\/action$/i);
  if (req.method === 'POST' && operatorAction) {
    try {
      const body = await readJson(req);
      const result = await performOperatorAction(operatorAction[1], body);
      return send(res, 200, result);
    } catch (error) { return send(res, 400, { error: error.message || 'عملیات مرورگر انجام نشد.' }); }
  }

  const operatorStop = pathName.match(/^\/api\/admin\/operator\/([a-f0-9-]+)\/stop$/i);
  if (req.method === 'POST' && operatorStop) {
    const stopped = await stopOperatorSession(operatorStop[1]);
    return send(res, stopped ? 200 : 404, { stopped });
  }


  if (req.method === 'POST' && pathName === '/api/admin/alibaba/flights/search') {
    try {
      const body = await readJson(req);
      const validDate = value => {
        if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
        const parsed = new Date(value + 'T00:00:00Z');
        return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
      };
      const departure = validDate(body?.departureDate) ? body.departureDate : '';
      const returning = validDate(body?.returnDate) ? body.returnDate : '';
      if (!body || typeof body.origin !== 'string' || typeof body.destination !== 'string' ||
          !body.origin.trim() || !body.destination.trim() ||
          body.origin.trim().toLocaleLowerCase() === body.destination.trim().toLocaleLowerCase() ||
          body.origin.length > 80 || body.destination.length > 80 ||
          !departure || !Number.isInteger(body.passengers) || body.passengers < 1 || body.passengers > 9 ||
          !['domestic','international'].includes(body.routeType) ||
          !['one','round'].includes(body.tripType) ||
          (body.tripType === 'round' && (!returning || returning <= departure))) {
        return send(res, 400, { error: 'اطلاعات جست‌وجوی پرواز معتبر نیست.' });
      }
      const result = await searchAlibabaFlights(body);
      latestAlibabaPreview = {
        origin: body.origin, destination: body.destination, routeType: body.routeType,
        departureDate: body.departureDate, tripType: body.tripType, passengers: body.passengers,
        searchedAt: result.searchedAt, resultBlocks: result.resultBlocks.slice(0, 20)
      };
      return send(res, 200, result);
    } catch (error) {
      return send(res, 409, { live: false, error: error.message || 'جست‌وجوی علی‌بابا انجام نشد.' });
    }
  }

  if (req.method === 'POST' && pathName === '/api/flights/search') {
    // Synthetic inventory is available only in an explicitly configured staging environment.
    if (process.env.APP_ENV !== 'staging' || process.env.SEARCH_DEMO_ENABLED !== 'true') {
      return send(res, 503, { dataMode: 'unavailable', error: 'جست‌وجوی زنده هنوز فعال نشده است.' });
    }
    try {
      const body = await readJson(req);
      const validDate = value => {
        if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
        const date = new Date(value + 'T00:00:00Z');
        return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
      };
      if (!body || typeof body.origin !== 'string' || typeof body.destination !== 'string' ||
          !body.origin.trim() || !body.destination.trim() ||
          body.origin.length > 80 || body.destination.length > 80 ||
          body.origin.trim().toLowerCase() === body.destination.trim().toLowerCase() ||
          !validDate(body.departureDate) || !Number.isInteger(body.passengers) ||
          body.passengers < 1 || body.passengers > 9) {
        return send(res, 400, { error: 'مبدأ، مقصد، تاریخ و تعداد مسافران را درست وارد کنید.' });
      }
      if (body.tripType !== 'one') {
        return send(res, 422, { error: 'نمونه آزمایشی فقط جست‌وجوی یک‌طرفه را پشتیبانی می‌کند.' });
      }
      const result = await searchAcrossSuppliers({ query: body, adapters: [demoAdapter], timeoutMs: 2500,
        sort: body.sort === 'best' ? 'best' : 'cheapest' });
      return send(res, 200, { ...result, warning: 'DEMO DATA ONLY — not live availability, not a quote, and not bookable.' });
    } catch {
      return send(res, 400, { error: 'درخواست جست‌وجو معتبر نیست.' });
    }
  }

  if (req.method === 'GET' && !pathName.startsWith('/api/')) return serveStatic(req, res, pathName);
  return send(res, 404, { error: 'Not found' });
});

server.listen(PORT, '0.0.0.0', () => process.stdout.write('Khonj Parvaz app listening on ' + PORT + '\n'));
