// Stop One artist pages (Framer CMS) — release-day switch, from StudioSound.
// The Stop One artist pages are one Framer CMS collection (Artist Name, Slug, Content, Song Title, Release Type,
// Hero Image, ...). On release morning the crew cron asks this function to point an artist's row at the new release,
// then publish the site — but only if nothing else is waiting to be published in Framer (a publish ships every pending
// change in the project). If something else is pending, the row is updated and the Stop One team is told to publish.
//
// GET  ?inspect=1  -> founders/cron only, read-only: collection names, field names/types and the artist page slugs
// GET  ?inspect=1&slug=…&song=…  -> also a read-only preview of what release day would change on that page (no writes)
// POST { action:'preview'|'swap', slug, song, releaseType?, cover?, hero?, motion? (mp4 loop for Hero Motion Cover) }  -> what changes / the result
//   Auth: Authorization: Bearer CRON_SECRET (the crew cron) or a signed-in founder (FOUNDER_EMAILS).
// Env: FRAMER_API_KEY (from the Framer project's Site Settings), FRAMER_PROJECT_URL (optional),
//      FRAMER_ARTIST_COLLECTION (optional; default: the collection with "Artist Name" and "Song Title" fields)
// ESM on purpose: framer-api is an ES module (Node 22+). Other functions call this one over HTTP.
import { connect } from 'framer-api';

const PROJECT = process.env.FRAMER_PROJECT_URL || 'https://framer.com/projects/Unlimited-Flows--XEjNjhBVbgFQIiBFk5p4-cc2Kf';
const norm = s => String(s || '').trim().toLowerCase();
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
let inspectCache = null;

async function withFramer(fn) {
  if (!process.env.FRAMER_API_KEY) throw Object.assign(new Error('Framer isn’t connected yet.'), { status: 503 });
  const framer = await connect(PROJECT, process.env.FRAMER_API_KEY);
  try { return await fn(framer); } finally { try { await framer.disconnect(); } catch (e) {} }
}
async function artistCollection(framer) {
  const cols = await framer.getCollections();
  const want = norm(process.env.FRAMER_ARTIST_COLLECTION);
  for (const c of cols) {
    if (want && norm(c.name) !== want) continue;
    const fields = await c.getFields();
    const names = fields.map(f => norm(f.name));
    if (want || (names.includes('song title') && (names.includes('artist name') || norm(c.slugFieldBasedOn) === 'artist name' || names.includes('content')))) return { collection: c, fields, all: cols };
  }
  return { collection: null, fields: [], all: cols };
}
function plan(fields, item, b) {
  const byName = n => fields.find(f => norm(f.name) === n);
  const song = byName('song title'), content = byName('content'), type = byName('release type'), hero = byName('hero image');
  const art = fields.find(f => f.type === 'image' && f !== hero && /cover|art|album/i.test(f.name));
  const motion = fields.find(f => f.type === 'file' && /motion|video|loop/i.test(f.name));
  const set = {}, before = {}, after = {};
  const put = (f, entry, shown) => { if (!f) return; set[f.id] = entry; const cur = item.fieldData[f.id]; before[f.name] = cur ? (typeof cur.value === 'object' && cur.value ? (cur.value.url || cur.value.id || '[set]') : cur.value) : null; after[f.name] = shown; };
  const text = (f, v) => f && (f.type === 'formattedText' ? { type: 'formattedText', value: '<p dir="auto">' + esc(v) + '</p>' } : { type: 'string', value: v });
  put(song, text(song, b.song), b.song);
  put(content, text(content, b.song + ' "Out Now"'), b.song + ' "Out Now"');
  if (type && type.type === 'enum') {
    const c = type.cases.find(x => norm(x.name) === norm(b.releaseType || 'Single'));
    if (c) put(type, { type: 'enum', value: c.id }, c.name);
  }
  if (hero && (b.hero || b.cover)) put(hero, { type: 'image', value: b.hero || b.cover }, b.hero || b.cover);
  if (art && b.cover) put(art, { type: 'image', value: b.cover }, b.cover);
  // Moving cover: swap in the new loop when there is one. Never cleared (no blank box) — without a new loop the current one stays and is flagged.
  if (motion && b.motion) put(motion, { type: 'file', value: b.motion }, b.motion);
  const motionKept = !!(motion && !b.motion && item.fieldData[motion.id] && item.fieldData[motion.id].value);
  if (motionKept) { before[motion.name] = '[set]'; after[motion.name] = '(unchanged: still the last song’s motion cover)'; }
  return { set, before, after, motionKept };
}
async function founder(req) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (!token || !process.env.SUPABASE_URL) return false;
  try {
    const r = await fetch(process.env.SUPABASE_URL + '/auth/v1/user', { headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + token } });
    const u = r.ok ? await r.json() : null;
    const founders = String(process.env.FOUNDER_EMAILS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
    return !!(u && u.email && founders.includes(String(u.email).toLowerCase()));
  } catch (e) { return false; }
}
const httpsUrl = v => { try { const u = new URL(v); return u.protocol === 'https:' ? u.href : null; } catch (e) { return null; } };

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const cron = process.env.CRON_SECRET && req.headers.authorization === 'Bearer ' + process.env.CRON_SECRET;
    if (req.method === 'GET' && req.query && 'inspect' in req.query) {
      if (!cron && !(await founder(req))) return res.status(401).json({ error: 'Not allowed' });
      const q = req.query;
      if (q.inspect === 'all') {   // founders: every collection's fields (with reference targets) and one page's values, read-only
        const data = await withFramer(async framer => {
          const cols = await framer.getCollections(), out = [];
          for (const c of cols) {
            const fields = await c.getFields(), items = await c.getItems();
            const pick = (typeof q.slug === 'string' && items.find(i => i.slug === q.slug)) || items[0];
            const val = v => !v ? null : typeof v.value === 'string' ? v.value.replace(/<[^>]+>/g, ' ').slice(0, 120) : Array.isArray(v.value) ? '[' + v.value.length + ' refs]' : v.value && typeof v.value === 'object' ? (v.value.url ? 'file/image' : JSON.stringify(v.value).slice(0, 80)) : v.value;
            out.push({ name: c.name, items: items.length, slugs: items.slice(0, 12).map(i => i.slug),
              fields: fields.map(f => ({ name: f.name, type: f.type, ...(f.collectionId ? { refersTo: (cols.find(x => x.id === f.collectionId) || {}).name || f.collectionId } : {}), ...(f.type === 'enum' ? { cases: f.cases.map(x => x.name) } : {}) })),
              sample: pick ? { slug: pick.slug, values: Object.fromEntries(fields.map(f => [f.name, val(pick.fieldData[f.id])])) } : null });
          }
          return { collections: out };
        });
        console.log('stopone-map ' + JSON.stringify(data));   // founder asked for this map from the Staff page; read in the logs to plan page updates
        return res.json(data);
      }
      if (typeof q.slug === 'string' && /^[a-z0-9-]{1,80}$/.test(q.slug) && typeof q.song === 'string' && q.song.trim() && q.song.length <= 120) {
        const preview = await withFramer(async framer => {
          const { collection, fields } = await artistCollection(framer);
          const item = collection && (await collection.getItems()).find(i => i.slug === q.slug);
          if (!item) return { slug: q.slug, found: false };
          const p = plan(fields, item, { song: q.song.trim(), releaseType: 'Single', cover: 'https://example.com/cover.jpg', hero: 'https://example.com/hero.jpg', motion: q.motion === '0' ? null : 'https://example.com/cover-motion.mp4' });
          return { slug: q.slug, found: true, collection: collection.name, before: p.before, after: p.after, motionKept: p.motionKept };
        });
        return res.json(preview);
      }
      if (inspectCache && Date.now() - inspectCache.at < 600000) return res.json(inspectCache.data);
      const data = await withFramer(async framer => {
        const { collection, fields, all } = await artistCollection(framer);
        const items = collection ? await collection.getItems() : [];
        return { connected: true, project: PROJECT.split('/projects/')[1] || null, collections: all.map(c => c.name),
          artistCollection: collection ? collection.name : null,
          fields: fields.map(f => ({ name: f.name, type: f.type, ...(f.type === 'enum' ? { cases: f.cases.map(c => c.name) } : {}) })),
          items: items.length, slugs: items.slice(0, 300).map(i => i.slug) };
      });
      inspectCache = { at: Date.now(), data };
      return res.json(data);
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
    if (!cron && !(await founder(req))) return res.status(401).json({ error: 'Not allowed' });
    const b = req.body || {};
    if (!['preview', 'swap'].includes(b.action)) return res.status(400).json({ error: 'Unknown action.' });
    if (typeof b.slug !== 'string' || !/^[a-z0-9-]{1,80}$/.test(b.slug) || typeof b.song !== 'string' || !b.song.trim() || b.song.length > 120)
      return res.status(400).json({ error: 'Send the artist page slug and the song title.' });
    const body = { song: b.song.trim(), releaseType: typeof b.releaseType === 'string' ? b.releaseType : 'Single', cover: httpsUrl(b.cover), hero: httpsUrl(b.hero), motion: httpsUrl(b.motion) };
    const out = await withFramer(async framer => {
      const { collection, fields } = await artistCollection(framer);
      if (!collection) throw Object.assign(new Error('Couldn’t find the artist pages collection in Framer.'), { status: 404 });
      const item = (await collection.getItems()).find(i => i.slug === b.slug);
      if (!item) throw Object.assign(new Error('No Stop One artist page with the slug “' + b.slug + '”.'), { status: 404 });
      const p = plan(fields, item, body);
      if (b.action === 'preview') return { slug: b.slug, collection: collection.name, before: p.before, after: p.after, motionKept: p.motionKept };
      const pending = await framer.getChangedPaths().catch(() => null);   // anything else waiting to be published?
      const otherWork = pending == null ? true : Array.isArray(pending) ? pending.length > 0 : Object.values(pending).some(v => Array.isArray(v) ? v.length > 0 : !!v);   // unknown -> don't publish
      await item.setAttributes({ fieldData: p.set });
      if (otherWork) return { slug: b.slug, updated: true, published: false, reason: 'other_changes_pending', motionKept: p.motionKept, after: p.after };
      const pub = await framer.publish();
      const hosts = await framer.deploy(pub.deployment.id);
      return { slug: b.slug, updated: true, published: true, motionKept: p.motionKept, hostnames: (hosts || []).map(h => h.hostname || h).slice(0, 5), after: p.after };
    });
    return res.json(out);
  } catch (e) {
    console.error('stopone-page', e && e.message);
    return res.status(e.status || 502).json({ error: e.status ? e.message : 'Framer didn’t answer. Try again.' });
  }
}
