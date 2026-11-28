// POST /api/auth/request  {email, marketing?} — emails a one-time magic sign-in link.
// Stateless: the link carries a 30-min HMAC-signed token; no DB. Reuses the Gmail sender.
import nodemailer from 'nodemailer';
import { magicToken } from '../_auth.mjs';

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

function transport() {
  return nodemailer.createTransport({
    host: 'smtp.gmail.com', port: 587, secure: false,
    auth: { user: 'nanoluke521@gmail.com', pass: process.env.GMAIL_APP_PASSWORD },
  });
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const b = req.body || {};
  if (b.website_url) return res.status(200).json({ ok: true }); // honeypot
  const email = String(b.email || '').slice(0, 120).trim();
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'a valid email is required' });

  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const proto = req.headers['x-forwarded-proto'] || 'https';
  // app:true → verify hands the session back to the mobile app via its glutensafe:// scheme
  const appFlag = b.app === true || b.app === 'true' ? '&app=1' : '';
  const link = `${proto}://${host}/api/auth/verify?token=${encodeURIComponent(magicToken(email))}${appFlag}`;

  const t = transport();
  await t.sendMail({
    from: '"GlutenSafe" <nanoluke521@gmail.com>',
    to: email,
    subject: 'Your GlutenSafe sign-in link',
    text: `Tap to sign in to GlutenSafe (valid 30 minutes):\n\n${link}\n\nIf you didn't request this, ignore this email.`,
    html: `<p>Tap to sign in to GlutenSafe (valid 30 minutes):</p>`
      + `<p><a href="${link}" style="display:inline-block;background:#0f766e;color:#fff;padding:11px 18px;border-radius:10px;text-decoration:none;font-weight:700">Sign in to GlutenSafe</a></p>`
      + `<p style="color:#667;font-size:13px">Or paste this link: <br>${link}</p>`
      + `<p style="color:#999;font-size:12px">If you didn't request this, ignore this email.</p>`,
  });

  // Consent record: transactional link is above; the newsletter is a SEPARATE opt-in.
  if (b.marketing === true || b.marketing === 'true') {
    try {
      await t.sendMail({
        from: '"GlutenSafe" <nanoluke521@gmail.com>',
        to: 'nanoluke521@gmail.com',
        subject: `Gluten Science Weekly opt-in: ${email}`,
        text: `Newsletter opt-in at sign-in.\nEmail: ${email}\nWhen: ${new Date().toISOString()}`,
      });
    } catch { /* opt-in note is best-effort; don't fail the sign-in */ }
  }

  return res.status(200).json({ ok: true });
}
