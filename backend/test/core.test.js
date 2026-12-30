'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { toToman } = require('../src/currency');
const { calculateCustomerPrice } = require('../src/pricing');
const { rankFlights } = require('../src/ranking');
const { searchAcrossSuppliers } = require('../src/search');

test('converts rial to toman and leaves toman unchanged', () => {
  assert.equal(toToman(5_000_000, 'IRR'), 500_000);
  assert.equal(toToman(500_000, 'IRT'), 500_000);
  assert.throws(() => toToman(101, 'IRR'), RangeError);
});

test('domestic commission fills only the gap to minimum profit', () => {
  const low = calculateCustomerPrice({ baseFareToman: 8_000_000, commissionToman: 300_000, routeType: 'domestic' });
  assert.equal(low.topUpToman, 200_000);
  assert.equal(low.totalProfitToman, 500_000);
  const high = calculateCustomerPrice({ baseFareToman: 8_000_000, commissionToman: 600_000, routeType: 'domestic' });
  assert.equal(high.topUpToman, 0);
  assert.equal(high.totalProfitToman, 600_000);
});

test('international commission is counted once against selected target', () => {
  const result = calculateCustomerPrice({
    baseFareToman: 20_000_000, commissionToman: 300_000,
    routeType: 'international', internationalTargetToman: 1_000_000
  });
  assert.equal(result.topUpToman, 700_000);
  assert.equal(result.targetProfitToman, 1_000_000);
  assert.equal(result.totalProfitToman, 1_000_000);
  assert.equal(result.customerPriceToman, 20_700_000);
  assert.equal(result.gatewayFeeToman, 0);
  assert.equal(result.amountDueToman, 20_700_000);
});

test('gateway fee is itemized and does not change the target agency profit', () => {
  const result = calculateCustomerPrice({
    baseFareToman: 20_000_000, commissionToman: 300_000,
    routeType: 'international', gatewayFeeBps: 100, gatewayFeeFixedToman: 2_000
  });
  assert.equal(result.topUpToman, 1_200_000);
  assert.equal(result.targetProfitToman, 1_500_000);
  assert.equal(result.totalProfitToman, 1_500_000);
  assert.equal(result.gatewayFeeToman, 214_000);
  assert.equal(result.amountDueToman, 21_414_000);
});

test('international target outside policy is rejected', () => {
  assert.throws(() => calculateCustomerPrice({
    baseFareToman: 10, routeType: 'international', internationalTargetToman: 2_500_000
  }), RangeError);
});

test('pricing rejects amounts beyond the safe integer range', () => {
  assert.throws(() => calculateCustomerPrice({
    baseFareToman: Number.MAX_SAFE_INTEGER, routeType: 'domestic'
  }), RangeError);
});

test('best ranking favors lower combined price, duration and stops', () => {
  const flights = [
    { id: 'A', customerPriceToman: 10_000, durationMinutes: 300, stops: 2 },
    { id: 'B', customerPriceToman: 12_000, durationMinutes: 100, stops: 0 }
  ];
  assert.equal(rankFlights(flights, 'best')[0].id, 'B');
  assert.equal(rankFlights(flights, 'cheapest')[0].id, 'A');
});

test('supplier failure does not block other suppliers', async () => {
  const adapters = [
    { id: 'broken', async search() { throw new Error('offline'); } },
    { id: 'working', async search() { return []; } }
  ];
  const result = await searchAcrossSuppliers({ query: {}, adapters, timeoutMs: 200 });
  assert.equal(result.suppliers.broken.status, 'error');
  assert.equal(result.suppliers.working.status, 'ok');
});

test('supplier timeout returns without waiting for slow source', async () => {
  const slow = { id: 'slow', async search() { await new Promise(r => setTimeout(r, 80)); return []; } };
  const result = await searchAcrossSuppliers({ query: {}, adapters: [slow], timeoutMs: 10 });
  assert.equal(result.suppliers.slow.status, 'timeout');
});
