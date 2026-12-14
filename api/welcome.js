import { authUser, sendWelcome } from './_welcome.js';
// POST (signed in) -> { sent }  The welcome email, once, the first time a new artist opens the app after confirming.
// Only accounts created after this change went live and in the last 14 days (older ones got the welcome at sign-up).
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
  try {
    const token = (req.headers.authorization || '').replace('Bearer ', '');
    if (!token) return res.status(401).json({ error: 'Sign in first.' });
    const me = await fetch(process.env.SUPABASE_URL + '/auth/v1/user', { headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + token } });
    const who = me.ok ? await me.json() : null;
    if (!who || !who.id) return res.status(401).json({ error: 'Sign in first.' });
    const u = await authUser(who.id);
    const fresh = u && u.created_at && Date.parse(u.created_at) > Date.parse('2026-12-14T17:00:00Z') && Date.now() - Date.parse(u.created_at) < 14 * 86400000;
    if (!u || !u.email || !u.email_confirmed_at || (u.app_metadata || {}).welcomed || !fresh) return res.json({ sent: false });
    let name = null;
    try { const p = await fetch(process.env.SUPABASE_URL + '/rest/v1/profiles?id=eq.' + encodeURIComponent(u.id) + '&select=full_name', { headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + process.env.SUPABASE_SERVICE_ROLE_KEY } }); const rows = p.ok ? await p.json() : []; name = rows[0] && rows[0].full_name; } catch (e) {}
    await sendWelcome(u, name);
    return res.json({ sent: true });
  } catch (e) {
    console.error('welcome', e && e.message);
    return res.status(200).json({ sent: false });
  }
}
