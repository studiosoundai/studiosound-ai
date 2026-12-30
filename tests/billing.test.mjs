import test from 'node:test';
import assert from 'node:assert/strict';
import { processBillingEvent } from '../api/_billing-events.js';
import webhook from '../api/stripe-webhook.js';

const owner = '11111111-1111-4111-8111-111111111111';
const subscription = (status = 'active', extra = {}) => ({ id: 'sub_one', customer: 'cus_one', created: 100,
  status, metadata: { user_id: owner, kind: 'plan' }, items: { data: [{ quantity: 3, price: { lookup_key: 'ss_premium_monthly_promo' } }] }, ...extra });
const event = (id, type = 'customer.subscription.updated', object = subscription()) => ({ id, type, data: { object } });
function setup(t, { p = {}, subs = {}, gift = null } = {}) {
  process.env.SUPABASE_URL = 'https://db.test'; process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock'; process.env.STRIPE_SECRET_KEY = 'mock';
  const state = { p: { id: owner, plan: 'premium', stripe_customer: 'cus_one', stripe_subscription: 'sub_one', ...p },
    subs: { sub_one: subscription(), ...subs }, receipts: new Set(), credits: new Set(), patches: [], calls: [], locked: false, gifts: 0, giftFail: false, event: null };
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    state.calls.push(String(url));
    const u = new URL(url), body = init.body ? JSON.parse(init.body) : null;
    if (u.hostname === 'api.stripe.com') {
      if (u.pathname.startsWith('/v1/events/')) return Response.json(state.event);
      const id = u.pathname.split('/').pop();
      if (!state.subs[id]) throw Error('Missing mock subscription ' + id);
      return Response.json(state.subs[id]);
    }
    const path = u.pathname.replace('/rest/v1/', '');
    if (path === 'profiles' && init.method === 'PATCH') { Object.assign(state.p, body); state.patches.push(body); return Response.json(null); }
    if (path === 'profiles') {
      if (u.searchParams.has('covered_by')) return Response.json([]);
      if (u.searchParams.has('or')) return Response.json(Object.values(state.p).some(v => u.searchParams.get('or').includes(v)) ? [{ id: owner }] : []);
      return Response.json([state.p]);
    }
    if (path === 'managers') return Response.json([]);
    if (path === 'rpc/claim_billing_event') {
      if (state.receipts.has(body.p_event)) return Response.json('processed');
      if (state.locked) return Response.json('busy'); state.locked = true; return Response.json('claimed');
    }
    if (path === 'rpc/finish_billing_event') { state.receipts.add(body.p_event); state.locked = false; return Response.json(true); }
    if (path === 'rpc/release_billing_event') { state.locked = false; return Response.json(null); }
    if (path === 'rpc/gift_apply_user') {
      if (state.giftFail) throw Error('gift temporarily unavailable');
      state.gifts++; if (gift) state.p.plan = gift; return Response.json(gift);
    }
    if (path === 'rpc/grant_credit') { state.credits.add(body.p_source); return Response.json(true); }
    throw Error('Unexpected fetch ' + url);
  });
  return state;
}
for (const status of ['active', 'trialing', 'past_due']) test(`${status} preserves paid access`, async t => {
  const s = setup(t, { p: { plan: 'free' }, subs: { sub_one: subscription(status) } });
  await processBillingEvent(event('evt_live')); assert.equal(s.p.plan, 'premium');
});
for (const status of ['unpaid', 'paused', 'incomplete']) test(`${status} removes paid access but keeps subscription for recovery`, async t => {
  const s = setup(t, { subs: { sub_one: subscription(status) } });
  await processBillingEvent(event('evt_unpaid')); assert.equal(s.p.plan, 'free'); assert.equal(s.p.stripe_subscription, 'sub_one');
});
test('cancel-at-period-end remains usable until Stripe actually cancels it', async t => {
  const s = setup(t, { subs: { sub_one: subscription('active', { cancel_at_period_end: true }) } });
  await processBillingEvent(event('evt_cancel')); assert.equal(s.p.plan, 'premium');
});
test('terminal subscription restores gift', async t => {
  const s = setup(t, { subs: { sub_one: subscription('canceled') }, gift: 'pro' });
  await processBillingEvent(event('evt_end')); assert.equal(s.p.plan, 'pro'); assert.equal(s.p.stripe_subscription, null);
});
test('failed gift restoration retries without marking event processed', async t => {
  const s = setup(t, { subs: { sub_one: subscription('canceled') }, gift: 'premium' }); s.giftFail = true;
  await assert.rejects(processBillingEvent(event('evt_gift'))); assert.equal(s.receipts.size, 0);
  s.giftFail = false; await processBillingEvent(event('evt_gift')); assert.equal(s.p.plan, 'premium');
});
test('unrelated gifted access survives an old canceled checkout', async t => {
  const s = setup(t, { p: { stripe_subscription: null }, subs: { sub_one: subscription('canceled') } });
  await processBillingEvent(event('evt_old', 'checkout.session.completed', { customer: 'cus_one', subscription: 'sub_one', client_reference_id: owner, metadata: { plan: 'premium' } }));
  assert.equal(s.p.plan, 'premium'); assert.equal(s.patches.length, 0);
});
test('late active event reads currently unpaid subscription', async t => {
  const s = setup(t, { subs: { sub_one: subscription('unpaid') } });
  await processBillingEvent(event('evt_old_active', 'customer.subscription.updated', subscription('active')));
  assert.equal(s.p.plan, 'free');
});
test('old checkout cannot resurrect a canceled subscription', async t => {
  const s = setup(t, { p: { plan: 'free', stripe_subscription: null }, subs: { sub_one: subscription('canceled') } });
  await processBillingEvent(event('evt_old_checkout', 'checkout.session.completed', { customer: 'cus_one', subscription: 'sub_one', client_reference_id: owner, metadata: { plan: 'premium' } }));
  assert.equal(s.p.plan, 'free'); assert.equal(s.p.stripe_subscription, null);
});
test('old subscription cannot displace a newer active subscription', async t => {
  const s = setup(t, { p: { stripe_subscription: 'sub_new', plan: 'pro' }, subs: { sub_new: subscription('active', { id: 'sub_new', created: 200 }) } });
  await processBillingEvent(event('evt_old')); assert.equal(s.p.stripe_subscription, 'sub_new'); assert.equal(s.p.plan, 'pro');
});
test('new purchase can replace a terminated previous subscription', async t => {
  const s = setup(t, { subs: { sub_one: subscription('canceled'), sub_new: subscription('active', { id: 'sub_new', created: 200 }) } });
  await processBillingEvent(event('evt_new', 'customer.subscription.updated', subscription('active', { id: 'sub_new' })));
  assert.equal(s.p.stripe_subscription, 'sub_new');
});
test('duplicate event does not repeat profile writes', async t => {
  const s = setup(t); await processBillingEvent(event('evt_once')); const writes = s.patches.length;
  await processBillingEvent(event('evt_once')); assert.equal(s.patches.length, writes);
});
test('concurrent same-account events are retried rather than racing profile writes', async t => {
  const s = setup(t); const results = await Promise.allSettled([processBillingEvent(event('evt_a')), processBillingEvent(event('evt_b'))]);
  assert.equal(results.filter(r => r.status === 'rejected').length, 1);
  await processBillingEvent(event('evt_b')); assert.equal(s.receipts.size, 2);
});
test('invoice recovery uses latest subscription', async t => {
  const s = setup(t, { p: { plan: 'free' } });
  await processBillingEvent(event('evt_invoice', 'invoice.paid', { customer: 'cus_one', parent: { subscription_details: { subscription: 'sub_one' } } }));
  assert.equal(s.p.plan, 'premium');
});
test('unpaid label loses seats, recovered label regains them', async t => {
  const sub = subscription('unpaid', { metadata: { kind: 'label', user_id: owner } });
  const s = setup(t, { p: { label_subscription: 'sub_one', stripe_subscription: null, label_seats: 3 }, subs: { sub_one: sub } });
  await processBillingEvent(event('evt_label')); assert.equal(s.p.label_seats, 0);
  s.subs.sub_one.status = 'active'; await processBillingEvent(event('evt_label_recovered')); assert.equal(s.p.label_seats, 3);
});
test('async top-up success grants once per Checkout session', async t => {
  const s = setup(t); const obj = { id: 'cs_pack', customer: 'cus_one', payment_status: 'paid', metadata: { kind: 'topup', pack: 'covers20' } };
  await processBillingEvent(event('evt_pack', 'checkout.session.completed', obj));
  await processBillingEvent(event('evt_async', 'checkout.session.async_payment_succeeded', obj)); assert.equal(s.credits.size, 1);
});
test('unpaid top-up checkout grants no credits', async t => {
  const s = setup(t); await processBillingEvent(event('evt_pending', 'checkout.session.completed', { customer: 'cus_one', payment_status: 'unpaid', metadata: { kind: 'topup', pack: 'covers20' } }));
  assert.equal(s.credits.size, 0);
});
test('unknown paid price is retried and never silently mapped to Pro', async t => {
  const s = setup(t, { subs: { sub_one: subscription('active', { items: { data: [{ price: { id: 'unknown' } }] } }) } });
  await assert.rejects(processBillingEvent(event('evt_unknown'))); assert.equal(s.receipts.size, 0);
});
test('webhook ignores posted event data and fetches the verified event', async t => {
  const s = setup(t, { subs: { sub_one: subscription('unpaid') } }); s.event = event('evt_verified');
  const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  await webhook({ method: 'POST', body: { id: 'evt_verified', data: { object: { plan: 'premium' } } } }, res);
  assert.equal(res.code, 200); assert.equal(s.p.plan, 'free');
});

test('fresh label-seat reconciliation rejects stale local seats for an unpaid subscription', async t => {
  const { syncLabel } = await import('../api/_billing.js');
  const s = setup(t, { p: { stripe_subscription: null, label_subscription: 'sub_one', label_seats: 9 },
    subs: { sub_one: subscription('unpaid', { metadata: { kind: 'label' } }) } });
  const r = await syncLabel(owner); assert.equal(r.seats, 0); assert.equal(s.p.label_seats, 0);
});

test('paid label-seat reconciliation uses current Stripe quantity', async t => {
  const { syncLabel } = await import('../api/_billing.js');
  const s = setup(t, { p: { stripe_subscription: null, label_subscription: 'sub_one', label_seats: 9 } });
  const r = await syncLabel(owner); assert.equal(r.seats, 3); assert.equal(s.p.label_seats, 3);
});

test('existing prices and launch boundary remain stable', async () => {
  const { planKey, planOfPrice, PRICES } = await import('../api/_billing.js');
  assert.equal(planKey('pro', 'monthly', Date.parse('2027-01-01T04:59:59Z')), 'ss_pro_monthly_promo');
  assert.equal(planKey('pro', 'monthly', Date.parse('2027-01-01T05:00:00Z')), 'ss_pro_monthly');
  assert.equal(PRICES.ss_pro_monthly_promo.cents, 999); assert.equal(PRICES.ss_premium_monthly_promo.cents, 2499);
  assert.equal(planOfPrice({ id: 'price_1TqaG2Ab4vTz0BaxwrQhTwJp' }), 'pro');
});
