import { isOwner } from './_usage.js';

// Team page (owner only)
// GET                                   -> { owner: false }  or  { owner: true, members: [...] }
// POST { action: 'add', email, note? } -> { ok, email, signed_up }
// POST { action: 'remove', email }     -> { ok, email, plan }
// Team members get Premium plus early access to tools that aren't public yet.
// Adding someone who hasn't signed up works: they start on Premium the moment they create an account.
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, FOUNDER_EMAILS (or OWNER_EMAILS)

const env = () => ({ url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY });
const svc = (extra) => { const { key } = env(); return Object.assign({ apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, extra || {}); };

async function userFromToken(req) {
  const { url, key } = env();
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (!url || !key || !token) return null;
  try {
    const r = await fetch(`${url}/auth/v1/user`, { headers: { apikey: key, Authorization: `Bearer ${token}` } });
    return r.ok ? await r.json() : null;
  } catch (e) { return null; }
}

async function rpc(name, args) {
  const { url } = env();
  const r = await fetch(`${url}/rest/v1/rpc/${name}`, { method: 'POST', headers: svc(), body: JSON.stringify(args || {}) });
  const data = await r.json().catch(() => null);
  if (!r.ok) {
    const msg = (data && (data.message || data.error)) || ('error ' + r.status);
    const err = new Error(msg); err.status = r.status; throw err;
  }
  return data;
}

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

// ----- Artist numbers for the Staff page (owner only): GET /api/team?metrics=1 -----
// paying: profiles on a live Stripe subscription (Pro / Premium) plus Label plans and their seats; comped Staff and gifts don't count.
// active: an artist who used a tool (the generations log) or signed in that week. Sign-ins only keep the latest one,
//         so earlier weeks count tool use only.
// 30-day return: of the artists who signed up 30-120 days ago, how many used a tool or signed in 30+ days after signing up.
async function rest(path) {
  const { url } = env();
  const r = await fetch(`${url}/rest/v1/${path}`, { headers: svc() });
  if (!r.ok) throw new Error('db ' + r.status);
  return r.json();
}
async function restAll(path) {
  const out = [];
  for (let from = 0; from < 200000; from += 1000) {
    const { url } = env();
    const r = await fetch(`${url}/rest/v1/${path}`, { headers: svc({ Range: `${from}-${from + 999}`, 'Range-Unit': 'items' }) });
    if (!r.ok) throw new Error('db ' + r.status);
    const page = await r.json(); out.push(...page);
    if (page.length < 1000) break;
  }
  return out;
}
async function authUsers() {
  const { url } = env(), out = [];
  for (let page = 1; page <= 50; page++) {
    const r = await fetch(`${url}/auth/v1/admin/users?page=${page}&per_page=1000`, { headers: svc() });
    if (!r.ok) throw new Error('auth ' + r.status);
    const d = await r.json(), users = (d && d.users) || [];
    out.push(...users.map(u => ({ id: u.id, created: Date.parse(u.created_at), seen: u.last_sign_in_at ? Date.parse(u.last_sign_in_at) : 0 })));
    if (users.length < 1000) break;
  }
  return out;
}
async function metrics() {
  const DAY = 864e5, now = Date.now();
  const [paid, labels, users, gens] = await Promise.all([
    rest('profiles?stripe_subscription=not.is.null&plan=neq.free&select=plan'),
    rest('profiles?label_subscription=not.is.null&select=label_seats'),
    authUsers(),
    restAll(`generations?created_at=gte.${new Date(now - 120 * DAY).toISOString()}&select=user_id,created_at&order=created_at.asc`)
  ]);
  const byPlan = {}; for (const r of paid) byPlan[r.plan] = (byPlan[r.plan] || 0) + 1;
  const seats = labels.reduce((n, r) => n + (Number(r.label_seats) || 0), 0);
  // activity per user: tool use times, plus their latest sign-in
  const act = new Map();
  for (const g of gens) { const t = Date.parse(g.created_at); if (!g.user_id || !t) continue; (act.get(g.user_id) || act.set(g.user_id, []).get(g.user_id)).push(t); }
  const weeks = [];
  for (let w = 0; w < 8; w++) {
    const end = now - w * 7 * DAY, start = end - 7 * DAY, who = new Set();
    for (const [id, ts] of act) if (ts.some(t => t >= start && t < end)) who.add(id);
    if (w === 0) for (const u of users) if (u.seen >= start) who.add(u.id);
    weeks.push({ start: new Date(start).toISOString().slice(0, 10), active: who.size });
  }
  const cohort = users.filter(u => u.created && u.created <= now - 30 * DAY && u.created > now - 120 * DAY);
  const back = cohort.filter(u => u.seen >= u.created + 30 * DAY || (act.get(u.id) || []).some(t => t >= u.created + 30 * DAY));
  const months = {};
  for (const u of cohort) { const m = new Date(u.created).toISOString().slice(0, 7); const x = months[m] || (months[m] = { month: m, signed_up: 0, came_back: 0 }); x.signed_up++; if (back.includes(u)) x.came_back++; }
  return {
    paying: { total: paid.length + labels.length, pro: byPlan.pro || 0, premium: byPlan.premium || 0, label_accounts: labels.length, label_seats: seats },
    active: { this_week: weeks[0].active, weeks },
    returning: { signed_up: cohort.length, came_back: back.length, rate: cohort.length ? Math.round(back.length / cohort.length * 100) : null, months: Object.values(months).sort((a, b) => a.month < b.month ? -1 : 1) },
    artists: users.length, at: new Date(now).toISOString()
  };
}

export default async function handler(req, res) {
  const user = await userFromToken(req);
  if (!user || !isOwner(user.email)) {
    if (req.method === 'GET') return res.status(200).json({ owner: false });
    return res.status(403).json({ error: 'Only the account owner can manage the team.' });
  }

  try {
    if (req.method === 'GET' && req.query && req.query.metrics === '1') return res.status(200).json({ owner: true, metrics: await metrics() });
    if (req.method === 'GET') {
      const members = await rpc('team_status');
      return res.status(200).json({ owner: true, members: Array.isArray(members) ? members : [] });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    const body = req.body || {};
    const email = String(body.email || '').trim().toLowerCase();
    if (!EMAIL.test(email) || email.length > 200) return res.status(400).json({ error: 'Enter a valid email address.' });

    if (body.action === 'add') {
      const out = await rpc('team_add', { p_email: email, p_note: String(body.note || '').slice(0, 80) || null });
      return res.status(200).json({ ok: true, ...out });
    }
    if (body.action === 'remove') {
      if (isOwner(email)) return res.status(400).json({ error: 'You can’t remove the owner.' });
      const out = await rpc('team_remove', { p_email: email });
      if (!out || !out.removed) return res.status(404).json({ error: 'That email isn’t on the team.' });
      return res.status(200).json({ ok: true, ...out });
    }
    return res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    console.error('team', e);
    if (/team_status|team_add|team_remove|relation .*team/i.test(e.message || '') || e.status === 404)
      return res.status(500).json({ error: 'The team list isn’t set up yet. Run team-setup.sql in Supabase first.' });
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
}
