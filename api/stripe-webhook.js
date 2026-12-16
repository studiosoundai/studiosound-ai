// api/stripe-webhook.js
// Receives events from Stripe and updates plans, top-up credits and Label seats in Supabase.
// Authenticity: we re-fetch every event from Stripe's API by its ID before acting on it,
// so forged requests are ignored (they won't exist at Stripe).

import { stripe, db, planOfPrice, PACKS, syncLabel } from './_billing.js';
import { markPaid } from './_ads.js';

const patchProfile = (query, fields) => db(`profiles?${query}`, { method: 'PATCH', body: fields, prefer: 'return=minimal' });
const LIVE = ['active', 'trialing', 'past_due'];

function seatsOf(sub) {
  const item = sub.items && sub.items.data && sub.items.data[0];
  return item ? item.quantity || 0 : 0;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const incoming = req.body;
    if (!incoming || !incoming.id || !String(incoming.id).startsWith('evt_')) return res.status(400).json({ error: 'Invalid event' });

    let event;
    try { event = await stripe(`events/${incoming.id}`); }
    catch (e) { return res.status(400).json({ error: 'Event not found at Stripe' }); }

    const obj = event.data.object;
    const meta = obj.metadata || {};

    // ---------- Checkout finished ----------
    if (event.type === 'checkout.session.completed') {
      const userId = obj.client_reference_id || meta.user_id;
      const kind = meta.kind || 'plan';
      if (!userId) return res.status(200).json({ received: true });

      if (kind === 'ads') {   // ad budget + fee paid: launch the ad (api/_ads.js)
        if (obj.payment_status === 'paid') await markPaid(meta.campaign_id, obj);
        if (obj.customer) await patchProfile(`id=eq.${userId}&stripe_customer=is.null`, { stripe_customer: obj.customer });
        return res.status(200).json({ received: true });
      }
      if (kind === 'topup') {
        const pack = PACKS[meta.pack];
        if (pack && obj.payment_status === 'paid') {
          await db('rpc/grant_credit', { method: 'POST', body: { p_user: meta.account_id || userId, p_tool: pack.tool, p_amount: pack.amount, p_source: obj.id } });
          console.log(`Top-up ${meta.pack} for ${meta.account_id || userId}`);
        }
        if (obj.customer) await patchProfile(`id=eq.${userId}&stripe_customer=is.null`, { stripe_customer: obj.customer });
      } else if (kind === 'label') {
        let seats = 0;
        try { if (obj.subscription) seats = seatsOf(await stripe(`subscriptions/${obj.subscription}`)); } catch (e) {}
        await patchProfile(`id=eq.${userId}`, { label_subscription: obj.subscription || null, label_seats: seats });
        if (obj.customer) await patchProfile(`id=eq.${userId}&stripe_customer=is.null`, { stripe_customer: obj.customer });
        await syncLabel(userId);
        console.log(`Label plan for ${userId}: ${seats} seats`);
      } else {
        const plan = meta.plan || 'pro';
        await patchProfile(`id=eq.${userId}`, { plan, stripe_customer: obj.customer || null, stripe_subscription: obj.subscription || null, covered_by: null });
        console.log(`Upgraded user ${userId} to ${plan}`);
      }
    }

    // ---------- Subscription changed (portal switch, seats, payment state) ----------
    if (event.type === 'customer.subscription.updated') {
      const sub = obj;
      if (meta.kind === 'label') {
        const rows = await db(`profiles?label_subscription=eq.${sub.id}&select=id`);
        const id = (rows && rows[0] && rows[0].id) || meta.user_id;
        if (id) {
          await patchProfile(`id=eq.${id}`, { label_seats: LIVE.includes(sub.status) ? seatsOf(sub) : 0 });
          await syncLabel(id);
        }
      } else {
        const item = sub.items && sub.items.data && sub.items.data[0];
        const plan = planOfPrice(item && item.price) || meta.plan;
        if (plan && ['pro', 'premium'].includes(plan) && LIVE.includes(sub.status)) {
          if (meta.user_id) await patchProfile(`id=eq.${meta.user_id}`, { plan, stripe_subscription: sub.id });
          else await patchProfile(`stripe_subscription=eq.${sub.id}`, { plan });
        }
      }
    }

    // ---------- Subscription ended ----------
    if (event.type === 'customer.subscription.deleted') {
      const sub = obj;
      if (meta.kind === 'label') {
        const rows = await db(`profiles?label_subscription=eq.${sub.id}&select=id`);
        for (const r of rows || []) { await patchProfile(`id=eq.${r.id}`, { label_subscription: null, label_seats: 0 }); await syncLabel(r.id); }
      } else {
        const q = meta.user_id ? `id=eq.${meta.user_id}&stripe_subscription=eq.${sub.id}` : `stripe_subscription=eq.${sub.id}`;
        const rows = await db(`profiles?${q}&select=id`);
        await patchProfile(q, { plan: 'free', stripe_subscription: null });
        for (const r of rows || []) { try { await db('rpc/gift_apply_user', { method: 'POST', body: { p_user: r.id } }); } catch (e) {} }
        console.log('Subscription ended, user downgraded to free');
      }
    }

    return res.status(200).json({ received: true });
  } catch (error) {
    console.error('Webhook error:', error);
    return res.status(500).json({ error: 'Webhook processing failed' });
  }
}
