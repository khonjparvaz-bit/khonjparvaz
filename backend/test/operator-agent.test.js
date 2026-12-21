'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SUPPLIERS } = require('../src/operator-agent');

test('only approved supplier origins are configured', () => {
  assert.deepEqual(Object.keys(SUPPLIERS).sort(), ['alibaba', 'irantkt', 'parto']);
  for (const supplier of Object.values(SUPPLIERS)) {
    assert.equal(new URL(supplier.loginUrl).protocol, 'https:');
  }
});
