import { workspaceAccess, canAct, managerDenied } from './workspace.js';
import { speak, LIL_VOICES, LIL_STYLES, styleOf } from './_voice.js';
import { thread, prefsOf } from './_crew.js';

// Voice for the Artist Workspace: talk to Lil Stoppp and hear him answer, and play the briefing aloud.
// POST { action:'listen', audio: dataURL }  -> { text }   (speech to text, up to about a minute)
// POST { action:'speak', text }             -> { audio: 'data:audio/mpeg;base64,...' } or { fallback:'browser' }
// Owner only, workspace accounts only. See _voice.js for the providers.

const AUDIO = /^data:audio\/(webm|mp4|ogg|mpeg|wav|x-m4a|aac)(;[^,]*)?;base64,([A-Za-z0-9+/=]+)$/;
const EXT = { webm: 'webm', mp4: 'mp4', ogg: 'ogg', mpeg: 'mp3', wav: 'wav', 'x-m4a': 'm4a', aac: 'aac' };

async function listen(dataUrl) {
  const m = AUDIO.exec(dataUrl || '');
  if (!m) throw Object.assign(new Error('Record again: that audio format isn’t supported.'), { status: 400 });
  const bytes = Buffer.from(m[3], 'base64');
  if (bytes.length < 800) throw Object.assign(new Error('That was too short. Tap, talk, then tap again to send.'), { status: 400 });
  if (bytes.length > 3_000_000) throw Object.assign(new Error('Keep it under a minute.'), { status: 413 });
  const models = [process.env.VOICE_STT_MODEL || 'gpt-transcribe', 'gpt-4o-mini-transcribe'];
  for (const model of [...new Set(models)]) {
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: 'audio/' + m[1] }), 'voice.' + EXT[m[1]]);
    form.append('model', model);
    form.append('prompt', 'An independent music artist talking to their studio assistant about releases, streams, playlists, merch, Zliing orders and StudioSound.');
    const r = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.OPENAI_API_KEY }, body: form, signal: AbortSignal.timeout(30000) });
    const d = await r.json().catch(() => ({}));
    if (r.ok && typeof d.text === 'string') return d.text.trim();
    console.error('voice listen', model, r.status, d.error && d.error.message);
    if (r.status !== 404 && r.status !== 400) break;   // only try the next model when this one isn't available
  }
  throw Object.assign(new Error('I couldn’t hear that. Try again or type it.'), { status: 502 });
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
  try {
    const w = await workspaceAccess(req);
    if (!w.ok) return res.status(w.status).json({ error: 'Voice is part of the Artist Workspace.' });
    if (!canAct(w)) return res.status(403).json({ error: managerDenied });
    const b = req.body || {};
    if (b.action === 'listen') {
      if (!process.env.OPENAI_API_KEY) return res.status(503).json({ error: 'Voice isn’t switched on yet.' });
      return res.json({ text: await listen(b.audio) });
    }
    if (b.action === 'speak') {
      const text = String(b.text || '').trim();
      if (!text || text.length > 1500) return res.status(400).json({ error: 'Nothing to read out.' });
      let style = 'fun';
      try { style = prefsOf(await thread(w.accountId)).lil_style; } catch (e) {}
      const mp3 = await speak(text, null, style);
      return res.json(mp3 ? { audio: 'data:audio/mpeg;base64,' + mp3.toString('base64') } : { fallback: 'browser' });
    }
    if (b.action === 'voices') return res.json({ current: process.env.VOICE_NAME || 'en-US-Chirp3-HD-Achird', voices: LIL_VOICES });
    if (b.action === 'style_preview') {   // hear Lil in one of his two styles
      const st = styleOf(b.style), S = LIL_STYLES[st];
      const mp3 = await speak(S.sample, null, st);
      return mp3 ? res.json({ audio: 'data:audio/mpeg;base64,' + mp3.toString('base64') }) : res.status(503).json({ error: 'Voice isn’t available right now.' });
    }
    if (b.action === 'preview') {   // hear a candidate voice for Lil
      if (!LIL_VOICES.includes(b.voice)) return res.status(400).json({ error: 'Pick one of the voices.' });
      const mp3 = await speak('What’s good, it’s Lil Stoppp. So WAVE drops January third. Kai’s wrapping the cover, Dev’s got your posts lined up, and Jules has the plan. We’re in good shape. Anything you need, just say it.', b.voice);
      return mp3 ? res.json({ audio: 'data:audio/mpeg;base64,' + mp3.toString('base64') }) : res.status(503).json({ error: 'That voice isn’t available right now.' });
    }
    return res.status(400).json({ error: 'Unknown action.' });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message });
    console.error('workspace-voice', e && e.message);
    return res.status(503).json({ error: 'Voice is unavailable right now.' });
  }
}
