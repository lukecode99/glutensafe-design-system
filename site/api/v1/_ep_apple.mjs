// POST /api/v1/auth/apple — Sign in with Apple for the mobile app. Body {identityToken}.
// Verifies the Apple-issued JWT (signature against Apple's JWKS, issuer, audience = the app's
// bundle id, expiry), then mints the same stateless gs_session the magic link would — Apple is
// just another way to prove you own the email. Private-relay addresses are fine: they receive
// mail and key favourites like any other email. Behind V1_API_ENABLED.
import crypto from 'node:crypto';
import { flagOff } from './_v1.mjs';
import { sessionCookie, sessionToken } from '../_auth.mjs';

const APPLE_ISS = 'https://appleid.apple.com';
const APP_AUD = 'com.lukeholder.glutensafe';

// Apple rotates JWKS rarely; cache per warm lambda, refetch on unknown kid.
let jwksCache = null;
async function appleKey(kid) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!jwksCache || !jwksCache.keys.some((k) => k.kid === kid)) {
      const r = await fetch('https://appleid.apple.com/auth/keys');
      if (!r.ok) throw new Error(`JWKS fetch ${r.status}`);
      jwksCache = await r.json();
    }
    const jwk = jwksCache.keys.find((k) => k.kid === kid);
    if (jwk) return crypto.createPublicKey({ key: jwk, format: 'jwk' });
    jwksCache = null; // force refetch once
  }
  return null;
}

function b64json(s) {
  try { return JSON.parse(Buffer.from(s, 'base64url').toString('utf8')); } catch { return null; }
}

export default async function handler(req, res) {
  if (flagOff(res)) return;
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const idToken = String((req.body || {}).identityToken || '');
  const parts = idToken.split('.');
  const FAIL = { error: 'apple sign-in failed' };
  if (parts.length !== 3 || idToken.length > 4096) return res.status(400).json(FAIL);

  const header = b64json(parts[0]);
  const payload = b64json(parts[1]);
  if (!header || !payload || header.alg !== 'RS256') return res.status(401).json(FAIL);

  let key;
  try { key = await appleKey(header.kid); } catch { key = null; }
  if (!key) return res.status(401).json(FAIL);

  const ok = crypto.verify(
    'sha256',
    Buffer.from(`${parts[0]}.${parts[1]}`),
    key,
    Buffer.from(parts[2], 'base64url'),
  );
  const now = Math.floor(Date.now() / 1000);
  if (!ok || payload.iss !== APPLE_ISS || payload.aud !== APP_AUD || !(payload.exp > now)) {
    return res.status(401).json(FAIL);
  }

  const email = String(payload.email || '').toLowerCase().slice(0, 160).trim();
  if (!email) {
    // Apple includes the email claim on app-flow identity tokens; its absence means the grant
    // didn't carry one — nothing to key a session on.
    return res.status(400).json({ error: 'Apple did not share an email for this account' });
  }

  res.setHeader('Set-Cookie', sessionCookie(email)); // web parity with login
  return res.status(200).json({ ok: true, email, token: sessionToken(email) });
}
