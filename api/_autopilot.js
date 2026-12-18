import { randomUUID, createHash } from 'node:crypto';
import { db } from './_watch.js';
import { channels, storedProfile, DESTINATIONS } from './_social.js';
import { portalReady, portalPages, pickPage } from './_stopone.js';
import { dmLimitLines, collabMorning } from './_social-inbox.js';
import { thread, saveMessage, sendCrewEmail, markEmailed, crewEmailHtml, plainText } from './_crew.js';

// The crew's autopilot: things that happen on their own every morning (cron-crew-updates), each at most once per
// release, post or session (workspace_autopilot). Everything that would go public waits for the artist's approval:
// posts land as drafts in Dev's queue, page changes and fan emails as proposals on Lil's desk.

const enc = encodeURIComponent;
const ZONE = 'America/New_York';
export const todayNY = () => new Date().toLocaleDateString('en-CA', { timeZone: ZONE });
const NEEDS_MEDIA = ['instagram', 'tiktok', 'youtube'];

export async function ran(owner, kind, ref) {
  const [row] = (await db('workspace_autopilot?owner_id=eq.' + enc(owner) + '&kind=eq.' + enc(kind) + '&ref=eq.' + enc(ref) + '&select=detail,created_at')) || [];
  return row || null;
}
export async function mark(owner, kind, ref, detail = {}) {
  const rows = await db('workspace_autopilot?on_conflict=owner_id,kind,ref', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=representation' }, body: { owner_id: owner, kind, ref: String(ref).slice(0, 300), detail } });
  return !!(rows && rows.length);   // false: another run already claimed it
}

// New York wall time -> ISO
export function nyIso(day, hh, mm = 0) {
  const guess = Date.parse(day + 'T' + String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0') + ':00Z');
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: ZONE, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(guess)).map(p => [p.type, p.value]));
  const shown = Date.parse(`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:00Z`);
  return new Date(guess + (guess - shown)).toISOString();
}
const addDays = (day, n) => new Date(Date.parse(day + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
export const daysUntil = day => Math.round((Date.parse(day + 'T12:00:00Z') - Date.parse(todayNY() + 'T12:00:00Z')) / 864e5);

// which release queue (Dev's desk) the drafts belong in: the room's scope, or the newest queue for this song
export async function releaseKey(owner, st) {
  if (typeof st.releaseScope === 'string' && st.releaseScope) return Buffer.from(st.releaseScope, 'utf8').toString('base64url');
  const rows = (await db('workspace_social_posts?owner_id=eq.' + enc(owner) + '&select=release_key&order=created_at.desc&limit=50')) || [];
  for (const r of rows) {
    try { const scope = JSON.parse(Buffer.from(r.release_key, 'base64url').toString('utf8')); if (Array.isArray(scope) && scope[1] === st.song) return r.release_key; } catch (e) {}
  }
  return null;
}

export async function connected(owner, preferred) {
  const linked = {};
  for (const d of DESTINATIONS) { try { const p = await storedProfile(owner, d); linked[d] = p ? [...new Set((await channels(p)).map(c => c.platform))] : []; } catch (e) { linked[d] = []; } }
  const dest = DESTINATIONS.includes(preferred) && linked[preferred].length ? preferred : DESTINATIONS.slice().sort((a, c) => linked[c].length - linked[a].length)[0];
  return { dest, platforms: linked[dest] || [] };
}

// the release's square cover: Lil's release run, or the Stop One page's current cover
export async function coverFor(owner, song, email) {
  const runs = (await db('workspace_release_runs?owner_id=eq.' + enc(owner) + '&select=plan,steps&order=created_at.desc&limit=5').catch(() => [])) || [];
  for (const r of runs) {
    const c = r.plan && r.plan.song === song && r.steps && r.steps.cover && r.steps.cover.out;
    const url = c && (c.square || c.distributor);
    if (typeof url === 'string' && /^https:\/\//.test(url)) return url;
  }
  if (portalReady() && email) {
    try { const p = pickPage(await portalPages(email)); const img = p && p.page && (p.page.album_cover || p.page.hero_image); if (/^https:\/\//.test(img || '') && p.page.song_title === song) return img; } catch (e) {}
  }
  return null;
}

async function llmJson(system, user, max = 900) {
  if (!process.env.OPENAI_API_KEY) return null;
  try {
    const r = await fetch('https://api.openai.com/v1/chat/completions', { method: 'POST', signal: AbortSignal.timeout(30000),
      headers: { Authorization: 'Bearer ' + process.env.OPENAI_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o-mini', temperature: 0.8, max_tokens: max, response_format: { type: 'json_object' }, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }) });
    const d = await r.json(); return JSON.parse(d.choices[0].message.content);
  } catch (e) { return null; }
}
export { llmJson };

async function draftRows(owner, key, dest, platforms, posts) {
  const made = [];
  for (const p of posts) {
    for (const platform of platforms) {
      if (platform === 'youtube' && !/\.(mp4|mov)(\?|$)/i.test(p.media || '')) continue;
      if (NEEDS_MEDIA.includes(platform) && !p.media) continue;
      const caption = platform === 'threads' && Array.from(p.caption).length > 500 ? Array.from(p.caption).slice(0, 497).join('') + '...' : p.caption;
      const rows = await db('workspace_social_posts', { method: 'POST', headers: { Prefer: 'return=representation' },
        body: { id: randomUUID(), owner_id: owner, release_key: key, destination: dest, platform, caption: caption.slice(0, 2200), media_url: platform === 'threads' && !p.media ? '' : (p.media || ''), media_path: '', due_at: p.due } });
      if (rows && rows[0]) made.push({ platform, due: p.due, moment: p.moment });
    }
  }
  return made;
}

// 2. Release week posts itself: 7, 3 and 1 days out, release day and 2 days after, drafted in Dev's queue for approval
const MOMENTS = [{ d: -7, h: 18, id: 'announce' }, { d: -3, h: 18, id: 'countdown' }, { d: -1, h: 19, id: 'tomorrow' }, { d: 0, h: 10, id: 'out' }, { d: 2, h: 18, id: 'thanks' }];
export async function releaseWeek(owner, st, email, artist) {
  if (!st.song || !/^\d{4}-\d{2}-\d{2}$/.test(st.date || '')) return null;
  const days = daysUntil(st.date);
  if (days > 8 || days < -1) return null;
  const ref = st.song + '|' + st.date;
  if (await ran(owner, 'release_week', ref)) return null;
  const key = await releaseKey(owner, st);
  if (!key) return { need: 'Open Dev’s desk in the Workspace once so the crew can line up your release-week posts.' };
  const { dest, platforms } = await connected(owner, st.socialDestination);
  if (!platforms.length) return { need: 'Connect your socials on Dev’s desk and the crew will line up your release-week posts.' };
  const cover = await coverFor(owner, st.song, email);
  const due = MOMENTS.map(m => ({ ...m, due: nyIso(addDays(st.date, m.d), m.h) })).filter(m => Date.parse(m.due) > Date.now() + 30 * 60000);
  if (!due.length) return null;
  if (!(await mark(owner, 'release_week', ref, { pending: true }))) return null;
  const pretty = new Date(st.date + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' });
  const fallback = { announce: `“${st.song}” drops ${pretty}. Turn on post notifications 🔔`, countdown: `3 days. “${st.song}” ${pretty}.`, tomorrow: `Tomorrow. “${st.song}” 🔥`,
    out: `“${st.song}” is out now on every platform. Go run it up 🔥`, thanks: `Y’all been running “${st.song}” 🙏 Keep it going, link in bio.` };
  const llm = await llmJson(`You write Instagram/TikTok/Facebook captions for the independent artist ${artist || 'the artist'} for the release week of their song "${st.song}" (out ${pretty}). ${st.direction ? 'Their vibe: ' + String(st.direction).slice(0, 300) + '.' : ''} Write in their voice, first person, short (under 180 characters), hype but real, at most 2 emoji and 3 hashtags, no made-up facts. Reply ONLY with JSON: {"announce":"","countdown":"","tomorrow":"","out":"","thanks":""} (announce = 7 days out, countdown = 3 days out, tomorrow = the day before, out = release day "out now", thanks = 2 days after, thank fans and keep streaming).`, 'Write them.');
  const posts = due.map(m => ({ moment: m.id, due: m.due, media: cover, caption: String((llm && llm[m.id]) || fallback[m.id]).trim() }));
  const made = await draftRows(owner, key, dest, platforms, posts);
  await db('workspace_autopilot?owner_id=eq.' + enc(owner) + '&kind=eq.release_week&ref=eq.' + enc(ref), { method: 'PATCH', body: { detail: { drafts: made.length, cover: !!cover } } });
  return { drafts: made.length, cover: !!cover, line: made.length ? `I lined up ${made.length} release-week post${made.length === 1 ? '' : 's'} for “${st.song}”${cover ? ' with the cover' : ''}.` : '',
    need: made.length ? `Approve your release-week posts on ${'Dev'}’s desk (${made.length} drafts).` : !cover ? 'Make the cover with Kai so the crew can line up your Instagram and TikTok release posts.' : '' };
}

// Proposals the artist approves on Lil's desk (Stop One page updates, the release-day fan email)
export async function pendingProposals(owner) {
  const rows = (await db('workspace_autopilot?owner_id=eq.' + enc(owner) + '&kind=in.(stopone_fill,fan_email)&order=created_at.desc&limit=10&select=kind,ref,detail,created_at')) || [];
  return rows.filter(r => r.detail && r.detail.status === 'pending' && Date.now() - Date.parse(r.created_at) < 14 * 864e5);
}
export async function closeProposal(owner, kind, ref, status) {
  if (!['stopone_fill', 'fan_email'].includes(kind) || typeof ref !== 'string' || ref.length > 300) return false;
  const [row] = (await db('workspace_autopilot?owner_id=eq.' + enc(owner) + '&kind=eq.' + kind + '&ref=eq.' + enc(ref) + '&select=detail')) || [];
  if (!row) return false;
  await db('workspace_autopilot?owner_id=eq.' + enc(owner) + '&kind=eq.' + kind + '&ref=eq.' + enc(ref), { method: 'PATCH', body: { detail: { ...row.detail, status: status === 'done' ? 'done' : 'dismissed', closed_at: new Date().toISOString() } } });
  return true;
}

// 3. Stop One page fills itself in: once the song is out, its DSP links (Spotify search + Odesli) and its YouTube video
const norm = v => String(v || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]/g, '');
const DSP = { spotify: 'spotify_link', appleMusic: 'apple_music_link', youtubeMusic: 'youtube_link', youtube: 'youtube_link', amazonMusic: 'amazon_music_link', tidal: 'tidal_link', deezer: 'deezer_link' };
const DSP_NAME = { spotify_link: 'Spotify', apple_music_link: 'Apple Music', youtube_link: 'YouTube Music', amazon_music_link: 'Amazon Music', tidal_link: 'Tidal', deezer_link: 'Deezer', visualizer_youtube_link: 'the video' };
export async function findLinks(artist, song, { spotify, spotifyReady }) {
  if (!spotifyReady()) return {};
  const d = await spotify('search?type=track&limit=10&q=' + enc(`track:${song} artist:${artist}`)).catch(() => null);
  const hit = ((d && d.tracks && d.tracks.items) || []).find(t => norm(t.name).startsWith(norm(song)) && (t.artists || []).some(a => norm(a.name) === norm(artist)));
  const sp = hit && hit.external_urls && hit.external_urls.spotify;
  if (!sp || !/^https:\/\/open\.spotify\.com\//.test(sp)) return {};
  const out = { spotify_link: sp };
  try {
    const r = await fetch('https://api.song.link/v1-alpha.1/links?userCountry=US&url=' + enc(sp), { signal: AbortSignal.timeout(8000) });
    const o = r.ok ? await r.json() : {};
    for (const [k, f] of Object.entries(DSP)) { const u = o.linksByPlatform && o.linksByPlatform[k] && o.linksByPlatform[k].url; if (!out[f] && /^https:\/\//.test(u || '')) out[f] = u; }
  } catch (e) {}
  return out;
}
export async function stopOneFill(owner, st, email, artist, ctx, deps) {
  if (!portalReady() || !email || !st.song || !/^\d{4}-\d{2}-\d{2}$/.test(st.date || '')) return null;
  const days = daysUntil(st.date);
  if (days > 0 || days < -21) return null;
  const page = pickPage(await portalPages(email), artist);
  if (!page || norm(page.page.song_title) !== norm(st.song)) return null;   // the page isn't on this song yet
  const want = Object.values(DSP).filter((f, i, a) => a.indexOf(f) === i && !page.page[f]);
  const links = want.length ? await findLinks(artist || page.name, st.song, deps) : {};
  const fields = Object.fromEntries(want.filter(f => links[f]).map(f => [f, links[f]]));
  const vid = (((ctx && ctx.now && ctx.now.data && ctx.now.data.youtube) || {}).videos || []).find(v => v && v.id && norm(v.title).includes(norm(st.song)));
  if (vid && !String(page.page.visualizer_youtube_link || '').includes(vid.id)) fields.visualizer_youtube_link = 'https://www.youtube.com/watch?v=' + vid.id;
  const keys = Object.keys(fields).sort();
  if (!keys.length) return null;
  const ref = st.song + '|' + keys.join(',');
  if (await ran(owner, 'stopone_fill', ref)) return null;
  const summary = 'Add ' + keys.map(k => DSP_NAME[k] || k).join(', ') + ' to your Stop One page for “' + st.song + '”';
  await mark(owner, 'stopone_fill', ref, { status: 'pending', proposal: { artistId: page.id, artistName: page.name, fields, summary } });
  return { line: `“${st.song}” is live on ${keys.filter(k => k !== 'visualizer_youtube_link').map(k => DSP_NAME[k]).join(', ') || 'YouTube'}. I can put the links on your Stop One page.`, need: 'Approve your Stop One page links on Lil’s desk.' };
}

// 4. Fan email on release day: Lil writes it; Approve opens the Stop One portal's Fans screen with it filled in
export async function fanEmail(owner, st, email, artist) {
  if (!portalReady() || !email || !st.song || !/^\d{4}-\d{2}-\d{2}$/.test(st.date || '')) return null;
  const days = daysUntil(st.date);
  if (days !== 0 && days !== -1) return null;
  const ref = st.song + '|' + st.date;
  if (await ran(owner, 'fan_email', ref)) return null;
  const page = pickPage(await portalPages(email), artist);
  if (!page || !page.fanAudience) return null;
  const link = page.slug ? 'https://www.stoponeartists.com/release/' + page.slug : '';
  const llm = await llmJson(`You write a short email from the independent artist ${artist || page.name} to their fan list on the day their song "${st.song}" comes out. First person, warm, excited, 3 to 5 short sentences, thank them for rocking with them, tell them to stream it and share it. No hashtags, no made-up facts, no sign-off line with a fake name. Reply ONLY with JSON: {"subject":"under 60 characters","message":"..."}`, 'Write it.', 500);
  const subject = String((llm && llm.subject) || `“${st.song}” is out now`).slice(0, 100);
  const message = String((llm && llm.message) || `“${st.song}” is out now everywhere. Thank you for rocking with me. Go stream it, add it to your playlists and send it to somebody who needs it.`).slice(0, 2500);
  const open = 'https://portal.stoponelinks.com/?view=fans&fanSubject=' + enc(subject) + '&fanMessage=' + enc(message) + (link ? '&fanLink=' + enc(link) : '');
  await mark(owner, 'fan_email', ref, { status: 'pending', proposal: { subject, message, link, audience: page.fanAudience, open, summary: `Email your ${page.fanAudience} fan${page.fanAudience === 1 ? '' : 's'} that “${st.song}” is out` } });
  return { line: `I wrote the “${st.song} is out” email for your ${page.fanAudience} Stop One fan${page.fanAudience === 1 ? '' : 's'}.`, need: 'Review and send your fan email from Lil’s desk.' };
}

// 5. Double down on what's working: a post that did 3x the artist's usual on that platform gets follow-ups drafted
//    (same media, a new caption) on that platform and the other connected ones, for tomorrow evening
const PNAME = { instagram: 'Instagram', facebook: 'Facebook', threads: 'Threads', tiktok: 'TikTok', youtube: 'YouTube' };
export async function doubleDown(owner, st, artist) {
  const since = new Date(Date.now() - 14 * 864e5).toISOString();
  const rows = (await db('workspace_social_posts?owner_id=eq.' + enc(owner) + '&status=eq.published&stats=not.is.null&due_at=gte.' + since + '&select=id,release_key,destination,platform,caption,media_url,stats,due_at&order=due_at.desc&limit=200')) || [];
  const score = r => Number((r.stats && (r.stats.views || r.stats.impressions)) || 0) || Number((r.stats && r.stats.likes) || 0) * 20;
  let best = null;
  for (const platform of Object.keys(PNAME)) {
    const list = rows.filter(r => r.platform === platform && score(r) > 0);
    if (list.length < 3) continue;
    const sorted = list.map(score).sort((a, b) => a - b), median = sorted[Math.floor(sorted.length / 2)];
    for (const r of list) { const x = score(r) / Math.max(1, median); if (score(r) >= 300 && x >= 3 && (!best || x > best.x)) best = { r, x }; }
  }
  if (!best || await ran(owner, 'double_down', best.r.id)) return null;
  const w = best.r, { platforms } = await connected(owner, w.destination);
  const want = [...new Set([w.platform, ...platforms])].filter(p => platforms.includes(p));
  if (!want.length) return null;
  if (!(await mark(owner, 'double_down', w.id, { x: Math.round(best.x * 10) / 10 }))) return null;
  const llm = await llmJson(`You write one follow-up social caption for the independent artist ${artist || 'the artist'} riding the momentum of a post that took off. ${st.song ? 'Their current release is "' + st.song + '".' : ''} First person, short (under 160 characters), thankful and hype, push people to stream or share, at most 2 emoji and 2 hashtags, no made-up numbers. Reply ONLY with JSON: {"caption":""}`, 'The post that took off said: ' + String(w.caption).slice(0, 400), 300);
  const caption = String((llm && llm.caption) || `Y’all ran this up 🙏 ${st.song ? '“' + st.song + '” is out now, ' : ''}share it with somebody.`).slice(0, 2200);
  const due = nyIso(addDays(todayNY(), 1), 18);
  const made = await draftRows(owner, w.release_key, w.destination, want, [{ moment: 'double_down', due, media: w.media_url, caption }]);
  if (!made.length) return null;
  const x = best.x >= 10 ? Math.round(best.x) : Math.round(best.x * 10) / 10;
  return { line: `Your ${PNAME[w.platform]} post “${String(w.caption).slice(0, 50)}${w.caption.length > 50 ? '…' : ''}” did ${x}× your usual. I lined up ${made.length} follow-up${made.length === 1 ? '' : 's'} for tomorrow to ride it.`,
    need: 'Approve the follow-up posts on Dev’s desk while that post is still hot.' };
}

// 6. Studio sessions become content: the morning of a session, a reminder to film; the morning after, ask for the clips
const SESSION = /studio|session|record|recording|booth|mix|vocal|700|room [abc123]|tracking|lock ?in/i;
// Calendar events are remembered only as a one-way fingerprint, so no event titles are stored
const evRef = e => createHash('sha256').update(String(e.id)).digest('hex').slice(0, 32);
export async function sessions(owner, todaysEvents) {
  const out = { lines: [], needs: [] };
  let today = [], yesterday = [];
  try { today = (await todaysEvents(owner, ZONE, 0)) || []; yesterday = (await todaysEvents(owner, ZONE, -1)) || []; } catch (e) { return out; }
  const pick = list => list.filter(e => e.time !== 'All day' && SESSION.test(e.title + ' ' + (e.room || '')));
  for (const e of pick(today).slice(0, 2)) {
    if (!(await mark(owner, 'session_before', evRef(e)))) continue;
    out.lines.push(`Studio today ${e.time}${e.room ? ' (' + e.room + ')' : ''}: film 3 things for Dev. A 10-second vocal take, a reaction to the playback, and the room setup. Vertical, phone on a stand.`);
  }
  for (const e of pick(yesterday).slice(0, 2)) {
    if (!(await mark(owner, 'session_after', evRef(e)))) continue;
    out.needs.push(`Drop yesterday’s session clips (“${e.title}”) on Dev’s clip desk and he’ll turn them into posts.`);
  }
  return out;
}

// all six, for one artist, from the morning run. Returns lines for Lil's update and what needs the artist.
export async function runAutopilot(owner, st, email, artist, ctx, deps) {
  const lines = [], needs = [], done = {};
  const step = async (name, fn) => { try { const r = await fn(); done[name] = r ? true : false; if (r && r.line) lines.push(r.line); if (r && r.lines) lines.push(...r.lines); if (r && r.need) needs.push(r.need); if (r && r.needs) needs.push(...r.needs); } catch (e) { console.error('autopilot ' + name, e && e.message); done[name] = 'error'; } };
  await step('release_week', () => releaseWeek(owner, st, email, artist));
  await step('stopone_fill', () => stopOneFill(owner, st, email, artist, ctx, deps));
  await step('fan_email', () => fanEmail(owner, st, email, artist));
  await step('double_down', () => doubleDown(owner, st, artist));
  await step('sessions', () => sessions(owner, deps.todaysEvents));
  await step('dm_limit', () => dmLimitLines(owner, mark));
  await step('collab_invites', () => collabMorning(owner, mark));
  return { lines, needs, done };
}

// While DMs are going out (bundle.social tells us about every sent DM), check the allowance at most once an hour per
// artist, so a post that blows up gets its "running low" warning the same day, in Lil's inbox and by email.
export async function dmLimitAlert(owner) {
  const hour = new Date().toISOString().slice(0, 13);
  if (!(await mark(owner, 'dm_usage_check', hour))) return null;
  const { lines, needs } = await dmLimitLines(owner, mark);
  if (!lines.length && !needs.length) return null;
  const t = await thread(owner);
  const content = { title: needs.length ? 'Your DMs are running out' : 'DMs check-in', intro: '', sections: [{ who: 'Dev', lines }], needs };
  const body = [content.title, ...lines, ...needs].join('\n\n');
  const { row, fresh } = await saveMessage(owner, 'dm-limit-' + hour, 'assistant', 'app', body, 'alert');
  if (fresh && row && t && t.email) {
    const sent = await sendCrewEmail(t, { subject: 'Lil Stoppp: ' + (needs[0] || lines[0]).slice(0, 70), html: crewEmailHtml({ ...content, owner }), text: plainText(content), key: 'dm-limit-' + hour });
    if (sent) await markEmailed(owner, row.id);
  }
  return { lines, needs };
}
