// GET /api/venues — the gated dataset, now SCOPED so no single request can pull the whole set.
//
// Anonymous (no session cookie)        -> a fixed 2-venue preview + {gated:true}.
// Signed-in, no scope / scope=overview -> a lightweight OVERVIEW: the list of covered areas
//                                         with per-tier counts + the 2 accredited venues. This
//                                         carries NO graded evidence — it's just the index a
//                                         visitor uses to choose where to look.
// Signed-in, scoped (area / q / near)  -> the venues for THAT scope only, capped. The graded
//                                         evidence rides along here, but only for a bounded
//                                         slice (one area, or one search), never all 4,557.
//
// So "sign up once, grab the whole site" no longer works: harvesting the full set now means
// dozens of scoped calls, and those are rate-limited per IP+session below. A hard cross-instance
// cap wants a shared store (Upstash) — flagged as fast-follow; this in-memory limiter raises the
// bar today.
import venues from './_venues.mjs';
import { readSession } from './_auth.mjs';

// --- Fixed anonymous preview: the 2 accredited venues, light fields only. -------------------
const LIGHT = (v) => ({
  key: v.key,
  name: v.name, area: v.area, postcode: v.postcode, lat: v.lat, lng: v.lng,
  cuisine: v.cuisine, hygiene: v.hygiene, kind: v.kind, price: v.price,
  breadth: v.breadth, breadthCount: v.breadthCount, accredited: v.accredited,
  _tier: v._tier, _tierLabel: v._tierLabel, _color: v._color, _rank: v._rank,
  _cat: v._cat, _stale: v._stale,
});
const gold = venues.filter((v) => v._tier === 'gold');
const PREVIEW = (gold.length >= 2 ? gold.slice(0, 2) : venues.slice(0, 2)).map(LIGHT);

// --- Overview: area index + counts, computed once at cold start. -----------------------------
const TIERS = ['gold', 'green', 'blue', 'amber', 'grey', 'unread', 'unassessed'];
const OVERVIEW = (() => {
  const m = new Map();
  for (const v of venues) {
    if (!v.area) continue;
    let a = m.get(v.area);
    if (!a) { a = { area: v.area, total: 0, gf: 0 }; TIERS.forEach((t) => (a[t] = 0)); m.set(v.area, a); }
    a.total++;
    a[v._tier] = (a[v._tier] || 0) + 1;
    if (v._tier === 'gold' || v._tier === 'green' || v._tier === 'blue') a.gf++;
  }
  const areas = [...m.values()].sort((x, y) => y.gf - x.gf || y.total - x.total);
  return { mode: 'overview', areas, totalAreas: areas.length, grandTotal: venues.length, gold: PREVIEW };
})();

// --- Per-IP+session quota on SCOPED calls (best-effort, in-memory). ---------------------------
// Overview is exempt (cheap, evidence-free). Scoped calls cost a token; a burst of them is what
// bulk harvesting looks like.
const WINDOW_MS = 60 * 60 * 1000; // 1 hour
const MAX_SCOPED = 80;            // generous for a human browsing; a full-set scrape needs far more
const CAP_AREA = 500;             // biggest single area is ~450; a scope never returns more than this
const CAP_SEARCH = 120;
const hits = new Map(); // key -> { n, resetAt }
function quota(key) {
  const now = Date.now();
  let e = hits.get(key);
  if (!e || now > e.resetAt) { e = { n: 0, resetAt: now + WINDOW_MS }; hits.set(key, e); }
  e.n++;
  if (hits.size > 5000) for (const [k, v] of hits) if (now > v.resetAt) hits.delete(k); // sweep
  return { ok: e.n <= MAX_SCOPED, remaining: Math.max(0, MAX_SCOPED - e.n), resetAt: e.resetAt };
}

function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xff || req.socket?.remoteAddress || 'unknown';
}
const norm = (s) => String(s || '').toLowerCase().trim();
function distMi(aLat, aLng, bLat, bLng) {
  const R = 3958.8, toR = (x) => (x * Math.PI) / 180;
  const dLat = toR(bLat - aLat), dLng = toR(bLng - aLng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toR(aLat)) * Math.cos(toR(bLat)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
}
// The distance-bounded venue slice, nearest-first, capped — shared by Near-me and postcode search.
function radiusList(la, lo, radius) {
  return venues
    .filter((v) => v.lat != null && v.lng != null)
    .map((v) => ({ ...v, _dist: distMi(la, lo, v.lat, v.lng) }))
    .filter((v) => v._dist <= radius)
    .sort((x, y) => x._dist - y._dist)
    .slice(0, CAP_SEARCH);
}
// Resolve a UK PLACE or POI name ("Stratford", "Westfield", "Camden") to a centroid so a plain
// place/shopping-centre search becomes a radius search (the "search a place" fix). Nominatim (OSM)
// is the only keyless source that covers POIs/malls — postcodes.io/places is populated-places only
// and mis-ranks (it returns "Stratford, Worcestershire" first). Nominatim itself is ambiguous
// ("Stratford" -> Stratford-upon-Avon by global importance), so we DISAMBIGUATE with our own data:
// of the top candidates, pick the one with the most GlutenSafe venues within ~1.5mi. That biases
// resolution to a place we actually cover, and returns null when a place has NO venues nearby (so
// a real brand/venue search still falls through to the text match). Cached per term; only called
// on sparse non-postcode searches, so Nominatim load stays within its fair-use policy.
const placeCache = new Map();
// Build a disambiguating label from a Nominatim result: "Westfield — Greater London, England"
// vs "Westfield — South Yorkshire, England". Drop the country and any trailing postcode token.
function placeLabel(c) {
  const parts = String(c.display_name || '').split(',').map((s) => s.trim()).filter(Boolean)
    .filter((p) => !/^united kingdom$/i.test(p) && !/^[a-z]{1,2}\d[a-z\d]?\s*\d?[a-z]{0,2}$/i.test(p));
  const primary = (c.name && c.name.trim()) || parts[0] || '';
  const ctx = parts.filter((p) => p !== primary).slice(-2).join(', ');
  return { name: primary, label: ctx ? `${primary} — ${ctx}` : primary };
}
// Resolve a place/POI term to ALL the UK candidates we actually cover, ranked by how many
// GlutenSafe venues sit within ~1.5mi of each. Nominatim is ambiguous ("Westfield" -> London /
// Sheffield / Bradford …); rather than silently auto-picking the densest (which guesses for the
// user and can be wrong), we hand back every distinct covered candidate so the UI can ASK. Near-
// duplicate OSM hits for the same place (a node + a way + a street, all "Westfield") are collapsed
// into one ~3mi cluster, keeping the densest. Cached per term to stay within Nominatim fair-use.
async function geocodePlaceCandidates(raw) {
  const key = norm(raw);
  if (placeCache.has(key)) return placeCache.get(key);
  let out = [];
  try {
    const url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&countrycodes=gb&limit=8&q=' + encodeURIComponent(raw);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4500);
    const r = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'GlutenSafeUK/1.0 (https://glutensafe.co.uk)' } }).finally(() => clearTimeout(timer));
    if (r.ok) {
      const arr = await r.json();
      const cands = [];
      for (const c of Array.isArray(arr) ? arr : []) {
        const la = Number(c.lat), lo = Number(c.lon);
        if (!isFinite(la) || !isFinite(lo)) continue;
        let n = 0;
        for (const v of venues) { if (v.lat == null || v.lng == null) continue; if (distMi(la, lo, v.lat, v.lng) <= 1.5) n++; }
        if (n === 0) continue; // a place we don't cover -> ignore (text search stands)
        const { name, label } = placeLabel(c);
        cands.push({ lat: la, lng: lo, name, label, n });
      }
      cands.sort((a, b) => b.n - a.n);
      const seenLabel = new Set();
      for (const c of cands) {
        if (out.some((k) => distMi(k.lat, k.lng, c.lat, c.lng) <= 3)) continue; // same place cluster
        const ll = c.label.toLowerCase();
        if (seenLabel.has(ll)) continue; // indistinguishable label (e.g. brand POIs) -> keep densest only
        seenLabel.add(ll);
        out.push(c);
      }
    }
  } catch { out = []; }
  placeCache.set(key, out);
  return out;
}

// Geocode a UK postcode (full or outward part) to a centroid via postcodes.io — free, keyless,
// UK-only, fast. Returns {lat,lng} or null. Used to turn a typed postcode into a radius search.
async function geocodePostcode(raw) {
  const pc = String(raw).toUpperCase().replace(/\s+/g, '');
  const full = /^[A-Z]{1,2}\d[A-Z\d]?\d[A-Z]{2}$/.test(pc);
  try {
    let url;
    if (full) url = 'https://api.postcodes.io/postcodes/' + encodeURIComponent(pc);
    else {
      const outcode = (pc.match(/^[A-Z]{1,2}\d[A-Z\d]?/) || [])[0];
      if (!outcode) return null;
      url = 'https://api.postcodes.io/outcodes/' + encodeURIComponent(outcode);
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    const r = await fetch(url, { signal: ctrl.signal }).finally(() => clearTimeout(timer));
    if (!r.ok) return null;
    const j = await r.json();
    const res = j && j.result;
    if (!res || res.latitude == null) return null;
    return { lat: res.latitude, lng: res.longitude };
  } catch { return null; }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  const email = readSession(req);

  // Not signed in -> fixed light preview, nothing else.
  if (!email) return res.status(200).json({ gated: true, total: venues.length, venues: PREVIEW });

  const qs = req.query || {};
  const area = String(qs.area || '').slice(0, 80).trim();
  const q = String(qs.q || '').slice(0, 80).trim();
  const near = String(qs.near || '').trim();
  const radiusMode = norm(qs.radius); // '', a number, or 'area' ("this area only")

  // Overview (default): no evidence, just the index.
  if (!area && !q && !near) return res.status(200).json({ ...OVERVIEW, email });

  // Scoped -> costs a quota token (per IP AND per session, whichever trips first).
  const key = clientIp(req) + '|' + email;
  const g = quota(key);
  res.setHeader('X-RateLimit-Remaining', String(g.remaining));
  if (!g.ok)
    return res.status(429).json({ error: 'Too many requests — please slow down.', retryAfter: Math.ceil((g.resetAt - Date.now()) / 1000) });

  // Area scope (a whole covered area, e.g. from typing "Leeds").
  if (area) {
    const a = norm(area);
    const list = venues.filter((v) => norm(v.area) === a).slice(0, CAP_AREA);
    return res.status(200).json({ mode: 'scope', scope: { area }, count: list.length, capped: list.length >= CAP_AREA, email, venues: list });
  }

  // Near me (GPS) -> radius search. Default 5 mi; "this area only" ≈ 1 mi; hard cap 25.
  if (near) {
    const [la, lo] = near.split(',').map(Number);
    if (!isFinite(la) || !isFinite(lo)) return res.status(400).json({ error: 'bad near param' });
    const radius = radiusMode === 'area' ? 1 : Math.min(Number(qs.radius) || 5, 15);
    const list = radiusList(la, lo, radius);
    // a place chosen from the disambiguation picker passes its name so the UI can show "near X"
    const place = String(qs.place || '').slice(0, 80).trim();
    return res.status(200).json({ mode: 'near', scope: { near: la + ',' + lo, radius, ...(place ? { place } : {}) }, count: list.length, capped: list.length >= CAP_SEARCH, email, venues: list });
  }

  // Text query. If it looks like a UK postcode AND the user hasn't asked for "this area only",
  // geocode it and search a RADIUS around it (default 5 mi) — "near this postcode", not a string
  // match. "This area only" (radius=area) falls through to the tight postcode-sector text match.
  const isPc = /\d/.test(q) && /^[a-z]{1,2}\d[a-z\d]?(\s*\d[a-z]{0,2})?$/i.test(q);
  if (isPc && radiusMode !== 'area') {
    const geo = await geocodePostcode(q);
    if (geo) {
      const radius = Math.min(Number(qs.radius) || 5, 15);
      const list = radiusList(geo.lat, geo.lng, radius);
      return res.status(200).json({ mode: 'near', scope: { q, near: geo.lat + ',' + geo.lng, radius }, count: list.length, capped: list.length >= CAP_SEARCH, email, venues: list });
    }
    // geocode failed -> fall through to the text match below.
  }

  // free-text search across name / cuisine / area / postcode (also the "this area only" path)
  const ql = norm(q), qpc = ql.replace(/\s+/g, '');
  const list = venues.filter((v) => {
    const hay = (v.name + ' ' + (v.cuisine || '') + ' ' + (v.area || '')).toLowerCase();
    return hay.includes(ql) || (v.postcode || '').toLowerCase().replace(/\s+/g, '').includes(qpc);
  }).slice(0, CAP_SEARCH);

  // Place/POI search: if the text match is sparse (so it's likely a place name, not a brand with
  // many branches) and the user hasn't pinned "this area only", try resolving the term to a place
  // and search a radius around it. Only override the name match when the place surfaces MORE venues
  // — that keeps brand searches ("Wagamama", which name-match richly) on the text path.
  if (radiusMode !== 'area' && list.length < 15) {
    const radius = Math.min(Number(qs.radius) || 3, 15);
    const cands = await geocodePlaceCandidates(q);
    // score each covered candidate by how many venues its radius surfaces; only treat the term as a
    // place search when that beats the text match (keeps brand names like "Wagamama" on the text path)
    const scored = cands.map((c) => ({ ...c, count: radiusList(c.lat, c.lng, radius).length }))
      .filter((c) => c.count > list.length)
      .sort((a, b) => b.count - a.count);
    if (scored.length === 1) {
      const c = scored[0];
      const near = radiusList(c.lat, c.lng, radius);
      return res.status(200).json({ mode: 'near', scope: { q, near: c.lat + ',' + c.lng, radius, place: c.name }, count: near.length, capped: near.length >= CAP_SEARCH, email, venues: near });
    }
    if (scored.length >= 2) {
      // ambiguous — hand the candidates to the UI to present rather than guessing the densest
      return res.status(200).json({ mode: 'places', scope: { q }, email, choices: scored.slice(0, 6).map((c) => ({ name: c.name, label: c.label, lat: c.lat, lng: c.lng, count: c.count })) });
    }
  }

  return res.status(200).json({ mode: 'search', scope: { q }, count: list.length, capped: list.length >= CAP_SEARCH, email, venues: list });
}
