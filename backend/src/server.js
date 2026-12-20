'use strict';

const http = require('node:http');
const { demoAdapter } = require('./adapters/demo');
const { searchAcrossSuppliers } = require('./search');

const PORT = Number(process.env.PORT || 8787);
const MAX_BODY_BYTES = 16 * 1024;

function send(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  res.end(JSON.stringify(payload));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); } catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    return send(res, 200, { ok: true, service: 'khonjparvaz-search-core' });
  }
  if (req.method !== 'POST' || req.url !== '/api/flights/search') {
    return send(res, 404, { error: 'Not found' });
  }
  try {
    const body = await readJson(req);
    if (!body.origin || !body.destination || !body.departureDate) {
      return send(res, 400, { error: 'origin, destination and departureDate are required' });
    }
    const result = await searchAcrossSuppliers({
      query: body,
      adapters: [demoAdapter],
      timeoutMs: 2500,
      sort: body.sort === 'best' ? 'best' : 'cheapest'
    });
    return send(res, 200, {
      ...result,
      warning: 'DEMO DATA ONLY — not live availability, not a quote, and not bookable.'
    });
  } catch (error) {
    return send(res, 400, { error: error.message || 'Bad request' });
  }
});

server.listen(PORT, () => {
  process.stdout.write('Khonj Parvaz search core listening on ' + PORT + '\\n');
});
