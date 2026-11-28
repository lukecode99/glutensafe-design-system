// POST /api/v1/auth/password — set or change the signed-in user's OPTIONAL password.
// Requires a valid session (reached via magic link OR an existing password login). This is also
// the "reset" path: a user who forgot their password signs in via magic link, then sets a new
// one here — so no separate reset-token flow is needed. Behind V1_API_ENABLED.
import { flagOff, db, readAuth, getOrCreateUser } from './_v1.mjs';
import { hashPassword } from '../_auth.mjs';

export default async function handler(req, res) {
  if (flagOff(res)) return;
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const email = readAuth(req);
  if (!email) return res.status(401).json({ error: 'sign in required' });

  const pw = String((req.body || {}).password || '');
  if (pw.length < 8) return res.status(400).json({ error: 'password must be at least 8 characters' });

  const uid = await getOrCreateUser(email);
  await db().execute({
    sql: 'UPDATE users SET password_hash = ? WHERE id = ?',
    args: [hashPassword(pw), uid],
  });
  return res.status(200).json({ ok: true });
}
