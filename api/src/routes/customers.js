// src1/backend/routes/customers.js
import { Router } from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { q } from '../db.js';
import { sanitizePhoneNumber } from '../utils/helpers.js';

export const customersRouter = Router();

// ─── PSGC data directory resolution (ESM) ───────────────────────────────────
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DATA_DIR = path.join(__dirname, '..', 'data');
const BARANGAYS_FILE = path.join(DATA_DIR, 'barangay.json');
const MUNICIPALITIES_FILE = path.join(DATA_DIR, 'city.json');

// ─── Lazy caches + indexes ──────────────────────────────────────────────────
let _barangays = null;
let _municipalities = null;

let _barangaysByCity = null;
let _barangaysByCode = null;
let _municipalitiesByCode = null;
let _municipalitiesByRegion = null;

function readJsonArray(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`PSGC data file not found: ${filePath}`);
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error(`PSGC data file is not a JSON array: ${filePath}`);
  }
  return parsed;
}

function loadBarangays() {
  if (_barangays) return _barangays;
  _barangays = readJsonArray(BARANGAYS_FILE);

  _barangaysByCity = new Map();
  _barangaysByCode = new Map();

  for (const b of _barangays) {
    const city = String(b.citymunCode ?? '').trim();
    const code = String(b.brgyCode ?? '').trim();
    if (city) {
      if (!_barangaysByCity.has(city)) _barangaysByCity.set(city, []);
      _barangaysByCity.get(city).push(b);
    }
    if (code) _barangaysByCode.set(code, b);
  }

  for (const list of _barangaysByCity.values()) {
    list.sort((a, b) =>
      String(a.brgyDesc ?? '').localeCompare(String(b.brgyDesc ?? ''))
    );
  }
  return _barangays;
}

function loadMunicipalities() {
  if (_municipalities) return _municipalities;
  _municipalities = readJsonArray(MUNICIPALITIES_FILE);

  _municipalitiesByCode = new Map();
  _municipalitiesByRegion = new Map();

  for (const m of _municipalities) {
    const code = String(m.city_code ?? '').trim();
    const region = String(m.region_desc ?? '').trim();
    if (code) _municipalitiesByCode.set(code, m);
    if (region) {
      if (!_municipalitiesByRegion.has(region)) {
        _municipalitiesByRegion.set(region, []);
      }
      _municipalitiesByRegion.get(region).push(m);
    }
  }

  for (const list of _municipalitiesByRegion.values()) {
    list.sort((a, b) =>
      String(a.city_name ?? '').localeCompare(String(b.city_name ?? ''))
    );
  }
  return _municipalities;
}

// ═══════════════════════════════════════════════════════════════════════════
// TYPE COERCION HELPERS  ← the actual fix
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Coerce a value into an integer that Postgres will accept for INTEGER
 * columns. Handles booleans, numeric strings, null, undefined.
 *
 *  true     → 1
 *  false    → 0
 *  "true"   → 1
 *  "false"  → 0
 *  "1"      → 1
 *  1.5      → 2
 *  null     → null
 *  undefined→ null
 */
function toInt(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return null;
    return Math.trunc(value);
  }
  const s = String(value).trim().toLowerCase();
  if (s === '' || s === 'null' || s === 'undefined') return null;
  if (s === 'true' || s === 'yes' || s === 'y') return 1;
  if (s === 'false' || s === 'no' || s === 'n') return 0;
  const n = Number(s);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

/**
 * Coerce a value into a float (or null). Use for lat/lng columns.
 */
function toFloat(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  const s = String(value).trim();
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/**
 * Coerce a value into a string or null (trims empty).
 */
function toStr(value) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  return s === '' ? null : s;
}

/**
 * Coerce metadata into a JSON string Postgres can bind to a JSON/JSONB column.
 * If it's already a string, keep it. If it's an object/array, stringify.
 */
function toJson(value) {
  if (value === undefined) return null;
  if (value === null) return null;
  if (typeof value === 'string') {
    const s = value.trim();
    return s === '' ? null : s;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

// ─── Helpers (customers) ────────────────────────────────────────────────────

const JSONB_FIELDS = new Set(['metadata']);
const INT_FIELDS = new Set(['is_subscribed']);
const FLOAT_FIELDS = new Set(['latitude', 'longitude']);

function coerceValue(key, value) {
  if (JSONB_FIELDS.has(key)) return toJson(value);
  if (INT_FIELDS.has(key)) return toInt(value);
  if (FLOAT_FIELDS.has(key)) return toFloat(value);
  return value;
}

function pickAllowed(body, allowed) {
  const updates = [];
  const values = [];
  let i = 1;
  for (const key of allowed) {
    if (!(key in body)) continue;
    updates.push(`${key} = $${i++}`);
    values.push(coerceValue(key, body[key]));
  }
  return { updates, values, nextIndex: i };
}

// ═══════════════════════════════════════════════════════════════════════════
// PSGC ROUTES — declared BEFORE /customers/:id
// ═══════════════════════════════════════════════════════════════════════════

customersRouter.get('/customers/psgc/regions', (req, res) => {
  try {
    const all = loadMunicipalities();
    const seen = new Map();
    for (const m of all) {
      const code = String(m.region_desc ?? '').trim();
      if (code && !seen.has(code)) seen.set(code, { region_code: code });
    }
    const data = Array.from(seen.values()).sort((a, b) =>
      a.region_code.localeCompare(b.region_code)
    );
    res.json({ count: data.length, data });
  } catch (err) {
    console.error('[PSGC] regions error:', err);
    res.status(500).json({ error: err.message || 'Failed to load regions' });
  }
});

customersRouter.get('/customers/psgc/municipalities', (req, res) => {
  try {
    const all = loadMunicipalities();
    const regionCode = String(req.query.region_code ?? '').trim();
    const provinceCode = String(req.query.province_code ?? '').trim();
    const search = String(req.query.q ?? '').trim().toLowerCase();
    const limit = Math.min(Number(req.query.limit) || 500, 2000);

    let rows = all;
    if (regionCode) {
      rows = rows.filter(
        (m) => String(m.region_desc ?? '').trim() === regionCode
      );
    }
    if (provinceCode) {
      rows = rows.filter(
        (m) => String(m.province_code ?? '').trim() === provinceCode
      );
    }
    if (search) {
      rows = rows.filter((m) =>
        String(m.city_name ?? '').toLowerCase().includes(search)
      );
    }

    const data = rows.slice(0, limit);
    res.json({ count: data.length, total: rows.length, data });
  } catch (err) {
    console.error('[PSGC] municipalities error:', err);
    res
      .status(500)
      .json({ error: err.message || 'Failed to load municipalities' });
  }
});

customersRouter.get('/customers/psgc/municipalities/:code', (req, res) => {
  try {
    loadMunicipalities();
    const code = String(req.params.code ?? '').trim();
    const row = _municipalitiesByCode.get(code);
    if (!row) return res.status(404).json({ error: 'Municipality not found' });
    res.json(row);
  } catch (err) {
    console.error('[PSGC] municipality by code error:', err);
    res
      .status(500)
      .json({ error: err.message || 'Failed to load municipality' });
  }
});

customersRouter.get('/customers/psgc/barangays', (req, res) => {
  try {
    const all = loadBarangays();
    const cityCode = String(req.query.city_code ?? '').trim();
    const provinceCode = String(req.query.province_code ?? '').trim();
    const regionCode = String(req.query.region_code ?? '').trim();
    const search = String(req.query.q ?? '').trim().toLowerCase();
    const limit = Math.min(Number(req.query.limit) || 500, 5000);

    // Fast path
    if (cityCode && !provinceCode && !regionCode && !search) {
      const list = _barangaysByCity.get(cityCode) ?? [];
      const data = list.slice(0, limit);
      return res.json({ count: data.length, total: list.length, data });
    }

    let rows = all;
    if (cityCode) {
      rows = rows.filter(
        (b) => String(b.citymunCode ?? '').trim() === cityCode
      );
    }
    if (provinceCode) {
      rows = rows.filter((b) => String(b.provCode ?? '').trim() === provinceCode);
    }
    if (regionCode) {
      rows = rows.filter(
        (b) => String(b.region_code ?? '').trim() === regionCode
      );
    }
    if (search) {
      rows = rows.filter((b) =>
        String(b.brgyDesc ?? '').toLowerCase().includes(search)
      );
    }

    const data = rows.slice(0, limit);
    res.json({ count: data.length, total: rows.length, data });
  } catch (err) {
    console.error('[PSGC] barangays error:', err);
    res.status(500).json({ error: err.message || 'Failed to load barangays' });
  }
});

customersRouter.get('/customers/psgc/barangays/:code', (req, res) => {
  try {
    loadBarangays();
    const code = String(req.params.code ?? '').trim();
    const row = _barangaysByCode.get(code);
    if (!row) return res.status(404).json({ error: 'Barangay not found' });
    res.json(row);
  } catch (err) {
    console.error('[PSGC] barangay by code error:', err);
    res.status(500).json({ error: err.message || 'Failed to load barangay' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// ADDRESSES CRUD — declared BEFORE /customers/:id to avoid shadowing
// ═══════════════════════════════════════════════════════════════════════════

/**
 * GET /api/customers/addresses/:id   ← must be before /customers/:id
 */
customersRouter.get('/customers/addresses/:id', async (req, res, next) => {
  try {
    const rows = await q(
      `SELECT * FROM addresses WHERE id = $1 AND deleted_at IS NULL`,
      [req.params.id]
    );
    if (!rows[0]) {
      return res.status(404).json({ error: 'Address not found' });
    }
    res.json(rows[0]);
  } catch (e) {
    next(e);
  }
});

/**
 * PATCH /api/customers/addresses/:id
 */
customersRouter.patch('/customers/addresses/:id', async (req, res, next) => {
  try {
    const allowed = [
      'label',
      'address',
      'landmark',
      'municipality',
      'barangay',
      'latitude',
      'longitude',
      'is_default',
      'metadata',
    ];

    const { updates, values, nextIndex } = pickAllowed(req.body, allowed);

    if (!updates.length) {
      return res.status(400).json({ error: 'No valid fields to update' });
    }

    const i = nextIndex;
    updates.push(`updated_at = $${i++}`);
    values.push(Date.now());
    values.push(req.params.id);

    if (req.body.is_default === true) {
      const existing = await q(
        `SELECT customer_id FROM addresses WHERE id = $1 AND deleted_at IS NULL`,
        [req.params.id]
      );
      if (existing[0]) {
        await q(
          `UPDATE addresses SET is_default = false, updated_at = $1
           WHERE customer_id = $2 AND id != $3 AND deleted_at IS NULL`,
          [Date.now(), existing[0].customer_id, req.params.id]
        );
      }
    }

    const rows = await q(
      `UPDATE addresses
         SET ${updates.join(', ')}
       WHERE id = $${i} AND deleted_at IS NULL
       RETURNING *`,
      values
    );

    if (!rows[0]) {
      return res.status(404).json({ error: 'Address not found' });
    }

    res.json(rows[0]);
  } catch (e) {
    next(e);
  }
});

/**
 * DELETE /api/customers/addresses/:id
 */
customersRouter.delete('/customers/addresses/:id', async (req, res, next) => {
  try {
    const now = Date.now();
    const rows = await q(
      `UPDATE addresses
         SET deleted_at = $1, updated_at = $1
       WHERE id = $2 AND deleted_at IS NULL
       RETURNING *`,
      [now, req.params.id]
    );

    if (!rows[0]) {
      return res.status(404).json({ error: 'Address not found' });
    }

    res.json({ message: 'Address deleted', id: req.params.id });
  } catch (e) {
    next(e);
  }
});

/**
 * GET /api/customers/:customerId/addresses
 */
customersRouter.get(
  '/customers/:customerId/addresses',
  async (req, res, next) => {
    try {
      const rows = await q(
        `SELECT * FROM addresses
         WHERE customer_id = $1 AND deleted_at IS NULL
         ORDER BY is_default DESC, created_at DESC`,
        [req.params.customerId]
      );
      res.json(rows);
    } catch (e) {
      next(e);
    }
  }
);

/**
 * POST /api/customers/:customerId/addresses
 */
customersRouter.post(
  '/customers/:customerId/addresses',
  async (req, res, next) => {
    try {
      const { customerId } = req.params;
      const {
        id,
        label,
        address,
        landmark,
        municipality,
        barangay,
        latitude,
        longitude,
        is_default,
        metadata,
      } = req.body;

      if (!id) {
        return res.status(400).json({ error: 'id is required' });
      }
      if (!address || !municipality || !barangay) {
        return res.status(400).json({
          error: 'address, municipality, and barangay are required',
        });
      }

      const customer = await q(
        `SELECT id FROM customers WHERE id = $1 AND deleted_at IS NULL`,
        [customerId]
      );
      if (!customer[0]) {
        return res.status(404).json({ error: 'Customer not found' });
      }

      const now = Date.now();
      const isDefaultInt = toInt(is_default) ?? 0;

      if (isDefaultInt === 1) {
        await q(
          `UPDATE addresses SET is_default = false, updated_at = $1
           WHERE customer_id = $2 AND deleted_at IS NULL`,
          [now, customerId]
        );
      }

      const rows = await q(
        `INSERT INTO addresses
           (id, customer_id, label, address, landmark, municipality, barangay,
            latitude, longitude, is_default, metadata, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         RETURNING *`,
        [
          id,
          customerId,
          toStr(label),
          toStr(address),
          toStr(landmark),
          toStr(municipality),
          toStr(barangay),
          toFloat(latitude),
          toFloat(longitude),
          isDefaultInt,           // ← INTEGER, not boolean
          toJson(metadata ?? {}),
          now,
          now,
        ]
      );

      res.status(201).json(rows[0]);
    } catch (e) {
      next(e);
    }
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// CUSTOMERS CRUD
// ═══════════════════════════════════════════════════════════════════════════

/**
 * GET /api/customers
 */
customersRouter.get('/customers', async (req, res, next) => {
  try {
    const { status, search, limit = 50, offset = 0 } = req.query;

    const conditions = ['deleted_at IS NULL'];
    const values = [];
    let i = 1;

    if (status) {
      conditions.push(`status = $${i++}`);
      values.push(status);
    }

    if (search) {
      conditions.push(
        `(first_name ILIKE $${i} OR last_name ILIKE $${i} OR phone ILIKE $${i} OR email ILIKE $${i})`
      );
      values.push(`%${search}%`);
      i++;
    }

    values.push(Number(limit), Number(offset));

    const rows = await q(
      `SELECT * FROM customers
       WHERE ${conditions.join(' AND ')}
       ORDER BY created_at DESC
       LIMIT $${i++} OFFSET $${i}`,
      values
    );

    res.json(rows);
  } catch (e) {
    next(e);
  }
});

/**
 * GET /api/customers/:id
 */
customersRouter.get('/customers/:id', async (req, res, next) => {
  try {
    const rows = await q(
      `SELECT * FROM customers WHERE id = $1 AND deleted_at IS NULL`,
      [req.params.id]
    );

    if (!rows[0]) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    const addresses = await q(
      `SELECT * FROM addresses
       WHERE customer_id = $1 AND deleted_at IS NULL
       ORDER BY is_default DESC, created_at DESC`,
      [req.params.id]
    );

    res.json({ ...rows[0], addresses });
  } catch (e) {
    next(e);
  }
});

/**
 * POST /api/customers
 */
customersRouter.post('/customers', async (req, res, next) => {
  try {
    const {
      id,
      first_name,
      last_name,
      phone,
      email,
      note,
      status = 'active',
      is_subscribed,
      metadata,
      addresses = [],
    } = req.body;

    if (!id) {
      return res.status(400).json({ error: 'id is required' });
    }

    const now = Date.now();

    // ← Critical: coerce is_subscribed to 0/1 INTEGER, metadata to JSON string
    const isSubscribedInt = toInt(is_subscribed) ?? 0;

    const rows = await q(
      `INSERT INTO customers
         (id, first_name, last_name, phone, email, note, status,
          is_subscribed, metadata, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING *`,
      [
        id,
        toStr(first_name),
        toStr(last_name),
        toStr(sanitizePhoneNumber(phone)),
        toStr(email),
        toStr(note),
        status,
        isSubscribedInt,        // ← INTEGER, not boolean
        toJson(metadata ?? {}), // ← JSON string
        now,
        now,
      ]
    );

    if (addresses.length) {
      for (const addr of addresses) {
        if (!addr?.id) continue;

        const isDefaultInt = toInt(addr.is_default) ?? 0;

        // If this address is default, clear others for this customer first
        if (isDefaultInt === 1) {
          await q(
            `UPDATE addresses SET is_default = $1, updated_at = $2
             WHERE customer_id = $3 AND deleted_at IS NULL`,
            [0, now, id]
          );
        }
console.log(isDefaultInt, addr.is_default, 'derf')
        await q(
          `INSERT INTO addresses
             (id, customer_id, label, address, landmark, municipality, barangay,
              latitude, longitude, is_default, metadata, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
          [
            addr.id,
            id,
            toStr(addr.label),
            toStr(addr.address),
            toStr(addr.landmark),
            toStr(addr.municipality),
            toStr(addr.barangay),
            toFloat(addr.latitude),
            toFloat(addr.longitude),
            isDefaultInt,                 // ← INTEGER, not boolean
            toJson(addr.metadata ?? {}),  // ← JSON string
            now,
            now,
          ]
        );
      }
    }

    const createdAddresses = await q(
      `SELECT * FROM addresses WHERE customer_id = $1 AND deleted_at IS NULL`,
      [id]
    );

    res.status(201).json({ ...rows[0], addresses: createdAddresses });
  } catch (e) {
    next(e);
  }
});

/**
 * PATCH /api/customers/:id
 */
customersRouter.patch('/customers/:id', async (req, res, next) => {
  try {
    const allowed = [
      'first_name',
      'last_name',
      'phone',
      'email',
      'note',
      'status',
      'is_subscribed',
      'metadata',
    ];

    const { updates, values, nextIndex } = pickAllowed(req.body, allowed);

    if (!updates.length) {
      return res.status(400).json({ error: 'No valid fields to update' });
    }

    const i = nextIndex;
    updates.push(`updated_at = $${i++}`);
    values.push(Date.now());
    values.push(req.params.id);

    const rows = await q(
      `UPDATE customers
         SET ${updates.join(', ')}
       WHERE id = $${i} AND deleted_at IS NULL
       RETURNING *`,
      values
    );

    if (!rows[0]) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    res.json(rows[0]);
  } catch (e) {
    next(e);
  }
});

/**
 * DELETE /api/customers/:id
 */
customersRouter.delete('/customers/:id', async (req, res, next) => {
  try {
    const now = Date.now();

    await q(
      `UPDATE addresses
         SET deleted_at = $1, updated_at = $1
       WHERE customer_id = $2 AND deleted_at IS NULL`,
      [now, req.params.id]
    );

    const rows = await q(
      `UPDATE customers
         SET deleted_at = $1, updated_at = $1
       WHERE id = $2 AND deleted_at IS NULL
       RETURNING *`,
      [now, req.params.id]
    );

    if (!rows[0]) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    res.json({ message: 'Customer deleted', id: req.params.id });
  } catch (e) {
    next(e);
  }
});