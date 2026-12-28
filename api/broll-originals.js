import { accountUser, isOps, checkAndCount, refundUse, logGeneration } from './_usage.js';
import { db } from './_watch.js';

// StudioSound Originals: our own AI b-roll library (skylines, empty streets, cars with nobody around, smoke and light).
// Clips are made once, checked by the founder, then free for every artist in the b-roll picker.
//
// GET  /api/broll-originals?q=skyline        -> { clips:[{id,title,tags,shape,url,seconds}] }  (approved only; founder also sees pending)
// POST { action:'make', title, tags, shape, scene }   founder only: generate one clip, saved as pending
// POST { action:'review', id, status:'approved'|'rejected' }  founder only
// POST { action:'custom', scene, shape }   any artist: make their own clip (Premium 5 a month, then 5-clip packs), saved to their assets
//
// No people on purpose: empty scenes don't give away that they're AI the way faces and hands do.

const MODEL = () => process.env.ORIGINALS_VIDEO_MODEL || 'gemini-omni-1.1-flash';
// people: 'none' (default) | 'distant' (small, far away, no faces) | 'crowd' (from behind, silhouettes); animals only when asked (pets)
function style({ people = 'none', animals = false } = {}) {
  const who = people === 'distant' ? 'Any people are far away and small in the frame, seen from a distance, faces never visible or recognizable, no close-ups of people or hands. '
    : people === 'crowd' ? 'The crowd is seen from behind as silhouettes against the stage lights, no faces visible, no close-ups of people or hands. '
    : 'Absolutely no people, no faces, no hands, no silhouettes of people. ';
  return 'Cinematic music-video b-roll, shot on a professional cinema camera, natural film grain, realistic lighting, smooth camera movement, one continuous shot. '
    + who + (animals ? '' : 'No animals. ')
    + 'Never show real, named or famous people. No text, no signs with readable words, no logos, no brand names, badges, emblems or grille logos on any vehicle, all vehicles are custom unbranded designs. '
    + 'Ambient sound only, no dialogue, no music.';
}

export const config = { maxDuration: 300 };

export default async function handler(req, res) {
  try {
    const user = await accountUser(req);
    if (!user || user.denied) return res.status(401).json({ error: 'Sign in first.' });
    const founder = isOps(user.actor_email || user.email);   // b-roll review and making library clips: back office only

    if (req.method === 'GET') {
      const words = String(req.query.q || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 2);
      const rows = (await db('broll_originals?select=id,title,tags,shape,url,seconds,status,created_at,story,part&order=created_at.desc&limit=300'
        + (founder && req.query.all ? '&status=neq.rejected' : '&status=eq.approved'))) || [];
      const shape = req.query.shape === 'wide' ? 'wide' : req.query.shape === 'vertical' ? 'vertical' : '';
      const score = r => { const hay = (r.title + ' ' + r.tags + ' ' + (r.story || '')).toLowerCase(); return words.reduce((n, w) => n + (hay.includes(w) || hay.includes(w.replace(/s$/, '')) ? 1 : 0), 0); };
      let clips = rows.map(r => ({ ...r, _s: score(r) + (shape && r.shape === shape ? 0.5 : 0) }));
      if (words.length) {
        // a matching clip that belongs to a storyline brings the whole story with it
        const stories = new Set(clips.filter(c => c._s >= 1 && c.story).map(c => c.story));
        clips = clips.filter(c => c._s >= 1 || (c.story && stories.has(c.story)));
      }
      clips.sort((a, b) => b._s - a._s);
      return res.json({ clips: clips.map(({ _s, ...c }) => c) });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'GET or POST' });
    const b = req.body || {};

    if (b.action === 'custom') {
      const scene = String(b.scene || '').replace(/\s+/g, ' ').trim().slice(0, 500);
      if (scene.length < 8) return res.status(400).json({ error: 'Describe the scene in a few words, like “a rooftop in Chicago at night with string lights”.' });
      if (!process.env.GOOGLE_API_KEY) return res.status(503).json({ error: 'Custom clips aren’t set up yet.' });
      const use = await checkAndCount(req, 'custom_clip');
      if (!use.ok) return res.status(use.status || 402).json({ error: use.error, plan: use.plan, limit: use.limit, topup: use.topup });
      const shape = b.shape === 'wide' ? 'wide' : 'vertical';
      try {
        const v = await makeVideo(scene + ' ' + style({ people: 'distant', animals: true }), shape);
        const id = crypto.randomUUID();
        const url = await store(use.userId + '/clip-' + id + '.mp4', v);
        logGeneration(use.userId, 'custom_clip', { scene, shape }, { url }).catch(() => {});
        return res.json({ clip: { id, url, title: scene.slice(0, 60), shape } });
      } catch (e) {
        if (!use.founder) await refundUse(use.userId, 'custom_clip', use.credit, use.reservationId);
        if (e.status === 429) return res.status(503).json({ error: 'The clip studio is busy right now. Your clip wasn’t used up, try again in a little while.', busy: true });
        if (e.filtered) return res.status(422).json({ error: 'That scene got blocked by the video maker’s safety filter. Try describing it differently. Your clip wasn’t used up.' });
        console.error('custom clip', e.message);
        return res.status(502).json({ error: 'That clip didn’t come out. Your clip wasn’t used up, try again.' });
      }
    }

    if (!founder) return res.status(403).json({ error: 'Only the StudioSound team can add Originals.' });

    if (b.action === 'review') {
      if (!/^[0-9a-f-]{36}$/.test(b.id || '') || !['approved', 'rejected'].includes(b.status)) return res.status(400).json({ error: 'Pick a clip and approve or reject it.' });
      const [row] = (await db('broll_originals?id=eq.' + b.id, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: { status: b.status } })) || [];
      return res.json({ clip: row || null });
    }

    if (b.action !== 'make') return res.status(400).json({ error: 'Unknown action.' });
    const scene = String(b.scene || '').trim().slice(0, 900), title = String(b.title || '').trim().slice(0, 80);
    if (!scene || !title) return res.status(400).json({ error: 'Give the clip a title and a scene.' });
    const shape = b.shape === 'wide' ? 'wide' : 'vertical';
    if (!process.env.GOOGLE_API_KEY) return res.status(503).json({ error: 'Video generation isn’t set up.' });

    const prompt = scene + ' ' + style({ people: ['distant', 'crowd'].includes(b.people) ? b.people : 'none', animals: b.animals === true });
    let v;
    try { v = await makeVideo(prompt, shape); }
    catch (e) { return res.status(502).json({ error: 'Generation failed (' + (e.status || 'error') + ').', detail: String(e.detail || e.message).slice(0, 400) }); }
    const id = crypto.randomUUID();
    const url = await store('originals/' + id + '.mp4', v);
    const bytes = v.bytes;
    const tags = String(b.tags || '').toLowerCase().replace(/[^a-z0-9, ]/g, '').slice(0, 300);
    const [row] = (await db('broll_originals', { method: 'POST', headers: { Prefer: 'return=representation' }, body: { id, title, tags, shape, url, prompt, status: 'pending', seconds: b.seconds || null, story: b.story ? String(b.story).slice(0, 60) : null, part: Number.isInteger(b.part) ? b.part : null } })) || [];
    return res.json({ clip: row, mb: +(bytes.length / 1048576).toFixed(1) });
  } catch (e) {
    console.error('broll-originals', e.message);
    return res.status(500).json({ error: 'Something went wrong.' });
  }
}

async function makeVideo(prompt, shape) {
  const r = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GOOGLE_API_KEY },
    body: JSON.stringify({
      model: MODEL(), input: prompt, store: false, background: false, stream: false,
      response_format: { type: 'video', aspect_ratio: shape === 'wide' ? '16:9' : '9:16', resolution: '1080p' }
    })
  });
  const text = await r.text();
  if (!r.ok) {
    console.error('omni', r.status, text.slice(0, 300));
    const err = new Error('video ' + r.status); err.status = r.status; err.detail = text; err.filtered = /filtered|prohibited|safety/i.test(text); throw err;
  }
  const video = findVideo(JSON.parse(text));
  if (!video) { const err = new Error('no video'); err.detail = text.slice(0, 300); err.filtered = /filtered|prohibited|safety/i.test(text); throw err; }
  return { bytes: video.data ? Buffer.from(video.data, 'base64') : await download(video.uri), mime: video.mime || 'video/mp4' };
}
async function store(path, v) {
  const base = process.env.SUPABASE_URL.replace(/\/$/, ''), key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const up = await fetch(base + '/storage/v1/object/assets/' + path, { method: 'POST', headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': v.mime, 'x-upsert': 'true' }, body: v.bytes });
  if (!up.ok) { const t = await up.text(); throw new Error('upload ' + up.status + ' ' + t.slice(0, 120)); }
  return base + '/storage/v1/object/public/assets/' + path;
}

// the video sits in steps[].content[] (inline base64) or comes back as a file uri
function findVideo(o) {
  let found = null;
  (function walk(x) {
    if (found || !x || typeof x !== 'object') return;
    if ((x.type === 'video' || /^video\//.test(x.mime_type || x.mimeType || '')) && (x.data || x.uri)) { found = { data: x.data, uri: x.uri, mime: x.mime_type || x.mimeType }; return; }
    for (const v of Array.isArray(x) ? x : Object.values(x)) walk(v);
  })(o);
  return found;
}
async function download(uri) {
  const id = String(uri).match(/files\/([^/:?]+)/);
  const u = id ? 'https://generativelanguage.googleapis.com/v1beta/files/' + id[1] + ':download?alt=media' : uri;
  for (let i = 0; i < 30; i++) {
    const r = await fetch(u, { headers: { 'x-goog-api-key': process.env.GOOGLE_API_KEY } });
    if (r.ok) return Buffer.from(await r.arrayBuffer());
    await new Promise(s => setTimeout(s, 4000));
  }
  throw new Error('video download timed out');
}

