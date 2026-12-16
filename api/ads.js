import { workspaceAccess, canAct, managerDenied } from './workspace.js';
import { db } from './_watch.js';
import { profile } from './_billing.js';
import { adsReady, quote, startCheckout, campaigns, FEE_PCT } from './_ads.js';

// Ads on Dev's desk. POST { action: 'list' } -> { ready, feePct, campaigns }
//                  POST { action: 'quote', daily, days } -> { budget_cents, fee_cents, total_cents, ... }
//                  POST { action: 'checkout', post_id, daily, days } -> { url } (Stripe Checkout: budget + fee)
const SITE = (process.env.SITE_URL || 'https://studiosound.ai').replace(/\/$/, '');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST.' });
    const w = await workspaceAccess(req);
    if (!w.ok) return res.status(w.status || 403).json({ error: w.reason === 'signin' ? 'Sign in to Studio Sound.' : 'Ads are part of the Artist Workspace.' });
    const b = req.body || {}, owner = w.accountId;
    if (b.action === 'list') return res.json({ ready: adsReady(), feePct: FEE_PCT(), campaigns: await campaigns(owner) });
    if (b.action === 'quote') return res.json(quote(b.daily, b.days));
    if (b.action === 'checkout') {
      if (!canAct(w) || w.actingAs) return res.status(403).json({ error: w.actingAs ? 'The artist pays for their own ads. Ask them to boost it from their account.' : managerDenied });
      if (!adsReady()) return res.status(409).json({ error: 'Ads aren’t switched on yet.' });
      if (!uuid.test(b.post_id || '')) return res.status(400).json({ error: 'Pick a post.' });
      const [post] = (await db('workspace_social_posts?id=eq.' + b.post_id + '&owner_id=eq.' + encodeURIComponent(owner) + '&select=id,owner_id,platform,status,provider_id')) || [];
      const me = await profile(owner, 'stripe_customer');
      return res.json(await startCheckout({ owner, email: w.accountEmail, customer: me && me.stripe_customer, post, daily: b.daily, days: b.days, site: SITE }));
    }
    return res.status(400).json({ error: 'Choose an ads action.' });
  } catch (e) {
    if (!e.httpStatus) console.error('ads', e && e.message);
    return res.status(e.httpStatus || 503).json({ error: e.httpStatus ? e.message : 'Ads are unavailable right now. Try again.' });
  }
}
