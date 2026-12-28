// api/_billing.js
// StudioSound prices and Stripe helpers (private: files starting with "_" aren't public routes).
//
// Launch lock-in: anyone who subscribes before PROMO_ENDS keeps the promo price for as long as they stay subscribed
// (Stripe keeps a subscription on the price it started on). From PROMO_ENDS new subscriptions use the regular prices.
// Yearly = 20% off 12 months.
//
// Prices are found in Stripe by lookup_key and created the first time they're needed (on the same Stripe products as
// the existing Pro / Premium prices), so nothing has to be set up by hand in the Stripe dashboard.
// Env: STRIPE_SECRET_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY

export const PROMO_ENDS = '2027-01-01T05:00:00Z';            // midnight Jan 1, New York time
export const promoOn = (now = Date.now()) => now < Date.parse(PROMO_ENDS);
// Preserve the existing past_due grace period while blocking unpaid access.
export const ENTITLED_STATUSES = new Set(['active', 'trialing', 'past_due']);

// The first Pro / Premium prices (still the promo monthly prices). Existing subscribers stay on these.
const LEGACY = {
  price_1TqaG2Ab4vTz0BaxwrQhTwJp: 'pro', price_1TqaHFAb4vTz0BaxbRPmgCuR: 'pro',
  price_1TqaIJAb4vTz0BaxMH9omyCY: 'premium', price_1TqaJ8Ab4vTz0BaxkWh3suyj: 'premium',
};
const PRODUCT_OF = { pro: 'price_1TqaG2Ab4vTz0BaxwrQhTwJp', premium: 'price_1TqaIJAb4vTz0BaxMH9omyCY' };

// amounts in cents
export const PRICES = {
  ss_pro_monthly_promo:     { plan: 'pro',     cents: 999,   interval: 'month', id: 'price_1TqaG2Ab4vTz0BaxwrQhTwJp' },
  ss_premium_monthly_promo: { plan: 'premium', cents: 2499,  interval: 'month', id: 'price_1TqaIJAb4vTz0BaxMH9omyCY' },
  ss_pro_yearly_promo:      { plan: 'pro',     cents: 9588,  interval: 'year' },   // $7.99 a month
  ss_premium_yearly_promo:  { plan: 'premium', cents: 23988, interval: 'year' },   // $19.99 a month
  ss_pro_monthly:           { plan: 'pro',     cents: 1499,  interval: 'month' },
  ss_premium_monthly:       { plan: 'premium', cents: 2999,  interval: 'month' },
  ss_pro_yearly:            { plan: 'pro',     cents: 14388, interval: 'year' },   // $11.99 a month
  ss_premium_yearly:        { plan: 'premium', cents: 28788, interval: 'year' },   // $23.99 a month
  ss_label_seat:            { plan: 'label',   cents: 1999,  interval: 'month', product: 'StudioSound Label (per artist)' },
  ss_topup_covers20:        { plan: 'topup',   cents: 499,   product: 'Cover top-up: 20 covers' },
  ss_topup_clips5:          { plan: 'topup',   cents: 999,   product: 'Clip top-up: 5 custom video clips' },
};

// What each top-up pack adds. Cover art counts 2 requests per generation (Version A + B).
export const PACKS = {
  covers20: { key: 'ss_topup_covers20', tool: 'cover_art', amount: 40, label: '20 covers' },
  clips5:   { key: 'ss_topup_clips5',   tool: 'custom_clip', amount: 5, label: '5 custom clips' },   // each clip costs ~$1 to make
};

export const LABEL_MIN_SEATS = 3;
export const LABEL_MAX_SEATS = 200;

export function planKey(plan, billing, now = Date.now()) {
  if (!['pro', 'premium'].includes(plan) || !['monthly', 'yearly'].includes(billing)) return null;
  return `ss_${plan}_${billing}${promoOn(now) ? '_promo' : ''}`;
}

// Which plan a Stripe price belongs to (for subscription updates made in the billing portal)
export function planOfPrice(price) {
  if (!price) return null;
  if (LEGACY[price.id]) return LEGACY[price.id];
  const spec = price.lookup_key && PRICES[price.lookup_key];
  if (spec) return spec.plan;
  const m = price.metadata && price.metadata.ss_plan;
  return m || null;
}

// ---------- Stripe REST ----------
export async function stripe(path, { method = 'GET', form, idem } = {}) {
  const headers = { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` };
  let body;
  if (form) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; body = form instanceof URLSearchParams ? form : new URLSearchParams(form); }
  if (idem) headers['Idempotency-Key'] = idem;
  const r = await fetch(`https://api.stripe.com/v1/${path}`, { method, headers, body });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) { const e = new Error((j.error && j.error.message) || `Stripe ${r.status}`); e.status = r.status; throw e; }
  return j;
}

const cache = {};
export async function priceId(key) {
  const spec = PRICES[key];
  if (!spec) throw new Error('Unknown price ' + key);
  if (spec.id) return spec.id;
  if (cache[key]) return cache[key];
  const found = await stripe(`prices?active=true&lookup_keys[]=${encodeURIComponent(key)}&limit=1`);
  if (found.data && found.data[0]) return (cache[key] = found.data[0].id);

  // first time: create it
  let product;
  if (PRODUCT_OF[spec.plan]) product = (await stripe(`prices/${PRODUCT_OF[spec.plan]}`)).product;
  else product = (await stripe('products', { method: 'POST', idem: `ss-product-${key}`, form: { name: spec.product, 'metadata[ss_key]': key } })).id;
  const form = { currency: 'usd', unit_amount: String(spec.cents), product, lookup_key: key, 'metadata[ss_plan]': spec.plan };
  if (spec.interval) form['recurring[interval]'] = spec.interval;
  const p = await stripe('prices', { method: 'POST', idem: `ss-price-${key}`, form });
  return (cache[key] = p.id);
}

// ---------- Supabase REST ----------
const sb = () => ({ url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY });
export async function db(path, { method = 'GET', body, prefer } = {}) {
  const { url, key } = sb();
  const headers = { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
  if (prefer) headers.Prefer = prefer;
  const r = await fetch(`${url}/rest/v1/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text();
  if (!r.ok) { const e = new Error(t || `db ${r.status}`); e.status = r.status; throw e; }
  return t ? JSON.parse(t) : null;
}
export async function profile(id, cols = '*') {
  const rows = await db(`profiles?id=eq.${encodeURIComponent(id)}&select=${cols}`);
  return Array.isArray(rows) ? rows[0] || null : null;
}

// Top-up credits left for a tool
export async function creditsLeft(userId, tool) {
  try {
    const rows = await db(`usage_credits?user_id=eq.${userId}&tool=eq.${tool}&select=granted,used`);
    return (rows || []).reduce((n, r) => n + Math.max(0, r.granted - r.used), 0);
  } catch (e) { return 0; }
}

// ---------- Label plan: a manager pays per artist; covered artists get Premium ----------
// Seats go to the manager's artists in the order they joined. An artist who pays for their own plan, or is already
// Premium some other way (gift, staff, another label), doesn't use a seat.
export async function syncLabel(managerId) {
  const me = await profile(managerId, 'id,label_seats,label_subscription');
  let seats = 0;
  if (me && me.label_subscription) {
    const sub = await stripe(`subscriptions/${me.label_subscription}`);
    seats = ENTITLED_STATUSES.has(sub.status) ? Math.max(0, sub.items?.data?.[0]?.quantity || 0) : 0;
    if (me.label_seats !== seats) await db(`profiles?id=eq.${managerId}`, { method: 'PATCH', body: { label_seats: seats } });
  }
  const links = await db(`managers?manager_id=eq.${managerId}&status=eq.active&select=owner_id,accepted_at&order=accepted_at.asc.nullslast`) || [];
  const ids = [...new Set(links.map(l => l.owner_id))].filter(id => id !== managerId);
  const profs = ids.length ? await db(`profiles?id=in.(${ids.join(',')})&select=id,plan,stripe_subscription,covered_by`) || [] : [];
  const byId = Object.fromEntries(profs.map(p => [p.id, p]));
  const covered = [], waiting = [];
  for (const id of ids) {
    const p = byId[id];
    if (!p) continue;
    const mine = p.covered_by === managerId;
    const eligible = !p.stripe_subscription && (mine || (!p.covered_by && p.plan !== 'premium'));
    if (!eligible) continue;
    if (covered.length < seats) covered.push(id); else waiting.push(id);
  }
  const now = new Set(covered);
  for (const id of covered) {
    const p = byId[id];
    if (p.covered_by !== managerId || p.plan !== 'premium') await db(`profiles?id=eq.${id}`, { method: 'PATCH', body: { plan: 'premium', covered_by: managerId }, prefer: 'return=minimal' });
  }
  // anyone this manager covered who no longer gets a seat (removed, or seats lowered)
  const was = await db(`profiles?covered_by=eq.${managerId}&select=id,stripe_subscription`) || [];
  for (const p of was) {
    if (now.has(p.id)) continue;
    await db(`profiles?id=eq.${p.id}`, { method: 'PATCH', body: p.stripe_subscription ? { covered_by: null } : { plan: 'free', covered_by: null }, prefer: 'return=minimal' });
    try { await db('rpc/gift_apply_user', { method: 'POST', body: { p_user: p.id } }); } catch (e) {}   // a live gift plan comes back
  }
  return { seats, covered, waiting };
}

// ---------- Billing portal: plan switches offer the prices of the current period ----------
// One portal configuration per period ("promo" until PROMO_ENDS, then "regular"), created through the API the first
// time it's needed and found again by metadata, so the switch menu changes over on Jan 1 by itself.
const portalCache = {};
export async function portalConfig(now = Date.now()) {
  const period = promoOn(now) ? 'promo' : 'regular';
  if (portalCache[period]) return portalCache[period];
  const list = await stripe('billing_portal/configurations?active=true&limit=100');
  const found = (list.data || []).find(c => c.metadata && c.metadata.ss_period === period);
  if (found) return (portalCache[period] = found.id);
  const suffix = period === 'promo' ? '_promo' : '';
  const form = new URLSearchParams();
  let i = 0;
  for (const plan of ['pro', 'premium']) {
    const ids = [await priceId(`ss_${plan}_monthly${suffix}`), await priceId(`ss_${plan}_yearly${suffix}`)];
    const product = (await stripe(`prices/${ids[0]}`)).product;
    form.append(`features[subscription_update][products][${i}][product]`, product);
    ids.forEach((id, j) => form.append(`features[subscription_update][products][${i}][prices][${j}]`, id));
    i++;
  }
  form.append('features[subscription_update][enabled]', 'true');
  form.append('features[subscription_update][default_allowed_updates][0]', 'price');
  form.append('features[subscription_update][proration_behavior]', 'create_prorations');
  form.append('features[subscription_cancel][enabled]', 'true');
  form.append('features[subscription_cancel][mode]', 'at_period_end');
  form.append('features[payment_method_update][enabled]', 'true');
  form.append('features[invoice_history][enabled]', 'true');
  form.append('business_profile[headline]', 'StudioSound.ai: manage your plan');
  form.append('business_profile[privacy_policy_url]', 'https://studiosound.ai/privacy.html');
  form.append('business_profile[terms_of_service_url]', 'https://studiosound.ai/terms.html');
  form.append('default_return_url', 'https://studiosound.ai/app.html');
  form.append('metadata[ss_period]', period);
  const cfg = await stripe('billing_portal/configurations', { method: 'POST', form, idem: `ss-portal-${period}-v1` });
  return (portalCache[period] = cfg.id);
}

