// POST /api/v1/track — first-party, privacy-friendly analytics (Luke 18-Sep: "know visitor
// numbers & searches"). No cookies, no PII, no third party. The client sends a random
// localStorage visitor id (unique-visitor counting) plus the event type. We enrich with the
// coarse geo Vercel already puts on the request headers (country/city — never the IP) and a
// crude bot flag, then write one row. Fire-and-forget from the browser (sendBeacon), so this
// endpoint always answers 200 fast and never blocks the UI.
//
// Deliberately NOT behind V1_ON: tracking is independent of the venue API and harmless. It
// shares the Turso client but writes to its own analytics_events table.
import { db } from './_v1.mjs';
import crypto from 'crypto';

const TYPES = new Set(['pageview', 'search', 'venue_view', 'near_me', 'notify_signup']);
const BOT = /bot|crawl|spider|slurp|bingpreview|facebookexternalhit|headless|lighthouse|pingdom|uptime|curl|wget|python-requests|axios|node-fetch/i;

let _ensured = false;
async function ensure(t) {
  if (_ensured) return;
  await t.execute(`CREATE TABLE IF NOT EXISTS analytics_events (
    id TEXT PRIMARY KEY, ts TEXT NOT NULL, day TEXT NOT NULL, type TEXT NOT NULL,
    q TEXT, path TEXT, visitor TEXT, country TEXT, city TEXT, referrer TEXT, bot INTEGER DEFAULT 0
  )`);
  await t.execute(`CREATE INDEX IF NOT EXISTS idx_ae_day ON analytics_events(day)`);
  await t.execute(`CREATE INDEX IF NOT EXISTS idx_ae_type ON analytics_events(type)`);
  _ensured = true;
}

const h1 = (req, k) => { const v = req.headers[k]; return Array.isArray(v) ? v[0] : (v || ''); };

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  // sendBeacon can't read a JSON response; keep it cheap and always-ok.
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const b = req.body || {};
  const type = String(b.type || '').toLowerCase().trim();
  if (!TYPES.has(type)) return res.status(200).json({ ok: true }); // silently ignore junk

  const q = type === 'search' ? String(b.q || '').slice(0, 120).trim() || null : null;
  const path = String(b.path || '').slice(0, 200).trim() || null;
  const visitor = String(b.visitor || '').replace(/[^a-zA-Z0-9-]/g, '').slice(0, 40) || null;
  const country = h1(req, 'x-vercel-ip-country').slice(0, 4) || null;
  const city = h1(req, 'x-vercel-ip-city').slice(0, 60) || null;
  const ref = h1(req, 'referer').slice(0, 200) || null;
  const bot = BOT.test(h1(req, 'user-agent')) ? 1 : 0;

  try {
    const t = db();
    await ensure(t);
    const now = new Date();
    await t.execute({
      sql: `INSERT INTO analytics_events(id, ts, day, type, q, path, visitor, country, city, referrer, bot)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      args: [crypto.randomUUID(), now.toISOString(), now.toISOString().slice(0, 10),
             type, q, path, visitor, country, city, ref, bot],
    });
  } catch (e) {
    // analytics must never break the page — swallow and still 200
    console.error('track error', String(e).slice(0, 120));
  }
  return res.status(200).json({ ok: true });
}
