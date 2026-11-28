// Single router for the whole v1 API — ONE Vercel serverless function (the Hobby plan caps a
// deployment at 12). vercel.json rewrites /api/v1/:path* here; this function reads the ORIGINAL
// path off req.url and dispatches to the underscore-prefixed handler modules (those are ignored
// by Vercel's function detector, so the entire surface costs a single function slot).
// Each handler still does its own V1_API_ENABLED flag check and auth.
import venuesH from './_ep_venues.mjs';
import nearH from './_ep_near.mjs';
import venueH from './_ep_venue.mjs';
import favouritesH from './_ep_favourites.mjs';
import reportsH from './_ep_reports.mjs';
import loginH from './_ep_login.mjs';
import passwordH from './_ep_password.mjs';
import appleH from './_ep_apple.mjs';
import trackH from './_ep_track.mjs';

// Extract the path segments after /api/v1/ from the original request URL.
function segments(req) {
  const q = req.query || {};
  // Prefer Vercel's parsed catch-all param if present; otherwise parse req.url ourselves.
  let raw = Array.isArray(q.path) ? q.path.join('/') : (typeof q.path === 'string' ? q.path : '');
  if (!raw) {
    const url = String(req.url || '');
    const noQs = url.split('?')[0];
    const m = noQs.match(/\/api\/v1\/?(.*)$/);
    raw = m ? m[1] : '';
  }
  return raw.split('/').map((s) => { try { return decodeURIComponent(s); } catch { return s; } }).filter(Boolean);
}

export default async function handler(req, res) {
  const seg = segments(req);
  const p = seg.map((s) => s.toLowerCase());

  // /venues  and  /venues/near
  if (p[0] === 'venues') {
    if (p.length === 1) return venuesH(req, res);
    if (p[1] === 'near' && p.length === 2) return nearH(req, res);
  }
  // /venue/:id
  if (p[0] === 'venue' && seg.length === 2) {
    req.query = { ...(req.query || {}), id: seg[1] };
    return venueH(req, res);
  }
  // /me/favourites
  if (p[0] === 'me' && p[1] === 'favourites' && p.length === 2) return favouritesH(req, res);
  // /reports
  if (p[0] === 'reports' && p.length === 1) return reportsH(req, res);
  // /track  (first-party analytics; no auth)
  if (p[0] === 'track' && p.length === 1) return trackH(req, res);
  // /auth/login  /auth/password
  if (p[0] === 'auth' && p.length === 2) {
    if (p[1] === 'login') return loginH(req, res);
    if (p[1] === 'password') return passwordH(req, res);
    if (p[1] === 'apple') return appleH(req, res);
  }

  return res.status(404).json({ error: 'not found' });
}
