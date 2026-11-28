// Shared helpers for the v1 API (Plan B — Turso/libSQL edge DB). Underscore-prefixed so
// Vercel never serves it directly; imported into the v1 route handlers and bundled with them.
//
// The whole v1 surface is behind a feature flag (V1_API_ENABLED=1). While off, every handler
// returns 404 so it sits inert alongside the live baked-data site (/api/venues) with zero risk.
// Spec: projects/gf-map/spec-site-v2.md · Decision: Luke 7-Sep-2026.
import { createClient } from '@libsql/client';
import crypto from 'crypto';
import { verifyToken, parseCookies } from '../_auth.mjs';

// --- feature flag -----------------------------------------------------------
export const V1_ON = process.env.V1_API_ENABLED === '1';
// Returns true and sends a 404 if the flag is off. Callers: `if (flagOff(res)) return;`
export function flagOff(res) {
  if (V1_ON) return false;
  res.status(404).json({ error: 'not found' });
  return true;
}

// --- Turso client (one per warm lambda instance) ----------------------------
let _client = null;
export function db() {
  if (_client) return _client;
  const url = process.env.TURSO_DATABASE_URL;
  const authToken = process.env.TURSO_AUTH_TOKEN;
  if (!url) throw new Error('TURSO_DATABASE_URL not set');
  _client = createClient(authToken ? { url, authToken } : { url });
  return _client;
}

// --- tier model (mirror of build-api-data.mjs / build-site.mjs) -------------
export const TIER = {
  gold:  { key: 'gold',  label: 'Accredited',                 color: '#b8860b', rank: 0 },
  green: { key: 'green', label: 'Coeliac provision (stated)', color: '#1a7f37', rank: 1 },
  blue:  { key: 'blue',  label: 'GF options',                 color: '#1f6feb', rank: 2 },
  amber: { key: 'amber', label: 'Caution',                    color: '#e5a100', rank: 3 },
  grey:  { key: 'grey',  label: 'No GF found',                color: '#6b7680', rank: 4 },
  // "Not assessed" venues (Luke 26-Sep: every venue must be on the site, honestly labelled).
  // unread = we have a site but haven't read the menu yet; unassessed = never validly assessed.
  // Both are neutral GREY — NEVER inherit a positive tier's colour/label (false-safe guard: the
  // `|| TIER.blue` fallback in toVenue used to paint these as "GF options"). Ranked last so they
  // sort to the bottom of any mixed result set.
  unread:     { key: 'unread',     label: 'Not assessed', color: '#8a94a0', rank: 5 },
  unassessed: { key: 'unassessed', label: 'Not assessed', color: '#8a94a0', rank: 6 },
};
// Default-visible tiers = surfaced set. grey is published but hidden unless ?include_grey=1
// (Luke 7-Sep: "keep grey as a filter that can be shown if the user wants").
export const DEFAULT_TIERS = ['gold', 'green', 'blue', 'amber'];
export const ALL_TIERS = ['gold', 'green', 'blue', 'amber', 'grey'];
// The "not assessed" pair — surfaced on a direct name/text search (so every venue is findable)
// and behind the ?include_all toggle, but kept out of the default browse so area/near lists
// aren't flooded with 84k unlabelled greys.
export const UNASSESSED_TIERS = ['unread', 'unassessed'];
export const ALL_PLUS_TIERS = [...ALL_TIERS, ...UNASSESSED_TIERS];

const STALE_MS = 183 * 24 * 3600 * 1000;

// Cuisine -> category chip (mirror of build-api-data.mjs CUISINE_CATS — the site's cuisine
// filter matches on v._cat, so the two data paths must derive it identically).
const CUISINE_CATS = [
  ['Fish & chips', /fish\s*&?\s*chip|chippy|chip shop/i],
  ['Indian', /indian|nepal|punjab|balti|curry|tandoori|masala|bangla/i],
  ['Chinese', /chinese|cantonese|szechuan|dim sum|oriental/i],
  ['Thai', /\bthai\b/i],
  ['Japanese / sushi', /japanese|sushi|ramen|katsu/i],
  ['Italian / pizza', /italian|pizza|pasta|trattoria/i],
  ['Turkish / kebab', /turkish|kebab|doner|shawarma|mediterranean grill|ocakbasi/i],
  ['Greek', /greek|souvlaki|gyros/i],
  ['Middle Eastern', /lebanese|persian|iranian|arab|falafel|middle eastern|syrian/i],
  ['Chicken', /chicken|piri|nando|wings|peri/i],
  ['Burgers / fast food', /burger|fast food|american diner|hot dog/i],
  ['Pub', /\bpub\b|tavern|inn\b|carvery/i],
  ['Bakery / desserts', /bakery|baker|dessert|patisserie|cake|ice cream|gelato|waffle|crepe|donut|doughnut/i],
  ['Cafe / breakfast', /cafe|café|coffee|brunch|breakfast|tea room|sandwich|deli/i],
  ['Bubble tea / drinks', /bubble tea|boba|juice|smoothie|shakes?/i],
  ['British', /british|english|traditional|grill|steak|roast/i],
];
export function cuisineCat(s) {
  const t = (s || '').toLowerCase();
  if (!t.trim()) return 'Other';
  for (const [name, re] of CUISINE_CATS) if (re.test(t)) return name;
  return 'Other';
}

// Fallback food-type label from the FHRS business type, for the ~42% of venues with no cuisine
// string. Plain-English, not a filter facet — it just gives the app's venue card SOMETHING to
// show under "type of food" when cuisineCat lands on 'Other'.
const FHRS_TYPE_LABEL = {
  'Restaurant/Cafe/Canteen': 'Restaurant / café',
  'Takeaway/sandwich shop': 'Takeaway',
  'Pub/bar/nightclub': 'Pub / bar',
  'Hotel/bed & breakfast/guest house': 'Hotel / B&B',
  'Other catering premises': 'Catering',
  'Mobile caterer': 'Mobile caterer',
};
// Best food-type label for a row: a real cuisine category wins; otherwise fall back to the FHRS
// business type. Returns '' when neither resolves (card omits the line rather than show 'Other').
export function catOf(r) {
  const c = cuisineCat(r.cuisine);
  if (c && c !== 'Other') return c;
  return FHRS_TYPE_LABEL[(r.fhrs_type || '').trim()] || '';
}

// Map a Turso venues row to the display shape the frontend/app consumes. Mirrors the baked
// _venues.mjs object so a client can switch data sources without changing field names.
// gf_dishes is stored as a JSON array of grounded GF dish names (extract-dishes.mjs). Parse
// defensively — a non-array or empty becomes null so the app's dish-list UI stays collapsed.
function parseDishes(v) {
  if (!v) return null;
  try { const a = JSON.parse(v); return Array.isArray(a) && a.length ? a.map(String) : null; }
  catch { return null; }
}

export function toVenue(r) {
  const t = TIER[r.tier] || TIER.unassessed; // unknown tier -> neutral, never a false-safe blue
  const chk = r.graded_at ? Date.parse(r.graded_at) : NaN;
  const stale = !isNaN(chk) && (Date.now() - chk) > STALE_MS;
  const v = {
    fhrsId: r.fhrs_id ?? null,
    key: r.venue_key,
    name: r.name, area: r.area, postcode: r.postcode, phone: r.phone,
    lat: r.lat, lng: r.lng, cuisine: r.cuisine, hygiene: r.hygiene, kind: r.kind,
    tier: r.tier, accredited: !!r.accredited, gfAvailable: !!r.gf_available,
    breadth: r.breadth, breadthCount: r.breadth_count, gfDishes: parseDishes(r.gf_dishes), price: r.price,
    photo: r.photo_url ?? null, photoSource: r.photo_source ?? null,
    evidence: r.evidence, provenanceSource: r.provenance_source, provenanceUrl: r.provenance_url,
    site: r.site, menu: r.menu, bookingPlatform: r.booking_platform, bookingUrl: r.booking_url,
    hours: r.hours, checked: r.graded_at,
    _tier: t.key, _tierLabel: t.label, _color: t.color, _rank: t.rank,
    _cat: catOf(r), _stale: stale,
  };
  if (r._dist != null) v._dist = r._dist;
  return v;
}

// --- auth: cookie (web) OR bearer (app) -------------------------------------
// Both carry the same HMAC session token; the app sends it as a bearer, the browser as the
// HttpOnly cookie. Returns the signed-in email or null.
export function readAuth(req) {
  const c = verifyToken(parseCookies(req).gs_session);
  if (c && c.t === 's' && c.email) return c.email;
  const h = String(req.headers.authorization || '');
  if (h.startsWith('Bearer ')) {
    const b = verifyToken(h.slice(7).trim());
    if (b && b.t === 's' && b.email) return b.email;
  }
  return null;
}

// Lazily materialise a user row (magic-link sign-in is stateless; a DB user is only created
// the first time they do a per-user write like favouriting). Returns the user id.
export async function getOrCreateUser(email) {
  const t = db();
  const em = String(email).toLowerCase().trim();
  const found = await t.execute({ sql: 'SELECT id FROM users WHERE email = ?', args: [em] });
  if (found.rows.length) return found.rows[0].id;
  const id = crypto.randomUUID();
  await t.execute({
    sql: 'INSERT OR IGNORE INTO users(id, email, created_at) VALUES (?,?,?)',
    args: [id, em, new Date().toISOString()],
  });
  const again = await t.execute({ sql: 'SELECT id FROM users WHERE email = ?', args: [em] });
  return again.rows[0].id;
}

// --- geo --------------------------------------------------------------------
export function distMi(aLat, aLng, bLat, bLng) {
  const R = 3958.8, toR = (x) => (x * Math.PI) / 180;
  const dLat = toR(bLat - aLat), dLng = toR(bLng - aLng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toR(aLat)) * Math.cos(toR(bLat)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
}

// A radius query: bbox prefilter in SQL (uses idx_venues_geo), then precise haversine sort in
// JS. Default 5 mi, hard cap 25 (spec §3.2). tiers = the tier whitelist to include.
export async function nearVenues(lat, lng, radiusMi, tiers, cap = 200) {
  const R = Math.min(Math.max(radiusMi, 0.1), 25);
  const dLat = R / 69;
  const dLng = R / (69 * Math.max(Math.cos((lat * Math.PI) / 180), 0.01));
  const ph = tiers.map(() => '?').join(',');
  const t = db();
  const rs = await t.execute({
    sql: `SELECT * FROM venues
          WHERE lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?
            AND tier IN (${ph})`,
    args: [lat - dLat, lat + dLat, lng - dLng, lng + dLng, ...tiers],
  });
  return rs.rows
    .map((r) => ({ ...r, _dist: distMi(lat, lng, r.lat, r.lng) }))
    .filter((r) => r._dist <= R)
    .sort((a, b) => a._dist - b._dist)
    .slice(0, cap);
}

// --- sorting (spec §3.4): dishes | distance | accreditation ------------------
export function sortVenues(rows, sort) {
  const byRank = (a, b) => (TIER[a.tier]?.rank ?? 9) - (TIER[b.tier]?.rank ?? 9)
    || String(a.name).localeCompare(String(b.name));
  if (sort === 'dishes') {
    // GF-dish volume, highest first; nulls (no read menu) always last.
    return rows.slice().sort((a, b) => {
      const av = a.breadth_count, bv = b.breadth_count;
      if (av == null && bv == null) return byRank(a, b);
      if (av == null) return 1;
      if (bv == null) return -1;
      return bv - av || byRank(a, b);
    });
  }
  if (sort === 'distance') {
    return rows.slice().sort((a, b) => (a._dist ?? 1e9) - (b._dist ?? 1e9));
  }
  // default: accreditation (gold > green > blue > amber > grey), then name.
  return rows.slice().sort(byRank);
}

// Resolve the ?include_grey / ?tier filter into a tier whitelist.
export function tierFilter(qs) {
  if (String(qs.include_all) === '1') return ALL_PLUS_TIERS; // whole spine incl. "not assessed"
  if (String(qs.include_grey) === '1') return ALL_TIERS;
  if (qs.tier) {
    const want = String(qs.tier).toLowerCase().split(',').map((s) => s.trim()).filter((t) => ALL_PLUS_TIERS.includes(t));
    if (want.length) return want;
  }
  return DEFAULT_TIERS;
}

export const norm = (s) => String(s || '').toLowerCase().trim();

// --- guest counts-only helpers (Luke 26-Nov: signed-out callers never get a venue list; they
// get aggregate counts only, so response membership can't leak the graded-positive set). --------

// Count over ALL tiers (incl grey + unassessed) so total/safe ratio never leaks our coverage.
function tallyRows(rows) {
  const byTier = {}; let total = 0;
  for (const r of rows) { byTier[r.tier] = (byTier[r.tier] || 0) + Number(r.n); total += Number(r.n); }
  return { total, byTier };
}
export async function countsArea(area) {
  const rs = await db().execute({
    sql: 'SELECT tier, COUNT(*) n FROM venues WHERE lower(area)=? GROUP BY tier', args: [norm(area)],
  });
  return tallyRows(rs.rows);
}
// Radius counts: bbox prefilter + precise haversine, ALL tiers. Rows are tallied, never
// serialised, so no name/coordinate ever leaves the server on a guest path.
export async function countsNear(lat, lng, radiusMi) {
  const R = Math.min(Math.max(radiusMi, 0.1), 25);
  const dLat = R / 69, dLng = R / (69 * Math.max(Math.cos((lat * Math.PI) / 180), 0.01));
  const rs = await db().execute({
    sql: 'SELECT tier, lat, lng FROM venues WHERE lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?',
    args: [lat - dLat, lat + dLat, lng - dLng, lng + dLng],
  });
  const byTier = {}; let total = 0;
  for (const r of rs.rows) {
    if (distMi(lat, lng, r.lat, r.lng) > R) continue;
    byTier[r.tier] = (byTier[r.tier] || 0) + 1; total++;
  }
  return { total, byTier };
}

// Shape the public counts payload: total (all tiers) + safe (gold+green+blue) + a byTier limited
// to gold/green/blue. Small scopes are blurred to the nearest 5 so counts can't be differenced
// across overlapping queries to triangulate a single venue (amber/grey/unassessed never shown).
export function publicCounts({ total, byTier }) {
  const blur = (n) => (total < 20 ? Math.round(n / 5) * 5 : n);
  const g = byTier.gold || 0, gr = byTier.green || 0, bl = byTier.blue || 0;
  return {
    total: blur(total), safe: blur(g + gr + bl),
    byTier: { gold: blur(g), green: blur(gr), blue: blur(bl) },
  };
}

// Guest geo quantisation (anti-triangulation). Centre snaps to a ~0.01° (~1 km) grid and radius
// snaps to a fixed ladder, so fine variation of either yields identical counts (same cell -> same
// SQL -> same numbers, deterministically, even across instances — no shared cache needed).
const GUEST_RADII = [1, 3, 5, 10, 15];
export function guestRadius(r) {
  const x = Math.min(Math.max(Number(r) || 1, 1), 15);
  return GUEST_RADII.find((b) => b >= x) || 15;
}
export function snapCell(lat, lng, radius) {
  const s = (v) => Math.round(v * 100) / 100;
  return { lat: s(lat), lng: s(lng), key: `${s(lat)},${s(lng)},${radius}` };
}

// --- shared rate-limit + sweep detection (Turso-backed: survives cold starts, shared across
// instances; replaces the old per-lambda in-memory Map). Luke 26-Nov item 4. --------------------
let _rlInit = null;
function ensureRateTables() {
  if (_rlInit) return _rlInit;
  const t = db();
  _rlInit = (async () => {
    await t.execute(`CREATE TABLE IF NOT EXISTS rate_limits (
      k TEXT PRIMARY KEY, n INTEGER NOT NULL, reset_at INTEGER NOT NULL)`);
    await t.execute(`CREATE TABLE IF NOT EXISTS sweep_cells (
      actor TEXT NOT NULL, bucket INTEGER NOT NULL, cell TEXT NOT NULL,
      PRIMARY KEY (actor, bucket, cell))`);
  })();
  return _rlInit;
}

// Atomic hit against a shared counter. One statement -> SQLite serialises concurrent writers, so
// no lost updates across instances. Returns {ok, n, remaining, resetAt}.
export async function rateHit(key, max, windowMs, now = Date.now()) {
  await ensureRateTables();
  const reset = now + windowMs;
  const rs = await db().execute({
    sql: `INSERT INTO rate_limits (k, n, reset_at) VALUES (?, 1, ?)
          ON CONFLICT(k) DO UPDATE SET
            n = CASE WHEN reset_at <= ? THEN 1 ELSE n + 1 END,
            reset_at = CASE WHEN reset_at <= ? THEN ? ELSE reset_at END
          RETURNING n, reset_at`,
    args: [key, reset, now, now, reset],
  });
  const row = rs.rows[0];
  const n = Number(row.n), resetAt = Number(row.reset_at);
  return { ok: n <= max, n, remaining: Math.max(0, max - n), resetAt };
}

// Account age in ms from users.created_at. First scoped call by an account materialises the row
// (so the under-24h gate is real and can't be dodged by never writing). Missing -> age 0.
export async function accountAgeMs(email, now = Date.now()) {
  const em = String(email).toLowerCase().trim();
  const rs = await db().execute({ sql: 'SELECT created_at FROM users WHERE email = ?', args: [em] });
  if (!rs.rows.length) { await getOrCreateUser(em); return 0; }
  const ca = Date.parse(rs.rows[0].created_at);
  return isFinite(ca) ? Math.max(0, now - ca) : 0;
}

// Record a distinct (actor, grid-cell) touch this hour; return the running distinct-cell count so
// the caller can flag a sweep (many cells from one actor in a short window = harvesting).
export async function sweepTouch(actor, cell, now = Date.now()) {
  await ensureRateTables();
  const bucket = Math.floor(now / 3600000);
  const t = db();
  await t.execute({ sql: 'INSERT OR IGNORE INTO sweep_cells (actor, bucket, cell) VALUES (?,?,?)', args: [actor, bucket, cell] });
  const rs = await t.execute({ sql: 'SELECT COUNT(*) n FROM sweep_cells WHERE actor=? AND bucket=?', args: [actor, bucket] });
  return Number(rs.rows[0].n);
}
