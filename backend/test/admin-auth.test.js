'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { verifyPassword, createSession, getSession, destroySession, parseCookies, rateLimitKey } = require('../src/admin-auth');

test('scrypt password hash verifies without storing plaintext', () => {
  const salt = crypto.randomBytes(16).toString('hex');
  const digest = crypto.scryptSync('correct horse battery staple', salt, 64).toString('hex');
  const encoded = `scrypt$${salt}$${digest}`;
  assert.equal(verifyPassword('correct horse battery staple', encoded), true);
  assert.equal(verifyPassword('wrong password', encoded), false);
  assert.equal(verifyPassword('correct horse battery staple', 'bad-format'), false);
});

test('session can be read and revoked', () => {
  const token = createSession('khonjparvaz');
  assert.deepEqual(getSession(token), { username: 'khonjparvaz' });
  destroySession(token);
  assert.equal(getSession(token), null);
});

test('cookie parser reads session token', () => {
  assert.equal(parseCookies('a=1; kp_admin_session=abc%2Fdef').kp_admin_session, 'abc/def');
});

test('malformed cookie encoding is ignored safely', () => {
  assert.doesNotThrow(() => parseCookies('kp_admin_session=%'));
  assert.equal(parseCookies('kp_admin_session=%').kp_admin_session, '');
});

test('session expires exactly after eight hours', () => {
  const startedAt = 1_000;
  const token = createSession('khonjparvaz', startedAt);
  assert.deepEqual(getSession(token, startedAt + 8 * 60 * 60 * 1000 - 1), { username: 'khonjparvaz' });
  assert.equal(getSession(token, startedAt + 8 * 60 * 60 * 1000), null);
});

test('login rate limiter allows eight attempts then blocks', () => {
  const ip = 'test-' + crypto.randomBytes(8).toString('hex');
  for (let i = 0; i < 8; i++) assert.equal(rateLimitKey(ip).allowed, true);
  assert.equal(rateLimitKey(ip).allowed, false);
});
