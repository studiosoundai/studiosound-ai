import { randomUUID } from 'node:crypto';
import { stripe, db, profile, planOfPrice, PACKS, syncLabel, ENTITLED_STATUSES } from './_billing.js';
import { markPaid } from './_ads.js';

// Keep the existing past_due grace period. Unpaid, paused, incomplete and
// terminal subscriptions do not grant access. Cancel-at-period-end stays active.
export const ENTITLED = ENTITLED_STATUSES;
const TERMINAL = new Set(['canceled', 'incomplete_expired']);
const idOf = value => typeof value === 'string' ? value : value?.id;
const patch = (id, fields) => db(`profiles?id=eq.${encodeURIComponent(id)}`, { method: 'PATCH', body: fields });
const rpc = (name, body) => db('rpc/' + name, { method: 'POST', body });
const CHECKOUT = new Set(['checkout.session.completed', 'checkout.session.async_payment_succeeded']);
const INVOICE = new Set(['invoice.paid', 'invoice.payment_failed']);
const SUBSCRIPTION = new Set(['customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted',
  'customer.subscription.paused', 'customer.subscription.resumed']);

export async function processBillingEvent(event) {
  if (!CHECKOUT.has(event.type) && !SUBSCRIPTION.has(event.type) && !INVOICE.has(event.type)) return;
  const obj = event.data.object;
  const isCheckout = CHECKOUT.has(event.type);
  const subscriptionId = SUBSCRIPTION.has(event.type) ? obj.id : idOf(obj.subscription)
    || idOf(obj.parent?.subscription_details?.subscription);
  const customerId = idOf(obj.customer);
  // Ownership comes from stored Stripe resource mappings first. Metadata and
  // Checkout's reference are the bootstrap fallback for the first purchase.
  let owners = [];
  if (subscriptionId) owners = await db(`profiles?or=(stripe_subscription.eq.${encodeURIComponent(subscriptionId)},label_subscription.eq.${encodeURIComponent(subscriptionId)})&select=id`);
  if (!owners?.length && customerId) owners = await db(`profiles?stripe_customer=eq.${encodeURIComponent(customerId)}&select=id`);
  if (owners?.length > 1) throw new Error('Ambiguous Stripe ownership');
  let owner = owners?.[0]?.id || (isCheckout && (obj.client_reference_id || obj.metadata?.user_id)) || obj.metadata?.user_id;
  if (!owner && subscriptionId) {
    const initialSub = await stripe(`subscriptions/${subscriptionId}`);
    owner = initialSub.metadata?.user_id;
  }
  if (!owner) return; // another product in the Stripe account
  const token = randomUUID();
  const args = { p_owner: owner, p_event: event.id, p_token: token };
  const claim = await rpc('claim_billing_event', args);
  if (claim === 'processed') return;
  if (claim !== 'claimed') throw new Error('Billing event already processing; retry');
  try {
    const p = await profile(owner);
    if (!p) throw new Error('Billing profile missing; retry');
    if (p.stripe_customer && customerId && p.stripe_customer !== customerId) throw new Error('Stripe customer mismatch');
    if (customerId && !p.stripe_customer) await patch(owner, { stripe_customer: customerId });

    if (subscriptionId) {
      // Always read AFTER acquiring the account lease, including old or repeated
      // events. Event snapshots can arrive out of order.
      const sub = await stripe(`subscriptions/${subscriptionId}`);
      if (customerId && idOf(sub.customer) !== customerId) throw new Error('Subscription customer mismatch');
      const label = sub.metadata?.kind === 'label' || p.label_subscription === sub.id;
      const field = label ? 'label_subscription' : 'stripe_subscription';
      const currentId = p[field];
      let replace = !currentId || currentId === sub.id;
      if (currentId && currentId !== sub.id) {
        const current = await stripe(`subscriptions/${currentId}`);
        // An old subscription cannot displace a newer one, even if both are active.
        replace = TERMINAL.has(current.status) && ENTITLED.has(sub.status)
          && Number(sub.created) > Number(current.created);
      }
      if (replace) {
        const active = ENTITLED.has(sub.status), terminal = TERMINAL.has(sub.status);
        if (label) {
          // Do not let an unrelated inactive subscription clear a live label plan.
          if (active || currentId === sub.id) {
            await patch(owner, { label_subscription: terminal ? null : sub.id,
              label_seats: active ? Math.max(0, sub.items?.data?.[0]?.quantity || 0) : 0 });
          }
          await syncLabel(owner);
        } else if (active) {
          const plan = planOfPrice(sub.items?.data?.[0]?.price);
          if (!['pro', 'premium'].includes(plan)) throw new Error('Unknown subscription price');
          await patch(owner, { plan, stripe_subscription: sub.id, covered_by: null });
        } else if (currentId === sub.id) {
          // Only revoke the paid entitlement this subscription actually owns.
          // Preserve unrelated label coverage and restore gifts on termination.
          await patch(owner, { plan: p.covered_by ? 'premium' : 'free', stripe_subscription: terminal ? null : sub.id });
          if (terminal && !p.covered_by) await rpc('gift_apply_user', { p_user: owner });
        } else if (terminal && !currentId && p.plan === 'free' && !p.covered_by) {
          // Recover if the previous attempt cleared the subscription but failed
          // before restoring a gift. Never overwrite an unrelated paid/gift plan.
          await rpc('gift_apply_user', { p_user: owner });
        }
      }
    } else if (isCheckout && obj.payment_status === 'paid') {
      if (obj.metadata?.kind === 'topup') {
        const pack = PACKS[obj.metadata.pack];
        if (!pack) throw new Error('Unknown top-up pack');
        await rpc('grant_credit', { p_user: obj.metadata.account_id || owner, p_tool: pack.tool, p_amount: pack.amount, p_source: obj.id });
      } else if (obj.metadata?.kind === 'ads') {
        await markPaid(obj.metadata.campaign_id, obj);
      }
    }
    if (await rpc('finish_billing_event', args) !== true) throw new Error('Billing receipt was not saved');
  } finally {
    // On failure Stripe receives a non-2xx response and can retry. A crashed
    // invocation's lease expires; failed work is never marked processed.
    await rpc('release_billing_event', { p_owner: owner, p_token: token }).catch(() => {});
  }
}
