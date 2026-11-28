// POST /api/claim — venue self-serve "claim your listing" submissions.
// Forwards to nanoluke521@gmail.com (watched inbox); grading stays manual — a submission is
// first-party evidence but the submitter must be verified before any tier change.
import nodemailer from 'nodemailer';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const b = req.body || {};
  if (b.website_url) return res.status(200).json({ ok: true }); // honeypot: pretend success
  const venue = String(b.venue || '').slice(0, 120).trim();
  const postcode = String(b.postcode || '').slice(0, 12).trim();
  const email = String(b.email || '').slice(0, 120).trim();
  if (!venue || !postcode || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
    return res.status(400).json({ error: 'venue, postcode and a valid email are required' });

  const lines = [
    `Venue: ${venue}`,
    `Postcode: ${postcode}`,
    `Submitted by: ${String(b.name || '').slice(0, 80)} (${String(b.role || '').slice(0, 40)})`,
    `Email: ${email}`,
    `Safeguards ticked: ${[].concat(b.safeguards || []).map(s => String(s).slice(0, 40)).join(', ') || 'none'}`,
    `GF menu link: ${String(b.menu_link || '').slice(0, 300)}`,
    `Notes: ${String(b.notes || '').slice(0, 1500)}`,
  ];
  const t = nodemailer.createTransport({
    host: 'smtp.gmail.com', port: 587, secure: false,
    auth: { user: 'nanoluke521@gmail.com', pass: process.env.GMAIL_APP_PASSWORD },
  });
  await t.sendMail({
    from: '"GlutenSafe claims" <nanoluke521@gmail.com>',
    to: 'nanoluke521@gmail.com',
    replyTo: email,
    subject: `GlutenSafe claim: ${venue} (${postcode})`,
    text: lines.join('\n'),
  });
  return res.status(200).json({ ok: true });
}
