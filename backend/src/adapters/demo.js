'use strict';

// Synthetic data for local development only. Never represents live inventory or prices.
const demoOffers = [
  {
    id: 'DEMO-001', origin: 'THR', destination: 'SYZ',
    departureAt: '2027-01-15T08:00:00+03:30', arrivalAt: '2027-01-15T09:30:00+03:30',
    airline: 'نمونه ایر', durationMinutes: 90, stops: 0,
    baseFare: 12_000_000, commission: 0, currencyUnit: 'IRT',
    routeType: 'domestic', isDemo: true
  },
  {
    id: 'DEMO-002', origin: 'THR', destination: 'SYZ',
    departureAt: '2027-01-15T11:00:00+03:30', arrivalAt: '2027-01-15T13:00:00+03:30',
    airline: 'پرواز آزمایشی', durationMinutes: 120, stops: 1,
    baseFare: 11_500_000, commission: 200_000, currencyUnit: 'IRT',
    routeType: 'domestic', isDemo: true
  }
];

const demoAdapter = {
  id: 'demo',
  isDemo: true,
  async search(query) {
    return demoOffers.filter(o =>
      (!query.departureDate || o.departureAt.slice(0, 10) === query.departureDate) &&
      (!query.origin || o.origin.toLowerCase() === String(query.origin).toLowerCase()) &&
      (!query.destination || o.destination.toLowerCase() === String(query.destination).toLowerCase())
    );
  }
};

module.exports = { demoAdapter };
