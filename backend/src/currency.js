'use strict';

const UNITS = Object.freeze({ IRR: 'IRR', IRT: 'IRT' });

function toToman(amount, unit) {
  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw new TypeError('amount must be a non-negative safe integer');
  }
  if (unit === UNITS.IRT) return amount;
  if (unit === UNITS.IRR) {
    if (amount % 10 !== 0) throw new RangeError('IRR amount must be divisible by 10 for whole-toman conversion');
    return amount / 10;
  }
  throw new TypeError('Unsupported supplier currency unit');
}

module.exports = { UNITS, toToman };
