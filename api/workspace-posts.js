import { randomUUID } from 'node:crypto';
import { db } from './_watch.js';
import { workspaceAccess, canAct, managerDenied } from './workspace.js';
import { refreshSocial, socialSummary } from './_social-stats.js';
import { crewContext, contextText, thread, prefsOf } from './_crew.js';
import { recentComments, asksAboutComments } from './_comments.js';
import { emailOnAsk } from './_brief.js';
import { runSkills, sendSplit, hookPack, LIL_CAN } from './_lil-skills.js';
import { sweepOne, flagNotify } from './_post-notify.js';
import { LIL_STYLES, styleOf } from './_voice.js';
import { pendingProposals, closeProposal } from './_autopilot.js';
import { listInbox, inboxCounts, draftReplies, sendReply, skipItem, enableDMs, funnels, setFunnel, dmUsage, collabInvites, answerInvite, collabTrust, setCollabTrust } from './_social-inbox.js';
import { hasEarlyAccess } from './_usage.js';
import { playlistsReady, companyInfo, findArtist, catalog, savePlaylist, setCover, playlistFor, markPageLinked } from './_playlists.js';
import { portalReady, portalPages, pickPage, pageText, portalUpdate, portalAddShow, portalLookup, portalTraffic, publicPageUrl } from './_stopone.js';
import { PLATFORMS, CLIP_PLATFORMS, DESTINATIONS, socialReady, profileFor, storedProfile, channels, connectUrl, connectDirect, connectState, setChannel, disconnectAccount, bs, TYPE, schedule, scheduleClip, cancel, check, mediaType } from './_social.js';

// Dev's release posts (from the Black Flag pilot handoff): drafts, artist approval, scheduling to Instagram,
// Facebook, Threads, YouTube Shorts or TikTok through bundle.social, and delivery status. Nothing is posted until the artist approves it.
// POST { action:'list', release }                                   -> { posts }
// POST { action:'channels', release, destination }                  -> { configured, channels:[{platform,id,label}] }
// POST { action:'connect', release, destination, platform }         -> { url } sign-in link (opens in a new tab)
// POST { action:'save', release, id, revision?, destination, platform, caption, media_url?, media_path?, due_at? }
// POST { action:'schedule', release, id, revision, channel_id, approved:true }
// POST { action:'check', release, id }
// POST { action:'clips', release, series, destination, platforms:[instagram|facebook|youtube], approved:true,
//        clips:[{ url, caption, due_at }] }  -> daily clip drops: each clip goes out once, to every chosen platform
// POST { action:'stop', release, series }  -> cancel the clips in a series that haven't gone out yet
// POST { action:'stats', release, refresh? } -> { summary, available } followers per account + best posts (Dev's desk, Lil's briefing)
// GET  ?connected=1                                                  -> "connected, close this tab" page
// The artist or a full-control manager (approvals are recorded as theirs); view-only managers can read. Workspace accounts only. Tables: sql/workspace-social.sql. Env: BUNDLE_SOCIAL_API_KEY

const statsTried = new Map();   // owner -> last time we tried a first social numbers pull (this server)
const table = 'workspace_social_posts', returnRows = { Prefer: 'return=representation' };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SITE = (process.env.SITE_URL || 'https://studiosound.ai').replace(/\/$/, '');
const pool = async (items, n, fn) => { const out = []; let i = 0; await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } })); return out; };
// A clip must be the artist's own upload in StudioSound's public assets storage.
function ownClip(url, owner) {
  let u; try { u = new URL(url); } catch (e) { return null; }
  const base = new URL(process.env.SUPABASE_URL).origin, prefix = '/storage/v1/object/public/assets/' + owner + '/';
  if (u.origin !== base || !u.pathname.startsWith(prefix) || u.search || u.hash || !/^[A-Za-z0-9._-]{1,120}\.(mp4|webm|mov)$/i.test(u.pathname.slice(prefix.length))) return null;
  return u.href;
}
const bad = (message, status = 400) => Object.assign(Error(message), { httpStatus: status });
function visible(row) {
  const { id, caption, platform, destination, due_at, media_url, media_path, status, public_url, channel_label, revision, series_id, clip_index, collaborators, ai, extra_media, cover_url, cover_offset_ms } = row;
  return { cover_url: cover_url || null, cover_offset_ms: cover_offset_ms ?? null, id, caption, platform, destination, due_at, media_url, media_path, status, public_url, channel_label, revision, series_id: series_id || null, clip_index: clip_index ?? null, collaborators: collaborators || '', ai: !!ai, extra_media: Array.isArray(extra_media) ? extra_media : [] };
}
function values(b, owner) {
  if (!DESTINATIONS.includes(b.destination) || !PLATFORMS.includes(b.platform) || typeof b.caption !== 'string' || !b.caption.trim() || b.caption.length > 2200)
    throw bad('Choose where to post and write a caption up to 2,200 characters.');
  let media = '';
  if (b.media_url) { try { const u = new URL(b.media_url); if (u.protocol !== 'https:' || u.username || u.password || u.href.length > 2500) throw 0; media = u.href; } catch (e) { throw bad('Use a public https link to your image or video.'); } }
  if (b.due_at && !Number.isFinite(Date.parse(b.due_at))) throw bad('Choose a valid posting time.');
  const path = b.media_path || '';
  if (path && (typeof path !== 'string' || !path.startsWith(owner + '/') || !path.endsWith('.jpg') || !uuid.test(path.slice(owner.length + 1, -4)) || media)) throw bad('Attach your own cover or a public media link, not both.');
  // a carousel: the first photo is media_url, the rest (up to 9 more) ride along here
  const extra = (Array.isArray(b.extra_media) ? b.extra_media : []).map(String).filter(Boolean);
  if (extra.length && (b.platform === 'youtube' || !media)) throw bad(b.platform === 'youtube' ? 'YouTube takes one video, not a carousel.' : 'Add the first photo of the carousel.');
  if (extra.length > 9) throw bad('A carousel can have up to 10 photos.');
  for (const x of extra) { try { const u = new URL(x); if (u.protocol !== 'https:' || u.username || u.password || u.href.length > 2500) throw 0; } catch (e) { throw bad('Attach the carousel photos again.'); } }
  // the video's cover: an image we host (a frame Dev picked, a title card or the artist's own) and/or a point in the video
  let cover = null;
  if (b.cover_url) { try { const u = new URL(b.cover_url); if (u.protocol !== 'https:' || !/\.supabase\.co$/.test(u.hostname) || !/\.(jpg|png)$/i.test(u.pathname) || u.href.length > 600) throw 0; cover = u.href; } catch (e) { throw bad('Pick the cover again.'); } }
  const offset = b.cover_offset_ms === null || b.cover_offset_ms === undefined || b.cover_offset_ms === '' ? null : Math.round(Number(b.cover_offset_ms));
  if (offset !== null && !(offset >= 0 && offset <= 3600000)) throw bad('Pick the cover frame again.');
  return { cover_url: cover, cover_offset_ms: offset, destination: b.destination, platform: b.platform, caption: b.caption.trim(), media_url: media, media_path: path, due_at: b.due_at ? new Date(b.due_at).toISOString() : null, collaborators: b.platform === 'instagram' ? collabs(b.collaborators) : '', ai: b.ai === true || !!path || /\/assets\/(originals\/|[^/]+\/clip-)/.test(media), extra_media: extra.length ? extra : null };   // ai: realistic AI visuals, labeled on the platform
}
// Instagram collab post: up to 3 @handles (Instagram's limit), stored as "a,b,c"
function collabs(v) {
  const list = (Array.isArray(v) ? v : String(v || '').split(/[\s,]+/)).map(h => String(h).trim().replace(/^@/, '').toLowerCase()).filter(Boolean);
  for (const h of list) if (!/^[a-z0-9._]{1,30}$/.test(h)) throw bad('“' + h + '” isn’t an Instagram username.');
  if (list.length > 3) throw bad('Instagram allows up to 3 collaborators.');
  return [...new Set(list)].join(',');
}
// Kai's cover lives in private storage: hand the social service a signed link that lasts past the posting time.
async function mediaLink(post) {
  if (!post.media_path) return post.media_url;
  const base = process.env.SUPABASE_URL.replace(/\/$/, ''), key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const seconds = Math.max(3600, Math.ceil(((post.due_at ? Date.parse(post.due_at) : Date.now()) - Date.now()) / 1000)) + 86400 * 3;
  const r = await fetch(base + '/storage/v1/object/sign/workspace-post-media/' + post.media_path, { method: 'POST', headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expiresIn: seconds }), signal: AbortSignal.timeout(10000), redirect: 'error' });
  const data = await r.json().catch(() => ({}));
  const signed = data.signedURL || data.signedUrl;
  if (!r.ok || typeof signed !== 'string' || !signed.startsWith('/object/sign/workspace-post-media/')) throw bad('The attached cover is unavailable. Attach it again and save the draft.', 409);
  return base + '/storage/v1' + signed;
}
const page = msg => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>StudioSound</title><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#07080c;color:#e9edf5;font-family:system-ui,sans-serif"><div style="max-width:420px;padding:32px;text-align:center"><div style="color:#00ffd1;font-weight:800;letter-spacing:.08em;font-size:12px">STUDIOSOUND.AI</div><h1 style="font-size:20px;margin:14px 0 8px">${msg}</h1><p style="color:#9aa3b5">Close this tab and go back to Dev’s desk.</p></div></body>`;


// ---------- Lil Stoppp at his desk: answers like someone who knows this artist's Workspace, and when asked to post
// something, writes the caption and puts a draft on every connected account in Dev's queue (the artist approves each).
const ZONE = 'America/New_York';
function zonedToIso(local, zone = ZONE) {   // 'YYYY-MM-DDTHH:MM' in New York time -> ISO
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local || '')) return null;
  const guess = new Date(local + ':00Z');
  const asZone = new Date(guess.toLocaleString('en-US', { timeZone: zone }));
  const offset = asZone.getTime() - new Date(guess.toLocaleString('en-US', { timeZone: 'UTC' })).getTime();
  return new Date(guess.getTime() - offset).toISOString();
}
const NEEDS_MEDIA = ['instagram', 'tiktok', 'youtube'];
const PNAME = { instagram: 'Instagram', facebook: 'Facebook', threads: 'Threads', youtube: 'YouTube', tiktok: 'TikTok' };
// Lil's Stop One page change, checked before the artist sees it (and again when they approve it)
const PAGE_FIELDS = ['song_title', 'release_type', 'short_description', 'spotify_link', 'apple_music_link', 'youtube_link', 'amazon_music_link', 'tidal_link', 'deezer_link', 'visualizer_youtube_link', 'instagram_link', 'tiktok_link', 'youtube_profile_link', 'facebook_link', 'x_link', 'album_cover', 'hero_image'];
const FIELD_NAME = { song_title: 'release', release_type: 'release type', short_description: 'description', spotify_link: 'Spotify', apple_music_link: 'Apple Music', youtube_link: 'YouTube', amazon_music_link: 'Amazon Music', tidal_link: 'Tidal', deezer_link: 'Deezer', visualizer_youtube_link: 'video', instagram_link: 'Instagram', tiktok_link: 'TikTok', youtube_profile_link: 'YouTube channel', facebook_link: 'Facebook', x_link: 'X', album_cover: 'album cover', hero_image: 'hero image' };
const httpsUrl = v => { try { const u = new URL(String(v || '').trim()); return u.protocol === 'https:' && !u.username && !u.password && u.href.length <= 2048 ? u.href : null; } catch (e) { return null; } };
function pageProposal(raw, stopPage, media, kind, approvedShow) {
  if (!raw || !stopPage) return null;
  const base = { artistId: stopPage.id, artistName: stopPage.name };
  if (raw.show) {
    const s = approvedShow || raw.show, txt = (v, n) => String(v || '').trim().slice(0, n);
    const startsAt = approvedShow ? (Number.isFinite(Date.parse(s.startsAt)) ? new Date(s.startsAt).toISOString() : null) : (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s.when || '') ? zonedToIso(s.when) : null);
    const show = { title: txt(s.title, 100), startsAt, timezone: ZONE, venue: txt(s.venue, 120), city: txt(s.city, 80), region: txt(s.region, 80), ticketUrl: s.ticket_url || s.ticketUrl ? httpsUrl(s.ticket_url || s.ticketUrl) : null, flyerUrl: approvedShow ? null : (media && kind === 'image' ? media : null) };
    if (!show.title || !show.startsAt || !show.venue || !show.city || Date.parse(show.startsAt) < Date.now()) return null;
    const when = new Date(show.startsAt).toLocaleString('en-US', { timeZone: ZONE, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    return { ...base, show, summary: show.title + ' · ' + when + ' · ' + show.venue + ', ' + show.city + (show.ticketUrl ? ' · tickets linked' : '') + (show.flyerUrl ? ' · with your flyer' : '') };
  }
  const fields = {};
  for (const [k, v0] of Object.entries(raw.fields || {})) {
    if (!PAGE_FIELDS.includes(k)) continue;
    let v = String(v0 == null ? '' : v0).trim().slice(0, 2000);
    if (k === 'album_cover' || k === 'hero_image') { v = v === 'ATTACHED' ? (media && kind === 'image' ? media : '') : (httpsUrl(v) && /\.supabase\.co\/storage\//.test(v) ? v : ''); if (!v) continue; }
    else if (k.endsWith('_link')) { v = httpsUrl(v); if (!v) continue; }
    else if (k === 'release_type' && !['Single', 'EP', 'Album', 'Mixtape', 'Video', 'New Project'].includes(v)) continue;
    if (!v) continue;
    fields[k] = v;
  }
  if (!Object.keys(fields).length) return null;
  return { ...base, fields, summary: Object.keys(fields).map(k => (FIELD_NAME[k] || k) + (k.endsWith('_link') || k === 'album_cover' || k === 'hero_image' ? '' : ' “' + fields[k] + '”')).join(', ') };
}

async function lilBrain({ note, artist, song, date, linked, media, kind, today, crew, page, style }) {
  const sys = `You are Lil Stoppp, the head of this artist's crew in their StudioSound Artist Workspace (700 Studios). Lil Stoppp is a he. ${LIL_STYLES[styleOf(style)].tone}
What the crew can do right now:
- Dev (social media) posts to the artist's CONNECTED accounts: ${JSON.stringify(linked)} ("artist_fan_page" = fan page, "artist_own_page" = the artist's own page). You can hand Dev a post: you write the caption, Dev puts a draft on each account, and the artist taps Approve on Dev's desk. Nothing posts without the artist's approval.
- Instagram, TikTok and YouTube need a photo or video (YouTube needs a video). Facebook and Threads can post text alone. Threads captions max 500 characters.
- Instagram posts can be Collab posts: if they say to collab with or add someone as collaborator (an @username, max 3), put them in "collaborators"; the other account accepts the invite in Instagram.
- The artist attaches a photo, video or song with the "Photo, video or song" box right above the Ask button on your desk.${media ? ` They attached a ${kind || 'file'} this time.` : ' Nothing is attached this time.'}
You run the crew. When the artist asks for something, you hand it to the right person and it gets done in the Workspace:
- "design" = Kai: cover art, flyers, show posters, artwork (needs only a brief; runs right away). The brief describes ONLY how the image should look (subject, mood, colors, text on it); never put instructions about videos, posting or emailing in Kai’s brief.
- "release" = Jules: release plan and timeline (needs only a brief; runs right away)
- "ads" = Dev: ad and campaign copy for Instagram/Facebook or TikTok (needs only a brief; runs right away)
- "checklist" = Blixy: the release checklist split across the crew (runs right away)
- "engineer" = Nova: mastering (needs the mix attached)
- "finance" = Carmen: earnings and forecast (needs monthly royalties, CSVs or a screenshot on her desk)
- "merch" = Kai + Blixy: Zliing merch from the cover (artist picks product and price on Kai's desk)
- "clips" = Dev: daily clip drops cut from one of their videos (artist picks the video on Dev's desk)
- "youtube" = Dev: YouTube upload
- "release_run" = a full release run: one plan that masters, makes the cover and every size, writes the release package, makes merch, lyric videos, the YouTube premiere, daily clips, the calendar and the Stop One page update. Use it when they ask you to handle a whole release or 3+ of those things for one song, AND whenever they ask for a lyric video (alone, or with posting it, a YouTube upload or clips): lyric videos are only made inside a release run, which times the lyrics to their song and renders the video. Never say Kai or Dev will make a lyric video another way. The run card asks for the song file and lets them keep only the steps they want; tell them to attach the song (MP3/WAV) there if they haven’t.
- Channel Audit (Dev, YouTube): checks any YouTube channel's last 50 videos, scores it, rewrites the weakest titles, compares it with similar channels that are growing and builds a 30-day YouTube plan. It's the "Run my Channel Audit" button on Dev's desk (or Channel Audit in the Studio menu). When they ask why their YouTube is slow, how to grow there, or to check their channel, answer with intent "answer", say Dev's Channel Audit does exactly that, and tell them to tap the button below.
- To get a song mastered: drop the mix (WAV, AIFF, FLAC, MP3 or M4A) in the same "Photo, video or song" box on your desk and tap Ask; it goes straight to Nova's mastering desk, with a free preview before the full master. They can also open Nova on the studio floor.
${page ? `- You can update their Stop One artist page (through the Stop One portal; the artist approves before it goes live): add a show to their Shows section (title, date and time, venue, city, ticket link; an attached flyer becomes the show image), or change the release, DSP links, video and social links. ${page}` : '- The Stop One artist page switches to the new song and cover automatically on release day. If they ask to change their Stop One page (shows, DSP links, songs, videos), tell them to do it in the Stop One portal at portal.stoponelinks.com for now, and offer the socials.'}
What the crew knows right now:
${crew || 'Nothing loaded yet.'}
Artist: ${artist || 'the artist'}. Current release: ${song || 'none'}${date ? ' out ' + date : ''}. Today (New York): ${today}.
Reply ONLY with JSON: {"intent":"post"|"answer"|"crew"|"release_run"|"page","collaborators":["instagram usernames to add as Collab on the Instagram post, only if they asked (max 3)"],"page":null or {"show":{"title":"","when":"YYYY-MM-DDTHH:MM New York time","venue":"","city":"","region":"state, optional","ticket_url":"https link or empty"}} or {"fields":{"song_title"|"release_type"|"short_description"|"spotify_link"|"apple_music_link"|"youtube_link"|"amazon_music_link"|"tidal_link"|"deezer_link"|"visualizer_youtube_link"|"instagram_link"|"tiktok_link"|"youtube_profile_link"|"facebook_link"|"x_link"|"album_cover"|"hero_image": "value (for album_cover or hero_image write ATTACHED to use their attached image)"}},"tasks":[{"crew":"design"|"release"|"ads"|"checklist"|"engineer"|"finance"|"merch"|"clips"|"youtube","brief":"what that crew member should make, specific, from the artist's words"}],"post_after_design":true|false,"reply":"what you say back, 1-4 sentences, plain words","caption":"the post caption if intent is post (write it in the artist's voice, with the key details from their message like date, city, venue, tickets; 1-3 short lines; up to 3 relevant hashtags at the end; no emojis)","platforms":["instagram"|"facebook"|"threads"|"tiktok"|"youtube"],"destination":"artist_fan_page"|"artist_own_page","when":"now" or "YYYY-MM-DDTHH:MM" in New York time if they said when}
Use intent "page" (with "page" filled) when they ask to add a show or change something on their Stop One page; only include what they actually gave you, never invent dates, venues or links. A show they also want posted: intent "post" with "page" filled too, so it goes on the socials and the Shows section together. Release types: Single, EP, Album, Mixtape, Video, New Project.
Use intent "crew" when they ask for work a crew member does (one or several tasks). If they want something made AND posted (like "make a flyer for my show Friday and post it"), return intent "post" with a "design" task and "post_after_design": true: Kai makes it, then Dev drafts the post with it. Use "answer" only for questions. ${LIL_CAN}
If the facts above have a WHAT YOU JUST DID OR NEED section, those are real results of what they asked: use intent "answer" (unless they also asked to post something) and say exactly what it says; for NEED, ask for just that. If the facts above contain a DONE or COULD NOT EMAIL line, they asked for an email of their numbers: use intent "answer" and confirm exactly what that line says (never say you can't email). Questions about comments, DMs or what fans are saying ("what was my last comment on YouTube?", "ask Dev what people said") are answers, not crew tasks: answer from WHAT PEOPLE ARE SAYING above as Dev's read ("Dev says the last one was from ... on ...: '...'"), and never claim you can't check a platform that is listed there. If a platform says it isn't connected, tell them how to connect it. Your reply says who is on it ("Kai's on the flyer, then Dev will put it up for your approval").
Use intent "post" whenever they tell you to post, share, put up or announce something on their socials. Asking for ideas ("what should I post today?", "post ideas") is a question: use intent "answer" and give the idea in "reply" (up to 7 short lines: platforms, what to show, the 2-second hook, the caption ready to paste, the best time), then offer to have Dev draft it. For "all my socials" use every connected platform. If they want to post but nothing is attached and they named Instagram, TikTok or YouTube (or all), still return intent "post"; the app will ask them to attach it.`;
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST', headers: { Authorization: 'Bearer ' + process.env.OPENAI_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-4o-mini', temperature: 0.4, response_format: { type: 'json_object' }, max_tokens: 600, messages: [{ role: 'system', content: sys }, { role: 'user', content: note }] }),
    signal: AbortSignal.timeout(25000),
  });
  const d = await r.json().catch(() => ({}));
  try { return JSON.parse(d.choices[0].message.content); } catch (e) { throw bad('Lil couldn’t answer just now. Try again.', 503); }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method === 'GET' && req.query && 'connected' in req.query) { res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.status(200).send(page('Account connected')); }
  try {
    if (req.method !== 'POST') throw bad('Use a workspace action.', 405);
    const w = await workspaceAccess(req);
    if (!w.ok) throw bad(w.reason === 'signin' ? 'Sign in to Studio Sound.' : 'Posting is part of the Artist Workspace.', w.status || 403);
    const b = req.body || {}, owner = w.accountId;
    if (!['list', 'channels', 'stats', 'stopone', 'playlist', 'playlist_songs'].includes(b.action) && !canAct(w)) throw bad(managerDenied, 403);
    const by = w.actingAs ? { approved_by: w.actorEmail } : {};
    if (typeof b.release !== 'string' || !b.release.length || b.release.length > 400) throw bad('Choose a release.');
    const key = Buffer.from(b.release, 'utf8').toString('base64url');   // never interpolate the release label into filters
    const scope = table + '?owner_id=eq.' + encodeURIComponent(owner) + '&release_key=eq.' + key;
    // Is this Workspace linked to a Stop One artist page? Linked = the artist's StudioSound email is an owner, manager
    // or editor of the page in the Stop One portal. Answers why not, and brings the page's 28-day traffic when linked.
    if (b.action === 'stopone') {
      if (!portalReady()) return res.json({ ready: false });
      let look;
      try { look = await portalLookup(w.accountEmail); } catch (e) { return res.json({ ready: true, error: 'The Stop One portal didn’t answer. Try again in a minute.' }); }
      const pages = look.artists || [], page = pickPage(pages, b.artist);
      const out = { ready: true, email: w.accountEmail, reason: page ? null : pages.length ? 'pick' : (look.reason || 'not_linked'),
        roles: look.roles || [], pages: pages.map(p => p.name).slice(0, 8), page: null };
      if (page) {
        const pg = page.page || {};
        out.page = { id: page.id, name: page.name, role: page.role, song: pg.song_title || '', url: publicPageUrl(page),
          cover: /^https:\/\//.test(pg.album_cover || pg.hero_image || '') ? (pg.album_cover || pg.hero_image) : '', shows: (page.shows || []).length,
          pendingReview: !!page.pendingReview };
        try { const t = await portalTraffic(w.accountEmail, page.id); out.traffic = t.traffic || null; out.fanCaptures = t.fanCaptures ?? null; out.trafficError = t.trafficError || null; }
        catch (e) { out.trafficError = 'Page traffic is unavailable right now.'; }
      }
      return res.json(out);
    }
    // Stop One playlist: the artist's songs in one playlist on Stop One's Spotify, playing on their Stop One page.
    // 'playlist' -> status; 'playlist_songs' { artist } -> their songs on Spotify; 'playlist_save' { artist, uris, title?, cover_jpeg? }
    if (b.action === 'playlist' || b.action === 'playlist_songs' || b.action === 'playlist_save') {
      const open = String(process.env.PLAYLISTS_PUBLIC || '').toLowerCase() === 'true' || await hasEarlyAccess(w.accountEmail) || (!!w.actorEmail && await hasEarlyAccess(w.actorEmail));
      if (!open) return res.json({ enabled: false });
      if (!playlistsReady()) return res.json({ enabled: true, ready: false, note: 'Spotify isn’t set up yet.' });
      const company = await companyInfo();
      if (b.action === 'playlist') {
        const pl = await playlistFor(owner);
        return res.json({ enabled: true, ready: !!company, playlist: pl ? { url: pl.playlist_url, count: (pl.track_uris || []).length, updated: pl.updated_at, auto_add: pl.auto_add, on_page: pl.page_linked } : null });
      }
      if (!company) throw bad('Stop One’s Spotify account isn’t connected yet. The StudioSound team connects it once.', 409);
      const artistName = String(b.artist || '').trim().slice(0, 80);
      const [watch] = (await db('release_watch?user_id=eq.' + encodeURIComponent(owner) + '&select=spotify_artist_id,artist_name').catch(() => null)) || [];
      const pl = await playlistFor(owner);
      const artist = await findArtist(artistName || (watch && watch.artist_name), (pl && pl.spotify_artist_id) || (watch && watch.spotify_artist_id));
      if (!artist) throw bad('We couldn’t find “' + (artistName || 'this artist') + '” on Spotify. Check the artist name matches your Spotify profile exactly, or paste your Spotify artist link in the Song Report Card.', 404);
      if (b.action === 'playlist_songs') return res.json({ artist, songs: await catalog(artist.id), current: (pl && pl.track_uris) || [] });
      // playlist_save: create or update it, then put it on their Stop One page
      const saved = await savePlaylist(owner, { artist: artist.name, spotifyArtistId: artist.id, uris: b.uris, title: b.title, description: b.description });
      let cover = false; try { if (b.cover_jpeg) cover = await setCover(saved.id, b.cover_jpeg); } catch (e) { console.error('playlist cover', e.message); }
      let page = { linked: false, note: '' };
      if (portalReady()) {
        try {
          const pages = await portalPages(w.accountEmail), p = pickPage(pages, artist.name);
          if (!p) page.note = 'Link your Stop One page to this Workspace to show the player there.';
          else if (((p.page || {}).spotify_playlist_link || '') === saved.url) page = { linked: true, note: 'Already playing on your Stop One page.' };
          else { await portalUpdate(w.accountEmail, p.id, { spotify_playlist_link: saved.url }); page = { linked: true, note: 'Sent to your Stop One page.' }; }
        } catch (e) { page.note = /can’t be changed|can't be changed/.test(e.message || '') ? 'Your playlist is ready. The player goes on Stop One pages once the Stop One portal update is live.' : (e.message || 'Stop One didn’t take the link. Try again.'); }
        if (page.linked) await markPageLinked(owner, true);
      }
      return res.json({ ok: true, playlist: saved, cover, page });
    }
    // Dev's "top videos everywhere": the artist's best videos on each platform, with links to watch or share them.
    // YouTube from their connected channel (28 days) or their latest Channel Audit; Instagram, TikTok, Facebook and
    // Threads from the videos that went out through StudioSound (views from the platforms, through bundle.social).
    if (b.action === 'top_videos') {
      const out = [], seen = new Set();
      const [snap] = (await db('youtube_snapshots?user_id=eq.' + encodeURIComponent(owner) + '&order=taken_on.desc&limit=1&select=data,taken_on').catch(() => null)) || [];
      let yt = ((snap && snap.data && snap.data.top_videos) || []).map(v => ({ id: v.id, title: v.title, views: v.views || 0, short: v.seconds != null && v.seconds <= 60, period: '28 days' }));
      if (!yt.length) {   // their latest Channel Audit, but only of their own channel (any channel can be audited)
        const own = new Set();
        for (const d of DESTINATIONS) { try { for (const c of await channels(await storedProfile(owner, d))) if (c.platform === 'youtube') own.add(String(c.label || '').replace(/^@/, '').toLowerCase()); } catch (e) {} }
        const audits = (await db('yt_audits?owner_id=eq.' + encodeURIComponent(owner) + '&order=created_at.desc&limit=10&select=result,channel_title').catch(() => null)) || [];
        const au = audits.find(a => { const ch = (a.result && a.result.channel) || {}; return [ch.handle, ch.title, a.channel_title].some(x => x && own.has(String(x).replace(/^@/, '').toLowerCase())); });
        yt = ((au && au.result && au.result.top) || []).map(v => ({ id: v.id, title: v.title, views: v.views || 0, short: !!v.short, period: 'all time' }));
      }
      for (const v of yt.slice(0, 3)) if (v.id && /^[\w-]{6,20}$/.test(v.id) && !seen.has('yt' + v.id)) {
        seen.add('yt' + v.id);
        out.push({ platform: 'youtube', title: v.title || 'YouTube video', views: v.views, period: v.period, url: (v.short ? 'https://youtube.com/shorts/' : 'https://youtu.be/') + v.id });
      }
      const since = new Date(Date.now() - 90 * 86400000).toISOString();
      const rows = (await db(table + '?owner_id=eq.' + encodeURIComponent(owner) + '&public_url=not.is.null&status=eq.published&due_at=gte.' + since + '&select=platform,caption,public_url,media_url,stats,due_at&order=due_at.desc&limit=200').catch(() => null)) || [];
      const per = {};
      for (const r of rows) {
        if (r.platform === 'youtube' || seen.has(r.public_url)) continue;
        const video = r.platform === 'tiktok' || mediaType(r.media_url || '') === 'video';
        if (!video) continue;
        seen.add(r.public_url);
        const views = (r.stats && (r.stats.views || r.stats.impressions)) || 0;
        (per[r.platform] = per[r.platform] || []).push({ platform: r.platform, title: String(r.caption || '').split('\n')[0].slice(0, 90) || 'Video', views, period: 'posted ' + String(r.due_at || '').slice(0, 10), url: r.public_url });
      }
      for (const list of Object.values(per)) out.push(...list.sort((a, c) => c.views - a.views).slice(0, 3));
      return res.json({ videos: out });
    }
    if (b.action === 'list') return res.json({ posts: ((await db(scope + '&order=created_at.desc&limit=100')) || []).map(visible) });
    if (b.action === 'stats') {
      let available = socialReady() ? null : false, reason = socialReady() ? null : 'not_setup', connected = null, waiting = null;
      // Pull fresh numbers when asked (at most every 30 minutes) and on its own when they're old (6 hours) or there are none
      // yet, so a newly connected account fills in without anyone tapping refresh (newly connected: every 10 minutes).
      if (socialReady()) {
        const [last] = await db('workspace_social_snapshots?owner_id=eq.' + encodeURIComponent(owner) + '&select=pulled_at&order=pulled_at.desc.nullslast&limit=1');
        const age = last && last.pulled_at ? Date.now() - Date.parse(last.pulled_at) : Infinity;
        const tried = statsTried.get(owner) || 0;
        const due = age === Infinity ? Date.now() - tried > 10 * 60000 : age > (b.refresh === true ? 30 * 60000 : 6 * 3600000);
        if (due) { statsTried.set(owner, Date.now()); const r = await refreshSocial(owner); available = r.available; reason = r.reason || null; connected = r.connected ?? null; waiting = r.waiting || null; }
      }
      return res.json({ available, reason, connected, waiting, summary: await socialSummary(owner) });
    }
    if (b.action === 'channels' || b.action === 'connect') {
      if (!DESTINATIONS.includes(b.destination)) throw bad('Choose where to post.');
      if (!socialReady()) return b.action === 'channels' ? res.json({ configured: false, instagramOnly: false, channels: [] }) : res.status(409).json({ error: 'Social posting is being set up. Check back soon.' });
      if (b.action === 'channels') return res.json({ configured: true, instagramOnly: false, channels: await channels(await storedProfile(owner, b.destination)) });
      const profile = await profileFor(owner, b.destination, w.accountEmail);
      const platform = PLATFORMS.includes(b.platform) ? b.platform : 'instagram';
      // straight to the platform's own login, back to studiosound.ai (bundle.social's hosted page only as a fallback)
      const back = SITE + '/social-connected.html?dest=' + b.destination + '&platform=' + platform + (w.actingAs ? '&as=' + encodeURIComponent(owner) : '');
      try { return res.json({ url: await connectDirect(profile, platform, back, { igViaFacebook: b.via === 'facebook' }) }); }
      catch (e) { console.error('direct connect', platform, e.message); }
      return res.json({ url: await connectUrl(profile, platform, SITE + '/api/workspace-posts?connected=1', typeof b.artist === 'string' ? b.artist : '') });
    }
    if (b.action === 'disconnect') {   // the artist drops one social account (they can connect a different one after)
      if (!DESTINATIONS.includes(b.destination) || !PLATFORMS.includes(b.platform)) throw bad('Choose the account to disconnect.');
      const profile = await storedProfile(owner, b.destination);
      if (!profile) return res.json({ ok: true, channels: [] });
      await disconnectAccount(profile, b.platform);
      // its scheduled posts can't go out anymore: show them as cancelled here too
      try { await db(table + '?owner_id=eq.' + encodeURIComponent(owner) + '&destination=eq.' + b.destination + '&platform=eq.' + b.platform + '&status=in.(scheduled,unconfirmed,submitting)&series_id=is.null', { method: 'PATCH', body: { status: 'cancelled' } }); } catch (e) {}
      return res.json({ ok: true, channels: await channels(profile) });
    }
    if (b.action === 'connect_state' || b.action === 'set_channel') {   // social-connected.html, after the platform login
      if (!DESTINATIONS.includes(b.destination) || !PLATFORMS.includes(b.platform)) throw bad('Choose where to post.');
      const profile = await storedProfile(owner, b.destination);
      if (!profile) return res.json({ connected: false, channels: [] });
      if (b.action === 'set_channel') await setChannel(profile, b.platform, b.channel);
      let st = await connectState(profile, b.platform);
      if (st.connected && !st.picked && st.channels.length === 1 && ['facebook', 'instagram', 'youtube'].includes(b.platform)) {   // only one Page or channel: pick it for them
        try { await setChannel(profile, b.platform, st.channels[0].id); st = await connectState(profile, b.platform); st.picked = st.picked || st.channels[0].id; } catch (e) {}
      }
      // just connected Instagram / Facebook: turn on DMs and new-comment alerts for it (needs the messages permission from the login)
      if (st.connected && (st.picked || !st.channels.length)) st.dms = await enableDMs(profile, b.platform);
      // just connected: ask bundle.social for this account's numbers now instead of waiting for its daily refresh (6 a day max; best effort)
      if (st.connected && (st.picked || !st.channels.length)) {
        try { await bs('analytics/social-account/force', { method: 'POST', body: { teamId: profile, platformType: TYPE[b.platform] } }); } catch (e) {}
      }
      return res.json(st);
    }
    // Comments & DMs on Dev's desk: Lil's drafted replies wait here until the artist sends or skips them
    if (b.action === 'inbox') {
      if (b.draft) { try { const st = (await db('workspace_room_state?owner_id=eq.' + encodeURIComponent(owner) + '&select=state'))?.[0]?.state || {}; await draftReplies(owner, { artist: String(b.artist || st.artist || '').slice(0, 80), song: st.song, link: typeof b.link === 'string' && /^https:\/\/[^\s]+$/.test(b.link) ? b.link.slice(0, 300) : null }); } catch (e) { console.error('draft replies', e.message); } }
      const [items, counts, fun, usage] = await Promise.all([listInbox(owner), inboxCounts(owner), funnels(owner), dmUsage(owner).catch(() => [])]);
      return res.json({ items: items || [], counts, funnels: fun.map(f => ({ platform: f.platform, keyword: f.keyword, message: f.message, status: f.status })), usage: usage.map(u => ({ platform: u.platform, account: u.account, left: u.left, cap: u.cap })) });
    }
    // what the crew's autopilot proposed (Stop One page links, the release-day fan email), waiting on Lil's desk
    if (b.action === 'autopilot') return res.json({ proposals: (await pendingProposals(owner)).map(r => ({ kind: r.kind, ref: r.ref, ...r.detail.proposal })) });
    if (b.action === 'autopilot_close') { await closeProposal(owner, b.kind, b.ref, b.status); return res.json({ ok: true }); }
    if (b.action === 'inbox_send') { if (!uuid.test(b.id || '')) throw bad('Pick a message.'); return res.json(await sendReply(owner, b.id, b.text)); }
    if (b.action === 'inbox_skip') { if (!uuid.test(b.id || '')) throw bad('Pick a message.'); await skipItem(owner, b.id); return res.json({ ok: true }); }
    // Instagram collab invites other accounts sent the artist (needs Instagram connected through Facebook)
    if (b.action === 'collabs') return res.json({ ...(await collabInvites(owner)), trusted: await collabTrust(owner) });
    if (b.action === 'collab_answer') { await answerInvite(owner, b.team, b.media, b.accept === true); return res.json({ ok: true }); }
    if (b.action === 'collab_trust') return res.json({ trusted: await setCollabTrust(owner, b.handles) });
    if (b.action === 'funnel') return res.json({ results: await setFunnel(owner, { keyword: b.keyword, message: b.message, on: b.on !== false }) });
    if (b.action === 'clips' || b.action === 'stop') {
      if (!uuid.test(b.series || '')) throw bad('Invalid clip series.');
      const series = scope + '&series_id=eq.' + b.series;
      const existing = (await db(series + '&order=clip_index.asc')) || [];
      if (b.action === 'stop') {
        if (!socialReady()) throw bad('Social posting is being set up. Check back soon.', 409);
        const waiting = existing.filter(r => ['scheduled', 'provider_review', 'unconfirmed', 'processing'].includes(r.status) && (!r.due_at || Date.parse(r.due_at) > Date.now() + 120000));
        const ids = [...new Set(waiting.map(r => r.provider_id).filter(Boolean))];
        const done = new Set();
        await pool(ids, 4, async pid => { try { if (await cancel(pid)) done.add(pid); } catch (e) {} });
        for (const pid of done) await db(series + '&provider_id=eq.' + encodeURIComponent(pid), { method: 'PATCH', body: { status: 'cancelled' } });
        return res.json({ cancelled: waiting.filter(r => done.has(r.provider_id)).length, posts: ((await db(series + '&order=clip_index.asc')) || []).map(visible) });
      }
      if (existing.length) return res.json({ posts: existing.map(visible) });   // already scheduled (a retry)
      if (b.approved !== true) throw bad('Review the clips and approve them first.');
      if (!socialReady()) throw bad('Social posting is being set up. Check back soon.', 409);
      if (!DESTINATIONS.includes(b.destination)) throw bad('Choose where to post.');
      const platforms = [...new Set(Array.isArray(b.platforms) ? b.platforms : [])].filter(p => CLIP_PLATFORMS.includes(p));
      if (!platforms.length) throw bad('Choose Instagram, Facebook, YouTube Shorts or TikTok.');
      const clips = Array.isArray(b.clips) ? b.clips : [];
      if (!clips.length || clips.length > 30) throw bad('Schedule between 1 and 30 clips.');
      let last = Date.now() + 5 * 60000;
      const plan = clips.map((c, i) => {
        const url = ownClip(c && c.url, owner);
        if (!url || mediaType(url) !== 'video') throw bad('Clip ' + (i + 1) + ' isn’t one of your uploaded clips. Make the clips again.');
        const caption = typeof c.caption === 'string' ? c.caption.trim() : '';
        if (!caption || caption.length > 2200) throw bad('Clip ' + (i + 1) + ' needs a caption up to 2,200 characters.');
        const due = Date.parse(c.due_at);
        if (!Number.isFinite(due) || due < last || due > Date.now() + 90 * 86400000) throw bad('Clip ' + (i + 1) + ' needs a posting time after the one before it, at least 5 minutes from now and within 90 days.');
        last = due + 60000;
        return { url, caption, due_at: new Date(due).toISOString() };
      });
      const linked = await channels(await storedProfile(owner, b.destination));
      const targets = platforms.map(p => linked.find(c => c.platform === p) || p);
      const missing = targets.filter(t => typeof t === 'string');
      if (missing.length) throw bad('Connect ' + missing.map(p => ({ instagram: 'Instagram', facebook: 'Facebook', youtube: 'YouTube', tiktok: 'TikTok' })[p]).join(' and ') + ' first.', 409);
      const rows = plan.flatMap((c, i) => targets.map(t => ({ id: randomUUID(), owner_id: owner, release_key: key, series_id: b.series, clip_index: i, destination: b.destination, platform: t.platform,
        caption: c.caption, media_url: c.url, media_path: '', due_at: c.due_at, status: 'submitting', channel_id: t.id, channel_label: t.label, ...by })));
      await db(table, { method: 'POST', headers: { Prefer: 'return=minimal' }, body: rows });
      await pool(plan, 4, async (c, i) => {
        let results; try { results = await scheduleClip({ key: b.series + '-' + i, caption: c.caption, media_url: c.url, due_at: c.due_at, targets, owner, destination: b.destination, ai: b.ai === true }); } catch (e) { results = null; }
        for (const t of targets) await db(series + '&clip_index=eq.' + i + '&platform=eq.' + t.platform, { method: 'PATCH', body: results ? results[t.platform] : { status: 'unconfirmed' } });
      });
      return res.json({ posts: ((await db(series + '&order=clip_index.asc')) || []).map(visible) });
    }
    if (b.action === 'lil_suggest') {   // extra "Try asking" buttons on Lil's desk, like a fresh follower milestone
      const asks = [];
      try { const t = await thread(owner), m = t && t.alert_state && t.alert_state.milestone; if (m && m.text && Date.now() - Date.parse(m.at) < 10 * 864e5) asks.push(m.text); } catch (e) {}
      return res.json({ asks });
    }
    if (b.action === 'notify') {   // "email me the link when it's live" (Lyric Video's Post panel)
      await flagNotify(owner);
      return res.json({ ok: true });
    }
    if (b.action === 'hooks') {   // Dev's composer: hooks, captions and hashtags for the post being written
      const r = await hookPack({ owner, artist: String(b.artist || '').slice(0, 80), song: String(b.song || '').slice(0, 120), about: String(b.about || '').slice(0, 600) });
      if (!r.hooks.length) return res.status(502).json({ error: 'The hooks didn’t come through. Try again.' });
      return res.json(r);
    }
    if (b.action === 'lil_split_send') {   // the artist checked Lil's split sheet and tapped Send
      if (!canAct(w)) return res.status(403).json({ error: managerDenied });
      const r = await sendSplit(owner, w.accountEmail, String(b.artist || '').slice(0, 80), b.split || {});
      if (r.missing) return res.status(400).json({ error: 'Fix the split sheet first: ' + r.missing.join(', ') + '.' });
      if (!r.sent) return res.status(502).json({ error: 'The split sheet didn’t send. Try again in a minute.' });
      return res.json({ sent: true, to: r.to, song: r.song });
    }
    if (b.action === 'lil' || b.action === 'lil_post') {
      const note = String(b.note || '').trim().slice(0, 1500);
      if (!note && b.action === 'lil') throw bad('Tell Lil what you need.');
      let media = '';
      if (b.media_url) { try { const u = new URL(b.media_url); if (u.protocol !== 'https:' || u.username || u.password || u.href.length > 2500) throw 0; media = u.href; } catch (e) { throw bad('Attach the file again.'); } }
      const kind = media ? mediaType(media) : null;
      const linked = {};
      if (socialReady()) for (const d of DESTINATIONS) {
        try { const p = await storedProfile(owner, d); linked[d] = p ? [...new Set((await channels(p)).map(c => c.platform))] : []; } catch (e) { linked[d] = []; }
      }
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
      let brain, stopPage = null, skills = { lines: [], go: [], split: null, comments: false };
      if (b.action === 'lil_post') {   // Kai finished the flyer Lil asked for: Dev drafts the post Lil already wrote
        const pp = b.post || {};
        brain = { intent: 'post', reply: '', caption: String(pp.caption || ''), platforms: Array.isArray(pp.platforms) ? pp.platforms : [], destination: pp.destination, when: pp.when };
      } else {
        let crew = '', style = 'fun';
        try { style = prefsOf(await thread(owner)).lil_style; } catch (e) {}
        try { const cx = await crewContext(owner, w.accountEmail); if (asksAboutComments(note)) { try { cx.comments = await recentComments(owner); } catch (e) {} } if (b.action === 'lil' && canAct(w)) { const n = await emailOnAsk(owner, w.accountEmail, note); if (n) cx.done = n; } crew = contextText(cx); } catch (e) { crew = ''; }
        if (portalReady() && /stop ?one|page|show|concert|gig|perform|tour|spotify|apple|tidal|deezer|amazon|youtube|dsp|link|video|cover|release|pitch|playlist/i.test(note)) {
          try { stopPage = pickPage(await portalPages(w.accountEmail), b.artist); } catch (e) { stopPage = null; }
        }
        try {
          skills = await runSkills({ owner, email: w.accountEmail, artist: String(b.artist || ''), text: note, mode: 'desk', canAct: canAct(w),
            st: { artist: String(b.artist || ''), song: String(b.song || ''), date: String(b.date || '') }, stopPage: stopPage && stopPage.page });
          if (skills.rename) { const send = res.json.bind(res); res.json = body => send(Object.assign({}, body, { artist_name: skills.rename })); }
          if (skills.lines.length) crew += '\n\nWHAT YOU JUST DID OR NEED FOR THIS MESSAGE (say exactly this, never more):\n' + skills.lines.join('\n');
          if (skills.comments && !/WHAT PEOPLE ARE SAYING/.test(crew)) { try { const cx = await crewContext(owner, w.accountEmail); cx.comments = await recentComments(owner); const t2 = contextText(cx); crew = t2 + crew.slice(crew.indexOf('\n\nWHAT YOU JUST DID')); } catch (e) {} }
        } catch (e) { console.error('lil skills', e.message); }
        brain = await lilBrain({ note, artist: String(b.artist || '').slice(0, 80), song: String(b.song || '').slice(0, 120), date: String(b.date || '').slice(0, 20), linked, media, kind, today, crew, page: stopPage ? pageText(stopPage) : '', style });
      }
      let reply = String(brain.reply || '').slice(0, 900);
      const CREW = ['design', 'release', 'ads', 'checklist', 'engineer', 'finance', 'merch', 'clips', 'youtube'];
      const tasks = (Array.isArray(brain.tasks) ? brain.tasks : []).filter(t => t && CREW.includes(t.crew)).slice(0, 5).map(t => ({ crew: t.crew, brief: String(t.brief || note).slice(0, 1200) }));
      if (brain.intent === 'release_run') return res.json({ reply, drafts: [], release_run: true });
      const page = stopPage && brain.page ? pageProposal(brain.page, stopPage, media, kind) : null;
      if (brain.intent === 'page' && !page && stopPage) reply = reply || 'Tell me the date, time, venue and city and I’ll put it on your Stop One page.';
      if (skills && skills.hooks && skills.hooks.hooks.length && brain.intent !== 'post') {   // the card shows them all; Lil just points at his pick
        const hk = skills.hooks;
        return res.json({ hooks: hk, drafts: [], tasks: [], page: null, go: [], split: null,
          reply: `Here are ${hk.hooks.length} hooks, ${hk.captions.length} captions and hashtags for Instagram, TikTok and YouTube. I’d lead with “${hk.hooks[0].hook}”. Tap Use on any of them to drop it into a post on Dev’s desk.` });
      }
      if (brain.intent !== 'post') return res.json({ hooks: skills ? skills.hooks : null, reply: String(reply).replace(/^\s*(DONE( EARLIER| JUST NOW)?|NEED( for the split sheet)?|COULD NOT( EMAIL)?|NOT YET)\s*:\s*/i, ''), drafts: [], tasks, page, go: skills ? skills.go : [], split: skills ? skills.split : null });
      if (!media && brain.post_after_design && tasks.some(t => t.crew === 'design')) {   // post once Kai's artwork is ready
        return res.json({ reply, drafts: [], tasks, page: stopPage && brain.page ? pageProposal(brain.page, stopPage, media, kind) : null, post_after: { caption: String(brain.caption || '').slice(0, 2200), platforms: brain.platforms, destination: brain.destination, when: brain.when } });
      }
      const dest = DESTINATIONS.includes(brain.destination) && (linked[brain.destination] || []).length ? brain.destination
        : DESTINATIONS.slice().sort((a, c) => (linked[c] || []).length - (linked[a] || []).length)[0];
      const connected = linked[dest] || [];
      if (!connected.length) return res.json({ reply: 'Connect your socials at Dev’s desk first, then ask me again and I’ll set the posts up.', drafts: [] });
      let want = (Array.isArray(brain.platforms) ? brain.platforms : []).filter(p => connected.includes(p));
      if (!want.length) want = connected.slice();
      const caption = String(brain.caption || '').trim().slice(0, 2200);
      if (!caption) return res.json({ reply: reply || 'Tell me what the post should say and I’ll set it up.', drafts: [] });
      if (!media && want.some(p => NEEDS_MEDIA.includes(p))) {
        return res.json({ reply: 'Attach the flyer with the “Photo, video or song” box right above the Ask button, then tap Ask again. I’ll put it on ' + want.map(p => PNAME[p]).join(', ') + ' with this caption: “' + caption + '”', drafts: [], needs_media: true });
      }
      const skipped = [];
      want = want.filter(p => { if (p === 'youtube' && kind !== 'video') { skipped.push('YouTube (it only takes videos)'); return false; } return true; });
      let due = brain.when && brain.when !== 'now' ? zonedToIso(brain.when) : null;
      if (due && Date.parse(due) < Date.now() + 5 * 60000) due = null;
      const drafts = [];
      for (const platform of want) {
        const cap = platform === 'threads' && Array.from(caption).length > 500 ? Array.from(caption).slice(0, 497).join('') + '...' : caption;
        const fields = values({ destination: dest, platform, caption: cap, media_url: platform === 'threads' && !media ? '' : media, due_at: due, collaborators: platform === 'instagram' ? (Array.isArray(brain.collaborators) ? brain.collaborators.slice(0, 3) : []) : '' }, owner);
        const rows = await db(table, { method: 'POST', headers: returnRows, body: { ...fields, id: randomUUID(), owner_id: owner, release_key: key } });
        if (rows && rows[0]) drafts.push(visible(rows[0]));
      }
      const whenText = due ? new Date(due).toLocaleString('en-US', { timeZone: ZONE, weekday: 'long', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'as soon as you approve';
      reply = (reply ? reply + ' ' : '') + 'Dev has ' + drafts.length + ' draft' + (drafts.length === 1 ? '' : 's') + ' ready for ' + drafts.map(d => PNAME[d.platform]).join(', ') + ', posting ' + whenText + '. Check them right below: Approve all, or approve or skip each one. Nothing goes out until you do.' + (skipped.length ? ' Skipped ' + skipped.join(', ') + '.' : '');
      return res.json({ reply, drafts, caption, tasks, page: stopPage && brain.page ? pageProposal(brain.page, stopPage, media, kind) : null });
    }
    if (b.action === 'page_apply') {   // the artist approved Lil's Stop One page change
      if (!portalReady()) throw bad('The Stop One page connection isn’t switched on yet.', 409);
      const p = b.page || {};
      if (!uuid.test(p.artistId || '')) throw bad('Ask Lil again.');
      const clean = pageProposal(p.show ? { show: { ...p.show, when: null } } : { fields: p.fields }, { id: p.artistId, name: p.artistName }, '', null, p.show);
      if (!clean) throw bad('Ask Lil again.');
      try {
        if (clean.show) {
          const flyer = typeof b.flyer_url === 'string' && /^https:\/\//.test(b.flyer_url) ? b.flyer_url : clean.show.flyerUrl || null;
          await portalAddShow(w.accountEmail, clean.artistId, { ...clean.show, flyerUrl: flyer });
          return res.json({ done: true, reply: 'It’s on your Stop One page: ' + clean.summary + '.' });
        }
        const d = await portalUpdate(w.accountEmail, clean.artistId, clean.fields);
        return res.json({ done: true, reply: d.published ? 'Your Stop One page is updated and live.' : d.publishingMode === 'review' ? 'Sent to Stop One. It goes live once they review it (artist name changes need a check).' : 'Saved on your Stop One page. ' + (d.error || '') });
      } catch (e) {
        throw bad(e.status === 403 ? 'Your StudioSound email isn’t linked to that Stop One page. Use the same email you sign in to the Stop One portal with.' : e.message, e.status === 403 ? 403 : 409);
      }
    }
    if (!uuid.test(b.id || '')) throw bad('Invalid post.');
    const target = scope + '&id=eq.' + b.id;
    if (b.action === 'save' && !b.revision) {
      const fields = values(b, owner);
      const rows = await db(table + '?on_conflict=id', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=representation' }, body: { ...fields, id: b.id, owner_id: owner, release_key: key } });
      const saved = (rows && rows[0]) || (await db(target))[0]; if (!saved) throw bad('The draft could not be saved.', 409);
      return res.json({ post: visible(saved) });
    }
    const [post] = await db(target); if (!post) throw bad('That post is no longer here.', 404);
    async function update(filter, body) {
      const [row] = await db(target + filter, { method: 'PATCH', headers: returnRows, body });
      if (!row) throw bad('The draft changed. Refresh before trying again.', 409);
      return row;
    }
    // delete a post that never went out (draft, failed or cancelled); a boosted post stays
    if (b.action === 'delete') {
      if (!['draft', 'failed', 'cancelled'].includes(post.status)) throw bad('Only drafts and posts that didn’t go out can be deleted. Cancel a scheduled post first.', 409);
      const boosted = (await db('workspace_ad_campaigns?post_id=eq.' + encodeURIComponent(post.id) + '&select=id&limit=1')) || [];
      if (boosted.length) throw bad('This post has a boost on it, so it stays.', 409);
      await db(target + '&status=eq.' + post.status, { method: 'DELETE' });
      return res.json({ deleted: post.id });
    }
    if (b.action === 'save') {
      if (post.status !== 'draft' || b.revision !== post.revision) throw bad('The draft changed. Refresh to review it.', 409);
      return res.json({ post: visible(await update('&status=eq.draft&revision=eq.' + post.revision, { ...values(b, owner), revision: post.revision + 1 })) });
    }
    if (!socialReady()) throw bad('Social posting is being set up. Check back soon.', 409);
    // cancel a scheduled post before it goes out
    if (b.action === 'cancel_post') {
      if (!['scheduled', 'paused', 'provider_review'].includes(post.status)) throw bad('Only posts that haven’t gone out yet can be cancelled.', 409);
      if (post.provider_id && !(await cancel(post.provider_id))) throw bad('It may already be going out. Press Check delivery.', 409);
      return res.json({ post: visible(await update('&status=eq.' + post.status, { status: 'cancelled' })) });
    }
    if (b.action === 'check') {
      if (['published', 'cancelled', 'failed', 'draft'].includes(post.status)) return res.json({ post: visible(post) });
      const fresh = await check(post);
      const row = fresh ? await update('&status=eq.' + post.status, fresh) : post;
      if (row && row.status === 'published') { try { await sweepOne(owner); } catch (e) {} }   // asked to be emailed when it's live
      return res.json({ post: visible(row) });
    }
    if (b.action !== 'schedule' || b.approved !== true) throw bad('Review and approve the saved draft first.');
    if (post.status !== 'draft') return res.json({ post: visible(post) });
    if (post.revision !== b.revision) throw bad('The draft changed. Review the latest version.', 409);
    if (post.due_at && Date.parse(post.due_at) < Date.now() + 60000) throw bad('Choose a time at least one minute from now, or clear the time to post right away.');
    if (post.platform === 'instagram' && !post.media_url && !post.media_path) throw bad('Instagram needs an image or video.');
    if (post.platform === 'threads' && Array.from(post.caption).length > 500) throw bad('Threads captions can be up to 500 characters.');
    if (post.platform === 'youtube' && (post.media_path || !post.media_url || mediaType(post.media_url) !== 'video')) throw bad('YouTube needs a video link.');
    if (post.platform === 'tiktok' && !post.media_url && !post.media_path) throw bad('TikTok needs a video or image.');
    if (Array.isArray(post.extra_media) && post.extra_media.length && [post.media_url, ...post.extra_media].some(u => mediaType(u) === 'video') && post.platform !== 'instagram') throw bad('Carousels on ' + post.platform + ' are photos only.');
    const linked = (await channels(await storedProfile(owner, post.destination))).find(c => c.platform === post.platform && c.id === b.channel_id);
    if (!linked) throw bad('The connected account changed. Refresh and approve again.', 409);
    const media = await mediaLink(post);
    const held = await update('&status=eq.draft&revision=eq.' + post.revision, { status: 'submitting', channel_id: linked.id, channel_label: linked.label, ...by });
    let result;
    try { result = await schedule({ ...held, media_url: media }); } catch (e) { result = { status: 'unconfirmed' }; }
    return res.json({ post: visible(await update('&status=eq.submitting', result)) });
  } catch (e) {
    if (!e.httpStatus) console.error('workspace-posts', e && e.message);
    return res.status(e.httpStatus || 503).json({ error: e.httpStatus ? e.message : 'That didn’t go through. Refresh and check the post’s status.' });
  }
}
