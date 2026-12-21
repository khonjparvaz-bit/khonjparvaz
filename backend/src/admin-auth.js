'use strict';

const crypto = require('node:crypto');

const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const sessions = new Map();
const attempts = new Map();

function verifyPassword(password, encodedHash) {
  if (typeof password !== 'string' || typeof encodedHash !== 'string') return false;
  const [scheme, salt, digest] = encodedHash.split('$');
  if (scheme !== 'scrypt' || !salt || !digest) return false;
  const expected = Buffer.from(digest, 'hex');
  if (expected.length !== 64) return false;
  const actual = crypto.scryptSync(password, salt, 64);
  return crypto.timingSafeEqual(actual, expected);
}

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

function createSession(username, now = Date.now()) {
  const token = crypto.randomBytes(32).toString('base64url');
  sessions.set(token, { username, expiresAt: now + SESSION_TTL_MS });
  return token;
}

function getSession(token, now = Date.now()) {
  if (!token) return null;
  const session = sessions.get(token);
  if (!session) return null;
  if (now >= session.expiresAt) {
    sessions.delete(token);
    return null;
  }
  return { username: session.username };
}

function destroySession(token) {
  if (token) sessions.delete(token);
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
