'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SUPPLIERS, hasHumanVerificationText, isTransactionAction, isSafeClickLabel } = require('../src/operator-agent');

test('only approved supplier origins are configured', () => {
  assert.deepEqual(Object.keys(SUPPLIERS).sort(), ['alibaba', 'irantkt', 'parto']);
  for (const supplier of Object.values(SUPPLIERS)) {
    assert.equal(new URL(supplier.loginUrl).protocol, 'https:');
  }
});

test('CAPTCHA and OTP indicators trigger a human attention state', () => {
  assert.equal(hasHumanVerificationText('Please complete the CAPTCHA'), true);
  assert.equal(hasHumanVerificationText('رمز یک بار مصرف را وارد کنید'), true);
  assert.equal(hasHumanVerificationText('Select a flight and continue'), false);
});

test('browser action policy blocks transactions and allows only safe click labels', () => {
  assert.equal(isTransactionAction('POST /supplier/checkout'), true);
  assert.equal(isTransactionAction('خرید بلیط'), true);
  assert.equal(isSafeClickLabel('جستجوی پرواز'), true);
  assert.equal(isSafeClickLabel('Purchase'), false);
});

test('browser operator stays disabled unless explicitly enabled', async () => {
  const previous = process.env.OPERATOR_BROWSER_ENABLED;
  delete process.env.OPERATOR_BROWSER_ENABLED;
  try {
    await assert.rejects(
      require('../src/operator-agent').startSupplierSession({ supplier: 'parto', username: 'test', password: 'test' }),
      /هنوز روی سرور فعال نشده/
    );
  } finally {
    if (previous === undefined) delete process.env.OPERATOR_BROWSER_ENABLED;
    else process.env.OPERATOR_BROWSER_ENABLED = previous;
  }
});

test('unknown supplier is rejected before browser launch', async () => {
  const previous = process.env.OPERATOR_BROWSER_ENABLED;
  process.env.OPERATOR_BROWSER_ENABLED = 'true';
  try {
    await assert.rejects(
      require('../src/operator-agent').startSupplierSession({ supplier: 'unknown', username: 'test', password: 'test' }),
      /تأمین‌کننده ناشناخته/
    );
  } finally {
    if (previous === undefined) delete process.env.OPERATOR_BROWSER_ENABLED;
    else process.env.OPERATOR_BROWSER_ENABLED = previous;
  }
});
