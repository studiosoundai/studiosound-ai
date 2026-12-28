// Social posting for the Artist Workspace through bundle.social: Instagram, Facebook, Threads, YouTube (Shorts) and TikTok.
// bundle.social holds the platform app approvals and the artists' social logins, and bills by post volume (not per connected
// account). Each artist gets one bundle.social team per destination (fan page / own page), created the first time they
// connect; a team holds one account per network. We store only the team id (workspace_social_profiles.profile_id).
// Env: BUNDLE_SOCIAL_API_KEY (organization API key)

import { db } from './_watch.js';

export const PLATFORMS = ['instagram', 'facebook', 'threads', 'youtube', 'tiktok'];
export const CLIP_PLATFORMS = ['instagram', 'facebook', 'youtube', 'tiktok'];   // Reels, Facebook Reels, YouTube Shorts, TikTok
export const DESTINATIONS = ['artist_fan_page', 'artist_own_page'];
export const socialReady = () => !!process.env.BUNDLE_SOCIAL_API_KEY;
const API = 'https://api.bundle.social/api/v1/';
const SITE = (process.env.SITE_URL || 'https://studiosound.ai').replace(/\/$/, '');
export const TYPE = { instagram: 'INSTAGRAM', facebook: 'FACEBOOK', threads: 'THREADS', youtube: 'YOUTUBE', tiktok: 'TIKTOK' };
const FROM_TYPE = Object.fromEntries(Object.entries(TYPE).map(([k, v]) => [v, k]));
const POST_HOSTS = {
  instagram: ['instagram.com', 'www.instagram.com'],
  facebook: ['facebook.com', 'www.facebook.com', 'm.facebook.com', 'fb.com', 'fb.watch'],
  threads: ['threads.net', 'www.threads.net', 'threads.com', 'www.threads.com'],
  youtube: ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'],
  tiktok: ['tiktok.com', 'www.tiktok.com', 'vm.tiktok.com'],
};
const fail = (message, status = 502) => Object.assign(new Error(message), { httpStatus: status });
const safeId = v => typeof v === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(v) ? v : null;

export async function bs(path, { method = 'GET', body } = {}) {
  const headers = { 'x-api-key': process.env.BUNDLE_SOCIAL_API_KEY, Accept: 'application/json' };
  if (body) headers['Content-Type'] = 'application/json';
  const r = await fetch(API + path, { method, headers, body: body ? JSON.stringify(body) : undefined, redirect: 'error', signal: AbortSignal.timeout(25000) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    if (r.status !== 404) console.error('bundle.social', method, path.split('?')[0], r.status, JSON.stringify(d).slice(0, 240));
    if (r.status === 402) throw fail('That needs a higher bundle.social plan.', 402);
    if (r.status === 401 || r.status === 403) throw fail('Social posting isn’t set up yet.', 503);
    if (r.status === 404) throw Object.assign(fail('Not found.', 404), { notFound: true });
    if (r.status === 429) throw fail('The social service is busy. Try again in a minute.', 429);
    throw Object.assign(fail('The social service didn’t confirm that. Try again.'), { rejected: r.status === 400 || r.status === 422 });
  }
  return d;
}

// The artist's team for one destination: stored, or created now.
export async function profileFor(owner, destination, artistName) {
  const stored = await storedProfile(owner, destination);
  if (stored) return stored;
  const name = String(artistName || 'StudioSound artist').slice(0, 60) + (destination === 'artist_fan_page' ? ' · fan page' : ' · artist page');
  const team = await bs('team/', { method: 'POST', body: { name } });
  const teamId = safeId(team && team.id);
  if (!teamId) throw fail('Couldn’t set up social posting for this artist.');
  // first writer wins if two tabs raced; use whatever is stored afterwards
  await db('workspace_social_profiles?on_conflict=owner_id,destination', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' }, body: { owner_id: owner, destination, profile_id: teamId } });
  return (await storedProfile(owner, destination)) || teamId;
}
export async function storedProfile(owner, destination) {
  const [row] = await db('workspace_social_profiles?owner_id=eq.' + encodeURIComponent(owner) + '&destination=eq.' + destination + '&select=profile_id');
  return (row && safeId(row.profile_id)) || null;
}

// Connected accounts in a team: [{ platform, id, label }]
export async function channels(teamId) {
  if (!safeId(teamId)) return [];
  let team; try { team = await bs('team/' + teamId); } catch (e) { if (e.notFound) return []; throw e; }
  return (team.socialAccounts || []).filter(a => FROM_TYPE[a.type] && a.id && !a.deletedAt && !a.deleteOn)
    .map(a => ({ platform: FROM_TYPE[a.type], id: a.id, label: a.username ? '@' + String(a.username).replace(/^@/, '') : (a.displayName || a.userDisplayName || FROM_TYPE[a.type]) }));
}

// Disconnect one platform from the artist's team (bundle.social also takes it off any scheduled posts)
export async function disconnectAccount(teamId, platform) {
  if (!safeId(teamId) || !PLATFORMS.includes(platform)) throw fail('Choose the account to disconnect.', 400);
  try { await bs('social-account/disconnect', { method: 'DELETE', body: { type: TYPE[platform], teamId } }); }
  catch (e) { if (!e.notFound) throw e; }   // already gone
  return true;
}

// bundle.social's hosted, StudioSound-branded connect page for one platform (it also handles picking the
// Facebook Page or YouTube channel).
export async function connectUrl(teamId, platform, redirect, artistName) {
  if (!PLATFORMS.includes(platform)) throw fail('Choose Instagram, Facebook, Threads, YouTube or TikTok.', 400);
  const body = { teamId, socialAccountTypes: [TYPE[platform]], redirectUrl: redirect, expiresIn: 30, logoUrl: SITE + '/studiosound-logo.png', language: 'en',
    goBackButtonText: 'Back to StudioSound', ...(artistName ? { userName: String(artistName).slice(0, 60) } : {}),
    ...(platform === 'instagram' ? { instagramConnectionMethod: 'INSTAGRAM' } : {}), hidePoweredBy: true };
  let d;
  try { d = await bs('social-account/create-portal-link', { method: 'POST', body }); }
  catch (e) { if (!e.rejected) throw e; delete body.hidePoweredBy; d = await bs('social-account/create-portal-link', { method: 'POST', body }); }   // plan without white-label
  let u; try { u = new URL(d.url); } catch (e) { throw fail('Couldn’t open the sign-in page.'); }
  if (u.protocol !== 'https:' || u.username || u.password || !(u.hostname === 'bundle.social' || u.hostname.endsWith('.bundle.social'))) throw fail('Couldn’t open the sign-in page.');
  return u.href;
}

// Direct connect (no bundle.social page): the artist goes straight to Instagram / TikTok / Facebook / Google / Threads
// login and comes back to studiosound.ai/social-connected.html, which finishes the Page or channel pick in our own UI.
const OAUTH_HOSTS = ['instagram.com', 'facebook.com', 'tiktok.com', 'accounts.google.com', 'threads.net', 'threads.com', 'bundle.social'];
export const oauthHostOk = h => OAUTH_HOSTS.some(d => h === d || h.endsWith('.' + d));
export async function connectDirect(teamId, platform, redirect, { igViaFacebook = false } = {}) {
  if (!PLATFORMS.includes(platform)) throw fail('Choose Instagram, Facebook, Threads, YouTube or TikTok.', 400);
  const body = { type: TYPE[platform], teamId, redirectUrl: redirect,
    // Instagram through Facebook login unlocks collab invites (and needs the Instagram linked to a Facebook Page)
    ...(platform === 'instagram' ? { instagramConnectionMethod: igViaFacebook ? 'FACEBOOK' : 'INSTAGRAM', ...(igViaFacebook ? { withBusinessScope: true, disableAutoLogin: true } : {}) } : {}),
    // Facebook: ask for Meta's business scopes too, so Pages owned through a business portfolio show up,
    // and don't silently reuse whichever Facebook account is already logged in on the phone
    ...(platform === 'facebook' ? { withBusinessScope: true, disableAutoLogin: true } : {}),
    // Instagram and Facebook: also ask for messages, so Lil can answer DMs and comment-to-DM works
    ...(platform === 'instagram' || platform === 'facebook' ? { withMessagingScope: true } : {}) };
  const d = await bs('social-account/connect', { method: 'POST', body });
  let u; try { u = new URL(d.url); } catch (e) { throw fail('Couldn’t open the sign-in page.'); }
  if (u.protocol !== 'https:' || u.username || u.password || !oauthHostOk(u.hostname)) throw fail('Couldn’t open the sign-in page.');
  return u.href;
}
// After the login: does this account still need its Facebook Page / YouTube channel picked?
export async function connectState(teamId, platform) {
  if (!safeId(teamId) || !PLATFORMS.includes(platform)) return { connected: false, channels: [] };
  let d; try { d = await bs('social-account/by-type?type=' + TYPE[platform] + '&teamId=' + encodeURIComponent(teamId)); } catch (e) { if (e.notFound || e.rejected) return { connected: false, channels: [] }; throw e; }   // 400 'Team does not have a … account'
  const acct = d && (d.socialAccount || d) || {};
  if (!acct.id) return { connected: false, channels: [] };
  const list = (Array.isArray(acct.channels) ? acct.channels : []).map(c => ({
    id: String(c.id || c.channelId || ''), label: String(c.name || c.displayName || c.username || c.title || 'Account').slice(0, 80),
    handle: c.username ? '@' + String(c.username).replace(/^@/, '') : '', avatar: typeof c.avatarUrl === 'string' ? c.avatarUrl : (typeof c.avatar === 'string' ? c.avatar : ''),
  })).filter(c => c.id);
  const picked = acct.channelId || (acct.channel && acct.channel.id) || null;
  const label = acct.username ? '@' + String(acct.username).replace(/^@/, '') : (acct.displayName || '');
  return { connected: true, label, picked: picked ? String(picked) : null, channels: list };
}
export async function setChannel(teamId, platform, channelId) {
  if (!['facebook', 'instagram', 'youtube'].includes(platform)) throw fail('That account doesn’t need a page picked.', 400);
  if (typeof channelId !== 'string' || !channelId || channelId.length > 120) throw fail('Pick a page.', 400);
  await bs('social-account/set-channel', { method: 'POST', body: { type: TYPE[platform], teamId, channelId } });
  return true;
}

export const mediaType = url => /\.(mp4|mov|m4v|webm)(\?|$)/i.test(url) ? 'video' : 'image';
export const ytTitle = caption => (String(caption).split(/\r?\n/).find(l => l.trim()) || 'New music').trim().slice(0, 90);

async function upload(teamId, url) {
  const d = await bs('upload/from-url', { method: 'POST', body: { teamId, url } });
  if (!d || typeof d.id !== 'string' || !d.id || d.id.length > 80) throw fail('The social service couldn’t take the media.');
  return d.id;
}
// The cover image goes up the same way; platforms take the hosted url bundle.social hands back as their `thumbnail`
async function uploadCover(teamId, url) {
  const d = await bs('upload/from-url', { method: 'POST', body: { teamId, url } });
  return d && typeof d.url === 'string' && /^https:\/\//.test(d.url) ? d.url : null;
}
// Per-platform options: videos go out as Reels on Instagram and Facebook, as Shorts on YouTube.
// ai: realistic AI images, video or audio get the platform's own AI label, never anything in the caption:
// Instagram isAiGenerated (any post), Facebook isAiGenerated (Reels; photo posts get it right after they publish, see check),
// TikTok isAiGenerated, YouTube containsSyntheticMedia.
// cover: for videos, { thumb } (an image) and/or { offset } (ms into the video). Instagram and TikTok take either, Facebook an image;
// YouTube Shorts don't take a custom thumbnail, so YouTube keeps its own pick.
function platformData(platform, caption, uploadIds, video, collaborators, ai, cover = {}) {
  const text = caption;
  const collab = String(collaborators || '').split(',').filter(Boolean).slice(0, 3);   // Instagram Collab: invited accounts accept in the app
  const frame = video ? (cover.thumb ? { thumbnail: cover.thumb } : Number.isFinite(cover.offset) ? { thumbnailOffset: cover.offset } : {}) : {};
  if (platform === 'instagram') return { type: video ? 'REEL' : 'POST', text, uploadIds, ...(video ? { shareToFeed: true } : {}), ...(collab.length ? { collaborators: collab } : {}), ...(ai ? { isAiGenerated: true } : {}), ...frame };
  if (platform === 'facebook') return { type: video ? 'REEL' : 'POST', text, uploadIds, ...(video && cover.thumb ? { thumbnail: cover.thumb } : {}), ...(ai && video ? { isAiGenerated: true } : {}) };
  if (platform === 'youtube') return { type: 'SHORT', text: ytTitle(caption) + ' #Shorts', description: caption, uploadIds, privacy: 'PUBLIC', madeForKids: false, ...(ai ? { containsSyntheticMedia: true } : {}) };
  if (platform === 'tiktok') return { type: video ? 'VIDEO' : 'IMAGE', text, uploadIds, privacy: 'PUBLIC_TO_EVERYONE', ...(ai ? { isAiGenerated: true } : {}), ...frame };
  return { text, uploadIds };   // threads
}
// One post (one or more platforms). referenceKey makes a retry find the first attempt instead of posting twice.
async function createPost({ teamId, referenceKey, caption, media_url, extra_media, due_at, platforms, collaborators, ai, cover_url, cover_offset_ms }) {
  try { const existing = await bs('post/reference-key/' + encodeURIComponent(referenceKey)); if (existing && existing.id) return existing; } catch (e) { if (!e.notFound) throw e; }
  const all = media_url ? [media_url, ...(Array.isArray(extra_media) ? extra_media.slice(0, 9) : [])] : [];
  const video = all.length === 1 && mediaType(media_url) === 'video';   // several files = a carousel post
  const uploadIds = [];
  for (const u of all) uploadIds.push(await upload(teamId, u));   // in order: the carousel keeps the order they were added
  const cover = { offset: Number.isFinite(+cover_offset_ms) && cover_offset_ms !== null ? Math.max(0, Math.round(+cover_offset_ms)) : undefined };
  if (video && cover_url) { try { cover.thumb = await uploadCover(teamId, cover_url); } catch (e) { console.error('cover upload', e.message); } }   // the frame offset is the fallback
  const when = due_at && Date.parse(due_at) > Date.now() + 60000 ? new Date(due_at).toISOString() : new Date().toISOString();
  return bs('post/', { method: 'POST', body: { teamId, title: ytTitle(caption), referenceKey, postDate: when, status: 'SCHEDULED',
    socialAccountTypes: platforms.map(p => TYPE[p]), data: Object.fromEntries(platforms.map(p => [TYPE[p], platformData(p, caption, uploadIds, video, collaborators, ai, cover)])) } });
}

// Submit an approved post. Returns { provider_id, status, public_url }
export async function schedule(post) {
  const teamId = await storedProfile(post.owner_id, post.destination);
  if (!teamId) throw fail('Connect the account first.', 409);
  const d = await createPost({ teamId, referenceKey: 'ss-post-' + post.id, caption: post.caption, media_url: post.media_url, extra_media: post.extra_media, due_at: post.due_at, platforms: [post.platform], collaborators: post.collaborators, ai: !!post.ai, cover_url: post.cover_url, cover_offset_ms: post.cover_offset_ms });
  return receipt(d, post);
}
// One clip to several platforms at once (Reels + Facebook Reels + Shorts + TikTok). targets: [{ platform, id }]
export async function scheduleClip({ key, caption, media_url, due_at, targets, owner, destination, ai }) {
  const teamId = await storedProfile(owner, destination);
  if (!teamId) throw fail('Connect the accounts first.', 409);
  const d = await createPost({ teamId, referenceKey: 'ss-clip-' + key, caption, media_url, due_at, platforms: targets.map(t => t.platform), ai: !!ai });
  return Object.fromEntries(targets.map(t => [t.platform, receipt(d, { platform: t.platform })]));
}
// Cancel a post that hasn't gone out yet.
export async function cancel(providerId) {
  if (!safeId(providerId)) return false;
  try { await bs('post/' + providerId, { method: 'DELETE' }); } catch (e) { if (!e.notFound) throw e; }
  return true;
}
export async function check(post) {
  if (!safeId(post.provider_id)) return null;
  const p = await bs('post/' + post.provider_id), r = receipt(p, post);
  // Facebook photo posts take the AI label only once they're up: add it the moment we see it published
  if (r.status === 'published' && post.status !== 'published' && post.platform === 'facebook' && post.ai && mediaType(post.media_url || '') !== 'video') {
    try { await facebookAiLabel(post, p); } catch (e) { console.error('facebook ai label', e.message); await aiLabelReminder(post, r.public_url).catch(() => {}); }
  }
  return r;
}
async function facebookAiLabel(post, p) {
  const teamId = await storedProfile(post.owner_id, post.destination);
  const ext = (p.externalData && p.externalData[TYPE.facebook]) || {};
  const postId = ext.id || ext.postId;
  if (!teamId || !postId) throw fail('No Facebook post id yet.');
  await bs('misc/facebook/post', { method: 'PATCH', body: { teamId, postId: String(postId), isAiGenerated: true } });
}
// the label didn't take: Lil reminds the artist to switch it on in the Facebook app (nothing is added to the caption)
async function aiLabelReminder(post, url) {
  const { saveMessage } = await import('./_crew.js');
  await saveMessage(post.owner_id, 'ai-label-' + post.id, 'assistant', 'app',
    `Your Facebook post${url ? ' (' + url + ')' : ''} uses AI-made visuals, and Facebook didn’t take its AI label from us. Open the post in the Facebook app, tap the three dots, then Edit, and turn on the AI label. Nothing needs to change in the caption.`, 'alert');
}
export function receipt(p, post) {
  if (!p || !safeId(p.id)) throw fail('The social service didn’t return the post.');
  const type = TYPE[post.platform], err = p.errors && p.errors[type], ext = p.externalData && p.externalData[type];
  let status = 'processing', public_url = null;
  if (p.status === 'DELETED') status = 'cancelled';
  else if (err || (p.status === 'ERROR' && !(ext && ext.permalink))) status = 'failed';
  else if (p.status === 'POSTED' || (ext && ext.permalink)) {
    try { const u = new URL(ext && ext.permalink); if (u.protocol === 'https:' && POST_HOSTS[post.platform].includes(u.hostname)) public_url = u.href; } catch (e) {}
    status = 'published';
  } else if (p.status === 'REVIEW') status = 'provider_review';
  else if (p.status === 'SCHEDULED' || p.status === 'DRAFT') status = 'scheduled';
  return { provider_id: p.id, status, public_url };
}
