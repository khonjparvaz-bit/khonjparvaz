'use strict';

const crypto = require('node:crypto');

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function verifyPassword(password, encodedHash) {
  if (typeof password !== 'string' || typeof encodedHash !== 'string') return false;
  const [scheme, salt, digest] = encodedHash.split('$');
  if (scheme !== 'scrypt' || !salt || !digest) return false;
  const expected = Buffer.from(digest, 'hex');
  if (expected.length !== 64) return false;
  const actual = crypto.scryptSync(password, salt, 64);
  return crypto.timingSafeEqual(actual, expected);
}

const attempts = new Map();

function rateLimitKey(ip) {
  const now = Date.now();
  const entry = attempts.get(ip) || { count: 0, resetAt: now + 15 * 60 * 1000 };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + 15 * 60 * 1000;
  }
  entry.count += 1;
  attempts.set(ip, entry);
  return { allowed: entry.count <= 8, retryAfter: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
}

// Signed, self-contained sessions survive application restarts and do not depend on
// process memory. The password hash is already a high-entropy server-side secret.
function sessionSignature(payload, secret) {
  return crypto.createHmac('sha256', secret).update(payload).digest('base64url');
}

function createSession(username, secret, now = Date.now()) {
  if (typeof secret !== 'string' || secret.length < 32) {
    throw new Error('Admin session signing secret is not configured.');
  }
  const payload = Buffer.from(JSON.stringify({
    username,
    expiresAt: now + SESSION_TTL_MS
  })).toString('base64url');
  return payload + '.' + sessionSignature(payload, secret);
}

function getSession(token, secret, now = Date.now()) {
  if (typeof token !== 'string' || typeof secret !== 'string' || secret.length < 32) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, signature] = parts;
  const expected = Buffer.from(sessionSignature(payload, secret));
  const supplied = Buffer.from(signature);
  if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) return null;
  try {
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (typeof session.username !== 'string' || !Number.isFinite(session.expiresAt) || now >= session.expiresAt) return null;
    return { username: session.username };
  } catch {
    return null;
  }
}

function destroySession() {
  // Stateless sessions are invalidated in the browser by clearing the HttpOnly cookie.
  // Rotating ADMIN_PASSWORD_HASH invalidates all previously issued sessions.
}

function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map(part => part.trim()).filter(Boolean).map(part => {
    const index = part.indexOf('=');
    if (index < 0) return [part, ''];
    const name = part.slice(0, index);
    let value = '';
    try {
      value = decodeURIComponent(part.slice(index + 1));
    } catch {
      // Ignore malformed cookie values instead of failing the request handler.
    }
    return [name, value];
  }));
}

module.exports = { verifyPassword, rateLimitKey, createSession, getSession, destroySession, parseCookies };
