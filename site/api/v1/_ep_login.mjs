// POST /api/v1/auth/login — password sign-in for users who set one (magic link stays the
// default and always works). Body {email, password}. On success: sets the web session cookie
// AND returns the token as a bearer for the app (spec §4). Behind V1_API_ENABLED.
//
// Deliberately vague on failure (same message for unknown email / no password set / wrong
// password) so it can't be used to enumerate which emails have accounts or passwords.
import { flagOff, db } from './_v1.mjs';
import { verifyPassword, sessionCookie, sessionToken } from '../_auth.mjs';

export default async function handler(req, res) {
  if (flagOff(res)) return;
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const b = req.body || {};
  const email = String(b.email || '').toLowerCase().slice(0, 160).trim();
  const pw = String(b.password || '');
  const FAIL = { error: 'invalid email or password' };
  if (!email || !pw) return res.status(400).json(FAIL);

  const rs = await db().execute({ sql: 'SELECT password_hash FROM users WHERE email = ?', args: [email] });
  const hash = rs.rows.length ? rs.rows[0].password_hash : null;
  if (!hash || !verifyPassword(pw, hash)) return res.status(401).json(FAIL);

  res.setHeader('Set-Cookie', sessionCookie(email)); // web
  return res.status(200).json({ ok: true, email, token: sessionToken(email) }); // app bearer
}
