'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { demoAdapter } = require('./adapters/demo');
const { searchAcrossSuppliers } = require('./search');
const crypto = require('node:crypto');
const { verifyPassword, rateLimitKey, createSession, getSession, destroySession, parseCookies } = require('./admin-auth');

const PORT = Number(process.env.PORT || 8787);
const MAX_BODY_BYTES = 16 * 1024;
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'khonjparvaz';
const ADMIN_PASSWORD_HASH = process.env.ADMIN_PASSWORD_HASH || '';
const ADMIN_SETUP_TOKEN = process.env.ADMIN_SETUP_TOKEN || '';
const COOKIE_NAME = 'kp_admin_session';
const SECURE_COOKIE = process.env.NODE_ENV !== 'development';
const STATIC_ROOT = path.resolve(process.env.STATIC_ROOT || path.join(__dirname, '..', '..'));
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon'
};

function send(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    ...extraHeaders
  });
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
  if (clear) parts.push('Max-Age=0');
  else parts.push('Max-Age=28800');
  return parts.join('; ');
}

function currentAdmin(req) {
  const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
  return { token, user: getSession(token) };
}

async function serveStatic(req, res, pathname) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return send(res, 400, { error: 'Bad path' }); }
  if (decoded.includes('\\') || decoded.split('/').some(part => part.startsWith('.'))) {
    return send(res, 404, { error: 'Not found' });
  }
  const relative = decoded === '/' ? 'index.html' : decoded === '/admin' || decoded === '/admin/' ? 'admin/index.html' : decoded === '/admin/setup' || decoded === '/admin/setup/' ? 'admin/setup.html' : decoded.replace(/^\/+/, '');
  const first = relative.split('/')[0];
  if (['backend', 'docs', 'node_modules', '.github'].includes(first)) return send(res, 404, { error: 'Not found' });
  const filePath = path.resolve(STATIC_ROOT, relative);
  if (!filePath.startsWith(STATIC_ROOT + path.sep)) return send(res, 404, { error: 'Not found' });
  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) return send(res, 404, { error: 'Not found' });
    const data = await fs.promises.readFile(filePath);
    res.writeHead(200, {
      'content-type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'content-length': data.length,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'strict-origin-when-cross-origin',
      'cache-control': path.extname(filePath).toLowerCase() === '.html' ? 'no-cache' : 'public, max-age=3600'
    });
    return res.end(data);
  } catch {
    return send(res, 404, { error: 'Not found' });
  }
}

const server = http.createServer(async (req, res) => {
  const pathName = (req.url || '').split('?')[0];

  const publicAdminRoute =
    (req.method === 'POST' && pathName === '/api/admin/login') ||
    (req.method === 'GET' && pathName === '/api/admin/me') ||
    (req.method === 'POST' && pathName === '/api/admin/logout') ||
    (req.method === 'POST' && pathName === '/api/admin/setup');
  if (pathName.startsWith('/api/admin/') && !publicAdminRoute && !currentAdmin(req).user) {
    return send(res, 401, { error: 'Authentication required.' });
  }

  if (req.method === 'GET' && pathName === '/health') {
    return send(res, 200, { ok: true, service: 'khonjparvaz-backend' });
  }


  if (req.method === 'POST' && pathName === '/api/admin/setup') {
    if (ADMIN_PASSWORD_HASH) {
      return send(res, 409, { error: 'راه‌اندازی قبلاً انجام شده است. از صفحه ورود استفاده کنید.' });
    }
    if (ADMIN_SETUP_TOKEN.length < 32) {
      return send(res, 503, { error: 'راه‌اندازی امن هنوز توسط مدیر سرور فعال نشده است.' });
    }
    const limit = rateLimitKey('setup:' + (req.socket.remoteAddress || 'unknown'));
    if (!limit.allowed) {
      return send(res, 429, { error: 'تعداد تلاش‌ها بیش از حد مجاز است. کمی بعد دوباره تلاش کنید.' }, { 'retry-after': String(limit.retryAfter) });
    }
    try {
      const body = await readJson(req);
      const suppliedToken = typeof body.setupToken === 'string' ? Buffer.from(body.setupToken) : Buffer.alloc(0);
      const expectedToken = Buffer.from(ADMIN_SETUP_TOKEN);
      const tokenOk = suppliedToken.length === expectedToken.length &&
        crypto.timingSafeEqual(suppliedToken, expectedToken);
      const password = body.password;
      const confirmation = body.confirmation;
      if (!tokenOk) return send(res, 401, { error: 'کد راه‌اندازی صحیح نیست.' });
      if (typeof password !== 'string' || password.length < 14 || password.length > 256) {
        return send(res, 400, { error: 'رمز باید حداقل ۱۴ نویسه داشته باشد.' });
      }
      if (password !== confirmation) {
        return send(res, 400, { error: 'تکرار رمز با رمز اصلی یکسان نیست.' });
      }
      const salt = crypto.randomBytes(16).toString('hex');
      const digest = crypto.scryptSync(password, salt, 64).toString('hex');
      const passwordHash = 'scrypt
    if (!ADMIN_PASSWORD_HASH) {
      return send(res, 503, { error: 'Admin authentication is not configured. Set ADMIN_PASSWORD_HASH on the server.' });
    }
    const limit = rateLimitKey(req.socket.remoteAddress || 'unknown');
    if (!limit.allowed) {
      return send(res, 429, { error: 'Too many login attempts. Try again later.' }, { 'retry-after': String(limit.retryAfter) });
    }
    try {
      const body = await readJson(req);
      const usernameOk = typeof body.username === 'string' && body.username === ADMIN_USERNAME;
      const passwordOk = verifyPassword(body.password, ADMIN_PASSWORD_HASH);
      if (!usernameOk || !passwordOk) return send(res, 401, { error: 'نام کاربری یا رمز عبور صحیح نیست.' });
      const token = createSession(ADMIN_USERNAME);
      return send(res, 200, { ok: true, username: ADMIN_USERNAME }, { 'set-cookie': cookieHeader(token) });
    } catch (error) {
      return send(res, 400, { error: error.message || 'Invalid request' });
    }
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

  if (req.method === 'POST' && pathName === '/api/flights/search') {
    try {
      const body = await readJson(req);
      if (!body.origin || !body.destination || !body.departureDate) {
        return send(res, 400, { error: 'origin, destination and departureDate are required' });
      }
      const result = await searchAcrossSuppliers({
        query: body,
        adapters: [demoAdapter],
        timeoutMs: 2500,
        sort: body.sort === 'best' ? 'best' : 'cheapest'
      });
      return send(res, 200, {
        ...result,
        warning: 'DEMO DATA ONLY — not live availability, not a quote, and not bookable.'
      });
    } catch (error) {
      return send(res, 400, { error: error.message || 'Bad request' });
    }
  }

  if (req.method === 'GET' && !pathName.startsWith('/api/')) {
    return serveStatic(req, res, pathName);
  }

  return send(res, 404, { error: 'Not found' });
});

server.listen(PORT, '0.0.0.0', () => {
  process.stdout.write('Khonj Parvaz app listening on ' + PORT + '\n');
});
 + salt + '
    if (!ADMIN_PASSWORD_HASH) {
      return send(res, 503, { error: 'Admin authentication is not configured. Set ADMIN_PASSWORD_HASH on the server.' });
    }
    const limit = rateLimitKey(req.socket.remoteAddress || 'unknown');
    if (!limit.allowed) {
      return send(res, 429, { error: 'Too many login attempts. Try again later.' }, { 'retry-after': String(limit.retryAfter) });
    }
    try {
      const body = await readJson(req);
      const usernameOk = typeof body.username === 'string' && body.username === ADMIN_USERNAME;
      const passwordOk = verifyPassword(body.password, ADMIN_PASSWORD_HASH);
      if (!usernameOk || !passwordOk) return send(res, 401, { error: 'نام کاربری یا رمز عبور صحیح نیست.' });
      const token = createSession(ADMIN_USERNAME);
      return send(res, 200, { ok: true, username: ADMIN_USERNAME }, { 'set-cookie': cookieHeader(token) });
    } catch (error) {
      return send(res, 400, { error: error.message || 'Invalid request' });
    }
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

  if (req.method === 'POST' && pathName === '/api/flights/search') {
    try {
      const body = await readJson(req);
      if (!body.origin || !body.destination || !body.departureDate) {
        return send(res, 400, { error: 'origin, destination and departureDate are required' });
      }
      const result = await searchAcrossSuppliers({
        query: body,
        adapters: [demoAdapter],
        timeoutMs: 2500,
        sort: body.sort === 'best' ? 'best' : 'cheapest'
      });
      return send(res, 200, {
        ...result,
        warning: 'DEMO DATA ONLY — not live availability, not a quote, and not bookable.'
      });
    } catch (error) {
      return send(res, 400, { error: error.message || 'Bad request' });
    }
  }

  if (req.method === 'GET' && !pathName.startsWith('/api/')) {
    return serveStatic(req, res, pathName);
  }

  return send(res, 404, { error: 'Not found' });
});

server.listen(PORT, '0.0.0.0', () => {
  process.stdout.write('Khonj Parvaz app listening on ' + PORT + '\n');
});
 + digest;
      return send(res, 200, {
        ok: true,
        username: ADMIN_USERNAME,
        passwordHash,
        nextStep: 'این مقدار را در Render با نام ADMIN_PASSWORD_HASH ذخیره کنید؛ سپس ADMIN_SETUP_TOKEN را حذف کنید.'
      });
    } catch (error) {
      return send(res, 400, { error: error.message || 'درخواست نامعتبر است.' });
    }
  }

  if (req.method === 'POST' && pathName === '/api/admin/login') {
    if (!ADMIN_PASSWORD_HASH) {
      return send(res, 503, { error: 'Admin authentication is not configured. Set ADMIN_PASSWORD_HASH on the server.' });
    }
    const limit = rateLimitKey(req.socket.remoteAddress || 'unknown');
    if (!limit.allowed) {
      return send(res, 429, { error: 'Too many login attempts. Try again later.' }, { 'retry-after': String(limit.retryAfter) });
    }
    try {
      const body = await readJson(req);
      const usernameOk = typeof body.username === 'string' && body.username === ADMIN_USERNAME;
      const passwordOk = verifyPassword(body.password, ADMIN_PASSWORD_HASH);
      if (!usernameOk || !passwordOk) return send(res, 401, { error: 'نام کاربری یا رمز عبور صحیح نیست.' });
      const token = createSession(ADMIN_USERNAME);
      return send(res, 200, { ok: true, username: ADMIN_USERNAME }, { 'set-cookie': cookieHeader(token) });
    } catch (error) {
      return send(res, 400, { error: error.message || 'Invalid request' });
    }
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

  if (req.method === 'POST' && pathName === '/api/flights/search') {
    try {
      const body = await readJson(req);
      if (!body.origin || !body.destination || !body.departureDate) {
        return send(res, 400, { error: 'origin, destination and departureDate are required' });
      }
      const result = await searchAcrossSuppliers({
        query: body,
        adapters: [demoAdapter],
        timeoutMs: 2500,
        sort: body.sort === 'best' ? 'best' : 'cheapest'
      });
      return send(res, 200, {
        ...result,
        warning: 'DEMO DATA ONLY — not live availability, not a quote, and not bookable.'
      });
    } catch (error) {
      return send(res, 400, { error: error.message || 'Bad request' });
    }
  }

  if (req.method === 'GET' && !pathName.startsWith('/api/')) {
    return serveStatic(req, res, pathName);
  }

  return send(res, 404, { error: 'Not found' });
});

server.listen(PORT, '0.0.0.0', () => {
  process.stdout.write('Khonj Parvaz app listening on ' + PORT + '\n');
});
