import { randomUUID } from 'node:crypto';
import { workspaceAccess, canAct, managerDenied } from './workspace.js';

// Signed upload for a full-control manager working in an artist's Workspace: the file lands in the ARTIST's folder
// (their mastering jobs, covers, clips and lyric videos stay theirs), which the manager's own login can't write to.
// The artist's own browser keeps uploading directly; this is only used while acting as an artist.
// POST { bucket:'assets'|'mastering', name, ext? } -> { bucket, path, token, publicUrl? }
//   assets:    <artist id>/<name>            (name: letters, digits, _ - . / ; upsert)
//   mastering: <artist id>/<uuid>/mix.<ext>  (the layout api/master.js expects)
const EXT = /^(wav|aif|aiff|flac|mp3|m4a|ogg)$/;

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
    const w = await workspaceAccess(req);
    if (!w.ok) return res.status(w.status).json({ error: 'Sign in to Studio Sound.' });
    if (!canAct(w)) return res.status(403).json({ error: managerDenied });
    const b = req.body || {};
    let path;
    if (b.bucket === 'mastering') {
      const ext = String(b.ext || '').toLowerCase();
      if (!EXT.test(ext)) return res.status(400).json({ error: 'Use a WAV, AIFF, FLAC, MP3, M4A or OGG file.' });
      path = w.accountId + '/' + randomUUID() + '/mix.' + ext;
    } else if (b.bucket === 'assets') {
      const name = String(b.name || '').replace(/[^A-Za-z0-9_./-]/g, '').replace(/\.\.+/g, '.').replace(/^\/+/, '').slice(0, 120);
      if (!name || !/\.[a-z0-9]{2,5}$/i.test(name)) return res.status(400).json({ error: 'Bad file name.' });
      path = w.accountId + '/' + name;
    } else return res.status(400).json({ error: 'Unknown storage.' });
    const base = process.env.SUPABASE_URL.replace(/\/$/, ''), key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const r = await fetch(base + '/storage/v1/object/upload/sign/' + b.bucket + '/' + path, { method: 'POST',
      headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', ...(b.bucket === 'assets' ? { 'x-upsert': 'true' } : {}) },
      body: '{}', signal: AbortSignal.timeout(10000), redirect: 'error' });
    const d = await r.json().catch(() => ({}));
    const token = d && typeof d.url === 'string' ? new URL(d.url, base).searchParams.get('token') : null;
    if (!r.ok || !token) { console.error('workspace-upload sign', r.status, JSON.stringify(d).slice(0, 160)); return res.status(503).json({ error: 'The upload couldn’t start. Try again.' }); }
    return res.json({ bucket: b.bucket, path, token, ...(b.bucket === 'assets' ? { publicUrl: base + '/storage/v1/object/public/assets/' + path } : {}) });
  } catch (e) {
    console.error('workspace-upload', e && e.message);
    return res.status(503).json({ error: 'The upload couldn’t start. Try again.' });
  }
}
