'use strict';

const INTERNAL_TARGET = 500_000;
const INTERNATIONAL_MIN = 1_000_000;
const INTERNATIONAL_MAX = 2_000_000;
const INTERNATIONAL_DEFAULT = 1_500_000;

function calculateCustomerPrice({
  baseFareToman,
  commissionToman = 0,
  routeType,
  internationalTargetToman = INTERNATIONAL_DEFAULT,
  gatewayFeeBps = 0,
  gatewayFeeFixedToman = 0
}) {
  for (const [name, value] of Object.entries({ baseFareToman, commissionToman, gatewayFeeBps, gatewayFeeFixedToman })) {
    if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(name + ' must be a non-negative safe integer');
  }
  if (gatewayFeeBps > 10000) throw new RangeError('gatewayFeeBps must not exceed 10000');

  let targetProfitToman;
  if (routeType === 'domestic') {
    targetProfitToman = INTERNAL_TARGET;
  } else if (routeType === 'international') {
    targetProfitToman = internationalTargetToman;
    if (!Number.isSafeInteger(targetProfitToman) || targetProfitToman < INTERNATIONAL_MIN || targetProfitToman > INTERNATIONAL_MAX) {
      throw new RangeError('International target must be between 1,000,000 and 2,000,000 toman');
    }
  } else {
    throw new TypeError('routeType must be domestic or international');
  }

  const topUpToman = Math.max(0, targetProfitToman - commissionToman);
  const totalProfitToman = commissionToman + topUpToman;
  const customerPriceToman = baseFareToman + topUpToman;
  if (!Number.isSafeInteger(customerPriceToman)) throw new RangeError('Customer price exceeds the safe integer range');
  const percentageFee = (BigInt(customerPriceToman) * BigInt(gatewayFeeBps) + 9999n) / 10000n;
  const gatewayFeeBig = BigInt(gatewayFeeFixedToman) + percentageFee;
  const amountDueBig = BigInt(customerPriceToman) + gatewayFeeBig;
  if (gatewayFeeBig > BigInt(Number.MAX_SAFE_INTEGER) || amountDueBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('Payment amount exceeds the safe integer range');
  }
  const gatewayFeeToman = Number(gatewayFeeBig);
  return Object.freeze({
    baseFareToman,
    commissionToman,
    targetProfitToman,
    topUpToman,
    totalProfitToman,
    customerPriceToman,
    gatewayFeeToman,
    amountDueToman: Number(amountDueBig)
  });
}

module.exports = { calculateCustomerPrice, INTERNAL_TARGET, INTERNATIONAL_MIN, INTERNATIONAL_MAX, INTERNATIONAL_DEFAULT };
