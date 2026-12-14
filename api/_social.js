// Social posting for the Artist Workspace through Zernio (zernio.com): Instagram, Facebook, Threads and YouTube (Shorts).
// Zernio holds the Meta app approvals and the artists' social logins. Each artist gets their own Zernio profile per
// destination (fan page / own page), created automatically the first time they connect; we store only its id.
// Env: ZERNIO_API_KEY (Read & write, access to all profiles)

import { db } from './_watch.js';

export const PLATFORMS = ['instagram', 'facebook', 'threads', 'youtube'];
export const CLIP_PLATFORMS = ['instagram', 'facebook', 'youtube'];   // Reels, Facebook Reels, YouTube Shorts
export const DESTINATIONS = ['artist_fan_page', 'artist_own_page'];
export const socialReady = () => !!process.env.ZERNIO_API_KEY;
const API = 'https://zernio.com/api/v1/';
const POST_HOSTS = {
  instagram: ['instagram.com', 'www.instagram.com'],
  facebook: ['facebook.com', 'www.facebook.com', 'm.facebook.com', 'fb.com'],
  threads: ['threads.net', 'www.threads.net', 'threads.com', 'www.threads.com'],
  youtube: ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'],
};
const id = v => typeof v === 'string' ? v : (v && (v._id || v.id)) || '';
const fail = (message, status = 502) => Object.assign(new Error(message), { httpStatus: status });

async function z(path, { method = 'GET', body, idem } = {}) {
  const headers = { Authorization: 'Bearer ' + process.env.ZERNIO_API_KEY, Accept: 'application/json' };
  if (body) headers['Content-Type'] = 'application/json';
  if (idem) headers['Idempotency-Key'] = idem;
  const r = await fetch(API + path, { method, headers, body: body ? JSON.stringify(body) : undefined, redirect: 'error', signal: AbortSignal.timeout(20000) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { console.error('zernio', method, path.split('?')[0], r.status, JSON.stringify(d).slice(0, 200)); throw fail(r.status === 401 ? 'Social posting isn’t set up yet.' : 'The social service didn’t confirm that. Try again.', r.status === 401 ? 503 : 502); }
  return d;
}

// The artist's Zernio profile for one destination: stored, found by externalId, or created.
export async function profileFor(owner, destination, artistName) {
  const [row] = await db('workspace_social_profiles?owner_id=eq.' + encodeURIComponent(owner) + '&destination=eq.' + destination + '&select=profile_id');
  if (row && row.profile_id) return row.profile_id;
  const externalId = owner + ':' + destination;
  let profileId = '';
  try { const found = await z('profiles?externalId=' + encodeURIComponent(externalId)); profileId = id((found.profiles || [])[0]); } catch (e) { profileId = ''; }
  if (!profileId) {
    const name = String(artistName || 'StudioSound artist').slice(0, 60) + (destination === 'artist_fan_page' ? ' · fan page' : ' · artist page');
    const made = await z('profiles', { method: 'POST', body: { name, externalId, description: 'StudioSound Artist Workspace' }, idem: 'ss-profile-' + externalId });
    profileId = id(made.profile) || id(made);
  }
  if (!profileId) throw fail('Couldn’t set up social posting for this artist.');
  await db('workspace_social_profiles?on_conflict=owner_id,destination', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: { owner_id: owner, destination, profile_id: profileId } });
  return profileId;
}
export async function storedProfile(owner, destination) {
  const [row] = await db('workspace_social_profiles?owner_id=eq.' + encodeURIComponent(owner) + '&destination=eq.' + destination + '&select=profile_id');
  return (row && row.profile_id) || null;
}

// Linked accounts in a profile: [{ platform, id, label }]
export async function channels(profileId) {
  if (!profileId) return [];
  const d = await z('accounts?profileId=' + encodeURIComponent(profileId));
  return (d.accounts || []).filter(a => PLATFORMS.includes(a.platform) && a.isActive !== false && id(a) && (!a.profileId || id(a.profileId) === profileId))
    .map(a => ({ platform: a.platform, id: id(a), label: a.username ? '@' + String(a.username).replace(/^@/, '') : (a.displayName || a.name || a.platform) }));
}

// Zernio's sign-in link for one platform; Meta's screens handle the login and page choice.
export async function connectUrl(profileId, platform, redirect) {
  if (!PLATFORMS.includes(platform)) throw fail('Choose Instagram, Facebook, Threads or YouTube.', 400);
  const q = new URLSearchParams({ profileId, redirect_url: redirect });
  if (platform === 'instagram') q.set('loginMethod', 'instagram_login');
  const d = await z('connect/' + platform + '?' + q);
  let u; try { u = new URL(d.authUrl || d.url); } catch (e) { throw fail('Couldn’t open the sign-in page.'); }
  if (u.protocol !== 'https:' || u.username || u.password) throw fail('Couldn’t open the sign-in page.');
  return u.href;
}

export const mediaType = url => /\.(mp4|mov|m4v|webm)(\?|$)/i.test(url) ? 'video' : 'image';
export const ytTitle = caption => (String(caption).split(/\r?\n/).find(l => l.trim()) || 'New music').trim().slice(0, 90);
// Per-platform options: videos go out as Reels on Facebook, YouTube needs a title (vertical clips under 3 min become Shorts).
function target(platform, accountId, caption, video) {
  const t = { platform, accountId };
  if (platform === 'youtube') t.platformSpecificData = { title: ytTitle(caption) + (video ? ' #Shorts' : ''), visibility: 'public', madeForKids: false };
  if (platform === 'facebook' && video) t.platformSpecificData = { contentType: 'reel' };
  if (platform === 'instagram' && video) t.platformSpecificData = { shareToFeed: true };
  return t;
}

// Submit an approved post. Returns { provider_id, status, public_url }
export async function schedule(post) {
  const body = {
    content: post.caption,
    platforms: [target(post.platform, post.channel_id, post.caption, post.media_url && mediaType(post.media_url) === 'video')],
    ...(post.media_url ? { mediaItems: [{ type: mediaType(post.media_url), url: post.media_url }] } : {}),
    ...(post.due_at ? { scheduledFor: post.due_at, timezone: 'UTC' } : { publishNow: true }),
  };
  const d = await z('posts', { method: 'POST', body, idem: 'ss-post-' + post.id });
  return receipt(d, post);
}
// One clip to several platforms at once (Reels + Facebook Reels + Shorts). targets: [{ platform, id }]
export async function scheduleClip({ key, caption, media_url, due_at, targets }) {
  const body = { content: caption, mediaItems: [{ type: 'video', url: media_url }], scheduledFor: due_at, timezone: 'UTC',
    platforms: targets.map(t => target(t.platform, t.id, caption, true)) };
  const d = await z('posts', { method: 'POST', body, idem: 'ss-clip-' + key });
  return Object.fromEntries(targets.map(t => [t.platform, receipt(d, { platform: t.platform })]));
}
// Cancel a post that hasn't gone out yet.
export async function cancel(providerId) {
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(providerId || '')) return false;
  await z('posts/' + providerId, { method: 'DELETE' });
  return true;
}
export async function check(post) {
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(post.provider_id || '')) return null;
  return receipt(await z('posts/' + post.provider_id), post);
}
export function receipt(result, post) {
  const p = result && (result.post || result);
  const entry = p && (p.platforms || []).find(x => x.platform === post.platform);
  if (!id(p)) throw fail('The social service didn’t return the post.');
  const states = [entry && entry.status, p.status];
  let status = 'processing', public_url = null;
  if (states.includes('failed') || states.includes('error')) status = 'failed';
  else if (states.some(v => ['cancelled', 'canceled', 'deleted'].includes(v))) status = 'cancelled';
  else if (states.includes('pending_approval')) status = 'provider_review';
  else if (states.includes('published')) {
    try { const u = new URL(entry && entry.platformPostUrl); if (u.protocol === 'https:' && POST_HOSTS[post.platform].includes(u.hostname)) public_url = u.href; } catch (e) {}
    status = 'published';
  } else if (p.status === 'scheduled' || states.includes('scheduled')) status = 'scheduled';
  return { provider_id: id(p), status, public_url };
}
