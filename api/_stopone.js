// The Stop One Artist Portal (portal.stoponelinks.com) owns every Stop One artist page and its shows, and is the only
// thing that publishes them to Framer. The crew reaches it server to server: STUDIO_SOUND_CREW_KEY (the same random
// key in both Vercel projects) + the artist's verified StudioSound email, which must be an owner, manager or editor
// of the page in the portal. Portal side: app/api/studio-sound/crew/route.ts in studiosoundai/stop-one-artist-portal.
// Env: STUDIO_SOUND_CREW_KEY, STOPONE_PORTAL_URL (optional).

const BASE = () => (process.env.STOPONE_PORTAL_URL || 'https://portal.stoponelinks.com').replace(/\/$/, '');
export const portalReady = () => (process.env.STUDIO_SOUND_CREW_KEY || '').length >= 32;

async function call(method, email, body) {
  const url = BASE() + '/api/studio-sound/crew' + (method === 'GET' ? '?email=' + encodeURIComponent(email) : '');
  const r = await fetch(url, { method, redirect: 'error', signal: AbortSignal.timeout(method === 'GET' ? 12000 : 55000),
    headers: { 'x-studio-sound-key': process.env.STUDIO_SOUND_CREW_KEY, 'Content-Type': 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify({ email, ...body }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d.error || 'The Stop One portal didn’t answer.'), { status: r.status, body: d });
  return d;
}

// the artist's Stop One page(s); pick the one matching the Workspace artist name when they manage several
export async function portalPages(email) { return (await call('GET', email)).artists || []; }
export function pickPage(pages, artistName) {
  const n = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return pages.find(p => n(p.name) === n(artistName)) || (pages.length === 1 ? pages[0] : null);
}
// full answer (artists + why none are linked), and the 28-day page traffic for one linked page
export const portalLookup = email => call('GET', email);
export async function portalTraffic(email, artistId) {
  const url = BASE() + '/api/studio-sound/crew?email=' + encodeURIComponent(email) + '&traffic=' + encodeURIComponent(artistId);
  const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(25000), headers: { 'x-studio-sound-key': process.env.STUDIO_SOUND_CREW_KEY } });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d.error || 'The Stop One portal didn’t answer.'), { status: r.status });
  return d;
}
export const publicPageUrl = p => 'https://www.stoponeartists.com' + (p && p.publicPath ? p.publicPath : '/release/' + (p && p.slug || ''));
export const portalUpdate = (email, artistId, fields) => call('POST', email, { artistId, action: 'update_page', fields });
export const portalAddShow = (email, artistId, show) => call('POST', email, { artistId, action: 'add_show', show });

// short text for Lil: what's on the page right now
export function pageText(p) {
  if (!p) return '';
  const pg = p.page || {}, links = ['spotify_link', 'apple_music_link', 'youtube_link', 'tidal_link', 'amazon_music_link', 'deezer_link'].filter(k => pg[k]).map(k => k.replace(/_link$/, '').replace(/_/g, ' '));
  const shows = (p.shows || []).slice(0, 5).map(s => s.title + ' ' + String(s.starts_at).slice(0, 10) + ' at ' + s.venue + ', ' + s.city);
  return `Stop One page "${p.name}": current release "${pg.song_title || 'none'}" (${pg.release_type || '?'}); DSP links set: ${links.join(', ') || 'none'}; video: ${pg.visualizer_youtube_link ? 'set' : 'none'}; upcoming shows: ${shows.join('; ') || 'none'}${p.pendingReview ? '; a page update is already waiting on Stop One' : ''}.`;
}
