// GET /api/v1/venues/near?lat=&lng=&radius=&sort= — "near me" radius search over Turso.
// Default radius 5 mi, hard cap 25 (spec §3.2). Crosses administrative boundaries in one
// indexed geo query — the decisive reason Plan B beat per-area shards.
// Signed-in only; costs a quota token. ?include_grey=1 / ?tier= filter as elsewhere.
import { flagOff, readAuth, nearVenues, toVenue, sortVenues, tierFilter } from './_v1.mjs';

const CAP = 200;
const WINDOW_MS = 60 * 60 * 1000, MAX_SCOPED = 80;
const hits = new Map();
function quota(key) {
  const now = Date.now();
  let e = hits.get(key);
  if (!e || now > e.resetAt) { e = { n: 0, resetAt: now + WINDOW_MS }; hits.set(key, e); }
  e.n++;
  if (hits.size > 5000) for (const [k, v] of hits) if (now > v.resetAt) hits.delete(k);
  return { ok: e.n <= MAX_SCOPED, remaining: Math.max(0, MAX_SCOPED - e.n), resetAt: e.resetAt };
}
const clientIp = (req) => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
  || req.socket?.remoteAddress || 'unknown';

export default async function handler(req, res) {
  if (flagOff(res)) return;
  res.setHeader('Cache-Control', 'private, no-store');
  const email = readAuth(req);
  if (!email) return res.status(401).json({ error: 'sign in required' });

  const qs = req.query || {};
  const lat = Number(qs.lat), lng = Number(qs.lng);
  if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180)
    return res.status(400).json({ error: 'valid lat & lng required' });

  const key = clientIp(req) + '|' + email;
  const g = quota(key);
  res.setHeader('X-RateLimit-Remaining', String(g.remaining));
  if (!g.ok) return res.status(429).json({ error: 'Too many requests — please slow down.', retryAfter: Math.ceil((g.resetAt - Date.now()) / 1000) });

  const radius = Math.min(Number(qs.radius) || 5, 25);
  const tiers = tierFilter(qs);
  const sort = String(qs.sort || 'distance').toLowerCase();

  const rows = await nearVenues(lat, lng, radius, tiers, CAP);
  const list = sortVenues(rows, sort).map(toVenue);
  return res.status(200).json({
    mode: 'near', scope: { lat, lng, radius, tiers, sort },
    count: list.length, capped: list.length >= CAP, email, venues: list,
  });
}
