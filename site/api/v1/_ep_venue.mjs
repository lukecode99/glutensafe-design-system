// GET /api/v1/venue/:id — single venue by stable key. :id is the FHRS numeric id (the anchor
// for favourites + app deep-links); falls back to the slug key for the ~1.3% with no FHRS id.
// Signed-in only (full graded evidence rides along). Behind V1_API_ENABLED.
import { flagOff, db, readAuth, toVenue } from './_v1.mjs';

export default async function handler(req, res) {
  if (flagOff(res)) return;
  res.setHeader('Cache-Control', 'private, no-store');
  const email = readAuth(req);
  if (!email) return res.status(401).json({ error: 'sign in required' });

  const id = String((req.query && req.query.id) || '').slice(0, 120).trim();
  if (!id) return res.status(400).json({ error: 'id required' });

  const t = db();
  // Prefer FHRS id (numeric); otherwise match the slug venue_key. Either resolves one row.
  const rs = await t.execute({
    sql: 'SELECT * FROM venues WHERE fhrs_id = ? OR venue_key = ? LIMIT 1',
    args: [/^\d+$/.test(id) ? Number(id) : -1, id],
  });
  if (!rs.rows.length) return res.status(404).json({ error: 'venue not found' });
  return res.status(200).json({ venue: toVenue(rs.rows[0]), email });
}
