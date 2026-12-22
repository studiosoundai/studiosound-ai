// Fired by a Supabase Database Webhook whenever a new profile row is created.
// Sends a signup alert to hello@. The artist's welcome email waits until they confirm their email
// (sent here if the account is already confirmed, e.g. Google sign-in; otherwise by /api/welcome on their first visit).

import { authUser, sendWelcome } from './_welcome.js';
import { TEAM_ALERTS } from './_crew.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  // Only Supabase (holding our secret) may call this
  if (req.headers['x-webhook-secret'] !== process.env.WEBHOOK_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const record = req.body && req.body.record;
  if (!record || !record.email) return res.status(200).json({ ok: true, skipped: 'no email' });




  const send = (payload) => fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + process.env.RESEND_API_KEY,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });

  try {
    // 1. Welcome email, only if the account is already confirmed
    try { const u = record.id && await authUser(record.id); if (u && u.email_confirmed_at && !(u.app_metadata || {}).welcomed) await sendWelcome(u, record.full_name); } catch (e) { console.error('welcome', e && e.message); }

    // 2. Signup alert to you
    await send({
      from: 'StudioSound.ai <hello@studiosound.ai>',
      to: TEAM_ALERTS(),
      subject: 'New signup: ' + (record.full_name || record.email),
      html: `<p><strong>New StudioSound.ai user</strong></p>
             <p>Name: ${record.full_name || '—'}<br/>Email: ${record.email}<br/>Time: ${new Date().toUTCString()}</p>`
    });

    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error('new-user-hook:', e);
    // Never fail the webhook hard — signup itself already succeeded
    return res.status(200).json({ ok: false });
  }
}
