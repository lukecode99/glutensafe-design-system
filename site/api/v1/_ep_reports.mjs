// POST /api/v1/reports — "Report a problem / challenge this rating" (spec §6b).
// Writes a moderation-queue row. NEVER auto-flips a grade — a report only ever queues a human
// (me) to re-check; the published tier is untouched. Anonymous allowed but deprioritised.
// Body: {venue_key, reason, detail?, contact_email?}
import { flagOff, db, readAuth, getOrCreateUser } from './_v1.mjs';
import crypto from 'crypto';

const REASONS = new Set(['glutened', 'no-longer-gf', 'prep-claim-wrong', 'closed', 'too-generous', 'too-harsh', 'other']);

export default async function handler(req, res) {
  if (flagOff(res)) return;
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const b = req.body || {};
  if (b.website_url) return res.status(200).json({ ok: true }); // honeypot
  const venue_key = String(b.venue_key || b.key || '').slice(0, 120).trim();
  const reason = String(b.reason || '').toLowerCase().trim();
  const detail = String(b.detail || '').slice(0, 2000).trim() || null;
  const contact = String(b.contact_email || '').slice(0, 160).trim() || null;
  if (!venue_key) return res.status(400).json({ error: 'venue_key required' });
  if (!REASONS.has(reason)) return res.status(400).json({ error: 'invalid reason' });

  const t = db();
  const exists = await t.execute({ sql: 'SELECT 1 FROM venues WHERE venue_key = ? LIMIT 1', args: [venue_key] });
  if (!exists.rows.length) return res.status(404).json({ error: 'unknown venue_key' });

  const email = readAuth(req);
  const user_id = email ? await getOrCreateUser(email) : null;
  const id = crypto.randomUUID();
  await t.execute({
    sql: `INSERT INTO reports(id, venue_key, user_id, reason, detail, contact_email, status, created_at)
          VALUES (?,?,?,?,?,?, 'queued', ?)`,
    args: [id, venue_key, user_id, reason, detail, contact || email || null, new Date().toISOString()],
  });
  // Grade is deliberately NOT changed here — moderation only.
  return res.status(200).json({ ok: true, id, status: 'queued' });
}
