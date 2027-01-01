import crypto from 'node:crypto';
import { db, spotify, spotifyReady } from './_watch.js';
import { lock, unlock } from './_youtube.js';

// Stop One playlists: one playlist per artist, owned by Stop One's Spotify account (connected once by the team),
// shown as a player on the artist's Stop One page. Artists never sign in to Spotify.
// Spotify Web API (Feb 2026 paths): POST /me/playlists, PUT|POST /playlists/{id}/items, PUT /playlists/{id}/images.
// Rollout: founders and Staff until PLAYLISTS_PUBLIC=true (turn on once Spotify approves Business access).
// Tables: sql/stop-one-playlists.sql.
// Env: SPOTIFY_PLAYLIST_CLIENT_ID + SPOTIFY_PLAYLIST_CLIENT_SECRET = the "Stop One Artist Pages" Spotify app (Business tier),
// kept apart from the app behind release alerts (SPOTIFY_CLIENT_ID/SECRET, still used here for public catalog reads).

export const SCOPES = ['playlist-modify-public', 'playlist-modify-private', 'playlist-read-private', 'ugc-image-upload'];
const PL_ID = () => process.env.SPOTIFY_PLAYLIST_CLIENT_ID, PL_SECRET = () => process.env.SPOTIFY_PLAYLIST_CLIENT_SECRET;
export const playlistsReady = () => !!(PL_ID() && PL_SECRET() && spotifyReady());
export const baseUrl = req => 'https://' + String(req.headers['x-forwarded-host'] || req.headers.host || 'studiosound.ai').split(',')[0].trim();
export const redirectUri = req => baseUrl(req) + '/api/stop-one-playlist';
const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);

// ---------- signed state for the Spotify callback ----------
const key = () => crypto.createHash('sha256').update('spl|' + (process.env.YT_TOKEN_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '')).digest();
const sig = s => crypto.createHmac('sha256', key()).update('state|' + s).digest('base64url').slice(0, 32);
export function makeState(uid) {
  const body = Buffer.from(JSON.stringify({ u: uid, e: Date.now() + 15 * 60 * 1000, n: crypto.randomBytes(6).toString('hex') })).toString('base64url');
  return body + '.' + sig(body);
}
export function readState(state) {
  const [body, s] = String(state || '').split('.');
  if (!body || !s || sig(body) !== s) return null;
  try { const d = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); return d.e > Date.now() ? d.u : null; } catch (e) { return null; }
}
export function consentUrl(req, uid) {
  const p = new URLSearchParams({ client_id: PL_ID(), response_type: 'code', redirect_uri: redirectUri(req), scope: SCOPES.join(' '), state: makeState(uid), show_dialog: 'true' });
  return 'https://accounts.spotify.com/authorize?' + p.toString();
}

// ---------- the company account's tokens ----------
const basic = () => 'Basic ' + Buffer.from(PL_ID() + ':' + PL_SECRET()).toString('base64');
async function tokenCall(params) {
  const r = await fetch('https://accounts.spotify.com/api/token', { method: 'POST', signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: basic() }, body: new URLSearchParams(params).toString() });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) throw Object.assign(new Error('Spotify: ' + (d.error_description || d.error || r.status)), { code: d.error });
  return d;
}
export const exchangeCode = (code, req) => tokenCall({ grant_type: 'authorization_code', code, redirect_uri: redirectUri(req) });

let cache = null;   // { token, exp }
async function companyToken() {
  if (cache && Date.now() < cache.exp - 60000) return cache.token;
  const [row] = (await db('spotify_company_auth?id=eq.1&select=refresh_token')) || [];
  if (!row) throw Object.assign(new Error('Stop One’s Spotify account isn’t connected yet.'), { status: 409, httpStatus: 409 });
  const t = await tokenCall({ grant_type: 'refresh_token', refresh_token: unlock(row.refresh_token) });
  if (t.refresh_token) await db('spotify_company_auth?id=eq.1', { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: { refresh_token: lock(t.refresh_token) } });   // Spotify may rotate it
  cache = { token: t.access_token, exp: Date.now() + (t.expires_in || 3600) * 1000 };
  return cache.token;
}
async function api(method, path, body, raw) {
  const r = await fetch('https://api.spotify.com/v1/' + path, { method, signal: AbortSignal.timeout(20000),
    headers: { Authorization: 'Bearer ' + await companyToken(), 'Content-Type': raw ? 'image/jpeg' : 'application/json' },
    body: body == null ? undefined : raw ? body : JSON.stringify(body) });
  if (r.status === 204) return {};
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(r.status === 401 || r.status === 403 ? 'Spotify didn’t allow that. The team may need to reconnect Stop One’s Spotify.' : r.status === 429 ? 'Spotify is busy. Try again in a minute.' : 'Spotify didn’t take that (' + r.status + '). Try again.'), { status: r.status, httpStatus: 502 });
  return d;
}
export async function saveCompanyAuth(t, uid) {
  cache = { token: t.access_token, exp: Date.now() + (t.expires_in || 3600) * 1000 };
  const me = await api('GET', 'me').catch(() => ({}));
  await db('spotify_company_auth?id=eq.1', { method: 'DELETE' });
  await db('spotify_company_auth', { method: 'POST', headers: { Prefer: 'return=minimal' },
    body: { id: 1, refresh_token: lock(t.refresh_token), spotify_user_id: me.id || null, display_name: me.display_name || null, connected_by: uid, connected_at: new Date().toISOString() } });
  return me;
}
export async function companyInfo() {
  const [row] = (await db('spotify_company_auth?id=eq.1&select=spotify_user_id,display_name,connected_at').catch(() => null)) || [];
  return row || null;
}

// ---------- the artist's songs (public catalog, app token: no sign-in) ----------
export async function findArtist(name, spotifyId) {
  if (spotifyId && /^[A-Za-z0-9]{22}$/.test(spotifyId)) { const a = await spotify('artists/' + spotifyId).catch(() => null); if (a) return { id: a.id, name: a.name, image: ((a.images || [])[0] || {}).url || '' }; }
  const n = clean(name, 80); if (!n) return null;
  const d = await spotify('search?type=artist&limit=10&q=' + encodeURIComponent(n)).catch(() => null);
  const list = (d && d.artists && d.artists.items) || [];
  const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const a = list.find(x => norm(x.name) === norm(n)) || null;   // exact name only: never guess another artist
  return a ? { id: a.id, name: a.name, image: ((a.images || [])[0] || {}).url || '' } : null;
}
// every song the artist is on, newest release first (singles, EPs, albums, features), up to 100
export async function catalog(artistId) {
  const albums = [];
  for (let off = 0; off < 100; off += 50) {
    const d = await spotify(`artists/${artistId}/albums?include_groups=album,single,appears_on&limit=50&offset=${off}`).catch(() => null);
    const items = (d && d.items) || [];
    albums.push(...items);
    if (items.length < 50) break;
  }
  albums.sort((a, b) => String(b.release_date || '').localeCompare(String(a.release_date || '')));
  const out = [], seen = new Set();
  for (const al of albums.slice(0, 40)) {
    const d = await spotify(`albums/${al.id}/tracks?limit=50`).catch(() => null);
    for (const t of (d && d.items) || []) {
      if (!(t.artists || []).some(x => x.id === artistId)) continue;
      const k = String(t.name || '').toLowerCase().replace(/\s*[-(].*(remaster|sped up|slowed|instrumental|clean).*$/i, '').trim();
      if (seen.has(k)) continue;   // the same song on a single and an album: keep the newest
      seen.add(k);
      out.push({ uri: t.uri, name: t.name, album: al.name, year: String(al.release_date || '').slice(0, 4), image: ((al.images || []).slice(-1)[0] || {}).url || '', feature: al.album_group === 'appears_on' });
      if (out.length >= 100) return out;
    }
  }
  return out;
}

// ---------- create or update the artist's playlist on Stop One's account ----------
const uriOk = u => /^spotify:track:[A-Za-z0-9]{22}$/.test(String(u || ''));
export async function savePlaylist(owner, { artist, spotifyArtistId, uris, title, description }) {
  uris = [...new Set((Array.isArray(uris) ? uris : []).filter(uriOk))].slice(0, 100);
  if (uris.length < 3) throw Object.assign(new Error('Pick at least 3 songs.'), { status: 400, httpStatus: 400 });
  const name = clean(title, 100) || `${clean(artist, 60)} Essentials | Stop One`;
  const desc = clean(description, 280) || `The best of ${clean(artist, 60)}, updated with every new release. Curated by Stop One.`;
  const [row] = (await db(`stop_one_playlists?owner_id=eq.${encodeURIComponent(owner)}&select=playlist_id,playlist_url`)) || [];
  let id = row && row.playlist_id, url = row && row.playlist_url;
  if (id) {
    const live = await api('GET', `playlists/${id}?fields=id,external_urls`).catch(e => (e.status === 404 ? null : Promise.reject(e)));
    if (!live) id = null;   // deleted on Spotify: make a new one
  }
  if (!id) {
    const p = await api('POST', 'me/playlists', { name, description: desc, public: true });
    id = p.id; url = (p.external_urls && p.external_urls.spotify) || `https://open.spotify.com/playlist/${p.id}`;
  } else {
    await api('PUT', `playlists/${id}`, { name, description: desc, public: true });
  }
  await api('PUT', `playlists/${id}/items`, { uris });   // replaces the list in this order
  const now = new Date().toISOString();
  await db('stop_one_playlists?on_conflict=owner_id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: { owner_id: owner, artist_name: clean(artist, 120), spotify_artist_id: spotifyArtistId || null, playlist_id: id, playlist_url: url, track_uris: uris, updated_at: now } });
  return { id, url, name, count: uris.length };
}
// a small JPEG (base64, no header), Spotify's limit is 256 KB
export async function setCover(id, jpegBase64) {
  const b = String(jpegBase64 || '').replace(/^data:image\/jpeg;base64,/, '');
  if (!b || b.length > 256000 || !/^[A-Za-z0-9+/=]+$/.test(b)) return false;
  await api('PUT', `playlists/${id}/images`, b, true);
  return true;
}
export async function playlistFor(owner) {
  const [row] = (await db(`stop_one_playlists?owner_id=eq.${encodeURIComponent(owner)}&select=playlist_id,playlist_url,track_uris,auto_add,page_linked,updated_at,spotify_artist_id`).catch(() => null)) || [];
  return row || null;
}
export async function markPageLinked(owner, on) {
  await db(`stop_one_playlists?owner_id=eq.${encodeURIComponent(owner)}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: { page_linked: !!on } });
}
// release alerts found a new release: its songs go on top of the artist's playlist (skips songs already in it)
export async function addRelease(owner, albumId) {
  const pl = await playlistFor(owner);
  if (!pl || !pl.auto_add || !/^[A-Za-z0-9]{22}$/.test(String(albumId || ''))) return 0;
  const d = await spotify(`albums/${albumId}/tracks?limit=50`).catch(() => null);
  const have = new Set(pl.track_uris || []);
  const uris = ((d && d.items) || []).filter(t => !pl.spotify_artist_id || (t.artists || []).some(x => x.id === pl.spotify_artist_id)).map(t => t.uri).filter(u => uriOk(u) && !have.has(u)).slice(0, 20);
  if (!uris.length) return 0;
  await api('POST', `playlists/${pl.playlist_id}/items`, { uris, position: 0 });
  await db(`stop_one_playlists?owner_id=eq.${encodeURIComponent(owner)}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' },
    body: { track_uris: [...uris, ...(pl.track_uris || [])].slice(0, 200), updated_at: new Date().toISOString() } });
  return uris.length;
}
