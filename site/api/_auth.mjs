// Shared, no-dependency auth for GlutenSafe (Luke 1-Sep). Underscore-prefixed so Vercel
// never serves it — it's imported into the API functions and bundled with them.
//
// Model: stateless signed tokens (HMAC-SHA256, no DB).
//   magic token   {email, exp, t:'m'}  — emailed as a one-time sign-in link (30 min)
//   session token {email, exp, t:'s'}  — set as an HttpOnly cookie after verify (30 days)
// The dataset (/api/venues) only returns the full list when a valid session cookie is
// present. Without it, the browser can't read the cookie (HttpOnly) and gets a 2-venue
// preview — so the data file is no longer public.
import crypto from 'crypto';

const SECRET = process.env.SESSION_SECRET || 'dev-insecure-secret-change-me';
const b64 = (buf) => Buffer.from(buf).toString('base64url');
const hmac = (data) => crypto.createHmac('sha256', SECRET).update(data).digest('base64url');

function safeEq(a, b) {
  const ab = Buffer.from(String(a)), bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

export function signToken(obj) {
  const body = b64(JSON.stringify(obj));
  return body + '.' + hmac(body);
}

export function verifyToken(token) {
  if (!token || typeof token !== 'string' || token.indexOf('.') < 0) return null;
  const i = token.lastIndexOf('.');
  const body = token.slice(0, i), sig = token.slice(i + 1);
  if (!safeEq(hmac(body), sig)) return null;
  let obj;
  try { obj = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
  if (obj && obj.exp && Date.now() > obj.exp) return null;
  return obj;
}

export const MAGIC_TTL = 30 * 60 * 1000;          // 30 minutes
export const SESSION_TTL = 30 * 24 * 60 * 60 * 1000; // 30 days

export function magicToken(email) {
  return signToken({ email, exp: Date.now() + MAGIC_TTL, t: 'm' });
}

export function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}

// Returns the signed-in email, or null.
export function readSession(req) {
  const o = verifyToken(parseCookies(req).gs_session);
  return o && o.t === 's' && o.email ? o.email : null;
}

export function sessionCookie(email) {
  const v = signToken({ email, exp: Date.now() + SESSION_TTL, t: 's' });
  return `gs_session=${v}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL / 1000}`;
}

export function clearCookie() {
  return 'gs_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0';
}

// The session token, reusable as a bearer for the app (same value the web cookie carries).
export function sessionToken(email) {
  return signToken({ email, exp: Date.now() + SESSION_TTL, t: 's' });
}

// --- optional password (spec §4) --------------------------------------------
// Magic-link stays the default sign-in; a password is OPTIONAL. Hashed with scrypt (a proper
// KDF, no native dependency) — never stored in plaintext. Format: scrypt$<saltHex>$<hashHex>.
export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const dk = crypto.scryptSync(String(pw), salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('hex')}$${dk.toString('hex')}`;
}

export function verifyPassword(pw, stored) {
  if (!stored || typeof stored !== 'string') return false;
  const [scheme, saltHex, hashHex] = stored.split('$');
  if (scheme !== 'scrypt' || !saltHex || !hashHex) return false;
  const dk = crypto.scryptSync(String(pw), Buffer.from(saltHex, 'hex'), 64, { N: 16384, r: 8, p: 1 });
  const want = Buffer.from(hashHex, 'hex');
  return dk.length === want.length && crypto.timingSafeEqual(dk, want);
}
