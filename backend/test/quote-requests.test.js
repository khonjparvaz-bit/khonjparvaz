'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizePhone, validIsoDate, validateQuoteInput, createTrackingCode, trackingCodeHash
} = require('../src/quote-requests');

test('normalizes Iranian mobile numbers without exposing alternate formats', () => {
  assert.equal(normalizePhone('09199196686'), '09199196686');
  assert.equal(normalizePhone('+989199196686'), '09199196686');
  assert.equal(normalizePhone('0919 919 6686'), '09199196686');
  assert.equal(normalizePhone('12345'), null);
});

test('accepts only real ISO calendar dates', () => {
  assert.equal(validIsoDate('2027-01-31'), true);
  assert.equal(validIsoDate('2027-02-29'), false);
  assert.equal(validIsoDate('31-01-2027'), false);
});

test('creates a high-entropy tracking code and stores only a digest', () => {
  const first = createTrackingCode();
  const second = createTrackingCode();
  assert.match(first, /^KP-[A-F0-9]{32}$/);
  assert.notEqual(first, second);
  assert.equal(trackingCodeHash(first).length, 64);
  assert.notEqual(trackingCodeHash(first), first);
});

test('validates a one-way quote request', () => {
  const result = validateQuoteInput({
    phone: '09199196686', origin: 'تهران', destination: 'استانبول',
    departureDate: '2027-01-31', passengers: 2, tripType: 'one',
    routeType: 'international'
  });
  assert.equal(result.phone, '09199196686');
  assert.equal(result.returnDate, null);
  assert.equal(result.passengers, 2);
});

test('rejects invalid quote routes, dates, and passenger counts', () => {
  const base = {
    phone: '09199196686', origin: 'تهران', destination: 'استانبول',
    departureDate: '2027-01-31', passengers: 2, tripType: 'one',
    routeType: 'international'
  };
  assert.equal(validateQuoteInput({ ...base, destination: 'تهران' }), null);
  assert.equal(validateQuoteInput({ ...base, departureDate: '2027-02-30' }), null);
  assert.equal(validateQuoteInput({ ...base, passengers: 10 }), null);
  assert.equal(validateQuoteInput({ ...base, tripType: 'round', returnDate: '2027-01-30' }), null);
});
