import { LIL_STYLES, styleOf } from './_voice.js';
import { socialSummary, socialLines, socialAlerts } from './_social-stats.js';
import crypto from 'node:crypto';
import { db } from './_watch.js';
import { recentComments, commentsText, asksAboutComments } from './_comments.js';
import { LIL_CAN } from './_lil-can.js';
import { zliingOrders } from './workspace-zliing.js';

// The Artist Workspace crew's messages: Lil Stoppp's inbox (in the app and by email), the Monday crew
// update, release-week daily moves and alerts when something moves. Built on the Black Flag pilot
// handoff's inbox (threads + messages), widened to every workspace account.
// Env: RESEND_API_KEY (sending), RESEND_INBOUND_KEY (Full access, reads replies), SS_INBOX_FROM (optional sender), SS_REPLY_DOMAIN + RESEND_WEBHOOK_SECRET
// (email replies), OPENAI_API_KEY (Lil's answers), CRON_SECRET.

export const SITE = (process.env.SITE_URL || 'https://studiosound.ai').replace(/\/$/, '');
export const STUDIO_URL = SITE + '/app.html#workspace';
export const byOwner = id => 'owner_id=eq.' + encodeURIComponent(id);
export const DEFAULT_PREFS = { daily: false, weekly: true, release: true, alerts: true, voice: false, lil_style: 'fun', credit: true };
export const prefsOf = t => ({ ...DEFAULT_PREFS, ...((t && t.prefs) || {}) });
export const sendReady = () => !!process.env.RESEND_API_KEY;
export const replyReady = () => !!(process.env.RESEND_API_KEY && process.env.SS_REPLY_DOMAIN && process.env.RESEND_WEBHOOK_SECRET);
// Where team alerts go (invite requests, new signups): inboxes the team actually reads. Env TEAM_ALERT_EMAILS, comma-separated.
export const TEAM_ALERTS = () => String(process.env.TEAM_ALERT_EMAILS || 'hello@studiosound.ai,info@stoponedistribution.com,thestudiosoundai@gmail.com').split(',').map(s => s.trim()).filter(Boolean);
const FROM = () => process.env.SS_INBOX_FROM || process.env.EMAIL_FROM || 'StudioSound <updates@studiosound.ai>';
const insertRow = { Prefer: 'resolution=ignore-duplicates,return=representation' };
const esc = t => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = n => Number.isFinite(Number(n)) ? Number(n).toLocaleString('en-US') : '—';
const change = (a, b) => Number.isFinite(a) && Number.isFinite(b) && a !== b ? ' (' + (a > b ? '+' : '−') + Math.abs(a - b).toLocaleString('en-US') + ' this week)' : '';

// ---------- threads and messages ----------
export async function thread(owner) {
  await db('ss_inbox_threads?on_conflict=owner_id', { method: 'POST', headers: insertRow, body: { owner_id: owner } });
  const [row] = await db('ss_inbox_threads?' + byOwner(owner));
  return row;
}
// Saves one message once (request_key + role are unique). Returns the stored row.
export async function saveMessage(owner, key, role, channel, body, kind = 'chat') {
  const rows = await db('ss_inbox_messages?on_conflict=owner_id,request_key,role', { method: 'POST', headers: insertRow,
    body: { owner_id: owner, request_key: key, role, channel, kind, body: String(body).slice(0, 6000) } });
  if (rows && rows[0]) return { row: rows[0], fresh: true };
  const [old] = await db('ss_inbox_messages?' + byOwner(owner) + '&request_key=eq.' + encodeURIComponent(key) + '&role=eq.' + role);
  return { row: old, fresh: false };
}

// ---------- unsubscribe links ----------
const secret = () => process.env.CRON_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
export const unsubKey = owner => crypto.createHmac('sha256', secret()).update('crew-unsub|' + owner).digest('base64url').slice(0, 24);
export const unsubLink = owner => SITE + '/api/workspace-inbox?unsub=' + encodeURIComponent(owner) + '&k=' + unsubKey(owner);

// ---------- email ----------
export async function resend(path, options = {}) {
  // Reading received replies needs a Full access key; sending keeps using the sending-only key.
  const key = path.startsWith('emails/receiving') ? (process.env.RESEND_INBOUND_KEY || process.env.RESEND_API_KEY) : process.env.RESEND_API_KEY;
  const r = await fetch('https://api.resend.com/' + path, { ...options, headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', ...(options.headers || {}) }, signal: AbortSignal.timeout(15000) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('email ' + r.status + ' ' + JSON.stringify(d).slice(0, 160));
  return d;
}
// Emails stay professional: no emoji in what artists receive (the crew's chat in the room keeps its own style).
const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}\u{20E3}]/gu;
export const noEmoji = v => typeof v === 'string' ? v.replace(EMOJI, '').replace(/[ \t]{2,}/g, ' ').replace(/ +([,.!?:;])/g, '$1').replace(/^ +| +$/gm, '') : v;
export async function sendCrewEmail(t, { subject, html, text, key }) {
  if (!sendReady() || !t || !t.email) return false;
  subject = noEmoji(subject); html = noEmoji(html); text = noEmoji(text);
  await resend('emails', { method: 'POST', headers: { 'Idempotency-Key': 'ss-crew-' + key },
    body: JSON.stringify({
      from: 'Lil Stoppp from StudioSound <' + ((FROM().match(/<([^>]+)>/) || [])[1] || FROM()) + '>', to: [t.email], subject, html, text,
      reply_to: replyReady() ? t.reply_key + '@' + process.env.SS_REPLY_DOMAIN : 'support@studiosound.ai',
      headers: { 'List-Unsubscribe': '<' + unsubLink(t.owner_id) + '>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    }) });
  return true;
}
export async function markEmailed(owner, id) {
  await db('ss_inbox_messages?id=eq.' + id + '&' + byOwner(owner), { method: 'PATCH', body: { emailed_at: new Date().toISOString() } });
}

// Email layout: StudioSound brand (black + neon teal), each crew member's headshot beside their notes.
// Table-based with bgcolor on every container so Gmail and Outlook keep the dark look. sections: [{ who, lines: [] }]
const CREW = {
  nova: { role: 'Recording engineer', color: '#9ad7ff' }, carmen: { role: 'Finance manager', color: '#9ae2b9' },
  jules: { role: 'Digital release manager', color: '#ffac85' }, kai: { role: 'Design agent', color: '#b5a5fc' },
  dev: { role: 'Social media manager', color: '#efd87a' }, lil: { role: 'Studio assistant', color: '#ffa376' },
  blixy: { role: 'Orders & fulfillment', color: '#65ebef' },
};
const crewKey = who => { const k = String(who || '').toLowerCase().replace(/[^a-z]/g, ''); return CREW[k] ? k : k === 'bluefox' ? 'blixy' : 'lil'; };
const face = k => SITE + '/assets/crew/' + k + '.png';
export function crewEmailHtml({ title, intro, sections = [], needs = [], voiceUrl, owner, replyNote, links = [] }) {
  const T = '#00FFD1', BG = '#05050a', CARD = '#0f1018', LINE = '#1f2130', TEXT = '#e9edf5', MUTED = '#9aa0b4';
  const sec = sections.filter(s => s.lines && s.lines.length).map(s => {
    const k = crewKey(s.who), c = CREW[k];
    return `<tr><td style="padding:0 0 12px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="${CARD}" style="background:${CARD};border:1px solid ${LINE};border-radius:14px;"><tr>
<td width="64" valign="top" style="padding:16px 0 16px 16px;"><img src="${face(k)}" width="48" height="48" alt="${esc(s.who)}" style="display:block;width:48px;height:48px;border-radius:50%;"></td>
<td valign="top" style="padding:16px 16px 16px 12px;"><div style="font-size:15px;font-weight:800;color:${c.color};">${esc(s.who)}</div><div style="font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:${MUTED};margin:2px 0 6px;">${esc(c.role)}</div>` +
      s.lines.map(l => `<div style="font-size:15px;line-height:1.55;color:${TEXT};margin-top:4px;">${esc(l)}</div>`).join('') + `</td></tr></table></td></tr>`;
  }).join('');
  const need = needs.length ? `<tr><td style="padding:4px 0 12px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#1d1708" style="background:#1d1708;border:1px solid #5c4410;border-radius:14px;"><tr><td style="padding:14px 16px;"><div style="font-size:12px;font-weight:800;letter-spacing:.08em;color:#ffc14d;">NEEDS YOU</div>` +
    needs.map(n => `<div style="font-size:15px;line-height:1.5;color:${TEXT};margin-top:6px;">&#8226;&nbsp; ${esc(n)}</div>`).join('') + '</td></tr></table></td></tr>' : '';
  const dl = links.filter(l => l && /^https:\/\//.test(l.url || '')).map(l => `<tr><td style="padding:0 0 10px;"><a href="${esc(l.url)}" style="display:block;background:${CARD};border:1px solid ${T};border-radius:12px;padding:12px 16px;color:${T};font-weight:700;font-size:15px;text-decoration:none;">&#8595;&nbsp; ${esc(l.label)}</a></td></tr>`).join('');
  const voice = voiceUrl ? `<tr><td style="padding:0 0 12px;"><a href="${esc(voiceUrl)}" style="display:block;background:${CARD};border:1px solid ${LINE};border-radius:12px;padding:12px 16px;color:${T};font-weight:700;font-size:15px;text-decoration:none;">&#9654;&nbsp; Listen to Lil Stoppp’s update</a></td></tr>` : '';
  return `<!doctype html><html><head><meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"></head>
<body style="margin:0;padding:0;background:${BG};font-family:Arial,Helvetica,sans-serif;color:${TEXT};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="${BG}" style="background:${BG};"><tr><td align="center" style="padding:20px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="${BG}" style="max-width:580px;background:${BG};">
<tr><td align="center" style="padding:4px 0 14px;"><a href="${SITE}"><img src="${SITE}/assets/email/header.jpg" width="230" alt="StudioSound" style="display:block;width:230px;height:auto;border:0;"></a></td></tr>
<tr><td style="padding:0 0 16px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td width="58" valign="middle"><img src="${face('lil')}" width="46" height="46" alt="Lil Stoppp" style="display:block;width:46px;height:46px;border-radius:50%;"></td>
<td valign="middle" style="padding-left:10px;"><div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:${T};font-weight:700;">Lil Stoppp &middot; your crew at 700 Studios</div>
<div style="font-size:22px;font-weight:800;line-height:1.25;color:#ffffff;margin-top:3px;">${esc(title)}</div></td></tr></table>
${intro ? `<div style="font-size:15px;line-height:1.55;color:${MUTED};margin-top:12px;">${esc(intro)}</div>` : ''}</td></tr>
${dl}${need}${sec}${voice}
<tr><td style="padding:8px 0 4px;"><a href="${STUDIO_URL}" style="display:inline-block;background:${T};color:${BG};font-weight:800;font-size:15px;text-decoration:none;border-radius:12px;padding:13px 22px;">Open My Studio</a></td></tr>
${replyNote ? `<tr><td style="font-size:13px;color:${MUTED};padding:10px 0 0;">${esc(replyNote)}</td></tr>` : ''}
<tr><td style="height:22px;line-height:22px;font-size:0;">&nbsp;</td></tr>
<tr><td style="border-top:1px solid ${LINE};padding:18px 0 0;color:#6b7086;font-size:11px;line-height:1.7;text-align:center;">
<div style="font-weight:700;letter-spacing:.14em;color:${MUTED};">CREATE. RELEASE. ELEVATE.</div>
You get this because you turned on crew emails in your StudioSound Artist Workspace.<br>
<a href="${owner ? unsubLink(owner) : SITE}" style="color:#8a90a6;">Turn off crew emails</a> &middot; change which ones in My Studio &rarr; Inbox &amp; calendar</td></tr>
</table></td></tr></table></body></html>`;
}
export const plainText = ({ title, intro, sections = [], needs = [], voiceUrl }) =>
  [title, intro, ...sections.filter(s => s.lines && s.lines.length).map(s => s.who.toUpperCase() + '\n' + s.lines.join('\n')),
   needs.length ? 'NEEDS YOU\n' + needs.map(n => '- ' + n).join('\n') : '', voiceUrl ? 'Listen: ' + voiceUrl : '', 'Open My Studio: ' + STUDIO_URL].filter(Boolean).join('\n\n');

// ---------- what the crew knows about this artist ----------
export async function crewContext(owner, email) {
  const safe = p => p.catch(() => null);
  const [room, snaps, yt, card, orders, social] = await Promise.all([
    safe(db('workspace_room_state?' + byOwner(owner) + '&select=state')),
    safe(db('music_snapshots?user_id=eq.' + encodeURIComponent(owner) + '&select=taken_on,data&order=taken_on.desc&limit=2')),
    safe(db('youtube_snapshots?user_id=eq.' + encodeURIComponent(owner) + '&select=taken_on,data&order=taken_on.desc&limit=1')),
    safe(db('assets?user_id=eq.' + encodeURIComponent(owner) + '&tool=eq.Report%20Card&select=name,data,created_at&order=created_at.desc&limit=1')),
    email ? safe(zliingOrders(email)) : null,
    safe(socialSummary(owner)),
  ]);
  return {
    state: (room && room[0] && room[0].state) || null,
    now: (snaps && snaps[0]) || null, before: (snaps && snaps[1]) || null,
    youtube: (yt && yt[0]) || null,
    card: card && card[0] && card[0].data && card[0].data.metrics ? { name: card[0].name, when: String(card[0].created_at || '').slice(0, 10), metrics: card[0].data.metrics } : null,
    orders: orders ? orders.orders : null,
    social: social || null,
  };
}
const todayNY = (d = new Date()) => d.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
export function daysToRelease(state, now = new Date()) {
  if (!state || !/^\d{4}-\d{2}-\d{2}$/.test(state.date || '')) return null;
  return Math.round((Date.parse(state.date + 'T12:00:00Z') - Date.parse(todayNY(now) + 'T12:00:00Z')) / 86400000);
}
const toShip = orders => (orders || []).filter(o => !o.hold && /new|paid|processing|confirmed|pending/i.test(String(o.status || ''))).length;

// The crew update: one short section per crew member, only with what they actually know.
export function crewDigest(ctx, names = {}) {
  const N = k => names[k] || { release: 'Jules', social: 'Dev', fox: 'Blixy', finance: 'Carmen', lil: 'Lil Stoppp' }[k];
  const st = ctx.state || {}, a = (ctx.now && ctx.now.data) || {}, b = (ctx.before && ctx.before.data) || {};
  const sections = [], needs = [];
  const jules = [];
  const days = daysToRelease(st);
  if (st.song && days != null) jules.push(days > 0 ? `“${st.song}” drops in ${days} day${days === 1 ? '' : 's'} (${st.date}).` : days === 0 ? `“${st.song}” is out today.` : `“${st.song}” has been out ${-days} day${days === -1 ? '' : 's'}.`);
  const dz = a.deezer || {}, dz1 = b.deezer || {};
  if (dz.fans != null) jules.push(`Deezer: ${num(dz.fans)} fans${change(dz.fans, dz1.fans)}, on ${num(dz.playlists || 0)} playlists${change(dz.playlists, dz1.playlists)}.`);
  if ((a.apple_charts || []).length) jules.push('Apple Music charts: ' + a.apple_charts.slice(0, 4).map(c => '#' + c.position + ' in ' + c.country).join(', ') + '.');
  if (a.lastfm && a.lastfm.listeners != null) jules.push(`Last.fm: ${num(a.lastfm.listeners)} listeners${change(a.lastfm.listeners, (b.lastfm || {}).listeners)}.`);
  const stats = ctx.card && Array.isArray(ctx.card.metrics.stats) ? ctx.card.metrics.stats.filter(x => x && Number.isFinite(Number(x.value))).slice(0, 3) : [];
  if (stats.length) jules.push('From your last Report Card: ' + stats.map(x => [x.platform, x.metric].filter(Boolean).join(' ') + ' ' + num(x.value)).join(', ') + '.');
  sections.push({ who: N('release'), lines: jules });
  const dev = [];
  const w = ctx.youtube && ctx.youtube.data && ctx.youtube.data.week;
  if (w && w.views != null) dev.push(`YouTube this week: ${num(w.views)} views, ${num(w.subscribers_gained)} new subscribers.`);
  else if (a.youtube && a.youtube.channel && a.youtube.channel.subscribers != null) dev.push(`YouTube: ${num(a.youtube.channel.subscribers)} subscribers${change(a.youtube.channel.subscribers, ((b.youtube || {}).channel || {}).subscribers)}.`);
  const vid = ((a.youtube || {}).videos || [])[0];
  if (vid) dev.push(`Newest video “${vid.title}”: ${num(vid.views)} views.`);
  const gv = a.genius && ((a.genius.latest && a.genius.latest.pageviews) || a.genius.pageviews);
  if (gv) dev.push(`Genius lyric views: ${num(gv)}${gv >= 1000 ? ' (people are looking up the words: a lyric video clip is a good next post)' : ''}.`);
  dev.push(...socialLines(ctx.social));
  sections.push({ who: N('social'), lines: dev });
  const fox = [];
  if (ctx.orders) {
    const ship = toShip(ctx.orders), held = ctx.orders.filter(o => o.hold).length;
    fox.push(ctx.orders.length ? `Zliing: ${ship} order${ship === 1 ? '' : 's'} to ship${held ? ', ' + held + ' on hold' : ''}.` : 'Zliing: no open orders this week.');
    if (ship) needs.push(`Ship ${ship} Zliing order${ship === 1 ? '' : 's'} (open Blixy).`);
    if (held) needs.push(`Check ${held} order${held === 1 ? '' : 's'} on hold in Zliing.`);
  }
  sections.push({ who: N('fox'), lines: fox });
  const carmen = [];
  if (st.money && Number(st.money.goal) > 0) carmen.push(`Goal $${Number(st.money.goal).toFixed(0)}; entered so far $${(Number(st.money.royalties || 0) + Number(st.money.merchNet || 0)).toFixed(2)}.`);
  sections.push({ who: N('finance'), lines: carmen });
  if (st.caption && !st.captionApproved) needs.push('Approve the release post Dev drafted.');
  if (days != null && days >= 0 && days <= 7 && !st.releaseConfirmed) needs.push(`Confirm the release schedule for “${st.song}”.`);
  return { sections, needs, days };
}

// Release week: one move a day for the 7 days up to the drop.
const MOVES = {
  6: 'Post a 15-second teaser of the hook and pin your pre-save link.',
  5: 'Send the song to 10 curators, blogs or DJs who cover your lane.',
  4: 'Film three short clips this week: the studio, your favorite lyric, a reaction.',
  3: 'Go live or post behind the scenes, and ask fans to pre-save.',
  2: 'Line up your release-day post and a lyric video clip.',
  1: 'Tomorrow’s the day. Send the link to your inner circle and ask them to share first thing.',
  0: 'It’s out. Post it everywhere, answer every comment today and send the link to your list.',
};
export function releaseMove(state, now = new Date()) {
  const days = daysToRelease(state, now);
  if (days == null || days < 0 || days > 6 || !state.song) return null;
  const extra = (state.reminders || []).filter(r => r && (r.day || r.date) === todayNY(now)).map(r => r.title || r.task || r.text).filter(Boolean).slice(0, 3);
  return { key: 'release-' + state.song + '-' + state.date + '-' + days, days, text: MOVES[days], extra };
}

// Alerts: only when something actually moved since the last check.
export function findAlerts(ctx, seen = {}) {
  const a = (ctx.now && ctx.now.data) || {}, out = [], next = { ...seen };
  const dz = a.deezer || {};
  if (Number.isFinite(dz.playlists)) {
    if (Number.isFinite(seen.playlists) && dz.playlists > seen.playlists) out.push(`You were added to ${dz.playlists - seen.playlists} new Deezer playlist${dz.playlists - seen.playlists === 1 ? '' : 's'} (now ${dz.playlists}).`);
    next.playlists = dz.playlists;
  }
  const charts = (a.apple_charts || []).map(c => c.country + '|' + c.song);
  const fresh = (a.apple_charts || []).filter(c => !(seen.charts || []).includes(c.country + '|' + c.song));
  if (seen.charts && fresh.length) out.push('New on Apple Music charts: ' + fresh.slice(0, 3).map(c => '“' + c.song + '” #' + c.position + ' in ' + c.country).join(', ') + '.');
  next.charts = charts;
  if (ctx.orders) {
    const ids = ctx.orders.map(o => String(o.orderId || o.id || '')).filter(Boolean);
    const newOnes = ids.filter(id => !(seen.orders || []).includes(id));
    if (seen.orders && newOnes.length) out.push(`${newOnes.length} new Zliing order${newOnes.length === 1 ? '' : 's'} came in.`);
    next.orders = ids.slice(0, 200);
  }
  const w = ctx.youtube && ctx.youtube.data;
  if (w && w.week && w.prev_week && w.week.views >= 500 && w.week.views >= 2 * (w.prev_week.views || 0) && seen.ytWeek !== ctx.youtube.taken_on)
    out.push(`YouTube views doubled this week: ${num(w.week.views)} (up from ${num(w.prev_week.views)}).`);
  if (ctx.youtube) next.ytWeek = ctx.youtube.taken_on;
  const soc = socialAlerts(ctx.social, next);
  return { alerts: out.concat(soc.alerts), seen: soc.seen };
}

// ---------- Lil Stoppp's answers ----------
export function contextText(ctx) {
  const d = crewDigest(ctx);
  const st = ctx.state || {};
  const lines = [st.song ? `Current release: “${st.song}”, release date ${st.date}.` : 'No release set in the room yet.'];
  for (const s of d.sections) if (s.lines.length) lines.push(s.who + ': ' + s.lines.join(' '));
  if (d.needs.length) lines.push('Waiting on the artist: ' + d.needs.join(' '));
  const rem = (st.reminders || []).slice(0, 6).map(r => [r.title || r.task || r.text, r.day || r.date].filter(Boolean).join(' on ')).filter(Boolean);
  if (rem.length) lines.push('Release plan milestones: ' + rem.join('; ') + '.');
  if (ctx.comments) lines.push('', commentsText(ctx.comments));
  if (ctx.done) lines.push('', ctx.done);
  if (ctx.skills && ctx.skills.length) lines.push('', 'WHAT YOU JUST DID OR NEED FOR THIS MESSAGE (say exactly this, never more):', ...ctx.skills);
  return lines.join('\n');
}
export async function lilAnswer(ctx, question, history = [], style) {
  const fallback = 'I saved your message for the crew. Open My Studio for your release status, orders, numbers and what needs your approval.';
  if (!process.env.OPENAI_API_KEY) return fallback;
  try {
    const r = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.OPENAI_API_KEY },
      signal: AbortSignal.timeout(25000),
      body: JSON.stringify({ model: process.env.CREW_MODEL || 'gpt-4o-mini', temperature: 0.5, max_tokens: 350, messages: [
        { role: 'system', content: 'You are Lil Stoppp, the studio assistant in this independent artist’s StudioSound Artist Workspace. Your crew: Jules (release plan, streaming numbers), Dev (posts, clip drops, social numbers, ads, YouTube, page traffic), Kai (cover art and merch design), Nova (mixing and mastering), Carmen (earnings), Blixy (Zliing merch orders). ' + LIL_STYLES[styleOf(style)].tone + ' 2-5 sentences, plain text, no markdown. Use ONLY the facts below; never invent numbers, dates, comments or playlists. When the artist asks about comments or DMs, answer from WHAT PEOPLE ARE SAYING (that’s Dev’s read), quoting who said it, what they said and where; if a source isn’t connected, say so and how to connect it. If you do not know something, say which crew member or StudioSound tool can get it. Approvals and actions happen in My Studio, so point there when needed. You CAN email the artist their numbers: when they ask, it is sent automatically and a DONE line appears below; confirm it, never say you can’t email. ' + LIL_CAN + ' If a line below starts with DONE, NEED, COULD NOT or NOT YET, it is the real result of what they asked: report it exactly (for NEED, ask for just that). Dev also runs daily clip drops: in My Studio, Dev’s desk → Daily clip drops, the artist picks one video (a StudioSound lyric video or one from their device), Dev cuts it into vertical clips of 15-59 seconds and, after the artist approves, posts one a day to Instagram Reels, Facebook Reels and YouTube Shorts. Videos attached to emails aren’t used, so if they ask for clips, tell them it’s set up there (in the app chat it opens for them automatically). If they give you a whole release in one message (cover, master, merch, lyric video, clips, calendar and so on), say in one or two sentences that you laid out the plan right above the chat in My Studio for them to check and start, and that you’ll send the cover and master first.\n\nWHAT THE CREW KNOWS RIGHT NOW\n' + contextText(ctx) },
        ...history.slice(-6).map(m => ({ role: m.role === 'artist' ? 'user' : 'assistant', content: String(m.body).slice(0, 1500) })),
        { role: 'user', content: String(question).slice(0, 2000) },
      ] }),
    });
    const d = await r.json();
    const text = d && d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content;
    return text ? String(text).trim().slice(0, 2500) : fallback;
  } catch (e) { return fallback; }
}
// One question in, one answer out, saved once even if retried.
export async function exchange(owner, email, key, channel, body) {
  const asked = await saveMessage(owner, key, 'artist', channel, body);
  const [prior] = await db('ss_inbox_messages?' + byOwner(owner) + '&request_key=eq.' + encodeURIComponent(key) + '&role=eq.assistant');
  if (prior) return prior;
  const history = (await db('ss_inbox_messages?' + byOwner(owner) + '&select=role,body&order=id.desc&limit=8')).reverse();
  const ctx = await crewContext(owner, email);
  if (asksAboutComments(body)) { try { ctx.comments = await recentComments(owner); } catch (e) {} }
  try { const B = await import('./_brief.js'); if (B.asksForNumbersEmail(body)) ctx.done = B.numbersEmailNote(await B.emailNumbers(owner, email)); } catch (e) { ctx.done = ''; }
  try {   // Lil's skills: top fans, reply to all, post idea, advance, pitch, session, boost, invite, split sheet
    const K = await import('./_lil-skills.js');
    const r = await K.runSkills({ owner, email, text: body, mode: 'chat', st: ctx.state || {}, canAct: !/^\[From [^\]]*, manager\]/.test(body) });
    if (r.lines.length) ctx.skills = r.lines;
    if (r.comments && !ctx.comments) { try { ctx.comments = await recentComments(owner); } catch (e) {} }
  } catch (e) { console.error('lil skills', e.message); }
  let style = 'fun';
  try { style = prefsOf(await thread(owner)).lil_style; } catch (e) {}
  const answer = String(await lilAnswer(ctx, asked.row.body, history.slice(0, -1), style) || '').replace(/^\s*(DONE( EARLIER| JUST NOW)?|NEED( for the split sheet)?|COULD NOT( EMAIL)?|NOT YET)\s*:\s*/i, '');
  return (await saveMessage(owner, key, 'assistant', channel, answer)).row;
}
