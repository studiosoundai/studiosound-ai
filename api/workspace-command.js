import { db } from './_watch.js';
import { workspaceAccess, canAct, managerDenied } from './workspace.js';
import { portalReady, portalPages, pickPage, portalUpdate } from './_stopone.js';
import { thread, saveMessage, sendCrewEmail, crewEmailHtml, plainText, markEmailed, resend } from './_crew.js';

// "Hey Lil Stoppp…" release commands. One spoken or typed message becomes a release run that the crew works through
// in My Studio: master, cover (+ every size), release package, then a checkpoint (cover + master sent to the artist,
// who approves in the app or by replying "yes"), then Zliing merch, lyric videos (vertical + wide), the YouTube
// premiere, daily clips, calendar, and the Stop One artist page on release day.
// The browser does the heavy work (mastering upload, rendering video, cutting clips); this keeps the run's state,
// writes the package, emails the artist, and handles the checkpoint.
// GET                                   -> { runs } newest first (to resume)
// POST { action:'plan', text, today? }  -> { plan } what Lil understood (nothing starts yet)
// POST { action:'start', id, command, plan } -> { run }
// POST { action:'step', id, step, status, note?, out? } -> { run }
// POST { action:'package', id }         -> { run } captions, ad copy, playlist pitch, metadata (written here)
// POST { action:'deliver', id }         -> { run, emailed } cover + master to the artist, then wait for their OK
// POST { action:'approve', id }         -> { run }
// POST { action:'finish', id, done:[], needs:[] } -> { run, emailed }
// POST { action:'cancel', id }          -> { run }
// The artist or a full-control manager (recorded as started_by); view-only managers can read runs. Table: sql/workspace-release-runs.sql

const T = 'workspace_release_runs';
export const STEPS = ['master', 'cover', 'package', 'deliver', 'merch', 'lyric_vertical', 'lyric_wide', 'youtube', 'clips', 'calendar', 'stop_one'];
const STATES = ['pending', 'running', 'done', 'skipped', 'failed'];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ZONE = 'America/New_York';
const bad = (message, status = 400) => Object.assign(Error(message), { httpStatus: status });
const byId = (owner, id) => T + '?owner_id=eq.' + encodeURIComponent(owner) + '&id=eq.' + id;
export const todayIn = (zone = ZONE, now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const addDays = (day, n) => { const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
export const pretty = day => new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });

// A weekday named in the command ("friday") means the next one; "next friday" skips a week only if it's this week's.
export function weekdayDate(text, today) {
  const t = String(text).toLowerCase(), now = new Date(today + 'T12:00:00Z').getUTCDay();
  for (let i = 0; i < 7; i++) {
    if (!new RegExp('\\b' + WEEKDAYS[i] + '\\b').test(t)) continue;
    let ahead = (i - now + 7) % 7 || 7;
    if (new RegExp('next\\s+' + WEEKDAYS[i]).test(t) && ahead < 7 && i > now && ahead <= (6 - now)) ahead += 7;
    return addDays(today, ahead);
  }
  if (/\btomorrow\b/.test(t)) return addDays(today, 1);
  return null;
}

// What Lil understood. Everything has a safe default; the artist sees it all before anything starts.
export function normalize(raw, text, today, fallback = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const t = String(text || '').toLowerCase(), said = re => re.test(t);
  const bool = (v, d) => typeof v === 'boolean' ? v : d;
  let date = DAY.test(r.release_date || '') ? r.release_date : null;
  const named = weekdayDate(text, today);
  if (named && date !== named && /\b(mon|tues|wednes|thurs|fri|satur|sun)day\b|\btomorrow\b/.test(t) && !/\d{1,2}\/\d{1,2}|\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d/.test(t)) date = named;
  if (date && date < today) date = null;
  const merchWords = [['T-shirt', /t-?\s?shirts?|tees?\b/], ['Hoodie', /hood(ie|y|ies)/], ['Tote bag', /totes?\b/]];
  let merch = Array.isArray(r.merch) ? r.merch.filter(m => ['T-shirt', 'Hoodie', 'Tote bag'].includes(m)) : [];
  if (!merch.length && said(/merch|zliing/)) merch = merchWords.filter(([, re]) => re.test(t)).map(([m]) => m);
  if (said(/merch|zliing/) && !merch.length) merch = ['T-shirt', 'Hoodie'];
  const lyric = bool(r.lyric_video, said(/lyric/));
  const clipsDays = Math.max(0, Math.min(14, Math.round(Number(r.clips_days) || (said(/clips?|snippets?/) ? (Number((t.match(/(\d{1,2})\s*days?/) || [])[1]) || 3) : 0))));
  const seconds = [15, 30, 45, 59].reduce((a, b) => Math.abs(b - (Number(r.clip_seconds) || 30)) < Math.abs(a - (Number(r.clip_seconds) || 30)) ? b : a);
  const platforms = (Array.isArray(r.clip_platforms) && r.clip_platforms.length ? r.clip_platforms : ['instagram', 'facebook', 'youtube', 'tiktok']).filter(p => ['instagram', 'facebook', 'youtube', 'tiktok'].includes(p));
  const song = String(r.song || fallback.song || '').trim().slice(0, 80);
  return {
    song: song || null,
    release_date: date || null,
    cover_direction: String(r.cover_direction || fallback.direction || '').trim().slice(0, 500),
    master: bool(r.master, said(/master/)),
    cover: bool(r.cover, said(/cover|artwork/)),
    package: bool(r.package, said(/package|rollout|release plan/)),
    merch, merch_color: String(r.merch_color || 'Black').slice(0, 30),
    lyric_video: lyric || clipsDays > 0,
    wide_youtube: lyric ? bool(r.wide_youtube, true) : false,
    clips_days: clipsDays, clip_seconds: seconds, clip_platforms: platforms.length ? platforms : ['instagram', 'facebook', 'youtube', 'tiktok'],
    clips_start: DAY.test(r.clips_start || '') ? r.clips_start : null,
    calendar: bool(r.calendar, said(/calend[ae]r/)),
    deliver_first: bool(r.deliver_first, said(/first|before/) && said(/send|deliver/)) || said(/upload (it )?to stop ?one/),
    stop_one_page: bool(r.stop_one_page, said(/stop ?one/) && said(/page/)),
    needs_audio: bool(r.master, said(/master/)) || lyric,
  };
}

async function understand(text, today, fallback) {
  const weekday = WEEKDAYS[new Date(today + 'T12:00:00Z').getUTCDay()];
  if (!process.env.OPENAI_API_KEY) return normalize(null, text, today, fallback);
  try {
    const r = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.OPENAI_API_KEY }, signal: AbortSignal.timeout(20000),
      body: JSON.stringify({ model: process.env.CREW_MODEL || 'gpt-4o-mini', temperature: 0, response_format: { type: 'json_object' }, messages: [
        { role: 'system', content: 'You turn an independent artist\'s spoken request to their studio assistant into a release plan. Today is ' + weekday + ' ' + today + ' (America/New_York). A weekday name means the next one after today. Return ONLY JSON: {"song": string|null (the song title if said), "release_date": "YYYY-MM-DD"|null, "cover_direction": string (what the cover should look like, from what they said; empty if nothing), "master": bool, "cover": bool, "package": bool (a release package/plan/rollout), "merch": ["T-shirt"|"Hoodie"|"Tote bag"], "merch_color": string, "lyric_video": bool, "wide_youtube": bool (default true when a lyric video is asked for), "clips_days": int (days of daily clips, 0 if none), "clip_seconds": int (default 30), "clip_platforms": ["instagram"|"facebook"|"youtube"|"tiktok"] (default all four), "clips_start": "YYYY-MM-DD"|null (null = start on release day), "calendar": bool, "deliver_first": bool (they want the cover and mastered audio sent to them first), "stop_one_page": bool (update their Stop One artist page on release day)}. Only mark something true if they asked for it.' },
        { role: 'user', content: String(text).slice(0, 3000) },
      ] }),
    });
    const d = await r.json();
    return normalize(JSON.parse(d.choices[0].message.content), text, today, fallback);
  } catch (e) { return normalize(null, text, today, fallback); }
}

// The written half of the release package. Jules's week-by-week plan comes from the Release Plan tool.
async function writePackage(plan, artist) {
  if (!process.env.OPENAI_API_KEY) throw bad('The package writer isn’t set up.', 503);
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.OPENAI_API_KEY }, signal: AbortSignal.timeout(45000),
    body: JSON.stringify({ model: process.env.PACKAGE_MODEL || 'gpt-4o', temperature: 0.7, response_format: { type: 'json_object' }, messages: [
      { role: 'system', content: 'You write release packages for independent artists. Specific, natural, no clichés, no hashtags walls (max 3 per caption), no emojis spam. Never invent streaming numbers, labels, features or credits. Return ONLY JSON: {"captions":[{"day":"e.g. Release day","platform":"Instagram|TikTok|Facebook|X","text":"..."}] (6-8 posts from 3 days before release to 3 days after), "ad_copy":{"primary":["3 short primary texts"],"headlines":["3 headlines, max 40 chars"]}, "pitch":{"curator":"a 450-500 character playlist pitch for SubmitHub/Groover/curator DMs","editorial":"a Spotify for Artists editorial pitch, max 500 characters"}, "metadata":{"title":"","primary_artist":"","release_type":"Single","release_date":"","genre":"best guess","subgenre":"best guess","mood":["3 moods"],"language":"best guess","explicit":"Check: yes/no","copyright_line":"℗ YEAR ARTIST","to_fill":["fields the artist must fill in: songwriters, producers, ISRC (Stop One assigns one if blank), featured artists"]}}' },
      { role: 'user', content: JSON.stringify({ artist, song: plan.song, release_date: plan.release_date, creative_direction: plan.cover_direction }) },
    ] }),
  });
  const d = await r.json();
  const p = JSON.parse(d.choices[0].message.content);
  const list = (v, n, len) => (Array.isArray(v) ? v : []).slice(0, n).map(x => typeof x === 'string' ? x.slice(0, len) : x);
  return {
    captions: list(p.captions, 10, 0).filter(c => c && typeof c.text === 'string').map(c => ({ day: String(c.day || '').slice(0, 40), platform: String(c.platform || '').slice(0, 20), text: c.text.slice(0, 2200) })),
    ad_copy: { primary: list(p.ad_copy && p.ad_copy.primary, 3, 500), headlines: list(p.ad_copy && p.ad_copy.headlines, 3, 60) },
    pitch: { curator: String((p.pitch && p.pitch.curator) || '').slice(0, 700), editorial: String((p.pitch && p.pitch.editorial) || '').slice(0, 700) },
    metadata: p.metadata && typeof p.metadata === 'object' && JSON.stringify(p.metadata).length <= 3000 ? p.metadata : {},
  };
}

// A file the run made must be the artist's own: public StudioSound assets under their folder.
export function ownAsset(url, owner) {
  let u; try { u = new URL(url); } catch (e) { return null; }
  const prefix = '/storage/v1/object/public/assets/' + owner + '/';
  if (u.origin !== new URL(process.env.SUPABASE_URL).origin || !u.pathname.startsWith(prefix) || u.search || u.hash || u.pathname.includes('..')) return null;
  return u.href;
}
// The full master, as links that last a week (the artist downloads it from the email to upload to Stop One).
async function masterLinks(owner, job) {
  if (!uuid.test(job || '')) return [];
  const [row] = await db('master_jobs?id=eq.' + job + '&user_id=eq.' + encodeURIComponent(owner) + '&select=master_path,downloaded,file_name,purged,status');
  if (!row || row.status !== 'done' || !row.master_path || !row.downloaded || row.purged) return [];
  const base = process.env.SUPABASE_URL.replace(/\/$/, ''), key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const name = String(row.file_name || 'song').replace(/\.[^.]+$/, '').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-') || 'song';
  const dir = row.master_path.slice(0, row.master_path.lastIndexOf('/'));
  const out = [];
  for (const [label, path, suffix] of [['Mastered WAV (24-bit) · for Stop One', row.master_path, '-mastered.wav'], ['Mastered MP3', dir + '/master.mp3', '-mastered.mp3']]) {
    const r = await fetch(base + '/storage/v1/object/sign/mastering/' + path, { method: 'POST', headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: JSON.stringify({ expiresIn: 7 * 86400 }), signal: AbortSignal.timeout(10000) });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.signedURL) out.push({ label, url: base + '/storage/v1' + j.signedURL + '&download=' + encodeURIComponent(name + suffix) });
  }
  return out;
}

function freshSteps(plan) {
  const on = { master: plan.master, cover: plan.cover, package: plan.package, deliver: plan.deliver_first && (plan.master || plan.cover), merch: plan.merch.length > 0,
    lyric_vertical: plan.lyric_video, lyric_wide: plan.wide_youtube, youtube: plan.wide_youtube, clips: plan.clips_days > 0, calendar: plan.calendar, stop_one: plan.stop_one_page };
  return Object.fromEntries(STEPS.map(s => [s, { status: on[s] ? 'pending' : 'skipped' }]));
}
const visible = r => ({ id: r.id, command: r.command, plan: r.plan, steps: r.steps, status: r.status, stop_one_status: r.stop_one_status, created_at: r.created_at, updated_at: r.updated_at });

async function lil(owner, key, body, kind = 'chat') {
  try { const { row, fresh } = await saveMessage(owner, key, 'assistant', 'app', body, kind); return fresh ? row : null; } catch (e) { return null; }
}
async function emailLil(owner, key, msg, content) {
  try {
    const t = await thread(owner);
    if (!t || !t.email) return false;
    const sent = await sendCrewEmail(t, { subject: content.subject, html: crewEmailHtml({ ...content, owner }), text: plainText(content) + linkText(content.links), key });
    if (sent && msg) await markEmailed(owner, msg.id);
    return sent;
  } catch (e) { console.error('workspace-command email', e && e.message); return false; }
}
const linkText = links => (links && links.length ? '\n\n' + links.map(l => l.label + ': ' + l.url).join('\n') : '');

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    if (!['GET', 'POST'].includes(req.method)) throw bad('Use a workspace action.', 405);
    const w = await workspaceAccess(req);
    if (!w.ok) throw bad(w.reason === 'signin' ? 'Sign in to Studio Sound.' : 'Release commands are part of the Artist Workspace.', w.status || 403);
    if (req.method === 'POST' && !canAct(w)) throw bad(managerDenied, 403);
    const mgr = w.actingAs ? w.actorEmail : '';
    const owner = w.accountId;
    if (req.method === 'GET') return res.json({ runs: ((await db(T + '?owner_id=eq.' + encodeURIComponent(owner) + '&order=created_at.desc&limit=3')) || []).map(visible) });
    const b = req.body || {};
    if (b.action === 'plan') {
      if (typeof b.text !== 'string' || b.text.trim().length < 8 || b.text.length > 3000) throw bad('Tell Lil what you want done for the release.');
      const today = DAY.test(b.today || '') && Math.abs(Date.parse(b.today) - Date.now()) < 2 * 86400000 ? b.today : todayIn();
      return res.json({ plan: await understand(b.text, today, { song: typeof b.song === 'string' ? b.song : '', direction: typeof b.direction === 'string' ? b.direction : '' }) });
    }
    if (!uuid.test(b.id || '')) throw bad('Invalid release run.');
    if (b.action === 'start') {
      const plan = normalize(b.plan, '', todayIn(), {});
      if (!plan.song || !plan.release_date) throw bad('Give the song a title and a release date first.');
      if (typeof b.command !== 'string' || !b.command.trim()) throw bad('Missing the command.');
      const rows = await db(T + '?on_conflict=id', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=representation' },
        body: { id: b.id, owner_id: owner, command: b.command.trim().slice(0, 3000), plan, steps: freshSteps(plan), status: 'running', release_date: plan.release_date, ...(mgr ? { started_by: mgr } : {}) } });
      const run = (rows && rows[0]) || (await db(byId(owner, b.id)))[0];
      if (!run || run.owner_id !== owner) throw bad('That release run belongs to another account.', 409);
      if (rows && rows[0]) await lil(owner, 'run-' + b.id + '-start', (mgr ? 'Your manager (' + mgr + ') started this release run. ' : '') + 'On it. ' + plan.song + ' drops ' + pretty(plan.release_date) + '. I’ll send you the cover and the mastered audio first, then wait for your OK before the crew builds on them.');
      return res.json({ run: visible(run) });
    }
    const [run] = await db(byId(owner, b.id));
    if (!run) throw bad('That release run is gone.', 404);
    const save = async patch => { const [row] = await db(byId(owner, b.id), { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: { ...patch, updated_at: new Date().toISOString() } }); return row; };
    if (run.status === 'cancelled' && b.action !== 'cancel') throw bad('This release run was stopped.', 409);
    if (b.action === 'step') {
      if (!STEPS.includes(b.step) || !STATES.includes(b.status)) throw bad('Unknown step.');
      if (['merch', 'lyric_vertical', 'lyric_wide', 'youtube', 'clips', 'calendar', 'stop_one'].includes(b.step) && run.steps.deliver && run.steps.deliver.status !== 'skipped' && run.status !== 'approved' && run.status !== 'done' && b.status !== 'skipped')
        throw bad('Approve the cover and master first.', 409);
      const out = b.out && typeof b.out === 'object' ? b.out : undefined;
      if (out && JSON.stringify(out).length > 12000) throw bad('Too much to save for one step.');
      const steps = { ...run.steps, [b.step]: { ...(run.steps[b.step] || {}), status: b.status, note: typeof b.note === 'string' ? b.note.slice(0, 300) : '', ...(out ? { out: { ...((run.steps[b.step] || {}).out || {}), ...out } } : {}), at: new Date().toISOString() } };
      const patch = { steps };
      if (b.step === 'stop_one' && b.status === 'done') patch.stop_one_status = 'scheduled';
      if (b.step === 'cover' && b.status === 'pending' && run.status === 'waiting') patch.status = 'running';   // a new cover before approving
      return res.json({ run: visible(await save(patch)) });
    }
    if (b.action === 'package') {
      const done = run.steps.package && run.steps.package.out && run.steps.package.out.written;
      if (done) return res.json({ run: visible(run) });
      const written = await writePackage(run.plan, typeof b.artist === 'string' && b.artist.trim() ? b.artist.trim().slice(0, 60) : 'the artist');
      const steps = { ...run.steps, package: { ...(run.steps.package || {}), out: { ...((run.steps.package || {}).out || {}), written } } };
      return res.json({ run: visible(await save({ steps })) });
    }
    if (b.action === 'deliver') {
      const cover = run.steps.cover && run.steps.cover.out || {}, master = run.steps.master && run.steps.master.out || {};
      const links = [];
      const coverUrl = cover.distributor && ownAsset(cover.distributor, owner);
      if (coverUrl) links.push({ label: 'Cover · 3000×3000 for Stop One', url: coverUrl });
      for (const [k, label] of [['square', 'Cover · Instagram square'], ['story', 'Cover · Story / Reel'], ['thumb', 'Cover · YouTube thumbnail']]) { const u = cover[k] && ownAsset(cover[k], owner); if (u) links.push({ label, url: u }); }
      links.push(...await masterLinks(owner, master.job));
      if (!links.length) throw bad('The cover and master aren’t ready yet.', 409);
      const plan = run.plan;
      const body = 'Cover and master for ' + plan.song + ' are ready. Download them and upload to Stop One. Release is ' + pretty(plan.release_date) + '. Tap Approve in My Studio (or reply “yes” to the email) and I’ll build the merch, lyric videos and clips on this cover.';
      const round = (((run.steps.deliver || {}).out || {}).round || 0) + 1, key = 'run-' + b.id + '-deliver-' + round;
      const msg = await lil(owner, key, body + linkText(links));
      const emailed = await emailLil(owner, key, msg, { subject: plan.song + ': your cover and master are ready', title: 'Cover + master ready', intro: body, links,
        needs: ['Upload the cover and the WAV to Stop One for ' + pretty(plan.release_date) + '.', 'Reply “yes” to this email, or tap Approve in My Studio, so the crew keeps going.'], replyNote: 'Reply “yes” to approve, or reply with changes for the cover.' });
      const steps = { ...run.steps, deliver: { status: 'done', note: emailed ? 'Sent to your inbox and email' : 'Sent to your inbox', at: new Date().toISOString(), out: { emailed, links: links.length, round } } };
      return res.json({ run: visible(await save({ steps, status: 'waiting' })), emailed });
    }
    if (b.action === 'approve') {
      if (run.status !== 'waiting' && run.status !== 'running') return res.json({ run: visible(run) });
      await lil(owner, 'run-' + b.id + '-approved', (mgr ? 'Your manager (' + mgr + ') approved the cover and master. ' : 'Approved. ') + 'The crew is building the merch, lyric videos and clips on the new cover.');
      return res.json({ run: visible(await save({ status: 'approved' })) });
    }
    if (b.action === 'cancel') return res.json({ run: visible(await save({ status: 'cancelled' })) });
    if (b.action === 'finish') {
      const clean = v => (Array.isArray(v) ? v : []).filter(x => typeof x === 'string' && x.trim()).slice(0, 12).map(x => x.trim().slice(0, 240));
      const done = clean(b.done), needs = clean(b.needs);
      const plan = run.plan, body = plan.song + ' is set up. ' + (done.length ? 'Done: ' + done.join('; ') + '.' : '') + (needs.length ? ' Still on you: ' + needs.join('; ') + '.' : ' Nothing else needed from you.');
      const msg = await lil(owner, 'run-' + b.id + '-finish', body);
      const emailed = await emailLil(owner, 'run-' + b.id + '-finish', msg, { subject: plan.song + ': your release is set up', title: plan.song + ' · ' + pretty(plan.release_date), intro: 'Everything you asked for is set up.',
        sections: [{ who: 'Done', lines: done }], needs, replyNote: 'Reply to ask Lil Stoppp anything about the release.' });
      return res.json({ run: visible(await save({ status: 'done' })), emailed });
    }
    throw bad('Unknown action.');
  } catch (e) {
    if (!e.httpStatus) console.error('workspace-command', e && e.message);
    return res.status(e.httpStatus || 503).json({ error: e.httpStatus ? e.message : 'Lil couldn’t save that. Try again.' });
  }
}

// ---------- used by the email-reply handler and the daily cron ----------
export async function approveByEmail(owner, text) {
  if (!/^\s*(yes|yep|yeah|yup|approve[d]?|go( ahead)?|looks good|send it|ok(ay)?|let'?s go|do it)\b/i.test(String(text))) return null;
  const [run] = await db(T + '?owner_id=eq.' + encodeURIComponent(owner) + '&status=eq.waiting&order=created_at.desc&limit=1');
  if (!run) return null;
  await db(byId(owner, run.id), { method: 'PATCH', body: { status: 'approved', updated_at: new Date().toISOString() } });
  return run;
}
// Release day: point the artist's Stop One page (Framer CMS row, linked in stop_one_pages) at the new release and
// publish it (api/stopone-page). If Framer has other unpublished work, the row is updated and the Stop One team is
// emailed to publish; with no linked page (or Framer not connected), Lil reminds the artist with the portal link.
const SITE_URL = () => (process.env.SITE_URL || 'https://studiosound.ai').replace(/\/$/, '');
async function tellStopOneTeam(subject, text) {
  const to = String(process.env.STOP_ONE_TEAM_EMAILS || process.env.FOUNDER_EMAILS || '').split(',').map(x => x.trim()).filter(x => /@/.test(x)).slice(0, 5);
  if (!to.length || !process.env.RESEND_API_KEY) return;
  try { await resend('emails', { method: 'POST', body: JSON.stringify({ from: process.env.SS_INBOX_FROM || process.env.EMAIL_FROM || 'StudioSound <updates@studiosound.ai>', to, subject, text }) }); } catch (e) { console.error('stop one team email', e && e.message); }
}
async function ownerEmail(id) {
  try {
    const r = await fetch(process.env.SUPABASE_URL + '/auth/v1/admin/users/' + id, { headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + process.env.SUPABASE_SERVICE_ROLE_KEY }, signal: AbortSignal.timeout(8000) });
    const u = r.ok ? await r.json() : null;
    return (u && (u.email || (u.user && u.user.email))) || null;
  } catch (e) { return null; }
}
export async function stopOneDay(now = new Date()) {
  const today = todayIn(ZONE, now);
  const runs = await db(T + '?release_date=eq.' + today + '&stop_one_status=eq.scheduled&status=in.(approved,done)&limit=50') || [];
  let swapped = 0, updated = 0, reminded = 0;
  for (const run of runs) {
    const cover = run.steps && run.steps.cover && run.steps.cover.out || {};
    let status = 'reminded', page = null, motionKept = false;
    try { [page] = await db('stop_one_pages?owner_id=eq.' + encodeURIComponent(run.owner_id) + '&select=slug'); } catch (e) { page = null; }
    let note = '';
    if (portalReady()) {   // the Stop One portal publishes the page (the only writer to Framer)
      try {
        const email = await ownerEmail(run.owner_id);
        const pages = email ? await portalPages(email) : [];
        const target = (page && pages.find(p => p.slug === page.slug)) || pickPage(pages, run.plan.artist);
        if (target) {
          const img = cover.square || cover.distributor || '';
          const fields = { song_title: run.plan.song, content: run.plan.song + ' "Out Now"', release_type: 'Single', ...(img ? { album_cover: img, hero_image: img } : {}), ...(cover.motion ? { hero_motion_cover: cover.motion } : {}) };
          const d = await portalUpdate(email, target.id, fields);
          page = { slug: target.slug };
          motionKept = !cover.motion;
          status = d.published ? 'swapped' : 'updated';
          if (!d.published) note = d.publishingMode === 'review' ? 'review' : 'publish';
        }
      } catch (e) { console.error('stop one portal swap', e && e.status, e && e.message); if (e && e.status === 409) note = 'drafts'; }
    } else if (page && page.slug && process.env.FRAMER_API_KEY && process.env.CRON_SECRET) {
      try {
        const r = await fetch(SITE_URL() + '/api/stopone-page', { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(55000),
          headers: { Authorization: 'Bearer ' + process.env.CRON_SECRET, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'swap', slug: page.slug, song: run.plan.song, releaseType: 'Single', cover: cover.square || cover.distributor || null, hero: cover.square || cover.distributor || null, motion: cover.motion || null }) });
        const d = await r.json().catch(() => ({}));
        motionKept = !!(r.ok && d.motionKept);
        if (r.ok && d.published) status = 'swapped';
        else if (r.ok && d.updated) {
          status = 'updated';
          await tellStopOneTeam('Publish the Stop One site: ' + run.plan.song + ' is out today',
            'Lil Stoppp updated the Stop One artist page "' + page.slug + '" for "' + run.plan.song + '", but didn’t publish because other changes are waiting in Framer.\n\nOpen the Framer project, check the pending changes, and publish.' + (motionKept ? '\n\nThe Hero Motion Cover still shows the last song (no new motion cover was made). Swap it when you can.' : ''));
        } else console.error('stop one swap', r.status, JSON.stringify(d).slice(0, 200));
      } catch (e) { console.error('stop one swap', e && e.message); }
    }
    const body = status === 'swapped' ? run.plan.song + ' is out today. Your Stop One artist page now shows it.'
      : status === 'updated' ? run.plan.song + ' is out today. Your Stop One artist page is updated and goes live as soon as the Stop One team ' + (note === 'review' ? 'reviews it' : 'publishes the site') + ' today.'
      : note === 'drafts' ? run.plan.song + ' is out today. Lil couldn’t switch your Stop One page because it has edits you haven’t submitted yet. Submit or undo them, then switch it to the new song: https://portal.stoponelinks.com/'
      : run.plan.song + ' is out today. Switch your Stop One artist page to it: https://portal.stoponelinks.com/';
    if (motionKept && status === 'swapped') await tellStopOneTeam('Motion cover to swap: ' + page.slug,
      'Lil Stoppp switched the Stop One artist page "' + page.slug + '" to "' + run.plan.song + '" and published it. The Hero Motion Cover still shows the last song because no new motion cover was made. Upload a new one in Framer when you can.');
    const msg = await lil(run.owner_id, 'run-' + run.id + '-stopone', body, 'alert');
    await emailLil(run.owner_id, 'run-' + run.id + '-stopone', msg, { subject: run.plan.song + ' is out today', title: run.plan.song + ' is out today', intro: body,
      links: status === 'reminded' ? [{ label: 'Open the Stop One portal', url: 'https://portal.stoponelinks.com/' }] : [] });
    await db(T + '?id=eq.' + run.id, { method: 'PATCH', body: { stop_one_status: status } });
    status === 'swapped' ? swapped++ : status === 'updated' ? updated++ : reminded++;
  }
  return { swapped, updated, reminded };
}
