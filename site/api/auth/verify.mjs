// GET /api/auth/verify?token=... — validates a magic link, sets the session cookie, redirects.
import { verifyToken, sessionCookie, sessionToken } from '../_auth.mjs';

export default function handler(req, res) {
  const token = (req.query && req.query.token) || '';
  const o = verifyToken(token);
  if (!o || o.t !== 'm' || !o.email) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(400).send(
      '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">'
      + '<div style="font-family:system-ui;max-width:420px;margin:14vh auto;padding:0 20px;text-align:center">'
      + '<h2>This sign-in link is invalid or expired.</h2>'
      + '<p style="color:#667">Links last 30 minutes. Head back and request a fresh one.</p>'
      + '<p><a href="/" style="color:#0f766e;font-weight:700">← Back to GlutenSafe</a></p></div>');
  }
  res.setHeader('Set-Cookie', sessionCookie(o.email));

  // App flow (&app=1 on the emailed link): hand the bearer token to the mobile app via its
  // URL scheme. A tiny HTML trampoline, not a bare 302 — mail-app browsers and Safari only
  // follow custom-scheme redirects from a page context (and the button is the tap fallback).
  if (req.query && req.query.app) {
    const deep = `glutensafe://signin?token=${encodeURIComponent(sessionToken(o.email))}&email=${encodeURIComponent(o.email)}`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(
      '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">'
      + '<div style="font-family:system-ui;max-width:420px;margin:14vh auto;padding:0 20px;text-align:center">'
      + '<h2>You’re signed in ✓</h2>'
      + '<p style="color:#667">Tap below if the GlutenSafe app doesn’t open by itself.</p>'
      + `<p><a href="${deep}" style="display:inline-block;background:#0f766e;color:#fff;padding:11px 18px;border-radius:10px;text-decoration:none;font-weight:700">Open the GlutenSafe app</a></p></div>`
      + `<script>location.href=${JSON.stringify(deep)}</script>`);
  }

  res.statusCode = 302;
  res.setHeader('Location', '/?signedin=1');
  res.end();
}
