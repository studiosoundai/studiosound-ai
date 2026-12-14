import { db } from './_watch.js';
import { MANAGER_LIMITS, managerPlanOf } from './_usage.js';
import { daysToRelease } from './_crew.js';
import { socialSummary } from './_social-stats.js';
import { zliingOrders } from './workspace-zliing.js';

// Managers' desk: every artist a manager or label manages, on one screen.
// GET -> { artists: [{ owner_id, name, email, plan, access, usable, release, run, posts, social, earnings, stats, alert, orders }] }
//   stats: YouTube subscribers / week views, Last.fm listeners, Deezer fans, Apple chart spots, total social followers (with changes)
//   earnings: the artist's latest Earnings Forecast (average month, trend, next 12 months) + Carmen's goal
// Always as the signed-in person (never X-Act-As). Only artists with an ACTIVE manager link to them are listed,
// and a view-only manager sees the same summary (all reads). Opening an artist's studio still goes through
// the normal manager switch, where the server checks access again.

const svcKey = () => process.env.SUPABASE_SERVICE_ROLE_KEY;
async function me(req) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (!token) return null;
  try {
    const r = await fetch(process.env.SUPABASE_URL + '/auth/v1/user', { headers: { apikey: svcKey(), Authorization: 'Bearer ' + token } });
    return r.ok ? await r.json() : null;
  } catch (e) { return null; }
}
async function links(uid) {
  for (const cols of ['id,owner_id,owner_email,access', 'id,owner_id,owner_email']) {
    try { return await db('managers?manager_id=eq.' + encodeURIComponent(uid) + '&status=eq.active&select=' + cols + '&limit=200'); } catch (e) {}
  }
  return [];
}
// artist display names, from the same lookup the account switcher uses
async function names(user) {
  try {
    const r = await fetch(process.env.SUPABASE_URL + '/rest/v1/rpc/accounts_for', { method: 'POST',
      headers: { apikey: svcKey(), Authorization: 'Bearer ' + svcKey(), 'Content-Type': 'application/json' }, body: JSON.stringify({ p_uid: user.id, p_email: user.email || '' }) });
    const rows = r.ok ? await r.json() : [];
    return Object.fromEntries((Array.isArray(rows) ? rows : []).map(a => [a.owner_id, a.owner_name || null]));
  } catch (e) { return {}; }
}
const safe = (p, fallback = null) => Promise.resolve(p).catch(() => fallback);
const STEP_LABEL = { master: 'mastering', cover: 'making the cover', package: 'writing the release package', deliver: 'sending the cover + master', merch: 'setting up Zliing merch',
  lyric_vertical: 'rendering the vertical lyric video', lyric_wide: 'rendering the wide lyric video', youtube: 'uploading to YouTube', clips: 'cutting clips', calendar: 'adding dates to the calendar', stop_one: 'scheduling the Stop One page' };

async function artistCard(link, name) {
  const owner = link.owner_id, enc = encodeURIComponent(owner);
  const plan = await managerPlanOf(owner, link.owner_email);
  const usable = (MANAGER_LIMITS[plan] || 0) > 0;
  const [room, runs, drafts, scheduled, social, alert, orders, forecast, music, yts] = await Promise.all([
    safe(db('workspace_room_state?owner_id=eq.' + enc + '&select=state'), []),
    safe(db('workspace_release_runs?owner_id=eq.' + enc + '&select=id,plan,steps,status,updated_at,started_by&order=created_at.desc&limit=1'), []),
    safe(db('workspace_social_posts?owner_id=eq.' + enc + '&status=eq.draft&select=id&limit=50'), []),
    safe(db('workspace_social_posts?owner_id=eq.' + enc + '&status=in.(scheduled,submitting,processing)&due_at=gte.' + new Date().toISOString() + '&select=id,due_at&order=due_at.asc&limit=100'), []),
    safe(socialSummary(owner), null),
    safe(db('ss_inbox_messages?owner_id=eq.' + enc + '&role=eq.assistant&kind=in.(alert,release)&select=body,kind,created_at&order=id.desc&limit=1'), []),
    link.owner_email ? safe(zliingOrders(link.owner_email), null) : null,
    safe(db('assets?user_id=eq.' + enc + '&tool=eq.Forecast&select=name,data,created_at&order=created_at.desc&limit=1'), []),
    safe(db('music_snapshots?user_id=eq.' + enc + '&select=taken_on,data&order=taken_on.desc&limit=2'), []),
    safe(db('youtube_snapshots?user_id=eq.' + enc + '&select=taken_on,data&order=taken_on.desc&limit=2'), []),
  ]);
  const st = (room && room[0] && room[0].state) || {};
  const days = daysToRelease(st);
  const r = runs && runs[0];
  let run = null;
  if (r && r.status !== 'cancelled') {
    const current = Object.entries(r.steps || {}).find(([, v]) => v && (v.status === 'running' || v.status === 'failed' || v.status === 'pending'));
    run = { id: r.id, song: r.plan && r.plan.song, status: r.status, started_by: r.started_by || null,
      label: r.status === 'waiting' ? 'Waiting for approval: cover + master' : r.status === 'done' ? 'Release run finished'
        : current ? (current[1].status === 'failed' ? 'Stopped while ' : current[1].status === 'running' ? 'Working: ' : 'Next: ') + (STEP_LABEL[current[0]] || current[0]) : 'In progress' };
  }
  const toShip = orders && Array.isArray(orders.orders) ? orders.orders.filter(o => !o.hold && /new|paid|processing|confirmed|pending/i.test(String(o.status || ''))).length : null;
  const accounts = social && social.accounts ? social.accounts.filter(a => a.followers != null).slice(0, 4).map(a => ({ name: a.name, followers: a.followers, change: a.followers_change })) : [];
  const best = social && social.top && social.top[0] && social.top[0].views ? { name: social.top[0].name, clip: social.top[0].clip, views: social.top[0].views, url: social.top[0].url } : null;
  const f = forecast && forecast[0] && forecast[0].data, fs = f && f.stats, sc = f && f.scenarios;
  const money = st.money && typeof st.money === 'object' ? st.money : null;
  const goal = money && Number(money.goal) > 0 ? { goal: Number(money.goal), soFar: Math.round((Number(money.royalties || 0) + Number(money.merchNet || 0)) * 100) / 100 } : null;
  const earnings = fs || goal ? {
    avgMonthly: fs && Number.isFinite(Number(fs.avgMonthly)) ? Number(fs.avgMonthly) : null,
    trend: fs && Number.isFinite(Number(fs.trend)) ? Number(fs.trend) : null,   // % per month
    months: fs ? fs.monthsOfData || null : null,
    nextYear: sc && sc.steady && sc.growth ? { low: sc.steady.y1 || null, high: sc.growth.y1 || null } : null,
    fiveYears: sc && sc.steady && sc.growth ? { low: sc.steady.y5 || null, high: sc.growth.y5 || null } : null,
    when: forecast && forecast[0] ? String(forecast[0].created_at || '').slice(0, 10) : null,
    goal,
  } : null;
  // per-artist numbers: YouTube (private Studio numbers if connected, else public), streaming, socials
  const m0 = (music && music[0] && music[0].data) || {}, m1 = (music && music[1] && music[1].data) || {};
  const y0 = (yts && yts[0] && yts[0].data) || {}, y1 = (yts && yts[1] && yts[1].data) || {};
  const n = v => Number.isFinite(Number(v)) ? Number(v) : null;
  const delta = (a, b) => a != null && b != null ? a - b : null;
  const subsNow = n(y0.channel && y0.channel.subscribers) ?? n(m0.youtube && m0.youtube.channel && m0.youtube.channel.subscribers);
  const subsBefore = n(y1.channel && y1.channel.subscribers) ?? n(m1.youtube && m1.youtube.channel && m1.youtube.channel.subscribers);
  const charts = Array.isArray(m0.apple_charts) ? m0.apple_charts : [];
  const followersTotal = accounts.length ? accounts.reduce((t, a) => t + (Number(a.followers) || 0), 0) : null;
  const followersChange = accounts.some(a => a.change != null) ? accounts.reduce((t, a) => t + (Number(a.change) || 0), 0) : null;
  const stats = {
    youtube: subsNow != null || (y0.week && y0.week.views != null) ? {
      subscribers: subsNow, subscribersChange: y0.week && y0.week.subscribers_gained != null ? n(y0.week.subscribers_gained) : delta(subsNow, subsBefore),
      weekViews: y0.week ? n(y0.week.views) : null, private: !!(y0.week || y0.channel) } : null,
    lastfm: m0.lastfm && m0.lastfm.listeners != null ? { listeners: n(m0.lastfm.listeners), change: delta(n(m0.lastfm.listeners), n(m1.lastfm && m1.lastfm.listeners)) } : null,
    deezer: m0.deezer && m0.deezer.fans != null ? { fans: n(m0.deezer.fans), change: delta(n(m0.deezer.fans), n(m1.deezer && m1.deezer.fans)), playlists: n(m0.deezer.playlists) } : null,
    charts: charts.length ? { count: charts.length, best: charts.reduce((b, c) => !b || c.position < b.position ? c : b, null) } : null,
    socials: followersTotal != null ? { followers: followersTotal, change: followersChange } : null,
    updated: (music && music[0] && music[0].taken_on) || (yts && yts[0] && yts[0].taken_on) || null,
  };
  const needs = [];
  if (run && run.status === 'waiting') needs.push('Approve the cover + master');
  if (drafts && drafts.length) needs.push(drafts.length + ' post draft' + (drafts.length === 1 ? '' : 's') + ' to approve');
  if (toShip) needs.push(toShip + ' Zliing order' + (toShip === 1 ? '' : 's') + ' to ship');
  if (st.caption && !st.captionApproved) needs.push('Release post to approve');
  if (days != null && days >= 0 && days <= 7 && !st.releaseConfirmed) needs.push('Confirm the release schedule');
  return {
    owner_id: owner, link_id: link.id, name: name || (link.owner_email ? link.owner_email.split('@')[0] : 'Artist'), email: link.owner_email || null,
    plan, usable, access: link.access === 'full' ? 'full' : 'view',
    release: st.song ? { song: st.song, date: st.date || null, days } : null,
    run, needs,
    posts: { drafts: (drafts || []).length, scheduled: (scheduled || []).length, next: scheduled && scheduled[0] ? scheduled[0].due_at : null },
    social: { accounts, best, weak: social && social.weak ? social.weak.name : null },
    earnings, stats,
    alert: alert && alert[0] ? { body: String(alert[0].body).slice(0, 200), at: alert[0].created_at } : null,
    orders: toShip == null ? null : { toShip },
  };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'GET') return res.status(405).json({ error: 'method' });
  try {
    const user = await me(req);
    if (!user) return res.status(401).json({ error: 'Sign in to Studio Sound.' });
    const rows = (await links(user.id)) || [];
    if (!rows.length) return res.json({ artists: [] });
    const nameOf = await names(user);
    const out = [];
    for (let i = 0; i < rows.length; i += 6) out.push(...await Promise.all(rows.slice(i, i + 6).map(l => artistCard(l, nameOf[l.owner_id]).catch(() => null))));
    const artists = out.filter(Boolean).sort((a, b) => b.needs.length - a.needs.length || (a.release && a.release.days != null ? a.release.days : 999) - (b.release && b.release.days != null ? b.release.days : 999));
    return res.json({ artists });
  } catch (e) {
    console.error('manager-roster', e && e.message);
    return res.status(503).json({ error: 'The roster is unavailable. Try again.' });
  }
}
