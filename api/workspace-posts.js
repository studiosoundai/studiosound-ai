import { db } from './_watch.js';
import { workspaceAccess } from './workspace.js';
import { PLATFORMS, DESTINATIONS, socialReady, profileFor, storedProfile, channels, connectUrl, schedule, check } from './_social.js';

// Dev's release posts (from the Black Flag pilot handoff): drafts, artist approval, scheduling to Instagram,
// Facebook or Threads through Zernio, and delivery status. Nothing is posted until the artist approves it.
// POST { action:'list', release }                                   -> { posts }
// POST { action:'channels', release, destination }                  -> { configured, channels:[{platform,id,label}] }
// POST { action:'connect', release, destination, platform }         -> { url } sign-in link (opens in a new tab)
// POST { action:'save', release, id, revision?, destination, platform, caption, media_url?, media_path?, due_at? }
// POST { action:'schedule', release, id, revision, channel_id, approved:true }
// POST { action:'check', release, id }
// GET  ?connected=1                                                  -> "connected, close this tab" page
// Owner only, workspace accounts only. Tables: sql/workspace-social.sql. Env: ZERNIO_API_KEY

const table = 'workspace_social_posts', returnRows = { Prefer: 'return=representation' };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SITE = (process.env.SITE_URL || 'https://studiosound.ai').replace(/\/$/, '');
const bad = (message, status = 400) => Object.assign(Error(message), { httpStatus: status });
function visible(row) {
  const { id, caption, platform, destination, due_at, media_url, media_path, status, public_url, channel_label, revision } = row;
  return { id, caption, platform, destination, due_at, media_url, media_path, status, public_url, channel_label, revision };
}
function values(b, owner) {
  if (!DESTINATIONS.includes(b.destination) || !PLATFORMS.includes(b.platform) || typeof b.caption !== 'string' || !b.caption.trim() || b.caption.length > 2200)
    throw bad('Choose where to post and write a caption up to 2,200 characters.');
  let media = '';
  if (b.media_url) { try { const u = new URL(b.media_url); if (u.protocol !== 'https:' || u.username || u.password || u.href.length > 2500) throw 0; media = u.href; } catch (e) { throw bad('Use a public https link to your image or video.'); } }
  if (b.due_at && !Number.isFinite(Date.parse(b.due_at))) throw bad('Choose a valid posting time.');
  const path = b.media_path || '';
  if (path && (typeof path !== 'string' || !path.startsWith(owner + '/') || !path.endsWith('.jpg') || !uuid.test(path.slice(owner.length + 1, -4)) || media)) throw bad('Attach your own cover or a public media link, not both.');
  return { destination: b.destination, platform: b.platform, caption: b.caption.trim(), media_url: media, media_path: path, due_at: b.due_at ? new Date(b.due_at).toISOString() : null };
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

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method === 'GET' && req.query && 'connected' in req.query) { res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.status(200).send(page('Account connected')); }
  try {
    if (req.method !== 'POST') throw bad('Use a workspace action.', 405);
    const w = await workspaceAccess(req);
    if (!w.ok) throw bad(w.reason === 'signin' ? 'Sign in to Studio Sound.' : 'Posting is part of the Artist Workspace.', w.status || 403);
    if (w.actingAs) throw bad('Only the artist can connect and approve their own posts.', 403);
    const b = req.body || {}, owner = w.accountId;
    if (typeof b.release !== 'string' || !b.release.length || b.release.length > 400) throw bad('Choose a release.');
    const key = Buffer.from(b.release, 'utf8').toString('base64url');   // never interpolate the release label into filters
    const scope = table + '?owner_id=eq.' + encodeURIComponent(owner) + '&release_key=eq.' + key;
    if (b.action === 'list') return res.json({ posts: ((await db(scope + '&order=created_at.desc&limit=100')) || []).map(visible) });
    if (b.action === 'channels' || b.action === 'connect') {
      if (!DESTINATIONS.includes(b.destination)) throw bad('Choose where to post.');
      if (!socialReady()) return b.action === 'channels' ? res.json({ configured: false, instagramOnly: false, channels: [] }) : res.status(409).json({ error: 'Social posting is being set up. Check back soon.' });
      if (b.action === 'channels') return res.json({ configured: true, instagramOnly: false, channels: await channels(await storedProfile(owner, b.destination)) });
      const profile = await profileFor(owner, b.destination, w.accountEmail);
      return res.json({ url: await connectUrl(profile, PLATFORMS.includes(b.platform) ? b.platform : 'instagram', SITE + '/api/workspace-posts?connected=1') });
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
    if (b.action === 'save') {
      if (post.status !== 'draft' || b.revision !== post.revision) throw bad('The draft changed. Refresh to review it.', 409);
      return res.json({ post: visible(await update('&status=eq.draft&revision=eq.' + post.revision, { ...values(b, owner), revision: post.revision + 1 })) });
    }
    if (!socialReady()) throw bad('Social posting is being set up. Check back soon.', 409);
    if (b.action === 'check') {
      if (['published', 'cancelled', 'failed', 'draft'].includes(post.status)) return res.json({ post: visible(post) });
      const fresh = await check(post);
      return res.json({ post: visible(fresh ? await update('&status=eq.' + post.status, fresh) : post) });
    }
    if (b.action !== 'schedule' || b.approved !== true) throw bad('Review and approve the saved draft first.');
    if (post.status !== 'draft') return res.json({ post: visible(post) });
    if (post.revision !== b.revision) throw bad('The draft changed. Review the latest version.', 409);
    if (post.due_at && Date.parse(post.due_at) < Date.now() + 60000) throw bad('Choose a time at least one minute from now, or clear the time to post right away.');
    if (post.platform === 'instagram' && !post.media_url && !post.media_path) throw bad('Instagram needs an image or video.');
    if (post.platform === 'threads' && Array.from(post.caption).length > 500) throw bad('Threads captions can be up to 500 characters.');
    const linked = (await channels(await storedProfile(owner, post.destination))).find(c => c.platform === post.platform && c.id === b.channel_id);
    if (!linked) throw bad('The connected account changed. Refresh and approve again.', 409);
    const media = await mediaLink(post);
    const held = await update('&status=eq.draft&revision=eq.' + post.revision, { status: 'submitting', channel_id: linked.id, channel_label: linked.label });
    let result;
    try { result = await schedule({ ...held, media_url: media }); } catch (e) { result = { status: 'unconfirmed' }; }
    return res.json({ post: visible(await update('&status=eq.submitting', result)) });
  } catch (e) {
    if (!e.httpStatus) console.error('workspace-posts', e && e.message);
    return res.status(e.httpStatus || 503).json({ error: e.httpStatus ? e.message : 'That didn’t go through. Refresh and check the post’s status.' });
  }
}
