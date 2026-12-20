// api/create-checkout.js
// Creates a Stripe Checkout session for the logged-in user.
// POST { plan: 'pro'|'premium', billing: 'monthly'|'yearly' }      -> subscription (promo price until PROMO_ENDS, then regular)
// POST { kind: 'topup', pack: 'covers20' }                          -> one-time top-up pack for the account you're working in
// POST { kind: 'label', seats }                                     -> Label plan: $19.99 per artist a month, artists get Premium
// Prices live in api/_billing.js.

import { planKey, priceId, PACKS, LABEL_MIN_SEATS, LABEL_MAX_SEATS, profile } from './_billing.js';
import { resolveAccount } from './_usage.js';

const SITE = 'https://studiosound.ai';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY || !process.env.STRIPE_SECRET_KEY) {
    return res.status(500).json({ error: 'Server configuration error' });
  }

  try {
    const acct = await resolveAccount(req);
    if (!acct.ok) return res.status(acct.status).json({ error: acct.message || acct.error });
    const user = acct.user;
    const body = req.body || {};
    const kind = body.kind || 'plan';

    // Plans and label billing are only for your own account
    if (kind !== 'topup' && acct.actingAs) return res.status(403).json({ error: 'Switch back to your own account to change plans.' });

    const params = new URLSearchParams();
    const meta = (k, v) => { params.append(`metadata[${k}]`, v); };
    const own = await profile(user.id, 'stripe_customer,stripe_subscription,label_subscription');
    if (own && own.stripe_customer) params.append('customer', own.stripe_customer);
    else params.append('customer_email', user.email);
    params.append('client_reference_id', user.id);
    meta('user_id', user.id);
    meta('kind', kind);

    if (kind === 'topup') {
      const pack = PACKS[body.pack];
      if (!pack) return res.status(400).json({ error: 'Pick a top-up pack.' });
      params.append('mode', 'payment');
      params.append('line_items[0][price]', await priceId(pack.key));
      params.append('line_items[0][quantity]', '1');
      meta('pack', body.pack);
      meta('account_id', acct.accountId);           // a manager can top up the artist they're working for
      params.append('success_url', `${SITE}/app.html?topup=` + (body.pack === 'clips5' ? 'clips#video' : '1'));
      params.append('cancel_url', `${SITE}/app.html`);
      if (!(own && own.stripe_customer)) params.append('customer_creation', 'always');
    } else if (kind === 'label') {
      if (own && own.label_subscription) return res.status(409).json({ error: 'You already have the Label plan. Change your seats on the Managers’ desk.' });
      const seats = Math.min(LABEL_MAX_SEATS, Math.max(LABEL_MIN_SEATS, parseInt(body.seats, 10) || LABEL_MIN_SEATS));
      params.append('mode', 'subscription');
      params.append('line_items[0][price]', await priceId('ss_label_seat'));
      params.append('line_items[0][quantity]', String(seats));
      params.append('subscription_data[metadata][user_id]', user.id);
      params.append('subscription_data[metadata][kind]', 'label');
      params.append('success_url', `${SITE}/app.html?label=1`);
      params.append('cancel_url', `${SITE}/pricing.html#label`);
    } else {
      const { plan, billing } = body;
      const key = planKey(plan, billing);
      if (!key) return res.status(400).json({ error: 'Invalid plan selection.' });
      if (own && own.stripe_subscription) return res.status(409).json({ error: 'You already have a plan. Switch plans from Settings → Manage plan.', portal: true });
      params.append('mode', 'subscription');
      params.append('line_items[0][price]', await priceId(key));
      params.append('line_items[0][quantity]', '1');
      meta('plan', plan);
      params.append('subscription_data[metadata][user_id]', user.id);
      params.append('subscription_data[metadata][plan]', plan);
      params.append('subscription_data[metadata][kind]', 'plan');
      params.append('subscription_data[metadata][price_key]', key);
      params.append('success_url', `${SITE}/app.html?upgraded=1`);
      params.append('cancel_url', `${SITE}/pricing.html`);
      params.append('allow_promotion_codes', 'true');
    }

    const r = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params
    });
    const session = await r.json();
    if (session.error) {
      console.error('Stripe error:', session.error);
      return res.status(400).json({ error: session.error.message });
    }
    return res.status(200).json({ url: session.url });
  } catch (error) {
    console.error('Checkout error:', error);
    return res.status(500).json({ error: 'Failed to start checkout', details: error.message });
  }
}

