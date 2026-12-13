import { workspaceAccess } from './workspace.js';

// Blue Fox's desk: the artist's recent Zliing orders, matched by their StudioSound email.
// Zliing only answers StudioSound's server (shared handoff secret), and only for a confirmed,
// approved Zliing seller with the same email. Read-only.
const ZLIING = (process.env.ZLIING_FUNCTIONS_URL || 'https://jtuqdqncjriolcymedet.supabase.co/functions/v1').replace(/\/$/, '');

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'GET') return res.status(405).json({ error: 'method' });
  try {
    const w = await workspaceAccess(req);
    if (!w.ok) return res.status(w.status === 401 ? 401 : 403).json({ error: w.status === 401 ? 'sign_in' : 'unlinked' });
    if (w.actingAs) return res.status(403).json({ error: 'unlinked' });
    const secret = process.env.ZLIING_HANDOFF_SECRET || process.env.STUDIOSOUND_HANDOFF_SECRET;
    if (!secret || secret.length < 32) return res.status(503).json({ error: 'setup_pending' });
    const email = String((w.accountEmail || '')).toLowerCase();
    const r = await fetch(ZLIING + '/studiosound-seller-orders', {
      method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'x-handoff-secret': secret },
      body: JSON.stringify({ email }), signal: AbortSignal.timeout(20000)
    });
    if (!r.ok) return res.status(503).json({ error: 'orders_unavailable' });
    const data = await r.json();
    if (!data.linked) return res.status(403).json({ error: 'unlinked' });
    if (!Array.isArray(data.orders)) throw Error('shape');
    return res.json({ orders: data.orders, truncated: data.truncated === true, asOf: new Date().toISOString() });
  } catch (e) { return res.status(503).json({ error: 'orders_unavailable' }); }
}
