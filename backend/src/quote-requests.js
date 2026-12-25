'use strict';

const crypto = require('node:crypto');

const PHONE_RE = /^(?:09\d{9}|\+989\d{9})$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function normalizePhone(value) {
  if (typeof value !== 'string') return null;
  const phone = value.replace(/[\s()-]/g, '');
  if (!PHONE_RE.test(phone)) return null;
  return phone.startsWith('+98') ? '0' + phone.slice(3) : phone;
}

function validIsoDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const date = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function trackingCodeHash(code) {
  return crypto.createHash('sha256').update(String(code)).digest('hex');
}

function createTrackingCode() {
  return 'KP-' + crypto.randomBytes(16).toString('hex').toUpperCase();
}

function validateQuoteInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const phone = normalizePhone(body.phone);
  const origin = typeof body.origin === 'string' ? body.origin.trim() : '';
  const destination = typeof body.destination === 'string' ? body.destination.trim() : '';
  const departureDate = body.departureDate;
  const returnDate = body.returnDate || null;
  const passengers = Number(body.passengers);
  if (!phone || !origin || !destination || origin.length > 100 || destination.length > 100 ||
      origin.toLocaleLowerCase() === destination.toLocaleLowerCase() ||
      !validIsoDate(departureDate) || !Number.isInteger(passengers) || passengers < 1 || passengers > 9 ||
      !['one', 'round'].includes(body.tripType) ||
      !['domestic', 'international'].includes(body.routeType) ||
      (body.tripType === 'round' && (!validIsoDate(returnDate) || returnDate <= departureDate)) ||
      (body.tripType === 'one' && returnDate)) return null;
  const originCode = typeof body.originCode === 'string' && /^[A-Z]{3}$/.test(body.originCode) ? body.originCode : null;
  const destinationCode = typeof body.destinationCode === 'string' && /^[A-Z]{3}$/.test(body.destinationCode) ? body.destinationCode : null;
  return { phone, origin, destination, departureDate, returnDate, passengers, tripType: body.tripType,
    routeType: body.routeType, originCode, destinationCode };
}

function createMemoryQuoteStore() {
  // Free staging-only store. Data is intentionally ephemeral and disappears on restart/redeploy.
  const rows = [];
  let nextId = 1;
  return {
    async create(input) {
      const trackingCode = createTrackingCode();
      const row = {
        id: nextId++, tracking_code_hash: trackingCodeHash(trackingCode), phone: input.phone,
        origin_text: input.origin, origin_code: input.originCode, destination_text: input.destination,
        destination_code: input.destinationCode, depart_date: input.departureDate,
        return_date: input.returnDate, passengers: input.passengers, trip_type: input.tripType,
        route_type: input.routeType, status: 'new', admin_reply: null,
        approved_price_toman: null, created_at: new Date().toISOString(), responded_at: null
      };
      rows.unshift(row);
      return { trackingCode, id: row.id, status: row.status, created_at: row.created_at };
    },
    async lookup(phone, trackingCode) {
      const normalizedPhone = normalizePhone(phone);
      if (!normalizedPhone || typeof trackingCode !== 'string' || !/^KP-[A-F0-9]{32}$/.test(trackingCode)) return null;
      const row = rows.find(item => item.phone === normalizedPhone &&
        item.tracking_code_hash === trackingCodeHash(trackingCode));
      if (!row) return null;
      return {
        origin: row.origin_text, destination: row.destination_text,
        departureDate: row.depart_date, returnDate: row.return_date,
        passengers: row.passengers, tripType: row.trip_type, routeType: row.route_type,
        status: row.status, adminReply: row.status === 'answered' ? row.admin_reply : null,
        approvedPriceToman: row.status === 'answered' ? row.approved_price_toman : null,
        createdAt: row.created_at, respondedAt: row.responded_at
      };
    },
    async list(status) {
      const allowed = ['new', 'in_review', 'answered', 'cancelled'];
      return rows.filter(row => !status || !allowed.includes(status) || row.status === status)
        .slice(0, 200).map(({ tracking_code_hash, ...row }) => ({ ...row }));
    },
    async reply(id, { status, adminReply, approvedPriceToman }) {
      if (!Number.isSafeInteger(Number(id)) || Number(id) <= 0 ||
          !['in_review', 'answered', 'cancelled'].includes(status) ||
          typeof adminReply !== 'string' || adminReply.length > 4000 ||
          (status === 'answered' && (!Number.isSafeInteger(approvedPriceToman) || approvedPriceToman < 0)) ||
          (status !== 'answered' && approvedPriceToman !== null)) return null;
      const row = rows.find(item => item.id === Number(id));
      if (!row) return null;
      row.status = status; row.admin_reply = adminReply;
      row.approved_price_toman = approvedPriceToman;
      row.responded_at = status === 'answered' ? new Date().toISOString() : null;
      return { id: row.id, status: row.status, responded_at: row.responded_at };
    },
    async close() { rows.length = 0; }
  };
}

function createQuoteStore(databaseUrl) {
  if (!databaseUrl) throw new Error('DATABASE_URL is not configured.');
  const { Pool } = require('pg');
  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
    max: Number(process.env.PG_POOL_MAX || 5),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000
  });

  return {
    async create(input) {
      const trackingCode = createTrackingCode();
      const values = [trackingCodeHash(trackingCode), input.phone, input.origin, input.originCode,
        input.destination, input.destinationCode, input.departureDate, input.returnDate,
        input.passengers, input.tripType, input.routeType];
      const result = await pool.query(
        `INSERT INTO quote_requests
          (tracking_code_hash, phone, origin_text, origin_code, destination_text, destination_code,
           depart_date, return_date, passengers, trip_type, route_type)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         RETURNING id, status, created_at`, values);
      return { trackingCode, ...result.rows[0] };
    },
    async lookup(phone, trackingCode) {
      const normalizedPhone = normalizePhone(phone);
      if (!normalizedPhone || typeof trackingCode !== 'string' ||
          !/^KP-[A-F0-9]{32}$/.test(trackingCode)) return null;
      const result = await pool.query(
        `SELECT tracking_code_hash, phone, origin_text, destination_text, depart_date, return_date,
                passengers, trip_type, route_type, status, admin_reply, approved_price_toman,
                created_at, responded_at
           FROM quote_requests
          WHERE tracking_code_hash = $1 AND phone = $2
          LIMIT 1`, [trackingCodeHash(trackingCode), normalizedPhone]);
      if (!result.rowCount) return null;
      const row = result.rows[0];
      // Never expose the stored phone or tracking-code digest to the customer.
      return {
        origin: row.origin_text, destination: row.destination_text,
        departureDate: row.depart_date, returnDate: row.return_date,
        passengers: row.passengers, tripType: row.trip_type, routeType: row.route_type,
        status: row.status,
        adminReply: row.status === 'answered' ? row.admin_reply : null,
        approvedPriceToman: row.status === 'answered' ? row.approved_price_toman : null,
        createdAt: row.created_at, respondedAt: row.responded_at
      };
    },
    async list(status) {
      const allowed = ['new', 'in_review', 'answered', 'cancelled'];
      const result = status && allowed.includes(status)
        ? await pool.query('SELECT id, phone, origin_text, destination_text, depart_date, return_date, passengers, trip_type, route_type, status, admin_reply, approved_price_toman, created_at, responded_at FROM quote_requests WHERE status = $1 ORDER BY created_at DESC LIMIT 200', [status])
        : await pool.query('SELECT id, phone, origin_text, destination_text, depart_date, return_date, passengers, trip_type, route_type, status, admin_reply, approved_price_toman, created_at, responded_at FROM quote_requests ORDER BY created_at DESC LIMIT 200');
      return result.rows;
    },
    async reply(id, { status, adminReply, approvedPriceToman }) {
      if (!Number.isSafeInteger(Number(id)) || Number(id) <= 0 ||
          !['in_review', 'answered', 'cancelled'].includes(status) ||
          typeof adminReply !== 'string' || adminReply.length > 4000 ||
          (status === 'answered' && (!Number.isSafeInteger(approvedPriceToman) || approvedPriceToman < 0)) ||
          (status !== 'answered' && approvedPriceToman !== null)) return null;
      const result = await pool.query(
        `UPDATE quote_requests
            SET status = $2, admin_reply = $3, approved_price_toman = $4,
                responded_at = CASE WHEN $2 = 'answered' THEN NOW() ELSE NULL END
          WHERE id = $1
          RETURNING id, status, responded_at`,
        [Number(id), status, adminReply, approvedPriceToman]);
      return result.rows[0] || null;
    },
    async close() { await pool.end(); }
  };
}

module.exports = { createQuoteStore, createMemoryQuoteStore, normalizePhone, validIsoDate, validateQuoteInput, createTrackingCode, trackingCodeHash };
