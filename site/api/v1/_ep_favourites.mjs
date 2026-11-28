// /api/v1/me/favourites — the signed-in user's saved places ("My places", spec §5).
//   GET               -> list the user's favourites, joined to current venue data
//   POST   {venue_key}-> add a favourite (idempotent)
//   DELETE {venue_key}-> remove a favourite
// Anchored to venue_key (the FHRS id where present) so a re-publish never detaches a save.
// The user row is materialised lazily on first write. Behind V1_API_ENABLED.
import { flagOff, db, readAuth, getOrCreateUser, toVenue } from './_v1.mjs';

function bodyKey(req) {
  const b = req.body || {};
  return String(b.venue_key || b.key || b.fhrs_id || (req.query && req.query.venue_key) || '').slice(0, 120).trim();
}

export default async function handler(req, res) {
  if (flagOff(res)) return;
  res.setHeader('Cache-Control', 'private, no-store');
  const email = readAuth(req);
  if (!email) return res.status(401).json({ error: 'sign in required' });
  const t = db();

  if (req.method === 'GET') {
    const uid = await getOrCreateUser(email);
    const rs = await t.execute({
      sql: `SELECT v.*, f.created_at AS fav_at
            FROM favourites f JOIN venues v ON v.venue_key = f.venue_key
            WHERE f.user_id = ? ORDER BY f.created_at DESC`,
      args: [uid],
    });
    const venues = rs.rows.map((r) => ({ ...toVenue(r), favouritedAt: r.fav_at }));
    return res.status(200).json({ email, count: venues.length, venues });
  }

  if (req.method === 'POST') {
    const key = bodyKey(req);
    if (!key) return res.status(400).json({ error: 'venue_key required' });
    // Only allow saving a venue that actually exists in the published set.
    const exists = await t.execute({ sql: 'SELECT 1 FROM venues WHERE venue_key = ? LIMIT 1', args: [key] });
    if (!exists.rows.length) return res.status(404).json({ error: 'unknown venue_key' });
    const uid = await getOrCreateUser(email);
    await t.execute({
      sql: 'INSERT OR IGNORE INTO favourites(user_id, venue_key, created_at) VALUES (?,?,?)',
      args: [uid, key, new Date().toISOString()],
    });
    return res.status(200).json({ ok: true, venue_key: key });
  }

  if (req.method === 'DELETE') {
    const key = bodyKey(req);
    if (!key) return res.status(400).json({ error: 'venue_key required' });
    const uid = await getOrCreateUser(email);
    await t.execute({ sql: 'DELETE FROM favourites WHERE user_id = ? AND venue_key = ?', args: [uid, key] });
    return res.status(200).json({ ok: true, venue_key: key });
  }

  return res.status(405).json({ error: 'GET, POST or DELETE' });
}
