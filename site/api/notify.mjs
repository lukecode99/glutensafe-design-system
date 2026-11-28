// POST /api/notify — two transactional captures, one inbox:
//   kind:'area'   -> "email me when you cover {area}"  (a user searched an area we don't
//                    fully cover yet; they opt in to a one-off "it's ready" email)
//   kind:'signup' -> the free access gate ("sign in with email to see all results")
// Both are TRANSACTIONAL opt-ins tied to a specific action — NOT marketing. Marketing
// (Gluten Science Weekly) stays a separate, explicit opt-in (consent hygiene).
// Reuses the same Gmail app-password transport as claim.mjs — no new infra.
import nodemailer from 'nodemailer';

// Validate that a searched area is a real UK place before we accept it — otherwise a
// gibberish search ("ajajja") would queue a research process for a place that doesn't exist.
// Uses OpenStreetMap's Nominatim (keyless). Returns:
//   { ok:true, place, lat, lng }  a definite GB match
//   { ok:false }                  a definite no-match (reject)
//   { err:true }                  geocoder unreachable/slow (fail OPEN so we don't lose a
//                                 real signup during an OSM outage; flagged unvalidated)
async function geocodeUK(q) {
  const url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1'
    + '&countrycodes=gb&q=' + encodeURIComponent(q);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4500);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'GlutenSafe/1.0 (https://site-tau-ten-42.vercel.app; nanoluke521@gmail.com)',
        'Accept-Language': 'en-GB',
      },
    });
    if (!r.ok) return { err: true };
    const arr = await r.json();
    if (!Array.isArray(arr) || !arr.length) return { ok: false };
    const h = arr[0];
    return { ok: true, place: h.display_name, lat: h.lat, lng: h.lon };
  } catch {
    return { err: true };
  } finally {
    clearTimeout(timer);
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const b = req.body || {};
  if (b.website_url) return res.status(200).json({ ok: true }); // honeypot: pretend success

  const kind = b.kind === 'signup' ? 'signup' : 'area';
  const email = String(b.email || '').slice(0, 120).trim();
  const area = String(b.area || '').slice(0, 80).trim();
  const marketing = b.marketing === true || b.marketing === 'true'; // explicit newsletter opt-in
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
    return res.status(400).json({ error: 'a valid email is required' });
  if (kind === 'area' && !area)
    return res.status(400).json({ error: 'area is required' });

  // Area requests must resolve to a real UK place — reject gibberish before it queues work.
  let geo = null;
  if (kind === 'area') {
    geo = await geocodeUK(area);
    if (geo.ok === false)
      return res.status(422).json({ error: `We couldn't find "${area}" as a UK place — check the spelling?` });
  }

  const subject = kind === 'signup'
    ? `GlutenSafe signup: ${email}`
    : `GlutenSafe area request: ${area}`;
  const lines = [
    `Kind: ${kind}`,
    `Email: ${email}`,
    kind === 'area' ? `Area searched: ${area}` : null,
    kind === 'area' && geo && geo.ok ? `Resolved: ${geo.place} (${geo.lat}, ${geo.lng})` : null,
    kind === 'area' && geo && geo.err ? `Resolved: UNVALIDATED (geocoder unreachable)` : null,
    `Newsletter opt-in: ${marketing ? 'YES' : 'no'}`,
    `When: ${new Date().toISOString()}`,
    `UA: ${String(req.headers['user-agent'] || '').slice(0, 200)}`,
  ].filter(Boolean);

  const t = nodemailer.createTransport({
    host: 'smtp.gmail.com', port: 587, secure: false,
    auth: { user: 'nanoluke521@gmail.com', pass: process.env.GMAIL_APP_PASSWORD },
  });
  await t.sendMail({
    from: '"GlutenSafe" <nanoluke521@gmail.com>',
    to: 'nanoluke521@gmail.com',
    replyTo: email,
    subject,
    text: lines.join('\n'),
  });
  return res.status(200).json({ ok: true });
}
