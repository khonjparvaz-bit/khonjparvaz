'use strict';

const { toToman } = require('./currency');
const { calculateCustomerPrice } = require('./pricing');
const { rankFlights } = require('./ranking');

function normalizeOffer(offer, supplier) {
  const baseFareToman = toToman(offer.baseFare, offer.currencyUnit);
  const commissionToman = toToman(offer.commission || 0, offer.currencyUnit);
  const price = calculateCustomerPrice({
    baseFareToman,
    commissionToman,
    routeType: offer.routeType,
    internationalTargetToman: offer.internationalTargetToman
  });
  if (!offer.id || !offer.origin || !offer.destination || !offer.departureAt || !offer.arrivalAt) {
    throw new TypeError('Supplier offer is missing required flight fields');
  }
  if (!Number.isSafeInteger(offer.durationMinutes) || offer.durationMinutes < 0 ||
      !Number.isSafeInteger(offer.stops) || offer.stops < 0) {
    throw new TypeError('Invalid duration or stop count');
  }
  return Object.freeze({
    id: String(offer.id),
    supplier,
    origin: String(offer.origin),
    destination: String(offer.destination),
    departureAt: offer.departureAt,
    arrivalAt: offer.arrivalAt,
    airline: offer.airline || 'نامشخص',
    durationMinutes: offer.durationMinutes,
    stops: offer.stops,
    currencyUnitReceived: offer.currencyUnit,
    supplierBaseFareRaw: offer.baseFare,
    baseFareToman: price.baseFareToman,
    commissionToman: price.commissionToman,
    topUpToman: price.topUpToman,
    totalProfitToman: price.totalProfitToman,
    customerPriceToman: price.customerPriceToman,
    gatewayFeeToman: price.gatewayFeeToman,
    amountDueToman: price.amountDueToman,
    rules: offer.rules || null,
    isDemo: Boolean(offer.isDemo)
  });
}

async function searchAcrossSuppliers({ query, adapters, timeoutMs = 7000, sort = 'cheapest', onLateResult = () => {} }) {
  if (!Array.isArray(adapters) || adapters.length === 0) throw new TypeError('At least one supplier adapter is required');
  const results = [];
  const statuses = {};
  const tasks = adapters.map(adapter => new Promise(resolve => {
    let settled = false;
    let timedOut = false;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      statuses[adapter.id] = { status: 'timeout' };
      controller.abort();
      resolve();
    }, timeoutMs);

    Promise.resolve()
      .then(() => adapter.search(query, { signal: controller.signal }))
      .then(offers => {
        const normalized = (offers || []).map(offer => normalizeOffer(offer, adapter.id));
        if (timedOut) {
          if (normalized.length) onLateResult(normalized);
          statuses[adapter.id] = { status: 'late', count: normalized.length };
          return;
        }
        if (!settled) {
          results.push(...normalized);
          statuses[adapter.id] = { status: 'ok', count: normalized.length };
        }
      })
      .catch(error => {
        statuses[adapter.id] = { status: timedOut ? 'timeout' : 'error', message: String(error.message || error).slice(0, 180) };
      })
      .finally(() => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      });
  }));

  await Promise.all(tasks);
  return {
    results: rankFlights(results, sort),
    suppliers: statuses,
    sort,
    currency: 'IRT',
    dataMode: adapters.every(a => a.isDemo) ? 'demo' : 'supplier'
  };
}

module.exports = { normalizeOffer, searchAcrossSuppliers };
