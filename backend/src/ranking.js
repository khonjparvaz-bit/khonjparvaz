'use strict';

function rankFlights(flights, mode = 'cheapest') {
  if (mode === 'cheapest') return [...flights].sort((a, b) => a.customerPriceToman - b.customerPriceToman);
  if (mode !== 'best') throw new TypeError('sort must be cheapest or best');
  if (flights.length < 2) return [...flights];

  const values = flights.map(f => ({
    price: f.customerPriceToman,
    duration: f.durationMinutes,
    stops: f.stops
  }));
  const ranges = ['price', 'duration', 'stops'].map(key => {
    const nums = values.map(v => v[key]);
    return { key, min: Math.min(...nums), max: Math.max(...nums) };
  });
  const score = flight => ranges.reduce((sum, r) => {
    const value = flight[r.key === 'price' ? 'customerPriceToman' : r.key === 'duration' ? 'durationMinutes' : 'stops'];
    const normalized = r.max === r.min ? 0 : (value - r.min) / (r.max - r.min);
    const weight = r.key === 'price' ? 0.45 : r.key === 'duration' ? 0.35 : 0.20;
    return sum + normalized * weight;
  }, 0);
  return [...flights].sort((a, b) => score(a) - score(b));
}

module.exports = { rankFlights };
