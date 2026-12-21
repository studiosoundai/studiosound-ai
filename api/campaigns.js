import crypto from 'node:crypto';
import { accountUser, isFounder } from './_usage.js';
import { db } from './_watch.js';

// Campaign Board (team only): plan clips onto the pages on the numbered phones, approve a brand's week,
// send a day's clips to the phones, and log each post as Posted with its link.
// People post in the apps; nothing here posts by itself.
//
//   { action:'ping' }                                         -> { ok }
//   { action:'clips' }                                        -> { clips:[{url,name,created_at}] }  finished videos in My Assets
//   { action:'campaigns' }                                    -> { campaigns:[..] } with post counts and link taps
//   { action:'campaign_save', id?, name, artist, paid, linkUrl, status }
//   { action:'plan', campaignId?, accountIds, clips:[{url,name}], clipType, caption, startDate, days, postsPerPage }
//                                                              -> { planned, skipped:[{page,reason}] }
//   { action:'week', start }                                  -> { posts:[..] } 7 days from start
//   { action:'approve', ids }                                 -> { approved }
//   { action:'move', id, day } / { action:'skip', ids } / { action:'unskip', ids } / { action:'delete', ids }
//   { action:'today', day }                                   -> { posts:[..] } with the page's link-in-bio for its campaign
//   { action:'send_day', day }                                -> { jobs, posts }  approved posts of that day go to the phones
//   { action:'posted', id, postUrl }                          -> { post }

const UUID = /^[0-9a-f-]{36}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const enc = encodeURIComponent;
export const CAP_PER_DAY = 2;        // posts a page gets in one day
export const CAP_PAID_PER_DAY = 1;   // paid (sponsored) posts a page gets in one day
const POST_HOSTS = /^https:\/\/([a-z0-9-]+\.)*(tiktok\.com|instagram\.com|youtube\.com|youtu\.be|facebook\.com|fb\.watch|threads\.net|x\.com|twitter\.com)\//i;

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const b = req.body || {};
  try {
    const user = await accountUser(req);
    if (!user || user.denied) return res.status(401).json({ error: 'Sign in first.' });
    if (!isFounder(user.actor_email || user.email)) return res.status(403).json({ error: 'The Campaign Board is only for the StudioSound team.' });
    const owner = user.id;
    const ids = () => (Array.isArray(b.ids) ? b.ids : []).map(String).filter(x => UUID.test(x)).slice(0, 500);
    const inIds = list => 'id=in.(' + list.join(',') + ')&owner_id=eq.' + owner;

    if (b.action === 'ping') return res.json({ ok: true });

    if (b.action === 'clips') return res.json({ clips: await listClips(owner) });

    if (b.action === 'campaigns') {
      const camps = (await db('campaigns?owner_id=eq.' + owner + '&order=created_at.desc&limit=100&select=id,name,artist,paid,link_url,status,created_at')) || [];
      const posts = (await db('campaign_posts?owner_id=eq.' + owner + '&campaign_id=not.is.null&select=campaign_id,status')) || [];
      const links = (await db('campaign_links?owner_id=eq.' + owner + '&select=campaign_id,clicks')) || [];
      for (const c of camps) {
        c.counts = {};
        for (const p of posts) if (p.campaign_id === c.id) c.counts[p.status] = (c.counts[p.status] || 0) + 1;
        c.taps = links.filter(l => l.campaign_id === c.id).reduce((n, l) => n + l.clicks, 0);
      }
      return res.json({ campaigns: camps });
    }

    if (b.action === 'campaign_save') {
      const name = String(b.name || '').trim().slice(0, 80);
      if (!name) return res.status(400).json({ error: 'Give the campaign a name.' });
      const link = String(b.linkUrl || '').trim();
      if (link && !/^https:\/\/[^\s]+$/i.test(link)) return res.status(400).json({ error: 'The link has to start with https://' });
      const row = { name, artist: String(b.artist || '').trim().slice(0, 80) || null, paid: b.paid === true, link_url: link || null,
        status: ['active', 'done'].includes(b.status) ? b.status : 'active' };
      const q = UUID.test(b.id || '') ? 'campaigns?id=eq.' + b.id + '&owner_id=eq.' + owner : null;
      const [campaign] = (await db(q || 'campaigns', { method: q ? 'PATCH' : 'POST', headers: { Prefer: 'return=representation' }, body: q ? row : { owner_id: owner, ...row } })) || [];
      if (campaign && campaign.link_url) {   // link added later: give the pages already on the board their link-in-bio
        const onBoard = (await db('campaign_posts?campaign_id=eq.' + campaign.id + '&select=account_id')) || [];
        await ensureLinks(owner, campaign.id, [...new Set(onBoard.map(p => p.account_id))]);
      }
      return res.json({ campaign });
    }

    if (b.action === 'plan') {
      const start = String(b.startDate || '');
      if (!DAY.test(start)) return res.status(400).json({ error: 'Pick a start date.' });
      const days = clampInt(b.days, 1, 14, 7), per = clampInt(b.postsPerPage, 1, 28, 3);
      const base = String(process.env.SUPABASE_URL || '').replace(/\/$/, '');
      const clips = (Array.isArray(b.clips) ? b.clips : []).filter(c => c && typeof c.url === 'string' && c.url.startsWith(base + '/storage/v1/object/public/'))
        .slice(0, 50).map(c => ({ url: c.url, name: String(c.name || '').slice(0, 80) || null, caption: String(c.caption || '').slice(0, 2200) || null, type: c.type }));
      if (!clips.length) return res.status(400).json({ error: 'Pick at least one clip from My Assets.' });
      const want = new Set((Array.isArray(b.accountIds) ? b.accountIds : []).map(String));
      const pages = ((await db('phone_accounts?owner_id=eq.' + owner + '&select=id,phone_no,name,brand')) || []).filter(a => want.has(a.id));
      if (!pages.length) return res.status(400).json({ error: 'Pick a brand or at least one page.' });
      let campaign = null;
      if (UUID.test(b.campaignId || '')) {
        [campaign] = (await db('campaigns?id=eq.' + b.campaignId + '&owner_id=eq.' + owner + '&select=id,paid,link_url')) || [];
        if (!campaign) return res.status(400).json({ error: 'That campaign is gone.' });
      }
      const end = addDays(start, days - 1);
      // what each page already has: on those days (for the daily caps) and ever (so a page never gets the same clip twice)
      const existing = (await db('campaign_posts?owner_id=eq.' + owner + '&status=neq.skipped&account_id=in.(' + pages.map(p => p.id).join(',') + ')&select=account_id,day,clip_url,campaign_id')) || [];
      const paidCamps = new Set(((await db('campaigns?owner_id=eq.' + owner + '&paid=eq.true&select=id')) || []).map(c => c.id));
      const sentBefore = await sentByAccount(owner, clips.map(c => c.url));
      const rows = [], skipped = [];
      pages.forEach((page, pi) => {
        const mine = existing.filter(e => e.account_id === page.id);
        const had = new Set(mine.map(e => e.clip_url).concat(sentBefore[page.id] || []));
        const perDay = {}, paidDay = {};
        for (const e of mine) if (e.day >= start && e.day <= end) { perDay[e.day] = (perDay[e.day] || 0) + 1; if (paidCamps.has(e.campaign_id)) paidDay[e.day] = (paidDay[e.day] || 0) + 1; }
        const order = clips.map((_, i) => clips[(i + pi) % clips.length]).filter(c => !had.has(c.url));   // pages start on different clips
        let placed = 0, ci = 0;
        for (let k = 0; k < per && ci < order.length; k++) {
          // spread a page's posts across the days, and stagger pages so the same day doesn't get everything
          let d = (Math.floor(k * days / per) + pi) % days, tries = 0;
          let day = addDays(start, d);
          while (tries < days && ((perDay[day] || 0) >= CAP_PER_DAY || (campaign && campaign.paid && (paidDay[day] || 0) >= CAP_PAID_PER_DAY))) { d = (d + 1) % days; day = addDays(start, d); tries++; }
          if (tries >= days) break;
          const clip = order[ci++];
          rows.push({ owner_id: owner, campaign_id: campaign ? campaign.id : null, account_id: page.id, day, clip_url: clip.url, clip_name: clip.name,
            clip_type: cleanType(b.clipType) || cleanType(clip.type), caption: String(b.caption || '').slice(0, 2200) || clip.caption || null });   // empty caption box: each clip's own caption
          perDay[day] = (perDay[day] || 0) + 1; if (campaign && campaign.paid) paidDay[day] = (paidDay[day] || 0) + 1;
          placed++;
        }
        if (placed < per) skipped.push({ page: page.name, phone: page.phone_no, placed, reason: ci >= order.length ? (order.length ? 'ran out of clips it hasn’t had' : 'already had all these clips') : 'its days are full' });
      });
      for (let i = 0; i < rows.length; i += 200) await db('campaign_posts', { method: 'POST', body: rows.slice(i, i + 200) });
      if (campaign && campaign.link_url) await ensureLinks(owner, campaign.id, [...new Set(rows.map(r => r.account_id))]);
      return res.json({ planned: rows.length, skipped });
    }

    if (b.action === 'week') {
      const start = String(b.start || '');
      if (!DAY.test(start)) return res.status(400).json({ error: 'Which week?' });
      return res.json({ posts: await postsBetween(owner, start, addDays(start, 6)) });
    }

    if (b.action === 'approve') {
      const list = ids(); if (!list.length) return res.json({ approved: 0 });
      const rows = (await db('campaign_posts?' + inIds(list) + '&status=eq.planned', { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: { status: 'approved' } })) || [];
      return res.json({ approved: rows.length });
    }
    if (b.action === 'skip' || b.action === 'unskip') {
      const list = ids(); if (!list.length) return res.json({ changed: 0 });
      const rows = (await db('campaign_posts?' + inIds(list) + (b.action === 'skip' ? '&status=in.(planned,approved,sent)' : '&status=eq.skipped'), { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: { status: b.action === 'skip' ? 'skipped' : 'planned' } })) || [];
      return res.json({ changed: rows.length });
    }
    if (b.action === 'delete') {
      const list = ids(); if (!list.length) return res.json({ ok: true });
      await db('campaign_posts?' + inIds(list) + '&status=in.(planned,approved,skipped)', { method: 'DELETE' });
      return res.json({ ok: true });
    }
    if (b.action === 'move') {
      if (!UUID.test(b.id || '') || !DAY.test(String(b.day || ''))) return res.status(400).json({ error: 'Which post and day?' });
      const [p] = (await db('campaign_posts?id=eq.' + b.id + '&owner_id=eq.' + owner + '&select=id,account_id,status,campaign_id')) || [];
      if (!p || !['planned', 'approved'].includes(p.status)) return res.status(400).json({ error: 'Only planned or approved posts can move.' });
      const sameDay = (await db('campaign_posts?owner_id=eq.' + owner + '&account_id=eq.' + p.account_id + '&day=eq.' + b.day + '&status=neq.skipped&id=neq.' + p.id + '&select=id')) || [];
      if (sameDay.length >= CAP_PER_DAY) return res.status(409).json({ error: 'That page already has ' + CAP_PER_DAY + ' posts that day.' });
      await db('campaign_posts?id=eq.' + p.id, { method: 'PATCH', body: { day: b.day } });
      return res.json({ ok: true });
    }

    if (b.action === 'today') {
      const day = String(b.day || '');
      if (!DAY.test(day)) return res.status(400).json({ error: 'Which day?' });
      const posts = await postsBetween(owner, day, day);
      const camps = [...new Set(posts.map(p => p.campaign_id).filter(Boolean))];
      const links = camps.length ? (await db('campaign_links?owner_id=eq.' + owner + '&campaign_id=in.(' + camps.join(',') + ')&select=code,campaign_id,account_id,clicks')) || [] : [];
      for (const p of posts) { const l = links.find(x => x.campaign_id === p.campaign_id && x.account_id === p.account_id); if (l) { p.link = 'https://studiosound.ai/go/' + l.code; p.taps = l.clicks; } }
      return res.json({ posts });
    }

    if (b.action === 'send_day') {
      const day = String(b.day || '');
      if (!DAY.test(day)) return res.status(400).json({ error: 'Which day?' });
      const posts = (await postsBetween(owner, day, day)).filter(p => p.status === 'approved');
      if (!posts.length) return res.json({ jobs: 0, posts: 0 });
      // one phone job per clip + caption; each phone is told which of its pages get it
      const groups = {};
      for (const p of posts) {
        const k = p.clip_url + '\n' + (p.caption || '') + '\n' + (p.paid ? 1 : 0);
        (groups[k] = groups[k] || []).push(p);
      }
      const [br] = (await db('phone_bridges?owner_id=eq.' + owner + '&select=devices')) || [];
      const byNo = Object.fromEntries(((br && br.devices) || []).map(d => [String(d.no), d.deviceId]));
      let jobs = 0;
      for (const list of Object.values(groups)) {
        const p0 = list[0], targets = {};
        for (const p of list) (targets[p.phone_no] = targets[p.phone_no] || []).push({ id: p.account_id, name: p.page });
        const name = String(p0.clip_name || 'clip').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'clip';
        const ext = (p0.clip_url.split('?')[0].match(/\.(mp4|mov|webm)$/i) || [, 'mp4'])[1].toLowerCase();
        const [job] = (await db('phone_jobs', { method: 'POST', headers: { Prefer: 'return=representation' }, body: {
          owner_id: owner, device_ids: Object.keys(targets).map(no => byNo[no]).filter(Boolean).join(','), video_url: p0.clip_url,
          file_name: 'studiosound-' + name + '-' + Date.now().toString(36) + jobs + '.' + ext, caption: p0.caption || '', note: (p0.campaign || 'Brand post') + ' · ' + (p0.clip_name || 'clip'),
          ai: false, paid: !!p0.paid, targets } })) || [];
        if (job) await db('campaign_posts?' + inIds(list.map(p => p.id)) + '&status=eq.approved', { method: 'PATCH', body: { status: 'sent', job_id: job.id } });
        jobs++;
      }
      return res.json({ jobs, posts: posts.length });
    }

    if (b.action === 'posted') {
      if (!UUID.test(b.id || '')) return res.status(400).json({ error: 'Which post?' });
      const url = String(b.postUrl || '').trim();
      if (!POST_HOSTS.test(url)) return res.status(400).json({ error: 'Paste the post’s link from TikTok, Instagram, YouTube or Facebook (Share > Copy link).' });
      const [post] = (await db('campaign_posts?id=eq.' + b.id + '&owner_id=eq.' + owner + '&status=neq.skipped', { method: 'PATCH', headers: { Prefer: 'return=representation' },
        body: { status: 'posted', post_url: url.slice(0, 500), posted_at: new Date().toISOString() } })) || [];
      if (!post) return res.status(404).json({ error: 'That post isn’t on the board any more.' });
      return res.json({ post });
    }

    return res.status(400).json({ error: 'Unknown action.' });
  } catch (e) {
    console.error('campaigns', e.message);
    return res.status(500).json({ error: 'Something went wrong.' });
  }
}

export function addDays(day, n) {
  const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function clampInt(v, lo, hi, dflt) { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt; }
function cleanType(t) { return ['performance', 'interview', 'behind the scenes', 'lyric', 'b-roll', 'merch', 'announcement', 'funny', 'story', 'other'].includes(t) ? t : null; }

async function postsBetween(owner, from, to) {
  const posts = (await db('campaign_posts?owner_id=eq.' + owner + '&day=gte.' + from + '&day=lte.' + to + '&order=day.asc,created_at.asc&limit=2000&select=id,campaign_id,account_id,day,clip_url,clip_name,clip_type,caption,status,post_url,job_id,posted_at')) || [];
  if (!posts.length) return posts;
  const pages = Object.fromEntries(((await db('phone_accounts?owner_id=eq.' + owner + '&select=id,phone_no,name,brand')) || []).map(a => [a.id, a]));
  const camps = Object.fromEntries(((await db('campaigns?owner_id=eq.' + owner + '&select=id,name,paid')) || []).map(c => [c.id, c]));
  const jobIds = [...new Set(posts.map(p => p.job_id).filter(Boolean))];
  const jobs = jobIds.length ? Object.fromEntries(((await db('phone_jobs?id=in.(' + jobIds.join(',') + ')&select=id,status,result')) || []).map(j => [j.id, j])) : {};
  return posts.filter(p => pages[p.account_id]).map(p => {
    const a = pages[p.account_id], c = camps[p.campaign_id], j = jobs[p.job_id];
    return { ...p, page: a.name, phone_no: a.phone_no, brand: a.brand, campaign: c ? c.name : null, paid: !!(c && c.paid),
      phone: j ? (j.status === 'done' ? (((j.result || {}).notFound || []).includes(a.phone_no) ? 'phone not connected' : 'on the phone') : j.status === 'failed' ? 'didn’t reach the phone' : 'on its way') : null };
  });
}

// finished videos in My Assets
async function listClips(owner) {
  const base = String(process.env.SUPABASE_URL || '').replace(/\/$/, ''), key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const r = await fetch(base + '/storage/v1/object/list/assets', { method: 'POST', headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prefix: owner + '/', limit: 200, sortBy: { column: 'created_at', order: 'desc' } }), signal: AbortSignal.timeout(10000) });
  const files = r.ok ? await r.json() : [];
  // the names people gave them in My Assets ("Light The Fire"), by video link
  const named = {}, extra = {};
  try { for (const a of (await db('assets?user_id=eq.' + owner + '&select=name,tool,url:data->>videoUrl,caption:data->>caption,ctype:data->>type&order=created_at.desc&limit=400')) || []) if (a.url && !named[a.url]) { named[a.url] = (a.tool ? a.tool + ' · ' : '') + a.name; extra[a.url] = { caption: a.caption || null, type: a.ctype || null }; } } catch (e) {}
  return files.filter(f => f && f.name && /\.(mp4|mov|webm)$/i.test(f.name) && !/^transcribe-/.test(f.name)).slice(0, 120)
    .map(f => { const url = base + '/storage/v1/object/public/assets/' + owner + '/' + f.name;
      const fallback = (/^lyricvideo-/.test(f.name) ? 'Lyric video ' : /^clip-/.test(f.name) ? 'Custom clip ' : /^broll-/.test(f.name) ? 'B-roll ' : 'Video ') + (f.created_at ? f.created_at.slice(5, 10) : '');
      return { url, name: String(named[url] || fallback).slice(0, 60), created_at: f.created_at, ...(extra[url] || {}) }; });
}

// clips a page already got through the Phone Bridge, so the planner doesn't repeat them
async function sentByAccount(owner, urls) {
  const out = {};
  if (!urls.length) return out;
  const rows = (await db('phone_jobs?owner_id=eq.' + owner + '&status=neq.failed&targets=not.is.null&video_url=in.(' + urls.map(u => '"' + u.replace(/"/g, '') + '"').map(enc).join(',') + ')&select=video_url,targets')) || [];
  for (const r of rows) for (const list of Object.values(r.targets || {})) for (const a of list || []) if (a && a.id) (out[a.id] = out[a.id] || []).push(r.video_url);
  return out;
}

// a link-in-bio for each page in a campaign: studiosound.ai/go/<code> counts taps, then opens the campaign link
async function ensureLinks(owner, campaignId, accountIds) {
  if (!accountIds.length) return;
  const have = new Set(((await db('campaign_links?campaign_id=eq.' + campaignId + '&select=account_id')) || []).map(l => l.account_id));
  const rows = accountIds.filter(id => !have.has(id)).map(id => ({ code: crypto.randomBytes(5).toString('base64url').replace(/[-_]/g, 'x').slice(0, 7), owner_id: owner, campaign_id: campaignId, account_id: id }));
  if (rows.length) await db('campaign_links', { method: 'POST', body: rows });
}
