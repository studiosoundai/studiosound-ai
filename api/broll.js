import { accountUser } from './_usage.js';

// B-roll search for lyric video backgrounds (and Dev's posts): royalty-free clips from Pixabay.
// GET /api/broll?q=city+night  -> { configured, hits:[{id, thumb, preview, url, width, height, duration, tags, by, page}] }
// Pixabay's rules: show where results come from, cache searches for 24h, keep under 100 requests a minute.
// The Pixabay key stays on the server (PIXABAY_API_KEY in Vercel). Without it the search hides itself.

const cache = new Map();   // warm-instance cache on top of the CDN cache
const DAY = 24 * 3600 * 1000;

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' });
  const key = process.env.PIXABAY_API_KEY;
  if (!key) return res.json({ configured: false, hits: [] });
  const user = await accountUser(req);
  if (!user || user.denied) return res.status(401).json({ error: 'Sign in to search b-roll.' });

  const q = String(req.query.q || '').replace(/[^\p{L}\p{N} '\-]/gu, ' ').trim().slice(0, 90);
  const orientation = req.query.shape === 'vertical' ? 'vertical' : req.query.shape === 'horizontal' ? 'horizontal' : '';
  const page = Math.min(5, Math.max(1, parseInt(req.query.page, 10) || 1));
  const ck = [q.toLowerCase(), orientation, page].join('|');
  const hit = cache.get(ck);
  if (hit && Date.now() - hit.at < DAY) return send(res, hit.body);

  const u = new URL('https://pixabay.com/api/videos/');
  u.searchParams.set('key', key);
  if (q) u.searchParams.set('q', q);
  u.searchParams.set('safesearch', 'true');
  u.searchParams.set('per_page', '24');
  u.searchParams.set('page', String(page));
  u.searchParams.set('order', q ? 'popular' : 'latest');
  try {
    const r = await fetch(u);
    if (r.status === 429) return res.status(429).json({ error: 'Too many searches right now. Try again in a minute.' });
    if (!r.ok) { console.error('pixabay', r.status); return res.status(502).json({ error: 'B-roll search is down. Try again soon.' }); }
    const data = await r.json();
    let hits = (data.hits || []).map(h => {
      const v = h.videos || {};
      // a size the browser can loop smoothly behind the lyrics: 1080p-ish, not 4K
      const pick = [v.medium, v.large, v.small].find(x => x && x.url && x.width <= 1920) || v.large || v.medium || v.small || v.tiny;
      if (!pick || !pick.url) return null;
      return {
        id: h.id, url: pick.url, width: pick.width, height: pick.height,
        preview: (v.tiny && v.tiny.url) || pick.url, thumb: (v.tiny && v.tiny.thumbnail) || pick.thumbnail || '',
        duration: h.duration, tags: h.tags || '', by: h.user || '', page: h.pageURL || ''
      };
    }).filter(Boolean);
    if (orientation === 'vertical') hits = hits.sort((a, b) => (b.height / b.width) - (a.height / a.width));
    const body = { configured: true, source: 'Pixabay', hits };
    cache.set(ck, { at: Date.now(), body });
    if (cache.size > 300) cache.delete(cache.keys().next().value);
    return send(res, body);
  } catch (e) {
    console.error('broll', e.message);
    return res.status(502).json({ error: 'B-roll search is down. Try again soon.' });
  }
}

function send(res, body) {
  res.setHeader('Cache-Control', 'private, max-age=86400');
  return res.json(body);
}
