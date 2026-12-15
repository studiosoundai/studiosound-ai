import { MANAGER_LIMITS, managerPlanOf } from './_usage.js';
import { resend } from './_crew.js';
import { syncLabel, profile } from './_billing.js';

// Label plan: whenever a manager's roster changes, re-assign their paid seats (artists on a seat get Premium)
async function labelSync(managerId) { if (!managerId) return; try { await syncLabel(managerId); } catch (e) { console.error('labelSync', e.message); } }
async function hasLabel(managerId) { try { const p = await profile(managerId, 'label_subscription'); return !!(p && p.label_subscription); } catch (e) { return false; } }

// Managers: an artist lets their manager work inside their account.
// GET                               -> { me: { plan, limit, managers: [...] }, accounts: [...] }
//   me.managers: the people who manage MY account (invited or active)
//   accounts:    the artists I manage (active) or have been invited to manage (invited)
// POST { action: 'invite', email }  -> the artist invites a manager (Free 0, Pro 1, Premium 3)
// POST { action: 'remove', id }     -> the artist removes a manager, or a manager leaves / declines
// POST { action: 'accept', id }     -> the invited person accepts (must be signed in with the invited email)
// POST { action: 'access', id, access: 'view'|'full' } -> the artist sets what a manager may do (managers-desk.sql)
//   view: see the studio, releases, numbers, orders and crew messages; full: also run the crew, approve and post
// invite takes an optional access too (default view)
// Managers' desk "Add an artist" (manager-requests.sql): the manager asks, the artist decides.
// POST { action: 'request', email, access } -> a manager / label asks to manage that artist; the artist gets an email
// POST { action: 'approve', id }            -> the artist (signed in with that email) says yes: the manager link is made
// POST { action: 'decline', id }            -> the artist says no
// POST { action: 'cancel', id }             -> the manager withdraws the request
// GET adds me.requests (asks waiting on ME as the artist) and sent (my asks still waiting, as a manager)
// Every POST answers with the same shape as GET, so the Studio can just redraw.
// This route always acts as the person signed in (never as an artist they manage):
// only the artist can add or remove managers on their own account.
// Needs managers-setup.sql run in Supabase.

const env = () => ({ url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY });
const svc = () => { const { key } = env(); return { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }; };
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
    const err = new Error((data && (data.message || data.error)) || ('error ' + r.status)); err.status = r.status; throw err;
  }
  return data;
}

// access per manager row (column from managers-desk.sql; before it runs, everyone is view only)
async function accessMap(filter) {
  const { url } = env();
  try {
    const r = await fetch(`${url}/rest/v1/managers?${filter}&select=id,access`, { headers: svc() });
    if (!r.ok) return {};
    return Object.fromEntries((await r.json()).map(x => [x.id, x.access === 'full' ? 'full' : 'view']));
  } catch (e) { return {}; }
}
async function setAccess(ownerId, id, access) {
  const { url } = env();
  const r = await fetch(`${url}/rest/v1/managers?id=eq.${id}&owner_id=eq.${ownerId}`, { method: 'PATCH', headers: { ...svc(), Prefer: 'return=representation' }, body: JSON.stringify({ access }) });
  if (!r.ok) { const e = new Error('managers access ' + r.status); e.setup = true; throw e; }
  return ((await r.json()) || []).length > 0;
}
const REQ_COLS = 'id,manager_id,manager_email,manager_name,artist_email,access,status,created_at';
async function rest(path, init = {}) {
  const { url } = env();
  const r = await fetch(`${url}/rest/v1/${path}`, { ...init, headers: { ...svc(), ...(init.headers || {}) } });
  const data = await r.json().catch(() => null);
  if (!r.ok) { const e = new Error('rest ' + r.status + ' ' + JSON.stringify(data).slice(0, 120)); e.status = r.status; e.requests = /manager_requests/.test(JSON.stringify(data || '')); throw e; }
  return data;
}
async function requestsFor(user) {   // [asks waiting on me as an artist, my asks waiting as a manager]; before the SQL runs: none
  const mail = encodeURIComponent(String(user.email || '').toLowerCase());
  try {
    const [incoming, sent] = await Promise.all([
      mail ? rest(`manager_requests?artist_email=eq.${mail}&status=eq.pending&select=${REQ_COLS}&order=created_at.desc&limit=20`) : [],
      rest(`manager_requests?manager_id=eq.${user.id}&status=eq.pending&select=${REQ_COLS}&order=created_at.desc&limit=100`),
    ]);
    return [incoming || [], sent || []];
  } catch (e) { return [[], []]; }
}
const nameOf = u => { const m = (u && u.user_metadata) || {}; return String(m.full_name || m.name || m.artist_name || '').trim().slice(0, 80) || null; };
const escHtml = t => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
async function emailArtist(to, who, access) {
  if (!process.env.RESEND_API_KEY) return false;
  const site = (process.env.SITE_URL || 'https://studiosound.ai').replace(/\/$/, '');
  const what = access === 'full' ? 'full control (see your studio, run your crew, approve and post for you)' : 'view only (see your studio, releases, numbers and orders)';
  const text = who + ' asked to manage your StudioSound account, with ' + what + '.\n\nNothing is shared unless you approve. Sign in to StudioSound with this email to approve or decline: ' + site + '/app.html\n\nIf you don\u2019t know them, tap Decline or ignore this email.';
  const html = '<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#111"><p><b>' + escHtml(who) + '</b> asked to manage your StudioSound account, with ' + escHtml(what) + '.</p><p>Nothing is shared unless you approve.</p><p><a href="' + site + '/app.html" style="background:#00FFD1;color:#05050a;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:700">Approve or decline in StudioSound</a></p><p style="color:#666;font-size:13px">If you don\u2019t know them, tap Decline or ignore this email.</p></div>';
  try {
    await resend('emails', { method: 'POST', body: JSON.stringify({ from: process.env.SS_INBOX_FROM || process.env.EMAIL_FROM || 'StudioSound <updates@studiosound.ai>', to: [to], subject: who + ' wants to manage your StudioSound account', text, html }) });
    return true;
  } catch (e) { console.error('manager request email', e && e.message); return false; }
}
async function state(user) {
  const plan = await managerPlanOf(user.id, user.email);
  const [mine, accounts, mineAccess, theirAccess] = await Promise.all([
    rpc('managers_of', { p_owner: user.id }),
    rpc('accounts_for', { p_uid: user.id, p_email: user.email || '' }),
    accessMap('owner_id=eq.' + user.id),
    accessMap('manager_id=eq.' + user.id),
  ]);
  const [incoming, sent] = await requestsFor(user);
  return {
    me: { plan, limit: MANAGER_LIMITS[plan] || 0, managers: (Array.isArray(mine) ? mine : []).map(m => ({ ...m, access: mineAccess[m.id] || 'view' })),
      requests: incoming.map(r => ({ id: r.id, from: r.manager_name || r.manager_email, email: r.manager_email, access: r.access, at: r.created_at })) },
    sent: sent.map(r => ({ id: r.id, email: r.artist_email, access: r.access, at: r.created_at })),
    accounts: (Array.isArray(accounts) ? accounts : []).map(a => ({
      id: a.id, owner_id: a.owner_id, owner_email: a.owner_email, owner_name: a.owner_name || null,
      owner_plan: a.owner_plan, status: a.status, access: theirAccess[a.id] || 'view',
      // a manager can only work in the account while the artist's plan includes managers
      usable: a.status === 'active' && (MANAGER_LIMITS[a.owner_plan] || 0) > 0,
    })),
  };
}

export default async function handler(req, res) {
  const user = await userFromToken(req);
  if (!user) return res.status(401).json({ error: 'Please sign in first.' });

  try {
    if (req.method === 'GET') return res.status(200).json(await state(user));
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    const body = req.body || {};

    if (body.action === 'invite') {
      const email = String(body.email || '').trim().toLowerCase();
      if (!EMAIL.test(email) || email.length > 200) return res.status(400).json({ error: 'Enter a valid email address.' });
      if (email === String(user.email || '').toLowerCase()) return res.status(400).json({ error: 'That’s your own email. Enter your manager’s email.' });
      const cur = await state(user);
      if (cur.me.managers.some(m => m.email === email)) return res.status(200).json(Object.assign(cur, { note: 'Already invited.' }));
      if (cur.me.limit < 1) return res.status(402).json(Object.assign(cur, { error: 'upgrade', message: 'Managers come with Pro (1 manager) and Premium (up to 3). Upgrade to add one.' }));
      if (cur.me.managers.length >= cur.me.limit) {
        return res.status(402).json(Object.assign(cur, { error: 'full', message: cur.me.plan === 'pro'
          ? 'Pro includes 1 manager. Remove them first, or upgrade to Premium for up to 3.'
          : 'You have the most managers your plan allows (' + cur.me.limit + '). Remove one to add someone new.' }));
      }
      await rpc('manager_invite', { p_owner: user.id, p_email: email });
      const after = await state(user);
      const row = after.me.managers.find(m => String(m.email || '').toLowerCase() === email);
      if (row && body.access === 'full') { try { await setAccess(user.id, row.id, 'full'); return res.status(200).json(await state(user)); } catch (e) {} }
      return res.status(200).json(after);
    }

    if (body.action === 'remove' || body.action === 'accept') {
      if (!UUID.test(String(body.id || ''))) return res.status(400).json({ error: 'Something went wrong. Refresh and try again.' });
      const fn = body.action === 'accept' ? 'manager_accept' : 'manager_remove';
      let before = null;
      try { const rows = await rest(`managers?id=eq.${body.id}&select=manager_id`); before = rows && rows[0] ? rows[0].manager_id : null; } catch (e) {}
      const ok = await rpc(fn, { p_id: body.id, p_uid: user.id, p_email: user.email || '' });
      if (!ok) return res.status(404).json(Object.assign(await state(user), { error: body.action === 'accept' ? 'That invite isn’t for this account. Sign in with the email it was sent to.' : 'Not found.' }));
      await labelSync(body.action === 'accept' ? user.id : before);
      return res.status(200).json(await state(user));
    }

    if (body.action === 'access') {
      if (!UUID.test(String(body.id || '')) || !['view', 'full'].includes(body.access)) return res.status(400).json({ error: 'Something went wrong. Refresh and try again.' });
      let ok = false;
      try { ok = await setAccess(user.id, body.id, body.access); }
      catch (e) { return res.status(500).json(Object.assign(await state(user), { error: 'Manager access levels aren’t set up yet. Run managers-desk.sql in Supabase first.' })); }
      if (!ok) return res.status(404).json(Object.assign(await state(user), { error: 'Not found.' }));
      return res.status(200).json(await state(user));
    }

    if (body.action === 'request') {   // a manager / label asks to manage an artist
      const email = String(body.email || '').trim().toLowerCase();
      const access = body.access === 'full' ? 'full' : 'view';
      if (!EMAIL.test(email) || email.length > 200) return res.status(400).json({ error: 'Enter the artist\u2019s email address.' });
      if (email === String(user.email || '').toLowerCase()) return res.status(400).json({ error: 'That\u2019s your own email. Enter the artist\u2019s email.' });
      const cur = await state(user);
      if (cur.accounts.some(a => String(a.owner_email || '').toLowerCase() === email && a.status === 'active')) return res.status(200).json(Object.assign(cur, { note: 'You already manage this artist.' }));
      if (cur.sent.some(r => r.email === email)) return res.status(200).json(Object.assign(cur, { note: 'Already asked. Waiting for them to approve.' }));
      if (cur.sent.length >= 50) return res.status(429).json(Object.assign(cur, { error: 'You have 50 requests waiting. Cancel some or wait for answers first.' }));
      try {
        await rest('manager_requests', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ manager_id: user.id, manager_email: String(user.email || '').toLowerCase(), manager_name: nameOf(user), artist_email: email, access }) });
      } catch (e) {
        if (e.status === 409) return res.status(200).json(Object.assign(await state(user), { note: 'Already asked. Waiting for them to approve.' }));
        if (e.status === 404 || e.requests) return res.status(500).json(Object.assign(cur, { error: 'Adding artists isn\u2019t set up yet. Run manager-requests.sql in Supabase first.' }));
        throw e;
      }
      const emailed = await emailArtist(email, nameOf(user) ? nameOf(user) + ' (' + user.email + ')' : user.email, access);
      return res.status(200).json(Object.assign(await state(user), { note: emailed ? 'Request sent. We emailed ' + email + ' to approve.' : 'Request sent. ' + email + ' sees it when they sign in.' }));
    }

    if (['approve', 'decline', 'cancel'].includes(body.action)) {
      if (!UUID.test(String(body.id || ''))) return res.status(400).json({ error: 'Something went wrong. Refresh and try again.' });
      const mine = String(user.email || '').toLowerCase();
      const who = body.action === 'cancel' ? 'manager_id=eq.' + user.id : 'artist_email=eq.' + encodeURIComponent(mine);
      let rows;
      try { rows = await rest(`manager_requests?id=eq.${body.id}&${who}&status=eq.pending&select=${REQ_COLS}`); }
      catch (e) { return res.status(500).json(Object.assign(await state(user), { error: 'Adding artists isn\u2019t set up yet. Run manager-requests.sql in Supabase first.' })); }
      const r = rows && rows[0];
      if (!r) return res.status(404).json(Object.assign(await state(user), { error: 'That request isn\u2019t waiting anymore.' }));
      const close = status => rest(`manager_requests?id=eq.${r.id}&status=eq.pending`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ status, decided_at: new Date().toISOString() }) });
      if (body.action !== 'approve') { await close(body.action === 'cancel' ? 'cancelled' : 'declined'); return res.status(200).json(await state(user)); }
      // approve: same rules as when the artist invites a manager themselves (their plan sets how many managers)
      const cur = await state(user);
      const already = cur.me.managers.find(m => String(m.email || '').toLowerCase() === r.manager_email);
      const label = await hasLabel(r.manager_id);   // a label paying per artist covers this artist's Premium
      if (!already) {
        if (cur.me.limit < 1 && !label) return res.status(402).json(Object.assign(cur, { error: 'upgrade', message: 'Managers come with Pro (1 manager) and Premium (up to 3). Upgrade to approve.' }));
        if (cur.me.managers.length >= Math.max(cur.me.limit, label ? 1 : 0)) return res.status(402).json(Object.assign(cur, { error: 'full', message: 'You have the most managers your plan allows (' + cur.me.limit + '). Remove one to approve this request.' }));
        await rpc('manager_invite', { p_owner: user.id, p_email: r.manager_email });
      }
      const link = (await state(user)).me.managers.find(m => String(m.email || '').toLowerCase() === r.manager_email);
      if (!link) throw new Error('manager link not found after invite');
      if (link.status !== 'active') await rpc('manager_accept', { p_id: link.id, p_uid: r.manager_id, p_email: r.manager_email });
      if (r.access === 'full') { try { await setAccess(user.id, link.id, 'full'); } catch (e) {} }
      await close('approved');
      await labelSync(r.manager_id);
      return res.status(200).json(Object.assign(await state(user), { note: (r.manager_name || r.manager_email) + ' now manages your account (' + (r.access === 'full' ? 'full control' : 'view only') + '). You can change or remove this anytime.' }));
    }

    return res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    console.error('managers', e);
    if (/managers_of|accounts_for|manager_invite|manager_accept|manager_remove|relation .*managers/i.test(e.message || '') || e.status === 404)
      return res.status(500).json({ error: 'Managers aren’t set up yet. Run managers-setup.sql in Supabase first.' });
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
}
