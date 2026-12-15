// api/billing.js
// GET                         -> { promo, promoEnds, credits: { covers }, label: { active, seats, covered, waiting, minSeats, perSeat } }
//                                (no sign-in: just { promo, promoEnds } for the pricing page)
// POST { action: 'seats', seats } -> change the Label plan's seat count (prorated by Stripe), then re-sync covered artists
// Env: STRIPE_SECRET_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY

import { promoOn, PROMO_ENDS, stripe, profile, creditsLeft, syncLabel, LABEL_MIN_SEATS, LABEL_MAX_SEATS, PRICES } from './_billing.js';
import { resolveAccount } from './_usage.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const base = { promo: promoOn(), promoEnds: PROMO_ENDS };
  const signedIn = !!(req.headers.authorization || '').replace('Bearer ', '');
  if (req.method === 'GET' && !signedIn) return res.status(200).json(base);

  const acct = await resolveAccount(req);
  if (!acct.ok) return res.status(acct.status).json({ error: acct.message || acct.error });
  const me = acct.user.id;

  try {
    if (req.method === 'POST') {
      const body = req.body || {};
      if (body.action !== 'seats') return res.status(400).json({ error: 'Unknown action' });
      if (acct.actingAs) return res.status(403).json({ error: 'Switch back to your own account to change seats.' });
      const p = await profile(me, 'label_subscription');
      if (!p || !p.label_subscription) return res.status(400).json({ error: 'You don’t have the Label plan yet.' });
      const seats = Math.min(LABEL_MAX_SEATS, Math.max(LABEL_MIN_SEATS, parseInt(body.seats, 10) || 0));
      const sub = await stripe(`subscriptions/${p.label_subscription}`);
      const item = sub.items && sub.items.data && sub.items.data[0];
      if (!item) return res.status(400).json({ error: 'Could not find your Label plan at Stripe.' });
      if (item.quantity !== seats) {
        await stripe(`subscription_items/${item.id}`, { method: 'POST', form: { quantity: String(seats), proration_behavior: 'create_prorations' } });
      }
      await fetch(`${process.env.SUPABASE_URL}/rest/v1/profiles?id=eq.${me}`, {
        method: 'PATCH',
        headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify({ label_seats: seats })
      });
    }

    const p = await profile(me, 'label_subscription,label_seats');
    let label = { active: false, seats: 0, covered: [], waiting: [] };
    if (p && p.label_subscription) { const s = await syncLabel(me); label = { active: true, ...s }; }
    label.minSeats = LABEL_MIN_SEATS;
    label.perSeat = PRICES.ss_label_seat.cents / 100;
    const credits = { covers: Math.floor((await creditsLeft(acct.accountId, 'cover_art')) / 2) };
    return res.status(200).json({ ...base, credits, label });
  } catch (e) {
    console.error('billing', e);
    return res.status(500).json({ error: e.message || 'Billing error' });
  }
}
