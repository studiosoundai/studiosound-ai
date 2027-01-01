import { db, sendEmail, emailReady, SITE, unsubKey } from './_watch.js';
import { authUser, setAppMeta } from './_welcome.js';
import { hasEarlyAccess } from './_usage.js';

// Monday "your numbers" email (Vercel Cron, see vercel.json). Every artist who ran a Song Report Card in the last
// 8 weeks gets one short email with a button per song: "Add This Week's Screenshots". The button opens the Report
// Card with the song filled in. Screenshots (Spotify for Artists, the Distribution Dashboard) are what make the card
// deep, so the email asks for them; we add connected socials, YouTube and their Stop One page on top.
// Rollout: founders and Staff only until NUMBERS_EMAIL_PUBLIC=true in Vercel.
// Once per artist per week (app_metadata.numbers_week); one-tap opt-out (app_metadata.numbers_email_off).
// Env: CRON_SECRET, RESEND_API_KEY, NUMBERS_EMAIL_PUBLIC (optional)

const DAY = 86400000;
const esc = t => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = n => Number(n || 0).toLocaleString('en-US');
const monday = () => { const d = new Date(); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };
const optOut = uid => `${SITE()}/api/release-watch?unsub=${encodeURIComponent(uid)}&k=${unsubKey(uid)}&what=numbers`;
const cardLink = song => `${SITE()}/app.html?rc=${encodeURIComponent(song)}#report`;

// the one real number we can show in the email without spending anything: YouTube views, this week vs last
async function youtubeLine(uid) {
  try {
    const [row] = (await db(`youtube_snapshots?user_id=eq.${uid}&order=taken_on.desc&limit=1&select=data,taken_on`)) || [];
    const w = row && row.data && row.data.week, p = row && row.data && row.data.prev_week;
    if (!w || w.views == null) return '';
    const diff = p && p.views != null && p.views !== w.views ? ` (${w.views > p.views ? 'up' : 'down'} ${fmt(Math.abs(w.views - p.views))} from the week before)` : '';
    return `Your YouTube channel got <b>${fmt(w.views)}</b> views last week${diff}.`;
  } catch (e) { return ''; }
}

export function emailHtml(uid, first, songs, ytLine) {
  const rows = songs.map(s => `<tr><td style="padding:12px 0;border-top:1px solid #eee;">
    <div style="font-weight:800;font-size:15px;margin-bottom:8px;">${esc(s)}</div>
    <a href="${cardLink(s)}" style="display:inline-block;background:#00d9b5;color:#05050a;font-weight:800;text-decoration:none;border-radius:10px;padding:11px 18px;">Add This Week's Screenshots</a>
  </td></tr>`).join('');
  return `<!doctype html><html><body style="margin:0;background:#f4f5f7;font-family:Arial,Helvetica,sans-serif;color:#111;">
<div style="max-width:560px;margin:0 auto;padding:24px 16px;">
<div style="font-weight:800;font-size:18px;margin-bottom:16px;">StudioSound<span style="color:#00b894;">.ai</span></div>
<div style="background:#fff;border-radius:14px;padding:24px;line-height:1.55;font-size:15px;">
<p style="margin:0 0 10px;font-size:20px;font-weight:800;">A new week of numbers${first ? ', ' + esc(first) : ''}</p>
<p style="margin:0 0 12px;">Time for this week's Report Card. Grab two screenshots, drop them in, and we'll show what changed since last time and your next 3 moves:</p>
<p style="margin:0 0 12px;"><b>1.</b> Spotify for Artists, your song: the numbers at the top<br><b>2.</b> Distribution Dashboard, Tracks, your song with <b>1m</b> picked</p>
<p style="margin:0 0 12px;">We add your connected socials, YouTube and your Stop One page on top.</p>
${ytLine ? `<p style="margin:0 0 12px;">${ytLine}</p>` : ''}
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
      const first = String(meta.artist_name || meta.first_name || meta.full_name || '').trim().split(/\s+/)[0] || '';
      const subject = songs.length === 1 ? `This week's numbers for "${songs[0]}"` : 'Your numbers for the week are in';
      await sendEmail(u.email, subject, emailHtml(uid, first, songs, await youtubeLine(uid)));
      await setAppMeta(u, { numbers_week: week });
      out.sent++;
    } catch (e) { out.errors++; console.error('numbers monday', uid, e.message); }
  }
  return res.status(200).json(Object.assign({ ok: true }, out));
}
