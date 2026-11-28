// GET /api/v1/venues — area browse + text/postcode/place/near search over the Turso read copy
// (Plan B). Behind V1_API_ENABLED. A drop-in for the baked /api/venues contract so the site
// front-end can switch data sources by changing only the URL:
//   anonymous            -> 2-venue preview + {gated:true, total}
//   signed-in, no scope  -> overview (covered areas + per-tier counts, grandTotal, gold preview)
//   signed-in, scoped    -> venues for that area / search / radius only, capped + quota'd
//
// Query: ?area=  ?q=  ?near=lat,lng  ?radius=N|area  ?place=  ?sort=dishes|accreditation
//        ?include_grey=1  ?tier=green,blue
import {
  flagOff, db, readAuth, toVenue, sortVenues, tierFilter, nearVenues, distMi, norm,
  ALL_PLUS_TIERS, countsArea, countsNear, publicCounts, guestRadius, snapCell,
  rateHit, accountAgeMs, sweepTouch,
} from './_v1.mjs';

const CAP_AREA = 500;
const CAP_SEARCH = 120;
const CAP_GUEST_SEARCH = 10;      // guest name search: name+area only, capped small

// Shared (Turso-backed) rate limits — survive cold starts, shared across instances (Luke 26-Nov).
const WINDOW_MS = 60 * 60 * 1000;
const IP_ANON_MAX = 80;           // guest scoped calls / hr / IP (unchanged posture)
const ACCT_MAX = 300;             // signed-in scoped calls / hr / account
const ACCT_NEW_MAX = 40;          // accounts < 24h old (free instant sign-up is the obvious bypass)
const IP_SIGNEDIN_MAX = 400;      // per-IP ceiling for signed-in (stops account-farming behind one IP)
const NEW_ACCOUNT_MS = 24 * 60 * 60 * 1000;
const SWEEP_THRESHOLD = 40;       // distinct grid cells / hr from one actor -> flag a sweep

const clientIp = (req) => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
  || req.socket?.remoteAddress || 'unknown';

// Light fields only — the anonymous preview / overview gold cards carry no graded evidence.
const LIGHT = (v) => ({
  key: v.key,
  name: v.name, area: v.area, postcode: v.postcode, lat: v.lat, lng: v.lng,
  cuisine: v.cuisine, hygiene: v.hygiene, kind: v.kind, price: v.price,
  breadth: v.breadth, breadthCount: v.breadthCount, accredited: v.accredited,
  photo: v.photo ?? null,
  _tier: v._tier, _tierLabel: v._tierLabel, _color: v._color, _rank: v._rank,
  _cat: v._cat, _stale: v._stale,
});

// PUBLIC projection — logged-out users get open-data fields ONLY: name, area, postcode,
// coordinates, cuisine and the FSA food-hygiene rating (all public / OGL / FHRS open data,
// which Luke confirmed 17-Sep is not the IP we protect). Every GlutenSafe assessment field —
// tier/grade, breadth, dish counts, menu evidence, provenance, accreditation, freshness — is
// WITHHELD. _tier is forced to 'locked' so the map draws a neutral pin and the UI shows a
// sign-in prompt where a grade would be. This is what lets the map + search work for anonymous
// visitors without exposing (or letting anyone harvest) the graded dataset.
const PUBLIC = (v) => ({
  key: v.key, fhrsId: v.fhrsId ?? null,
  name: v.name, area: v.area, postcode: v.postcode, lat: v.lat, lng: v.lng,
  cuisine: v.cuisine, hygiene: v.hygiene, kind: v.kind, _cat: v._cat,
  photo: v.photo ?? null, // venue's own public og:image — open data, not a graded field
  _tier: 'locked', _tierLabel: 'Sign in to view', _color: '#9aa0a6', _rank: 9, _locked: true,
  ...(v._dist != null ? { _dist: v._dist } : {}),
});

// Anonymous browse landing: area index with TOTALS ONLY (no per-tier / gf counts, which are
// assessment-derived). grandTotal is a public venue count. No gold cards.
async function overviewPublic() {
  const t = db();
  const rs = await t.execute(
    `SELECT area, COUNT(*) n FROM venues WHERE area IS NOT NULL AND area <> '' GROUP BY area`
  );
  let grand = 0;
  const areas = rs.rows.map((r) => { grand += Number(r.n); return { area: r.area, total: Number(r.n) }; })
    .sort((a, b) => b.total - a.total);
  return { mode: 'overview', gated: true, areas, totalAreas: areas.length, grandTotal: grand, gold: [] };
}

async function preview() {
  const t = db();
  const rs = await t.execute({ sql: "SELECT * FROM venues WHERE tier='gold' LIMIT 2", args: [] });
  return rs.rows.map(toVenue).map(LIGHT);
}
async function grandTotal() {
  const t = db();
  const rs = await t.execute('SELECT COUNT(*) n FROM venues');
  return Number(rs.rows[0].n);
}

// covered-areas index with per-tier counts (evidence-free) — the browse landing.
async function overview() {
  const t = db();
  const rs = await t.execute(
    `SELECT area, tier, COUNT(*) n FROM venues WHERE area IS NOT NULL AND area <> '' GROUP BY area, tier`
  );
  const m = new Map();
  let grand = 0;
  for (const r of rs.rows) {
    let a = m.get(r.area);
    if (!a) { a = { area: r.area, total: 0, gf: 0 }; m.set(r.area, a); }
    a[r.tier] = Number(r.n);
    a.total += Number(r.n);
    grand += Number(r.n);
    if (r.tier === 'gold' || r.tier === 'green' || r.tier === 'blue') a.gf += Number(r.n);
  }
  const areas = [...m.values()].sort((x, y) => y.gf - x.gf || y.total - x.total);
  return { mode: 'overview', areas, totalAreas: areas.length, grandTotal: grand, gold: await preview() };
}

// --- place / postcode geocoding (ported from /api/venues — the "search a place" fix) --------
// Geocode a UK postcode (full or outward part) to a centroid via postcodes.io.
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

// Build a disambiguating label from a Nominatim result: "Westfield — Greater London, England".
function placeLabel(c) {
  const parts = String(c.display_name || '').split(',').map((s) => s.trim()).filter(Boolean)
    .filter((p) => !/^united kingdom$/i.test(p) && !/^[a-z]{1,2}\d[a-z\d]?\s*\d?[a-z]{0,2}$/i.test(p));
  const primary = (c.name && c.name.trim()) || parts[0] || '';
  const ctx = parts.filter((p) => p !== primary).slice(-2).join(', ');
  return { name: primary, label: ctx ? `${primary} — ${ctx}` : primary };
}

// How many venues sit within `radius` mi of a point — a cheap bbox+haversine count used to
// disambiguate ambiguous place names by OUR OWN coverage density (Turso replaces the old
// in-memory scan over the baked array).
async function countNear(lat, lng, radiusMi, tiers) {
  const rows = await nearVenues(lat, lng, radiusMi, tiers, 1000);
  return rows.length;
}

// Resolve a place/POI term to ALL the UK candidates we actually cover, ranked by venue density.
// Nominatim is ambiguous ("Westfield" -> London / Sheffield / Bradford…); rather than silently
// auto-picking, hand back every distinct covered candidate so the UI can ASK. Cached per term
// (per warm instance) to stay within Nominatim fair-use.
const placeCache = new Map();
async function geocodePlaceCandidates(raw, tiers) {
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
        const n = await countNear(la, lo, 1.5, tiers);
        if (n === 0) continue; // a place we don't cover -> ignore (text search stands)
        const { name, label } = placeLabel(c);
        cands.push({ lat: la, lng: lo, name, label, n });
      }
      cands.sort((a, b) => b.n - a.n);
      const seenLabel = new Set();
      for (const c of cands) {
        if (out.some((k) => distMi(k.lat, k.lng, c.lat, c.lng) <= 3)) continue; // same place cluster
        const ll = c.label.toLowerCase();
        if (seenLabel.has(ll)) continue; // indistinguishable label -> keep densest only
        seenLabel.add(ll);
        out.push(c);
      }
    }
  } catch { out = []; }
  placeCache.set(key, out);
  return out;
}

// --- GUEST (signed-out) journey: counts only ------------------------------------------------
// Luke 26-Nov: the real boundary is the API, and the graded-positive SET is the IP (FHRS already
// gives names+coords for free). So a signed-out caller never receives a venue list for a location
// query — only aggregate counts ("12 places nearby, 5 rated safe"). Name search returns name+area
// only (tier locked, no coords). Anti-triangulation: radius clamped >=1mi and the centre snapped to
// a ~1km grid so two nearby pins return identical counts. Rate limits are Turso-backed (shared
// across instances + survive cold starts).

// Log a suspected coordinate sweep (many distinct grid cells from one actor in an hour). Best-effort:
// a Vercel-log warn is the durable record; the analytics insert is opportunistic.
async function logSweep(actor, cells) {
  try { console.warn(`[guard] sweep-suspect actor=${actor} distinct_cells=${cells}`); } catch {}
  try {
    const t = db();
    await t.execute({
      sql: `INSERT INTO analytics_events (ts, day, type, q, visitor) VALUES (?,?,?,?,?)`,
      args: [new Date().toISOString(), new Date().toISOString().slice(0, 10), 'sweep_suspect', String(cells), actor],
    });
  } catch {}
}

// Counts-only radius response for a guest: clamp + snap the centre, detect sweeping, return
// aggregate counts with venues:[] (never a list).
async function guestNear(req, lat, lng, radiusMode, qs, actor, extra) {
  const reqRadius = radiusMode === 'area' ? 1 : (Number(qs.radius) || 5);
  const radius = guestRadius(reqRadius);          // clamp >=1mi, snap to [1,3,5,10,15]
  const cell = snapCell(lat, lng, radius);        // snap centre to ~1km grid (kills differential counting)
  const touches = await sweepTouch(actor, cell.key);
  if (touches === SWEEP_THRESHOLD || touches === SWEEP_THRESHOLD * 2) await logSweep(actor, touches);
  const c = await countsNear(cell.lat, cell.lng, radius);
  // scope deliberately carries NO coordinates — only the (coarsened) radius and, for a named place
  // or postcode, the label the caller already typed. The guest body must leak no lat/lng at all.
  return {
    mode: 'near', gated: true, countsOnly: true,
    scope: { radius, ...(extra.place ? { place: extra.place } : {}), ...(extra.q ? { q: extra.q } : {}) },
    counts: publicCounts(c), venues: [],
  };
}

async function handleAnon(req, res) {
  const qs = req.query || {};
  const area = String(qs.area || '').slice(0, 80).trim();
  const q = String(qs.q || '').slice(0, 80).trim();
  const near = String(qs.near || '').trim();
  const radiusMode = norm(qs.radius);
  const actor = 'ip:' + clientIp(req);

  // No scope -> public area index (totals only, already aggregate — no names/coords/tier counts).
  if (!area && !q && !near) return res.status(200).json(await overviewPublic());

  // Any scoped guest call costs a shared per-IP token.
  const g = await rateHit(actor, IP_ANON_MAX, WINDOW_MS);
  res.setHeader('X-RateLimit-Remaining', String(g.remaining));
  if (!g.ok) return res.status(429).json({ error: 'Too many requests — please slow down.', retryAfter: Math.ceil((g.resetAt - Date.now()) / 1000) });

  // Browse an FHRS area -> counts only.
  if (area) {
    const c = await countsArea(area);
    return res.status(200).json({ mode: 'scope', gated: true, countsOnly: true, scope: { area }, counts: publicCounts(c), venues: [] });
  }

  // Near me (GPS) / a picked place -> snap + clamp + counts only.
  if (near) {
    const [la, lo] = near.split(',').map(Number);
    if (!isFinite(la) || !isFinite(lo)) return res.status(400).json({ error: 'bad near param' });
    const place = String(qs.place || '').slice(0, 80).trim();
    return res.status(200).json(await guestNear(req, la, lo, radiusMode, qs, actor, { place: place || undefined }));
  }

  // A typed UK postcode -> geocode to a radius, counts only (scope.place = the postcode).
  const isPc = /\d/.test(q) && /^[a-z]{1,2}\d[a-z\d]?(\s*\d[a-z]{0,2})?$/i.test(q);
  if (isPc) {
    const geo = await geocodePostcode(q);
    if (geo) return res.status(200).json(await guestNear(req, geo.lat, geo.lng, radiusMode, qs, actor, { q, place: q.toUpperCase() }));
    // geocode failed -> fall through to text search.
  }

  // A place/town name -> disambiguation CHOICES carrying totals only (density over ALL tiers, so the
  // count reveals coverage, not graded membership). 1 covered candidate -> counts-only near.
  if (radiusMode !== 'area') {
    const cands = await geocodePlaceCandidates(q, ALL_PLUS_TIERS);
    if (cands.length === 1) {
      return res.status(200).json(await guestNear(req, cands[0].lat, cands[0].lng, radiusMode, qs, actor, { q, place: cands[0].name }));
    }
    if (cands.length >= 2) {
      return res.status(200).json({
        mode: 'places', gated: true, countsOnly: true, scope: { q }, venues: [],
        choices: cands.slice(0, 6).map((c) => ({ name: c.name, label: c.label, lat: c.lat, lng: c.lng, count: c.n })),
      });
    }
  }

  // Name search: span ALL tiers (incl grey + unassessed) so SET MEMBERSHIP reveals nothing about
  // grade, project to name + area + locked ONLY (no lat/lng/photo/hygiene/postcode), cap small.
  const like = '%' + norm(q).replace(/[%_]/g, '') + '%';
  const pcLike = '%' + norm(q).replace(/\s+/g, '') + '%';
  const rs = await db().execute({
    sql: `SELECT name, area FROM venues
          WHERE tier IN (${ALL_PLUS_TIERS.map(() => '?').join(',')})
            AND ( lower(name) LIKE ? OR lower(cuisine) LIKE ? OR lower(area) LIKE ?
                  OR replace(lower(postcode),' ','') LIKE ? )
          ORDER BY name LIMIT ${CAP_GUEST_SEARCH}`,
    args: [...ALL_PLUS_TIERS, like, like, like, pcLike],
  });
  const lite = rs.rows.map((r) => ({ name: r.name, area: r.area, _tier: 'locked', _tierLabel: 'Sign in to view', _locked: true }));
  return res.status(200).json({ mode: 'search', gated: true, scope: { q }, count: lite.length, venues: lite });
}

export default async function handler(req, res) {
  if (flagOff(res)) return;
  res.setHeader('Cache-Control', 'private, no-store');
  const email = readAuth(req);
  const anon = !email;
  // Signed-out callers get the counts-only guest journey (no venue list for location queries).
  if (anon) return handleAnon(req, res);
  // Signed in: pass the full graded shape through untouched (byte-for-byte unchanged).
  const proj = (v) => v;

  const qs = req.query || {};
  const area = String(qs.area || '').slice(0, 80).trim();
  const q = String(qs.q || '').slice(0, 80).trim();
  const near = String(qs.near || '').trim();
  const radiusMode = norm(qs.radius); // '', a number, or 'area' ("this area only")
  const sort = String(qs.sort || '').toLowerCase();
  const tiers = tierFilter(qs);
  const ph = tiers.map(() => '?').join(',');
  // Free-text NAME/text search always reaches the "not assessed" venues too — a user who types a
  // venue's name expects to find it even if we haven't graded it yet (Luke 26-Sep: "Bubble Planet
  // returns no results"). Browse paths (area / near / place-radius) keep the base `tiers` so they
  // aren't flooded with 84k unlabelled greys unless the caller opts in via ?include_all=1.
  const searchTiers = Array.from(new Set([...tiers, 'unread', 'unassessed']));
  const phS = searchTiers.map(() => '?').join(',');
  const t = db();
  // Result ordering. Signed in -> the requested sort (accreditation-ranked by default). Anon ->
  // alphabetical, so the RESULT ORDER can't leak which venues carry a positive grade (the values
  // are already stripped by PUBLIC; this stops the ranking itself being a tell). Radius searches
  // stay distance-sorted for everyone — geographic order reveals nothing about grade.
  const order = (rows) => (anon
    ? rows.slice().sort((a, b) => String(a.name).localeCompare(String(b.name)))
    : sortVenues(rows, sort));

  if (!area && !q && !near) {
    if (anon) return res.status(200).json(await overviewPublic());
    const ov = await overview();
    return res.status(200).json({ ...ov, email });
  }

  // scoped -> costs a quota token. Signed-in callers are capped per-account (with a LOWER cap for
  // accounts < 24h old — free instant sign-up is the obvious wall-bypass) AND under a per-IP ceiling
  // (stops one host farming many throwaway accounts). Both counters are Turso-backed, so the quota
  // holds across the two serverless instances and survives a cold start.
  const ageMs = await accountAgeMs(email);
  const acctMax = ageMs < NEW_ACCOUNT_MS ? ACCT_NEW_MAX : ACCT_MAX;
  const ga = await rateHit('acct:' + email, acctMax, WINDOW_MS);
  const gi = await rateHit('ip:' + clientIp(req), IP_SIGNEDIN_MAX, WINDOW_MS);
  const g = ga.ok && gi.ok
    ? { ok: true, remaining: Math.min(ga.remaining, gi.remaining), resetAt: Math.max(ga.resetAt, gi.resetAt) }
    : { ok: false, remaining: 0, resetAt: Math.max(ga.resetAt, gi.resetAt) };
  res.setHeader('X-RateLimit-Remaining', String(g.remaining));
  if (!g.ok) return res.status(429).json({ error: 'Too many requests — please slow down.', retryAfter: Math.ceil((g.resetAt - Date.now()) / 1000) });

  if (area) {
    const rs = await t.execute({
      sql: `SELECT * FROM venues WHERE lower(area) = ? AND tier IN (${ph}) LIMIT ${CAP_AREA}`,
      args: [norm(area), ...tiers],
    });
    const list = order(rs.rows).map(toVenue).map(proj);
    return res.status(200).json({ mode: 'scope', gated: anon, scope: { area, tiers, sort: sort || 'accreditation' }, count: list.length, capped: list.length >= CAP_AREA, email, venues: list });
  }

  // Near me (GPS) / a picked place -> radius search. Default 5 mi; "this area only" ≈ 1 mi.
  if (near) {
    const [la, lo] = near.split(',').map(Number);
    if (!isFinite(la) || !isFinite(lo)) return res.status(400).json({ error: 'bad near param' });
    const radius = radiusMode === 'area' ? 1 : Math.min(Number(qs.radius) || 5, 15);
    const rows = await nearVenues(la, lo, radius, tiers, CAP_SEARCH);
    const list = rows.map(toVenue).map(proj);
    const place = String(qs.place || '').slice(0, 80).trim();
    return res.status(200).json({ mode: 'near', gated: anon, scope: { near: la + ',' + lo, radius, ...(place ? { place } : {}) }, count: list.length, capped: list.length >= CAP_SEARCH, email, venues: list });
  }

  // A typed UK postcode always geocodes to a RADIUS search around that point — a postcode has no
  // FHRS "area", so free-text matching a full postcode ("BL9 6TN") returns nothing. "This area"
  // means the town around the postcode (≈3 mi) — wider than GPS Near-me's 1 mi, since a typed
  // postcode is a planning search, not "walking distance from where I'm standing".
  const isPc = /\d/.test(q) && /^[a-z]{1,2}\d[a-z\d]?(\s*\d[a-z]{0,2})?$/i.test(q);
  if (isPc) {
    const geo = await geocodePostcode(q);
    if (geo) {
      const radius = radiusMode === 'area' ? 3 : Math.min(Number(qs.radius) || 5, 15);
      const rows = await nearVenues(geo.lat, geo.lng, radius, tiers, CAP_SEARCH);
      const list = rows.map(toVenue).map(proj);
      return res.status(200).json({ mode: 'near', gated: anon, scope: { q, near: geo.lat + ',' + geo.lng, radius }, count: list.length, capped: list.length >= CAP_SEARCH, email, venues: list });
    }
    // geocode failed -> fall through to the text match below.
  }

  // free-text search across name / cuisine / area / postcode (also the "this area only" path)
  const like = '%' + norm(q).replace(/[%_]/g, '') + '%';
  const pcLike = '%' + norm(q).replace(/\s+/g, '') + '%';
  const rs = await t.execute({
    sql: `SELECT * FROM venues
          WHERE tier IN (${phS})
            AND ( lower(name) LIKE ? OR lower(cuisine) LIKE ? OR lower(area) LIKE ?
                  OR replace(lower(postcode),' ','') LIKE ? )
          LIMIT ${CAP_SEARCH}`,
    args: [...searchTiers, like, like, like, pcLike],
  });
  const list = order(rs.rows).map(toVenue).map(proj);

  // Place/POI search: sparse text match + not "this area only" -> try resolving the term to a
  // place and search a radius. Only override when the place surfaces MORE venues (keeps brand
  // searches like "Wagamama" on the text path). Ambiguous -> hand choices to the UI.
  if (radiusMode !== 'area' && list.length < 15) {
    const radius = Math.min(Number(qs.radius) || 3, 15);
    const cands = await geocodePlaceCandidates(q, tiers);
    const scored = [];
    for (const c of cands) {
      const count = await countNear(c.lat, c.lng, radius, tiers);
      if (count > list.length) scored.push({ ...c, count });
    }
    scored.sort((a, b) => b.count - a.count);
    if (scored.length === 1) {
      const c = scored[0];
      const rows2 = await nearVenues(c.lat, c.lng, radius, tiers, CAP_SEARCH);
      const nearList = rows2.map(toVenue).map(proj);
      return res.status(200).json({ mode: 'near', gated: anon, scope: { q, near: c.lat + ',' + c.lng, radius, place: c.name }, count: nearList.length, capped: nearList.length >= CAP_SEARCH, email, venues: nearList });
    }
    if (scored.length >= 2) {
      return res.status(200).json({ mode: 'places', gated: anon, scope: { q }, email, choices: scored.slice(0, 6).map((c) => ({ name: c.name, label: c.label, lat: c.lat, lng: c.lng, count: c.count })) });
    }
  }

  return res.status(200).json({ mode: 'search', gated: anon, scope: { q, tiers, sort: sort || 'accreditation' }, count: list.length, capped: list.length >= CAP_SEARCH, email, venues: list });
}
