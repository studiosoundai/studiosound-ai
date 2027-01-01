import { db, sendEmail, emailReady, SITE, unsubKey } from './_watch.js';
import { authUser, setAppMeta } from './_welcome.js';
import { hasEarlyAccess } from './_usage.js';
import { socialSummary } from './_social-stats.js';
import { cardLink, stopOneNumbers, within } from './_numbers.js';
import { prefsOf } from './_crew.js';
import { workspaceEligible } from './workspace.js';

// Monday "your numbers" email (Vercel Cron, see vercel.json). Every artist who ran a Song Report Card in the last
// 8 weeks gets one short email: the numbers we already have (YouTube views, followers on their connected socials,
// their Stop One page), then "for deeper numbers, add these screenshots" with a button per song that opens the
// Report Card with the song filled in. Screenshots (Spotify for Artists, the Distribution Dashboard) are what make
// the full card deep. No AI runs here: the email only shows numbers we've already saved or can read for free.
// Workspace artists who get the Monday crew update by email are skipped: their numbers ride in that update instead.
// Rollout: founders and Staff only until NUMBERS_EMAIL_PUBLIC=true in Vercel.
// Once per artist per week (app_metadata.numbers_week); one-tap opt-out (app_metadata.numbers_email_off).
// Env: CRON_SECRET, RESEND_API_KEY, NUMBERS_EMAIL_PUBLIC (optional)

const DAY = 86400000;
const esc = t => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = n => Number(n || 0).toLocaleString('en-US');
const monday = () => { const d = new Date(); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };
const optOut = uid => `${SITE()}/api/release-watch?unsub=${encodeURIComponent(uid)}&k=${unsubKey(uid)}&what=numbers`;

const change = (now, was) => now != null && was != null && now !== was ? (now > was ? '+' : '\u2212') + fmt(Math.abs(now - was)) : '';

// Workspace artists get their numbers in the Monday crew update instead (same rules as cron-crew-updates.js)
async function getsCrewUpdate(uid, email) {
  try {
    const [t] = (await db(`ss_inbox_threads?owner_id=eq.${uid}&select=owner_id,email,prefs&limit=1`)) || [];
    if (!t) return false;
    const p = prefsOf(t);
    if (!p.weekly || (!t.email && p.email_choice === 'off')) return false;
    return !!(await workspaceEligible(uid, email));
  } catch (e) { return false; }
}

// the numbers we can show without spending anything: YouTube (last 7 days vs the 7 before), followers on their
// connected socials (change over the week) and their Stop One page (last 28 days)
async function numbersFor(uid, email, artist) {
  const rows = [];
  const [yt, social, stop] = await Promise.all([
    within(db(`youtube_snapshots?user_id=eq.${uid}&order=taken_on.desc&limit=1&select=data`), 6000),
    within(socialSummary(uid), 6000),
    stopOneNumbers(email, artist),
  ]);
  const w = yt && yt[0] && yt[0].data && yt[0].data.week, pw = yt && yt[0] && yt[0].data && yt[0].data.prev_week;
  if (w && w.views != null) rows.push({ label: 'YouTube views, last 7 days', value: fmt(w.views), change: change(w.views, pw && pw.views) });
  if (w && w.subscribers_gained != null) rows.push({ label: 'New YouTube subscribers', value: fmt(w.subscribers_gained), change: '' });
  for (const a of ((social && social.accounts) || []).filter(a => a.followers != null).slice(0, 4))
    rows.push({ label: a.name + ' followers', value: fmt(a.followers), change: a.followers_change ? (a.followers_change > 0 ? '+' : '\u2212') + fmt(Math.abs(a.followers_change)) : '' });
  if (stop && stop.views != null) rows.push({ label: 'Stop One page views, 28 days', value: fmt(stop.views), change: '' });
  if (stop && stop.clicks != null) rows.push({ label: 'Taps to your music, 28 days', value: fmt(stop.clicks), change: '' });
  if (stop && stop.signups) rows.push({ label: 'New fan signups, 28 days', value: fmt(stop.signups), change: '' });
  return rows.slice(0, 8);
}

export function emailHtml(uid, first, songs, nums) {
  const numRows = (nums || []).map(n => `<tr><td style="padding:8px 0;border-top:1px solid #eee;color:#333;">${esc(n.label)}</td><td style="padding:8px 0;border-top:1px solid #eee;text-align:right;font-weight:800;white-space:nowrap;">${esc(n.value)}${n.change ? ` <span style="color:${n.change.startsWith('+') ? '#00a884' : '#c0392b'};font-size:13px;">${esc(n.change)}</span>` : ''}</td></tr>`).join('');
  const rows = songs.map(s => `<tr><td style="padding:12px 0;border-top:1px solid #eee;">
    <div style="font-weight:800;font-size:15px;margin-bottom:8px;">${esc(s)}</div>
    <a href="${cardLink(s)}" style="display:inline-block;background:#00d9b5;color:#05050a;font-weight:800;text-decoration:none;border-radius:10px;padding:11px 18px;">Get My Full Report Card</a>
  </td></tr>`).join('');
  return `<!doctype html><html><body style="margin:0;background:#f4f5f7;font-family:Arial,Helvetica,sans-serif;color:#111;">
<div style="max-width:560px;margin:0 auto;padding:24px 16px;">
<div style="font-weight:800;font-size:18px;margin-bottom:16px;">StudioSound<span style="color:#00b894;">.ai</span></div>
<div style="background:#fff;border-radius:14px;padding:24px;line-height:1.55;font-size:15px;">
<p style="margin:0 0 14px;font-size:20px;font-weight:800;">A new week of numbers${first ? ', ' + esc(first) : ''}</p>
${numRows ? `<p style="margin:0 0 6px;font-weight:800;">Your numbers this week</p>
<table role="presentation" style="width:100%;border-collapse:collapse;margin-bottom:18px;font-size:14px;">${numRows}</table>` : ''}
<p style="margin:0 0 6px;font-weight:800;">For deeper numbers, add these screenshots</p>
<p style="margin:0 0 12px;">Your full Report Card reads your streams, listeners, saves and where people found your song, then shows what changed since last time and your next 3 moves:</p>
<p style="margin:0 0 12px;"><b>1.</b> Spotify for Artists, your song: the numbers at the top<br><b>2.</b> Distribution Dashboard, Tracks, your song with <b>1m</b> picked</p>
<table role="presentation" style="width:100%;border-collapse:collapse;">${rows}</table>
<p style="margin:14px 0 0;color:#555;font-size:13px;">Want it even deeper? Add Source of streams and Audience Location from Spotify for Artists too.</p>
</div>
<div style="color:#888;font-size:11px;line-height:1.6;margin-top:14px;text-align:center;">You get this because you ran a Song Report Card in StudioSound.<br><a href="${optOut(uid)}" style="color:#888;">Stop the Monday numbers email</a></div>
</div></body></html>`;
}

export default async function handler(req, res) {
  const auth = req.headers.authorization || '';
  if (!process.env.CRON_SECRET || auth !== 'Bearer ' + process.env.CRON_SECRET) return res.status(401).json({ error: 'Not allowed' });
  const started = Date.now(), week = monday();
  const everyone = String(process.env.NUMBERS_EMAIL_PUBLIC || '').toLowerCase() === 'true';
  const out = { week, everyone, artists: 0, sent: 0, skipped: 0, errors: 0 };
  if (!emailReady()) return res.status(200).json(Object.assign(out, { note: 'email not set up' }));

  // songs per artist, newest first, from the Report Cards they ran in the last 8 weeks
  const since = new Date(Date.now() - 56 * DAY).toISOString();
  const rows = (await db(`generations?tool=eq.report_card&created_at=gte.${since}&select=user_id,inputs,created_at&order=created_at.desc&limit=2000`).catch(() => [])) || [];
  const byUser = new Map();
  for (const r of rows) {
    const t = String((r.inputs && r.inputs.title) || '').trim().slice(0, 120);
    if (!r.user_id || !t) continue;
    const list = byUser.get(r.user_id) || [];
    if (list.length < 3 && !list.some(x => x.toLowerCase() === t.toLowerCase())) list.push(t);
    byUser.set(r.user_id, list);
  }
  out.artists = byUser.size;

  for (const [uid, songs] of byUser) {
    if (Date.now() - started > 50000) { out.stopped_early = true; break; }
    try {
      const u = await authUser(uid);
      const am = (u && u.app_metadata) || {}, meta = (u && u.user_metadata) || {};
      if (!u || !u.email || !u.email_confirmed_at || am.numbers_email_off || am.numbers_week === week) { out.skipped++; continue; }
      if (!everyone && !(await hasEarlyAccess(u.email))) { out.skipped++; continue; }
      if (await getsCrewUpdate(uid, u.email)) { out.in_crew_update = (out.in_crew_update || 0) + 1; continue; }
      const first = String(meta.artist_name || meta.first_name || meta.full_name || '').trim().split(/\s+/)[0] || '';
      const subject = songs.length === 1 ? `This week's numbers for "${songs[0]}"` : 'Your numbers for the week are in';
      await sendEmail(u.email, subject, emailHtml(uid, first, songs, await numbersFor(uid, u.email, meta.artist_name || '')));
      await setAppMeta(u, { numbers_week: week });
      out.sent++;
    } catch (e) { out.errors++; console.error('numbers monday', uid, e.message); }
  }
  return res.status(200).json(Object.assign({ ok: true }, out));
}
