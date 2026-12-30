import crypto from 'node:crypto';
import { db } from './_watch.js';
import { checkAndCount, refundUse, logGeneration } from './_usage.js';

// Channel Audit: any public YouTube channel, for artists and creators.
//   POST { channel }                      no sign-in  -> quick audit (score, summary, top 3 fixes, 2 title rewrites)
//   POST { channel } + Authorization      signed in   -> full audit (every recent video, similar channels, rewrites,
//                                                         topic gaps, thumbnail ideas, a 30-day YouTube plan); counts as 'yt_audit'
// Reads public data only, with YOUTUBE_API_KEY (no channel sign-in needed). Quick audits are cached per channel for a day
// and limited per visitor, so the free page can't be farmed.

const QUICK_PER_IP = 3, QUICK_PER_DAY = 250, CACHE_HOURS = 24;
const ytKey = () => process.env.YOUTUBE_API_KEY;
const DAY = 86400000;

async function yt(path) {
  const r = await fetch('https://www.googleapis.com/youtube/v3/' + path + '&key=' + encodeURIComponent(ytKey()), { signal: AbortSignal.timeout(10000) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { const reason = d && d.error && d.error.errors && d.error.errors[0] && d.error.errors[0].reason; const e = new Error('youtube ' + r.status + ' ' + (reason || '')); e.reason = reason; throw e; }
  return d;
}
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status, public: true });

// any way people paste a channel: @handle, youtube.com/@x, /channel/UC.., /c/x, /user/x, a video or Shorts link, or a name
export async function resolveChannel(input, { allowSearch = true } = {}) {
  let s = String(input || '').trim().slice(0, 300);
  if (!s) throw bad('Paste your YouTube channel link or @handle.');
  const id = s.match(/(UC[0-9A-Za-z_-]{22})/);
  if (id) return id[1];
  const vid = s.match(/(?:v=|youtu\.be\/|shorts\/|live\/|embed\/)([0-9A-Za-z_-]{11})/);
  if (vid) { const v = await yt('videos?part=snippet&id=' + vid[1]); const c = v.items && v.items[0] && v.items[0].snippet.channelId; if (c) return c; }
  const h = s.match(/@([0-9A-Za-z._·-]{2,100})/);
  if (h) {
    const c = await yt('channels?part=id&forHandle=' + encodeURIComponent('@' + h[1])); if (c.items && c.items[0]) return c.items[0].id;
    if (allowSearch) { const r = await yt('search?part=snippet&type=channel&maxResults=1&q=' + encodeURIComponent(h[1])).catch(() => ({})); const it = r.items && r.items[0]; if (it) return it.id.channelId || it.snippet.channelId; }
    throw bad('We couldn’t find @' + h[1] + ' on YouTube. Check the spelling.', 404);
  }
  const u = s.match(/youtube\.com\/user\/([0-9A-Za-z._-]{2,100})/);
  if (u) { const c = await yt('channels?part=id&forUsername=' + encodeURIComponent(u[1])); if (c.items && c.items[0]) return c.items[0].id; }
  const name = (s.match(/youtube\.com\/c\/([^/?#]+)/) || [])[1] || (!/[/.]/.test(s) ? s : '');
  if (name && !/\s/.test(name)) { const c = await yt('channels?part=id&forHandle=' + encodeURIComponent('@' + name)); if (c.items && c.items[0]) return c.items[0].id; }
  if (name && allowSearch) {
    const r = await yt('search?part=snippet&type=channel&maxResults=1&q=' + encodeURIComponent(decodeURIComponent(name)));
    const it = r.items && r.items[0]; if (it) return it.id.channelId || it.snippet.channelId;
  }
  throw bad('Paste the channel link (youtube.com/@yourname) or your @handle.', 404);
}

const iso = d => { const m = String(d || '').match(/P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/); return m ? (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0) : 0; };
const median = a => { const b = a.filter(x => Number.isFinite(x)).sort((x, y) => x - y); if (!b.length) return 0; const m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
const round = (n, d = 0) => Math.round(n * 10 ** d) / 10 ** d;
const etParts = t => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', hour12: false }).formatToParts(new Date(t)).map(x => [x.type, x.value])); return { day: p.weekday, hour: +p.hour % 24 }; };

// one channel: profile + up to `count` latest uploads with their numbers
async function pull(cid, count = 50) {
  const c = await yt('channels?part=snippet,statistics,contentDetails,brandingSettings&id=' + cid);
  const ch = c.items && c.items[0];
  if (!ch) throw bad('That channel isn’t public or doesn’t exist.', 404);
  const up = ch.contentDetails && ch.contentDetails.relatedPlaylists && ch.contentDetails.relatedPlaylists.uploads;
  let videos = [];
  if (up) {
    const pl = await yt('playlistItems?part=contentDetails&maxResults=' + Math.min(50, count) + '&playlistId=' + up).catch(() => ({ items: [] }));
    const ids = (pl.items || []).map(x => x.contentDetails && x.contentDetails.videoId).filter(Boolean);
    if (ids.length) {
      const v = await yt('videos?part=snippet,statistics,contentDetails,status&id=' + ids.join(','));
      const now = Date.now();
      videos = (v.items || []).filter(x => !x.status || x.status.privacyStatus === 'public').map(x => {
        const sn = x.snippet || {}, st = x.statistics || {}, secs = iso(x.contentDetails && x.contentDetails.duration);
        const views = +st.viewCount || 0, likes = +st.likeCount || 0, comments = +st.commentCount || 0;
        const age = Math.max(1, (now - Date.parse(sn.publishedAt)) / DAY), desc = String(sn.description || '');
        const text = (sn.title || '') + ' ' + desc;
        return { id: x.id, title: sn.title || '', published: sn.publishedAt, age_days: round(age, 1), seconds: secs,
          short: secs > 0 && (secs <= 60 || (secs <= 180 && /#shorts?\b/i.test(text))), live: (sn.liveBroadcastContent && sn.liveBroadcastContent !== 'none') || !!(x.liveStreamingDetails),
          views, likes, comments, vpd: round(views / age, 1), engagement: views ? round((likes + comments) / views * 100, 2) : 0,
          title_len: (sn.title || '').length, desc_len: desc.length, desc_links: (desc.match(/https?:\/\//g) || []).length, hashtags: (desc.match(/#\w+/g) || []).length,
          tags: (sn.tags || []).length, desc_start: desc.replace(/\s+/g, ' ').slice(0, 160), thumb: (sn.thumbnails && (sn.thumbnails.medium || sn.thumbnails.default) || {}).url || '' };
      }).sort((a, b) => Date.parse(b.published) - Date.parse(a.published));
      await Promise.all(videos.filter(v => v.seconds > 0 && v.seconds <= 180).map(async v => {
        try { const r = await fetch('https://www.youtube.com/shorts/' + v.id, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(4000) }); if (r.status === 200) v.short = true; else if (r.status >= 300 && r.status < 400) v.short = false; } catch (e) {}
      }));
    }
  }
  const sn = ch.snippet || {}, st = ch.statistics || {}, br = (ch.brandingSettings && ch.brandingSettings.channel) || {};
  return { channel: { id: cid, title: sn.title, handle: sn.customUrl || '', country: sn.country || '', thumb: (sn.thumbnails && (sn.thumbnails.medium || sn.thumbnails.default) || {}).url || '',
    subscribers: st.hiddenSubscriberCount ? null : (+st.subscriberCount || 0), total_views: +st.viewCount || 0, total_videos: +st.videoCount || 0,
    created: sn.publishedAt, about_len: String(sn.description || '').length, about: String(sn.description || '').slice(0, 400), keywords: !!(br.keywords && String(br.keywords).trim()), trailer: !!br.unsubscribedTrailer }, videos };
}

// the numbers and the score: computed, not guessed, so the same channel gets the same score
function measure({ channel, videos }) {
  const settled = videos.filter(v => v.age_days >= 3);
  const base = settled.length ? settled : videos;
  const med = median(base.map(v => v.views)), medVpd = median(base.map(v => v.vpd));
  const gaps = []; for (let i = 1; i < videos.length && i < 20; i++) gaps.push((Date.parse(videos[i - 1].published) - Date.parse(videos[i].published)) / DAY);
  const cadence = gaps.length ? round(median(gaps), 1) : null;
  const lastDays = videos.length ? round(videos[0].age_days, 0) : null;
  const shorts = videos.filter(v => v.short), longs = videos.filter(v => !v.short);
  const share = (arr, f) => arr.length ? Math.round(arr.filter(f).length / arr.length * 100) : 0;
  const recent = base.slice(0, 10), older = base.slice(10, 30);
  const momentum = older.length >= 4 && median(older.map(v => v.views)) > 0 ? round(median(recent.map(v => v.views)) / median(older.map(v => v.views)), 2) : null;
  const slots = {}; for (const v of base.slice(0, 30)) { const p = etParts(v.published); const k = p.day; slots[k] = slots[k] || []; slots[k].push(v.vpd); }
  const days = Object.entries(slots).filter(([, a]) => a.length >= 2).map(([d, a]) => ({ day: d, uploads: a.length, median_vpd: round(median(a), 1) })).sort((a, b) => b.median_vpd - a.median_vpd);
  const m = {
    videos_checked: videos.length, median_views: Math.round(med), median_views_per_day: round(medVpd, 1),
    upload_every_days: cadence, last_upload_days_ago: lastDays,
    shorts_share: share(videos, v => v.short), shorts_median_views: Math.round(median(shorts.filter(v => v.age_days >= 3).map(v => v.views))), long_median_views: Math.round(median(longs.filter(v => v.age_days >= 3).map(v => v.views))),
    median_long_minutes: longs.length ? round(median(longs.map(v => v.seconds)) / 60, 1) : null,
    median_engagement_pct: round(median(base.map(v => v.engagement)), 2),
    titles_good_length_pct: share(videos, v => v.title_len >= 30 && v.title_len <= 70), median_title_len: Math.round(median(videos.map(v => v.title_len))),
    descriptions_200plus_pct: share(videos, v => v.desc_len >= 200), descriptions_with_links_pct: share(videos, v => v.desc_links > 0),
    hashtags_pct: share(videos, v => v.hashtags > 0), tags_pct: share(videos, v => v.tags > 0),
    momentum_recent_vs_older: momentum, best_days: days.slice(0, 3),
    views_per_subscriber_recent: channel.subscribers ? round(med / channel.subscribers * 100, 1) : null,
    outliers: base.filter(v => med > 0 && v.views >= med * 3).slice(0, 5).map(v => ({ id: v.id, title: v.title, views: v.views, x: round(v.views / med, 1) })),
    weakest: (base.some(v => !v.short) ? base.filter(v => !v.short) : base).filter(v => v.age_days >= 7).sort((a, b) => a.vpd - b.vpd).slice(0, 6).map(v => ({ id: v.id, title: v.title, views: v.views })),
  };
  const clamp = n => Math.max(5, Math.min(100, Math.round(n)));
  const sc = {
    consistency: clamp((cadence == null ? 30 : cadence <= 4 ? 95 : cadence <= 7 ? 85 : cadence <= 14 ? 68 : cadence <= 30 ? 48 : 30) - (lastDays > 60 ? 25 : lastDays > 21 ? 10 : 0)),
    titles: clamp(40 + m.titles_good_length_pct * 0.6),
    descriptions: clamp(20 + m.descriptions_200plus_pct * 0.45 + m.descriptions_with_links_pct * 0.35),
    discoverability: clamp(15 + m.hashtags_pct * 0.3 + m.tags_pct * 0.25 + (channel.about_len >= 200 ? 15 : channel.about_len > 0 ? 7 : 0) + (channel.keywords ? 10 : 0) + (channel.trailer ? 5 : 0)),
    engagement: clamp(m.median_engagement_pct >= 6 ? 95 : m.median_engagement_pct >= 4 ? 85 : m.median_engagement_pct >= 2 ? 68 : m.median_engagement_pct >= 1 ? 50 : 32),
    format_mix: clamp(m.shorts_share === 0 || m.shorts_share === 100 ? 45 : m.shorts_share >= 20 && m.shorts_share <= 80 ? 88 : 65),
  };
  if (m.momentum_recent_vs_older != null) sc.momentum = clamp(m.momentum_recent_vs_older >= 1.5 ? 95 : m.momentum_recent_vs_older >= 1 ? 78 : m.momentum_recent_vs_older >= 0.6 ? 55 : 35);
  const vals = Object.values(sc);
  return { metrics: m, scores: sc, score: Math.round(vals.reduce((a, b) => a + b, 0) / vals.length) };
}

// similar channels: found with web search, then read straight from YouTube (only channels that really exist count)
async function similarChannels(ch, videos, kind) {
  const ask = `Find 5 YouTube channels similar to "${ch.title}"${ch.handle ? ' (' + ch.handle + ')' : ''}${ch.country ? ', based in ' + ch.country : ''}. It is a ${kind === 'musician' ? 'music artist channel' : 'creator channel'}. Recent video titles: ${videos.slice(0, 8).map(v => v.title).join(' | ')}. About: ${ch.about.slice(0, 200)}
Pick channels in the same niche and lane that are 2 to 20 times bigger and actively posting in the last 3 months. List ONLY their YouTube @handles, one per line, nothing else.`;
  let text = '';
  try {
    const r = await fetch('https://api.openai.com/v1/chat/completions', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.OPENAI_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: process.env.SEARCH_MODEL || 'gpt-5-search-api', web_search_options: {}, messages: [{ role: 'user', content: ask }] }), signal: AbortSignal.timeout(45000) });
    const d = await r.json(); text = (d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content) || '';
    if (!text) console.error('yt-audit similar: empty', r.status, JSON.stringify(d).slice(0, 300));
  } catch (e) { console.error('yt-audit similar', e.message); }
  const own = String(ch.handle || '').toLowerCase();
  const handles = [...new Set((text.match(/@[0-9A-Za-z._-]{3,60}/g) || []).map(h => h.replace(/[.]+$/, '')))].filter(h => h.toLowerCase() !== own).slice(0, 6);
  const ids = [];
  for (const h of handles) { try { const c = await yt('channels?part=id&forHandle=' + encodeURIComponent(h)); const cid = c.items && c.items[0] && c.items[0].id; if (cid && cid !== ch.id && !ids.includes(cid)) ids.push(cid); } catch (e) {} }
  if (ids.length < 3) {   // YouTube's own search for the channel's lane (uses the search allowance, so only when the web search came up short)
    const words = (kind === 'musician' ? 'music artist ' : '') + (videos.slice(0, 5).map(v => v.title).join(' ').replace(/[|()\[\]"“”]/g, ' ').split(/\s+/).filter(w => w.length > 3).slice(0, 6).join(' '));
    try { const r = await yt('search?part=snippet&type=channel&maxResults=8&q=' + encodeURIComponent(words)); for (const it of r.items || []) { const cid = it.id && it.id.channelId; if (cid && cid !== ch.id && !ids.includes(cid)) ids.push(cid); } } catch (e) { console.error('yt-audit similar search', e.message); }
  }
  const got = await Promise.all(ids.slice(0, 7).map(async cid => {
    try {
      const p = await pull(cid, 15); if (!p.videos.length || p.videos[0].age_days > 120) return null;
      const mm = measure(p).metrics;
      return { title: p.channel.title, handle: p.channel.handle, subscribers: p.channel.subscribers, median_views: mm.median_views, upload_every_days: mm.upload_every_days, shorts_share: mm.shorts_share,
        median_long_minutes: mm.median_long_minutes, median_title_len: mm.median_title_len, top_titles: p.videos.slice().sort((x, y) => y.vpd - x.vpd).slice(0, 4).map(v => v.title) };
    } catch (e) { return null; }
  }));
  const out = got.filter(Boolean).slice(0, 4);
  return out;
}

async function gpt(model, sys, user, max = 3500) {
  const r = await fetch('https://api.openai.com/v1/chat/completions', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.OPENAI_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, temperature: 0.5, max_tokens: max, response_format: { type: 'json_object' }, messages: [{ role: 'system', content: sys }, { role: 'user', content: user }] }), signal: AbortSignal.timeout(120000) });
  const d = await r.json().catch(() => ({}));
  try { return JSON.parse(d.choices[0].message.content); } catch (e) { throw bad('The audit couldn’t finish just now. Try again in a minute.', 503); }
}

const SYS = `You are the YouTube strategist inside StudioSound, for independent music artists AND content creators. You audit a channel from real numbers and give plain-language, specific advice: no jargon, no hype, no generic tips. Every point must name the actual video, number or pattern it comes from. Music artists: think official videos, lyric videos, visualizers, Shorts from song hooks, behind-the-scenes, premieres, YouTube Music. Creators: think their niche, series, hooks, retention, Shorts to long-form. Titles: clear, curiosity or payoff up front, under 70 characters, no clickbait that the video doesn't deliver, no ALL CAPS spam, no emojis. Never invent numbers.
Rules for advice:
- Every "why" quotes at least one real number from the data (views, views per day, a percentage, days between uploads, a video title). Every "how" is a concrete action for this week with specifics (how many, how long, which video, which day), never "be more engaging" or "optimize".
- Compare against the channel's own numbers: e.g. Shorts median views vs long-video median views, best posting day vs the rest, the outliers vs the median.
- Keep what already works. If the channel uses a consistent series or brand format in its titles (like "Artist - Song | Series name"), keep that format in rewrites and improve only what's weak. For music, keep artist name and song title in the title.
- Rewrites only for videos that clearly underperform the channel median; the new title must be truthful to the video. Prefer rewriting long videos. Shorts titles can stay casual and short in the channel's own voice; if you rewrite one, keep that voice.
- Similar channels can be smaller or bigger; compare what they do, not who is bigger.
Reply only with JSON.`;

function facts(p, M, kindHint) {
  const vids = p.videos.slice(0, 30).map(v => ({ id: v.id, title: v.title, days_old: Math.round(v.age_days), length: v.short ? 'Short' : Math.round(v.seconds / 60) + 'm', views: v.views, per_day: v.vpd, engagement_pct: v.engagement, tags: v.tags, desc_chars: v.desc_len, desc_start: v.desc_start.slice(0, 110) }));
  return JSON.stringify({ channel: { ...p.channel, thumb: undefined }, kind_hint: kindHint, numbers: M.metrics, scores: M.scores, overall: M.score, videos: vids });
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!ytKey()) return res.status(503).json({ error: 'The Channel Audit isn’t switched on yet.' });
  const b = req.body || {};
  const signedIn = /^Bearer\s+\S+/.test(req.headers.authorization || '');
  let use = null;
  try {
    // ---- who and how much ----
    const ip = String(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || '').split(',')[0].trim();
    const ipHash = crypto.createHash('sha256').update('yt-audit|' + ip + '|' + (process.env.CRON_SECRET || '')).digest('base64url').slice(0, 22);
    if (signedIn) {
      use = await checkAndCount(req, 'yt_audit');
      if (!use.ok) return res.status(use.status || 403).json(use.status === 402 ? { error: 'You’ve used this month’s Channel Audits (' + use.limit + ' on your plan). Upgrade for more.', upgrade: true } : { error: use.error || 'Sign in again.' });
    } else {
      const since = new Date(Date.now() - DAY).toISOString();
      const mine = (await db('yt_audits?kind=eq.quick&ip_hash=eq.' + ipHash + '&created_at=gte.' + since + '&select=id&limit=10')) || [];
      if (mine.length >= QUICK_PER_IP) return res.status(429).json({ error: 'You’ve run 3 free audits today. Make a free account to get the full audit.', signup: true });
      const all = (await db('yt_audits?kind=eq.quick&created_at=gte.' + since + '&select=id&limit=' + QUICK_PER_DAY)) || [];
      if (all.length >= QUICK_PER_DAY) return res.status(429).json({ error: 'The free audit is busy today. Make a free account to run the full audit now.', signup: true });
    }
    const kind = signedIn ? 'full' : 'quick';
    const cid = await resolveChannel(b.channel, { allowSearch: true });

    // ---- a quick audit of this channel from the last day is reused ----
    if (kind === 'quick') {
      const [hit] = (await db('yt_audits?kind=eq.quick&channel_id=eq.' + encodeURIComponent(cid) + '&created_at=gte.' + new Date(Date.now() - CACHE_HOURS * 3600000).toISOString() + '&select=result&order=created_at.desc&limit=1')) || [];
      if (hit && hit.result) { await db('yt_audits', { method: 'POST', body: { channel_id: cid, channel_title: hit.result.channel && hit.result.channel.title, kind, ip_hash: ipHash, result: null } }); return res.json({ audit: hit.result, cached: true }); }
    }

    const p = await pull(cid, 50);
    if (p.videos.length < 3) throw bad('This channel needs at least 3 public videos for an audit.', 422);
    const M = measure(p);
    const musicHint = /official (music )?video|lyric|visuali[sz]er|audio|ft\.|feat\.|prod\.|freestyle|remix|\(official/i.test(p.videos.map(v => v.title).join(' ')) ? 'musician' : 'creator';

    let report;
    if (kind === 'quick') {
      report = await gpt('gpt-4o', SYS, facts(p, M, musicHint) + `

Write a QUICK audit. JSON: {"kind":"musician"|"creator","summary":"2 sentences: what's working and the biggest thing holding the channel back","fixes":[3 items {"title":"short fix","why":"the number or video it comes from","how":"exactly what to do this week","impact":"high"|"medium"}],"rewrites":[2 items, only for videos listed in numbers.weakest {"video_id":"","old_title":"","title":"new title","why":"one line"}]}`, 1200);
      report.fixes = (report.fixes || []).slice(0, 3); report.rewrites = (report.rewrites || []).slice(0, 2);
    } else {
      const sim = await similarChannels(p.channel, p.videos, musicHint);
      report = await gpt('gpt-4o', SYS, facts(p, M, musicHint) + `
SIMILAR CHANNELS (real numbers): ${JSON.stringify(sim)}
${sim.length ? 'Compare only with these channels, by name, using their numbers. Never mention any other channel.' : 'No similar channels could be checked this time: return benchmark.takeaways as an empty list and never mention other channels anywhere.'}
Today (New York): ${new Date().toISOString().slice(0, 10)}.

Write the FULL audit. JSON:
{"kind":"musician"|"creator",
"summary":"3 sentences: what's working, what's holding it back, the one move that matters most",
"fixes":[5 to 7 items ranked by impact {"title":"","why":"the number or video it comes from","how":"exactly what to do","impact":"high"|"medium"|"low"}],
"rewrites":[up to 5 items, only for videos listed in numbers.weakest {"video_id":"","old_title":"","title":"new title","description_opening":"the first 2 lines of a new description (what viewers see before 'more'): a hook, then the main link or call to action","why":""}],
"benchmark":{"takeaways":[3 to 5 lines comparing this channel with the similar channels: upload rhythm, Shorts mix, video length, title patterns; name the channels]},
"topic_gaps":[4 to 6 items {"idea":"","why":"why it fits this channel or what's working for the similar channels"}],
"thumbnails":[3 items {"for":"a video title or a new idea","brief":"what the thumbnail shows: subject, expression, 2-4 words of text at most, colours"}],
"plan":[12 to 16 posts over the next 30 days {"day":1-30,"format":"Short"|"Video"|"Premiere"|"Live"|"Community post","title":"ready-to-use title","idea":"one line on what it is","why":"one line"}]}
Space the plan to fit a realistic rhythm a little faster than the channel's current one; put Shorts on the days between long videos. ${musicHint === 'musician' ? 'Tie posts to their songs: Shorts from hooks, lyric videos, behind the scenes, live performances, premieres.' : ''}`, 4500);
      report.similar = sim;
      report.fixes = (report.fixes || []).slice(0, 7); report.rewrites = (report.rewrites || []).slice(0, 5);
      const start = Date.now() + DAY;
      report.plan = (report.plan || []).filter(x => x && x.day >= 1 && x.day <= 30).slice(0, 18).sort((a, c) => a.day - c.day).map(x => ({ ...x, date: new Date(start + (x.day - 1) * DAY).toISOString().slice(0, 10) }));
    }
    const titles = Object.fromEntries(p.videos.map(v => [v.id, { title: v.title, thumb: v.thumb, views: v.views }]));
    const longIds = new Set(p.videos.filter(v => !v.short).map(v => v.id));
    report.rewrites = (report.rewrites || []).filter(r => r && r.title && titles[r.video_id] && (!longIds.size || longIds.has(r.video_id))).map(r => ({ ...r, old_title: titles[r.video_id].title, thumb: titles[r.video_id].thumb, views: titles[r.video_id].views }));
    const audit = { kind, made: new Date().toISOString(), channel: p.channel, score: M.score, scores: M.scores, numbers: M.metrics,
      top: p.videos.filter(v => v.age_days >= 3).sort((a, c) => c.vpd - a.vpd).slice(0, 5).map(v => ({ id: v.id, title: v.title, views: v.views, thumb: v.thumb, short: v.short })),
      ...(kind === 'full' ? { videos: p.videos.slice(0, 50).map(v => ({ id: v.id, title: v.title, published: v.published.slice(0, 10), views: v.views, per_day: v.vpd, engagement: v.engagement, short: v.short, minutes: round(v.seconds / 60, 1), title_len: v.title_len, desc_len: v.desc_len, tags: v.tags, hashtags: v.hashtags })) } : {}),
      ...report };
    await db('yt_audits', { method: 'POST', body: { channel_id: cid, channel_title: p.channel.title, kind, owner_id: use && use.userId || null, ip_hash: ipHash, result: audit } });
    if (use) { try { await logGeneration(use.userId, 'yt_audit', { channel: cid }, { score: audit.score }); } catch (e) {} }
    return res.json({ audit });
  } catch (e) {
    if (use && use.ok && !use.founder) { try { await refundUse(use.userId, 'yt_audit', use.credit, use.reservationId); } catch (x) {} }
    if (e.public) return res.status(e.status || 400).json({ error: e.message });
    if (e.reason === 'quotaExceeded') return res.status(503).json({ error: 'The audit has hit YouTube’s daily limit. Try again tomorrow.' });
    console.error('yt-audit', e.message);
    return res.status(500).json({ error: 'The audit couldn’t finish. Try again in a minute.' });
  }
}

