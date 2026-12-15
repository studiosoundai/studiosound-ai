import { resolveAccount, planOf, isFounder } from './_usage.js';

// Artist Workspace access (Premium only).
// GET -> { enabled: true, plan, acting_as, owner, worldUrl? }  or  { enabled: false, reason }
//
// Who qualifies (decided by Saad, Dec 2026):
//   - the account's plan in profiles.plan is 'premium' (paid or gifted; both are stored there)
//   - founders (FOUNDER_EMAILS), for testing
//   - a manager working inside a Premium artist's account (X-Act-As, checked against the managers table)
//   - Staff are NOT included on their own
//
// Pilot rollout: until WORKSPACE_PUBLIC=true, only founders and the accounts listed in
// WORKSPACE_PILOT_USERS (comma-separated SS user UUIDs or emails) get in. A Premium artist
// outside the pilot gets reason 'pilot' (a "coming soon" message, not an upgrade prompt).
//
// The browser never decides this. Every protected workspace request goes through workspaceAccess().
// Private Stop One numbers stay owner-only: that check lives in api/artist-workspace-pilot.js
// and in the Stop One function itself.

const list = (v) => String(v || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

function inPilotList(accountId, accountEmail) {
  if (String(process.env.WORKSPACE_PUBLIC || '').toLowerCase() === 'true') return true;
  const allowed = new Set([
    ...list(process.env.WORKSPACE_PILOT_USERS),
    ...list(process.env.SS_BLACK_FLAG_USER_ID),
    ...list(process.env.SS_YOUTUBE_PILOT_USER_ID),
  ]);
  return allowed.has(String(accountId || '').toLowerCase()) ||
         (!!accountEmail && allowed.has(String(accountEmail).toLowerCase()));
}
// Invited artists (approved on the Staff page or with an invite code) are in the pilot too
export async function invited(accountId) {
  if (!accountId) return false;
  try {
    const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/workspace_invites?user_id=eq.${encodeURIComponent(accountId)}&status=eq.approved&select=id`,
      { headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}` } });
    const rows = r.ok ? await r.json() : [];
    return Array.isArray(rows) && rows.length > 0;
  } catch (e) { return false; }
}
export async function inPilot(accountId, accountEmail) {
  return inPilotList(accountId, accountEmail) || await invited(accountId);
}

function worldUrl() {
  const raw = process.env.STOP_ONE_WORLD_URL;
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && !u.username && !u.password ? u.href : null;
  } catch (e) { return null; }
}

// For background jobs (weekly crew emails): is this account in the Artist Workspace right now?
export async function workspaceEligible(accountId, email) {
  if (isFounder(email)) return true;
  if ((await planOf(accountId)) !== 'premium') return false;
  return await inPilot(accountId, email);
}

export async function workspaceAccess(req) {
  const a = await resolveAccount(req);
  if (!a.ok) return { ok: false, status: a.status === 401 ? 401 : 403, reason: a.status === 401 ? 'signin' : 'account' };
  const founder = !a.actingAs && isFounder(a.user.email);
  const plan = a.actingAs ? a.accountPlan : (founder ? 'premium' : await planOf(a.accountId));
  const pilot = founder || await inPilot(a.accountId, a.accountEmail);
  if (plan !== 'premium') return { ok: false, status: 403, reason: 'plan', plan, invited: pilot };
  if (!pilot) return { ok: false, status: 403, reason: 'pilot', plan };
  return { ok: true, plan, accountId: a.accountId, accountEmail: a.accountEmail || (a.user && a.user.email) || '', actingAs: a.actingAs,
    access: a.actingAs ? a.managerAccess || 'view' : 'owner', actorEmail: (a.user && a.user.email) || '' };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  const w = await workspaceAccess(req);
  if (!w.ok) return res.status(w.status).json({ enabled: false, reason: w.reason, invited: !!w.invited, acting_as: false });
  const out = { enabled: true, plan: w.plan, acting_as: !!w.actingAs, owner: !w.actingAs, account_id: w.accountId, access: w.access };
  const world = worldUrl();
  if (world) out.worldUrl = world;
  // For the home-screen card: the song the crew is working on and how many days until it's out (New York time)
  try {
    const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/workspace_room_state?owner_id=eq.${encodeURIComponent(w.accountId)}&select=state`,
      { headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}` } });
    const rows = r.ok ? await r.json() : [];
    const st = (rows && rows[0] && rows[0].state) || {};
    if (st.song) {
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
      const days = /^\d{4}-\d{2}-\d{2}$/.test(st.date || '') ? Math.round((Date.parse(st.date + 'T12:00:00Z') - Date.parse(today + 'T12:00:00Z')) / 86400000) : null;
      out.release = { song: String(st.song).slice(0, 120), date: st.date || null, days };
    }
  } catch (e) {}
  return res.status(200).json(out);
}

// The artist, or a manager they gave full control: may run the crew, approve and post.
export const canAct = w => !!w && w.ok && (!w.actingAs || w.access === 'full');
export const managerDenied = 'Your manager access is view only. Ask the artist for full control to do this.';
