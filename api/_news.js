import crypto from 'node:crypto';
import { db } from './_watch.js';
import { resend, noEmoji, SITE } from './_crew.js';

// The StudioSound Weekly: every week the crew researches what moved in music and writes it up as short stories
// (one or more per crew member), with the Spotify top 10 and a Stop One update. Built Monday, previewed to the team,
// sent Tuesday 11am New York to every StudioSound account and newsletter subscriber who hasn't unsubscribed.
// Env: OPENAI_API_KEY, RESEND_API_KEY, CRON_SECRET (unsubscribe links), optional NEWS_PREVIEW_TO, NEWS_FROM.

const OPENAI = 'https://api.openai.com/v1/chat/completions';
const DAY = 864e5;
const enc = encodeURIComponent;
export const ADDRESS = 'Stop One Digital LLC · 700 Marietta Street NW, Atlanta, GA 30318';
export const PREVIEW_TO = () => (process.env.NEWS_PREVIEW_TO || 'thestudiosoundai@gmail.com').split(',').map(s => s.trim()).filter(Boolean);
const FROM = () => process.env.NEWS_FROM || ('StudioSound Weekly <' + (((process.env.SS_INBOX_FROM || process.env.EMAIL_FROM || '').match(/<([^>]+)>/) || [])[1] || (process.env.SS_INBOX_FROM || process.env.EMAIL_FROM || '').trim() || 'updates@studiosound.ai') + '>');

// Monday of this week in New York, as YYYY-MM-DD
export function weekOf(d = new Date()) {
  const ny = new Date(d.toLocaleString('en-US', { timeZone: 'America/New_York' }));
  ny.setDate(ny.getDate() - ((ny.getDay() + 6) % 7));
  return ny.getFullYear() + '-' + String(ny.getMonth() + 1).padStart(2, '0') + '-' + String(ny.getDate()).padStart(2, '0');
}
// Tuesday 11:00 New York of that week, as an ISO time
export function sendTimeFor(week) {
  for (const off of ['-05:00', '-04:00']) {
    const t = new Date(week + 'T11:00:00' + off); t.setUTCDate(t.getUTCDate() + 1);
    const h = Number(t.toLocaleString('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false }));
    if (h === 11) return t.toISOString();
  }
  return new Date(new Date(week + 'T16:00:00Z').getTime() + DAY).toISOString();
}

// ---------- the crew's beats ----------
export const BEATS = [
  { who: 'Lil Stoppp', key: 'lil', topic: 'the biggest music news of the past week for hip-hop, R&B and independent artists: major releases, records broken, chart moments, big tours or label moves' },
  { who: 'Dev', key: 'dev', topic: 'social media trends for musicians this past week on TikTok, Instagram Reels and YouTube Shorts: trending sounds and formats, new features for creators, algorithm or policy changes' },
  { who: 'Jules', key: 'jules', topic: 'streaming platform (DSP) updates this past week: Spotify, Apple Music, YouTube Music, Amazon Music, TIDAL, Deezer, SoundCloud — new features, policy changes, playlist or royalty rule changes that affect independent artists' },
  { who: 'Carmen', key: 'carmen', topic: 'the business and money side of music this past week: royalties and payouts, publishing and PRO news, label or distribution deals, funding for artists' },
  { who: 'Dev', key: 'youtube', label: 'YouTube', topic: 'YouTube news this past week for musicians and creators: algorithm and recommendation changes, Shorts, monetization and the Partner Program, YouTube Music for artists, new YouTube Studio features, policy changes, and what top creators are doing that works' },
  { who: 'Nova', key: 'nova', topic: 'recording, production and AI music tools news this past week: new gear, plugins, AI music rules and lawsuits, studio tech that matters to independent artists' },
];

// ---------- Spotify weekly chart (United States), from kworb.net's daily copy of Spotify Charts ----------
export async function spotifyTop10() {
  for (const [label, url] of [['United States', 'https://kworb.net/spotify/country/us_weekly.html'], ['Global', 'https://kworb.net/spotify/country/global_weekly.html']]) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'StudioSoundWeekly/1.0 (+https://studiosound.ai)' }, signal: AbortSignal.timeout(15000) });
      if (!r.ok) continue;
      const html = await r.text();
      const rows = [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map(m => [...m[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(c => c[1].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').trim()));
      const out = [];
      for (const cells of rows) {
        const pos = Number(cells[0]);
        const at = cells.findIndex(c => / - /.test(c));
        if (!(pos >= 1 && pos <= 10) || at < 0) continue;
        const [artist, ...rest] = cells[at].split(' - ');
        const move = cells[1] && cells[1] !== cells[at] ? cells[1] : '';
        const streams = cells.slice(at + 1).map(c => Number(c.replace(/,/g, ''))).filter(n => n > 10000).sort((a, b) => b - a)[0] || null;
        out.push({ pos, title: rest.join(' - ').trim(), artist: artist.trim(), move: /^(=|[+-]\d+|NEW|RE)$/i.test(move) ? move.toUpperCase() : '', streams });
        if (out.length >= 10) break;
      }
      if (out.length >= 5) return { chart: 'Spotify Weekly Top Songs · ' + label, rows: out.sort((a, b) => a.pos - b.pos), source: url.replace('kworb.net', 'kworb.net') };
    } catch (e) { /* try the next */ }
  }
  return null;
}

// ---------- research: one web search per beat ----------
export async function research(beat) {
  const today = new Date().toISOString().slice(0, 10), since = new Date(Date.now() - 8 * DAY).toISOString().slice(0, 10);
  const r = await fetch(OPENAI, {
    method: 'POST', headers: { Authorization: 'Bearer ' + process.env.OPENAI_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: process.env.NEWS_SEARCH_MODEL || process.env.SEARCH_MODEL || 'gpt-5-search-api',
      web_search_options: { search_context_size: 'medium', user_location: { type: 'approximate', approximate: { country: 'US' } } },
      messages: [{ role: 'user', content: `Today is ${today}. Find up to 4 real, confirmed news items published between ${since} and ${today} about ${beat.topic}.
Only use reliable outlets (trade press like Billboard, Music Business Worldwide, Digital Music News, Rolling Stone, The Verge, TechCrunch, Variety, or the companies' own announcements).
Skip rumors, gossip, arrests, legal trouble or relationships of individual people, and anything older than ${since}.
Reply ONLY with JSON: {"items":[{"headline":"...","facts":"2-3 sentences of what happened, in your own words, with names, numbers and dates","url":"link to the article","outlet":"name","date":"YYYY-MM-DD"}]}` }],
    }),
    signal: AbortSignal.timeout(90000),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((d.error && d.error.message) || 'search ' + r.status);
  const msg = d.choices && d.choices[0] && d.choices[0].message || {};
  const cited = new Set((msg.annotations || []).filter(a => a.type === 'url_citation' && a.url_citation).map(a => clean(a.url_citation.url)));
  let items = [];
  try { items = JSON.parse(String(msg.content || '').replace(/^[^{]*/, '').replace(/[^}]*$/, '')).items || []; } catch (e) { items = []; }
  return items.filter(i => i && i.headline && /^https:\/\//.test(i.url || ''))
    .map(i => ({ headline: String(i.headline).slice(0, 200), facts: String(i.facts || '').slice(0, 800), url: clean(i.url), outlet: String(i.outlet || host(i.url)).slice(0, 60), date: String(i.date || '').slice(0, 10), cited: cited.has(clean(i.url)) }))
    .slice(0, 4);
}
const clean = u => { try { const x = new URL(u); ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'].forEach(k => x.searchParams.delete(k)); return x.toString(); } catch (e) { return ''; } };
export const host = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return ''; } };

// Stop One facts Lil can draw on when the team hasn't written this week's update
const STOP_ONE = `Stop One Distribution (stoponedistribution.com): free to join, artists keep 85% (85/15 split). Includes YouTube Content ID, royalty splitting, monthly payments, playlist pitching, royalty advances (artists who qualify, based on earnings), discounted sessions at 700 Studios in Atlanta, an artist page and an artist portal with analytics. Releases can go live in 24-48 hours, but Stop One recommends 7-14 days ahead for Spotify Release Radar and playlist pitching. A real person helps each artist.`;

// ---------- the crew writes the issue ----------
export async function compose({ research: found, charts, stopOneCustom }) {
  const r = await fetch(OPENAI, {
    method: 'POST', headers: { Authorization: 'Bearer ' + process.env.OPENAI_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: process.env.NEWS_MODEL || 'gpt-4o', temperature: 0.5, response_format: { type: 'json_object' }, max_tokens: 3000,
      messages: [{ role: 'system', content: `You write the StudioSound Weekly, a weekly email for independent music artists and creators, told by StudioSound's crew:
Lil Stoppp (studio assistant, opens the issue), Dev (social media manager), Jules (digital release manager), Carmen (finance manager), Nova (recording engineer).
Each crew member tells the news on their beat as short stories, in their own voice but clean and professional: plain words, no slang overload, no emojis, no hashtags.
Rules:
- Use ONLY the facts given in the research. Never invent news, numbers, dates or quotes. Every story keeps the url of the item it came from.
- Rewrite in your own words; no quotes from articles.
- 0 to 3 stories per crew member: give someone 2-3 only when the week was big on their beat; leave someone out when nothing real happened.
- Each story: a short headline, 2-3 sentences of what happened, then one sentence starting "For you:" on what an independent artist should do or know.
- Mark a story important only if it changes how artists release, earn or get heard.
- YOUTUBE SECTION: from the "YouTube" research, Dev writes 1 to 3 stories with "section":"youtube" (always at least 1 if the YouTube research has anything real). Their "For you:" line speaks to artists AND creators. Also write "yt_tip": one practical YouTube move for this week, one sentence, based on that research. Dev's other stories (from "Dev") have no section.
- Skip anything about a person's private life, arrests, legal trouble or feuds.
Reply ONLY with JSON: {"subject":"under 60 characters, specific to this week, no emojis","intro":"Lil Stoppp's 2-sentence opener","stories":[{"who":"Dev|Jules|Carmen|Nova|Lil Stoppp","title":"...","body":"...","url":"...","important":true|false,"section":"youtube"|null}],"yt_tip":"...","move":"Lil Stoppp's one-sentence move of the week for artists","stop_one":{"title":"...","body":"2-3 sentences"}}` },
        { role: 'user', content: `Research by beat:\n${JSON.stringify(found)}\n\nSpotify chart this week: ${charts ? JSON.stringify(charts.rows.map(r => r.pos + '. ' + r.artist + ' - ' + r.title + (r.move ? ' (' + r.move + ')' : ''))) : 'not available'}\n\nStop One update: ${stopOneCustom ? 'The team wrote this; keep its meaning, tidy the wording only:\n' + stopOneCustom : 'Write a short, useful Stop One update from these facts (one perk or tip, no made-up news):\n' + STOP_ONE}` }],
    }),
    signal: AbortSignal.timeout(90000),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((d.error && d.error.message) || 'compose ' + r.status);
  let out = {};
  try { out = JSON.parse(d.choices[0].message.content); } catch (e) { out = {}; }
  const urls = new Set(Object.values(found).flat().map(i => i.url));
  const who = w => ['Lil Stoppp', 'Dev', 'Jules', 'Carmen', 'Nova'].find(x => x.toLowerCase() === String(w || '').toLowerCase()) || null;
  const stories = (Array.isArray(out.stories) ? out.stories : []).filter(s => s && who(s.who) && s.title && s.body && urls.has(s.url))   // only stories traced to the research
    .map(s => ({ who: who(s.who), title: noEmoji(String(s.title)).slice(0, 140), body: noEmoji(String(s.body)).slice(0, 900), url: s.url, important: s.important === true, ...(s.section === 'youtube' ? { section: 'youtube' } : {}) })).slice(0, 16);
  return {
    subject: noEmoji(String(out.subject || 'This week in music')).slice(0, 90),
    intro: noEmoji(String(out.intro || '')).slice(0, 500),
    move: noEmoji(String(out.move || '')).slice(0, 300),
    yt_tip: noEmoji(String(out.yt_tip || '')).slice(0, 300),
    stories,
    stop_one: out.stop_one && out.stop_one.body ? { title: noEmoji(String(out.stop_one.title || 'Stop One update')).slice(0, 120), body: noEmoji(String(out.stop_one.body)).slice(0, 800) } : null,
  };
}

// research everything and write (or rewrite) this week's issue; keeps what the team typed for Stop One
export async function buildIssue(week = weekOf()) {
  const [existing] = (await db('news_issues?week=eq.' + week + '&select=id,stop_one_custom,status')) || [];
  if (existing && ['sending', 'sent'].includes(existing.status)) return existing;
  const [charts, ...lists] = await Promise.all([spotifyTop10().catch(() => null), ...BEATS.map(b => research(b).catch(e => { console.error('news research', b.key, e.message); return []; }))]);
  const found = Object.fromEntries(BEATS.map((b, i) => [b.label || b.who, lists[i]]));
  const issue = await compose({ research: found, charts, stopOneCustom: existing && existing.stop_one_custom });
  const row = { week, subject: issue.subject, intro: issue.intro, move: issue.move, yt_tip: issue.yt_tip, stories: issue.stories, stop_one: issue.stop_one, charts, research: found, send_at: sendTimeFor(week), approved_at: null, approved_by: null, reminded_at: null, error: null, updated_at: new Date().toISOString() };
  const [saved] = existing
    ? (await db('news_issues?id=eq.' + existing.id, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: row })) || []
    : (await db('news_issues', { method: 'POST', headers: { Prefer: 'return=representation' }, body: { ...row, status: 'draft' } })) || [];
  return saved;
}

// ---------- unsubscribe ----------
const secret = () => process.env.CRON_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const norm = e => String(e || '').trim().toLowerCase();
export const unsubSig = email => crypto.createHmac('sha256', secret()).update('news-unsub|' + norm(email)).digest('base64url').slice(0, 24);
export const unsubUrl = email => SITE + '/api/news?unsub=' + enc(Buffer.from(norm(email)).toString('base64url')) + '&k=' + unsubSig(email);
export function readUnsub(e64, k) {
  let email = '';
  try { email = Buffer.from(String(e64 || ''), 'base64url').toString('utf8'); } catch (e) { return null; }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return null;
  const a = Buffer.from(unsubSig(email)), b = Buffer.from(String(k || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? norm(email) : null;
}

// ---------- approve / send / hold from the team's email (signed per issue and action) ----------
export const ACTS = ['approve', 'send', 'hold'];
export const actSig = (id, act) => crypto.createHmac('sha256', secret()).update('news-act|' + id + '|' + act).digest('base64url').slice(0, 24);
export const actUrl = (id, act) => SITE + '/api/news?act=' + act + '&i=' + id + '&k=' + actSig(id, act);
export function readAct(id, act, k) {
  if (!ACTS.includes(act) || !/^[0-9a-f-]{36}$/i.test(String(id || ''))) return false;
  const a = Buffer.from(actSig(id, act)), b = Buffer.from(String(k || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function actionBar(issue, heading) {
  const when = issue.send_at ? new Date(issue.send_at).toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'long', hour: 'numeric', minute: '2-digit' }) + ' New York' : 'Tuesday 11am New York';
  const b = (href, label, bg, fg) => `<a href="${href}" style="display:inline-block;margin:4px;padding:11px 18px;border-radius:10px;background:${bg};color:${fg};font-weight:700;font-size:14px;text-decoration:none;font-family:Arial,sans-serif;">${label}</a>`;
  return `<div style="background:#101a18;border-bottom:1px solid #1f3b36;padding:18px 16px;text-align:center;font-family:Arial,sans-serif;">
<div style="color:#e9edf5;font-size:15px;font-weight:700;margin-bottom:4px;">${esc(heading)}</div>
<div style="color:#9aa0b4;font-size:13px;margin-bottom:10px;">Nothing goes to readers until you approve it. Approve and it goes out ${esc(when)}.</div>
${b(actUrl(issue.id, 'approve'), 'Approve', '#00FFD1', '#05050a')}${b(actUrl(issue.id, 'send'), 'Send now', '#1d2b45', '#ffffff')}${b(actUrl(issue.id, 'hold'), 'Hold', '#2a1a1a', '#ffb4b4')}${b(SITE + '/app.html#news', 'Edit in the Studio', 'transparent', '#00FFD1')}
</div>`;
}

// everyone who gets it: StudioSound accounts + newsletter subscribers, minus unsubscribes
export async function recipients() {
  const [profiles, letters, outs] = await Promise.all([
    db('profiles?select=email&email=not.is.null&limit=10000').catch(() => []),
    db('newsletter_subscribers?select=email&limit=10000').catch(() => []),
    db('news_unsubscribes?select=email&limit=10000').catch(() => []),
  ]);
  const gone = new Set((outs || []).map(r => norm(r.email)));
  const all = new Set();
  for (const r of [...(profiles || []), ...(letters || [])]) { const e = norm(r.email); if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) && !gone.has(e)) all.add(e); }
  return [...all];
}

// ---------- the email ----------
const esc = t => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const CREW = { 'Lil Stoppp': ['lil', 'Studio assistant', '#ffa376'], Dev: ['dev', 'Social media manager', '#efd87a'], Jules: ['jules', 'Digital release manager', '#ffac85'], Carmen: ['carmen', 'Finance manager', '#9ae2b9'], Nova: ['nova', 'Recording engineer', '#9ad7ff'] };
const ORDER = ['Lil Stoppp', 'Dev', 'Jules', 'Carmen', 'Nova'];
const face = k => SITE + '/assets/crew/' + k + '.png';
export function newsHtml(issue, email) {
  const T = '#00FFD1', BG = '#05050a', CARD = '#0f1018', LINE = '#1f2130', TEXT = '#e9edf5', MUTED = '#9aa0b4';
  const dateLine = new Date(issue.week + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  const story = s => `<div style="margin-top:12px;">${s.important ? `<div style="font-size:10px;letter-spacing:.12em;font-weight:800;color:${T};">BIG ONE</div>` : ''}<div style="font-size:16px;font-weight:800;line-height:1.35;color:#ffffff;">${esc(s.title)}</div>
<div style="font-size:15px;line-height:1.55;color:${TEXT};margin-top:4px;">${esc(s.body)}</div>${s.url ? `<a href="${esc(s.url)}" style="display:inline-block;margin-top:6px;font-size:13px;color:${T};text-decoration:none;font-weight:700;">Read more at ${esc(host(s.url))} &rarr;</a>` : ''}</div>`;
  const card = (who, inner) => { const [k, role, color] = CREW[who]; return `<tr><td style="padding:0 0 12px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="${CARD}" style="background:${CARD};border:1px solid ${LINE};border-radius:14px;"><tr>
<td width="64" valign="top" style="padding:16px 0 16px 16px;"><img src="${face(k)}" width="48" height="48" alt="${esc(who)}" style="display:block;width:48px;height:48px;border-radius:50%;"></td>
<td valign="top" style="padding:16px 16px 16px 12px;"><div style="font-size:15px;font-weight:800;color:${color};">${esc(who)}</div><div style="font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:${MUTED};margin:2px 0 2px;">${esc(role)}</div>${inner}</td></tr></table></td></tr>`; };
  const stories = issue.stories || [];
  const chart = issue.charts && issue.charts.rows && issue.charts.rows.length ? `<div style="margin-top:14px;font-size:13px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:${MUTED};">${esc(issue.charts.chart)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:6px;">${issue.charts.rows.map(r => `<tr><td width="26" valign="top" style="font-size:15px;font-weight:800;color:${T};padding:4px 0;">${r.pos}</td><td style="font-size:14px;line-height:1.4;color:${TEXT};padding:4px 0;"><b style="color:#fff;">${esc(r.title)}</b><br><span style="color:${MUTED};">${esc(r.artist)}</span></td><td width="44" align="right" valign="top" style="font-size:12px;color:${MUTED};padding:4px 0;">${esc(r.move === '=' ? '' : r.move)}</td></tr>`).join('')}</table>
<div style="font-size:11px;color:${MUTED};margin-top:4px;">Source: Spotify Charts (via kworb.net)</div>` : '';
  const ytStories = stories.filter(s => s.section === 'youtube'), tip = issue.yt_tip || (issue.stop_one && issue.stop_one.yt_tip) || '';
  const audit = SITE + '/audit?utm_source=weekly&utm_medium=email&utm_campaign=' + encodeURIComponent(issue.week);
  const yt = ytStories.length || tip ? `<tr><td style="padding:0 0 12px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="${CARD}" style="background:${CARD};border:1px solid ${LINE};border-top:3px solid #ff3d3d;border-radius:14px;"><tr><td style="padding:16px 18px;">
<div style="font-size:12px;letter-spacing:.12em;font-weight:800;color:#ff6b6b;">YOUTUBE THIS WEEK</div>
<div style="font-size:12px;color:${MUTED};margin-top:2px;">For artists and creators, from Dev</div>
${ytStories.map(story).join('')}
${tip ? `<div style="margin-top:14px;padding:12px 14px;background:#191b26;border-radius:10px;font-size:14px;line-height:1.5;color:${TEXT};"><b style="color:#ffffff;">This week's YouTube move:</b> ${esc(tip)}</div>` : ''}
<a href="${audit}" style="display:inline-block;margin-top:14px;background:#ff3d3d;color:#ffffff;font-weight:800;font-size:14px;text-decoration:none;border-radius:10px;padding:11px 18px;">Run a free audit of your channel</a>
</td></tr></table></td></tr>` : '';
  const sections = ORDER.map(who => {
    const mine = stories.filter(s => s.who === who && s.section !== 'youtube');
    const extra = who === 'Jules' ? chart : '';
    if (!mine.length && !extra) return '';
    return card(who, mine.map(story).join('') + extra);
  }).join('');
  const s1 = issue.stop_one ? `<tr><td style="padding:0 0 12px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#ffffff" style="background:#ffffff;border-radius:14px;"><tr><td style="padding:16px 18px;">
<img src="${SITE}/stop-one-logo.png" height="26" alt="Stop One" style="display:block;height:26px;width:auto;border:0;">
<div style="font-size:16px;font-weight:800;color:#05050a;margin-top:10px;">${esc(issue.stop_one.title)}</div>
<div style="font-size:15px;line-height:1.55;color:#24283a;margin-top:4px;">${esc(issue.stop_one.body)}</div>
<a href="https://stoponedistribution.com" style="display:inline-block;margin-top:10px;font-size:14px;color:#05050a;font-weight:800;text-decoration:underline;">Release with Stop One</a></td></tr></table></td></tr>` : '';
  const move = issue.move ? `<tr><td style="padding:0 0 12px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#062a26" style="background:#062a26;border:1px solid ${T};border-radius:14px;"><tr><td style="padding:14px 18px;"><div style="font-size:11px;letter-spacing:.12em;font-weight:800;color:${T};">LIL'S MOVE OF THE WEEK</div><div style="font-size:15px;line-height:1.55;color:#ffffff;margin-top:4px;">${esc(issue.move)}</div></td></tr></table></td></tr>` : '';
  return noEmoji(`<!doctype html><html><head><meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"></head>
<body style="margin:0;padding:0;background:${BG};font-family:Arial,Helvetica,sans-serif;color:${TEXT};">
<div style="display:none;max-height:0;overflow:hidden;">${esc(issue.intro || '')}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="${BG}" style="background:${BG};"><tr><td align="center" style="padding:20px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="${BG}" style="max-width:580px;background:${BG};">
<tr><td align="center" style="padding:4px 0 14px;"><a href="${SITE}"><img src="${SITE}/assets/email/header.jpg" width="230" alt="StudioSound" style="display:block;width:230px;height:auto;border:0;"></a></td></tr>
<tr><td style="padding:0 0 16px;"><div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:${T};font-weight:700;">The StudioSound Weekly &middot; ${esc(dateLine)}</div>
<div style="font-size:24px;font-weight:800;line-height:1.25;color:#ffffff;margin-top:4px;">${esc(issue.subject)}</div>
${issue.intro ? `<div style="font-size:15px;line-height:1.55;color:${MUTED};margin-top:10px;">${esc(issue.intro)}</div>` : ''}</td></tr>
${move}${yt}${sections}${s1}
<tr><td style="padding:8px 0 4px;"><a href="${SITE}/app.html" style="display:inline-block;background:${T};color:${BG};font-weight:800;font-size:15px;text-decoration:none;border-radius:12px;padding:13px 22px;">Open StudioSound</a></td></tr>
<tr><td style="height:22px;line-height:22px;font-size:0;">&nbsp;</td></tr>
<tr><td style="border-top:1px solid ${LINE};padding:18px 0 0;color:#6b7086;font-size:11px;line-height:1.7;text-align:center;">
<div style="font-weight:700;letter-spacing:.14em;color:${MUTED};">CREATE. RELEASE. ELEVATE.</div>
You get the StudioSound Weekly because you have a StudioSound account or signed up for our newsletter.<br>
<a href="${email ? unsubUrl(email) : SITE}" style="color:#8a90a6;">Unsubscribe from the Weekly</a><br>${esc(ADDRESS)}</td></tr>
</table></td></tr></table></body></html>`);
}
export function newsText(issue, email) {
  const ys = (issue.stories || []).filter(s => s.section === 'youtube');
  const ytText = ys.length || issue.yt_tip ? 'YOUTUBE THIS WEEK\n' + ys.map(s => s.title + '\n' + s.body + (s.url ? '\n' + s.url : '')).join('\n\n') + (issue.yt_tip ? "\n\nThis week's YouTube move: " + issue.yt_tip : '') + '\nFree channel audit: ' + SITE + '/audit' : '';
  const by = ORDER.map(w => { const m = (issue.stories || []).filter(s => s.who === w && s.section !== 'youtube'); const c = w === 'Jules' && issue.charts ? '\n' + issue.charts.chart + '\n' + issue.charts.rows.map(r => r.pos + '. ' + r.title + ' - ' + r.artist).join('\n') : ''; return m.length || c ? w.toUpperCase() + '\n' + m.map(s => s.title + '\n' + s.body + (s.url ? '\nRead more: ' + s.url : '')).join('\n\n') + c : ''; }).filter(Boolean);
  return noEmoji(['THE STUDIOSOUND WEEKLY', issue.subject, issue.intro, issue.move ? "LIL'S MOVE OF THE WEEK\n" + issue.move : '', ytText, ...by,
    issue.stop_one ? 'STOP ONE\n' + issue.stop_one.title + '\n' + issue.stop_one.body + '\nhttps://stoponedistribution.com' : '',
    'Open StudioSound: ' + SITE + '/app.html', 'Unsubscribe: ' + (email ? unsubUrl(email) : SITE), ADDRESS].filter(Boolean).join('\n\n'));
}

// ---------- sending ----------
// One Resend batch (up to 100) per round; each email has its own unsubscribe link. Returns how many went out.
export async function sendBatch(issue, emails) {
  if (!emails.length) return 0;
  await db('news_sends?on_conflict=issue_id,email', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' }, body: emails.map(email => ({ issue_id: issue.id, email })) });
  try {
    await resend('emails/batch', { method: 'POST', headers: { 'Idempotency-Key': 'ss-news-' + issue.id + '-' + crypto.createHash('sha1').update(emails.join(',')).digest('hex').slice(0, 16) },
      body: JSON.stringify(emails.map(email => ({ from: FROM(), to: [email], subject: noEmoji(issue.subject), html: newsHtml(issue, email), text: newsText(issue, email), reply_to: 'hello@studiosound.ai',
        headers: { 'List-Unsubscribe': '<' + unsubUrl(email) + '>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } }))) });
  } catch (e) {   // nothing went out: let the next round try them again
    await db('news_sends?issue_id=eq.' + issue.id + '&email=in.(' + emails.map(e2 => '"' + e2.replace(/"/g, '') + '"').map(enc).join(',') + ')', { method: 'DELETE' }).catch(() => {});
    throw e;
  }
  return emails.length;
}
// the team's preview copy (and "send me a test")
export async function sendPreview(issue, to = PREVIEW_TO(), note = '', opts = {}) {
  const bar = opts.actions ? actionBar(issue, opts.heading || 'This week’s StudioSound Weekly is ready for your OK') : '';
  for (const email of to) {
    await resend('emails', { method: 'POST', body: JSON.stringify({ from: FROM(), to: [email], subject: (opts.subjectPrefix || '[Preview] ') + noEmoji(issue.subject), reply_to: 'hello@studiosound.ai',
      html: newsHtml(issue, email).replace('<body style="', '<body style="').replace('<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#05050a"', `${bar}<div style="background:#1d1708;color:#ffe08a;font-family:Arial,sans-serif;font-size:13px;padding:12px 16px;text-align:center;">${esc(note || 'Preview for the StudioSound team.')}</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#05050a"`),
      text: newsText(issue, email) }) });
  }
}
