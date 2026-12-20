'use strict';

const http = require('node:http');
const { demoAdapter } = require('./adapters/demo');
const { searchAcrossSuppliers } = require('./search');
const { verifyPassword, rateLimitKey, createSession, getSession, destroySession, parseCookies } = require('./admin-auth');

const PORT = Number(process.env.PORT || 8787);
const MAX_BODY_BYTES = 16 * 1024;
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'khonjparvaz';
const ADMIN_PASSWORD_HASH = process.env.ADMIN_PASSWORD_HASH || '';
const COOKIE_NAME = 'kp_admin_session';
const SECURE_COOKIE = process.env.NODE_ENV === 'production';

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

const server = http.createServer(async (req, res) => {
  const path = (req.url || '').split('?')[0];

  if (req.method === 'GET' && path === '/health') {
    return send(res, 200, { ok: true, service: 'khonjparvaz-backend' });
  }

  if (req.method === 'POST' && path === '/api/admin/login') {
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

  if (req.method === 'GET' && path === '/api/admin/me') {
    const { user } = currentAdmin(req);
    return user ? send(res, 200, { authenticated: true, username: user.username }) : send(res, 401, { authenticated: false });
  }

  if (req.method === 'POST' && path === '/api/admin/logout') {
    const { token } = currentAdmin(req);
    destroySession(token);
    return send(res, 200, { ok: true }, { 'set-cookie': cookieHeader('', true) });
  }

  if (req.method !== 'POST' || path !== '/api/flights/search') {
    return send(res, 404, { error: 'Not found' });
  }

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
});

server.listen(PORT, () => {
  process.stdout.write('Khonj Parvaz backend listening on ' + PORT + '\n');
});
