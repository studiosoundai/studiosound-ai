import { checkAndCount, logGeneration } from './_usage.js';
import { alignLyrics } from './_lyric-align.js';

// Drop your song → the real lyrics WITH timing for auto-synced lyric videos.
// Audio arrives via a Supabase storage URL (uploaded client-side) to stay under serverless body limits.
//
// How the timing works (Dec 2026):
//   1. whisper-1 with WORD timestamps gives when each word is sung (it's the only OpenAI model that returns them;
//      whisper-1 shuts down Feb 26, 2027 — before then, swap in another word-timing source).
//   2. The newer transcription model (LYRICS_STT_MODEL, default gpt-transcribe) hears the words more accurately but
//      returns plain text only, so it's asked for response_format "json".
//   3. _lyric-align.js lines the accurate words (or the artist's own pasted lyrics) up with whisper's word times,
//      so every line starts the moment its first word is sung.
// Body: { audioUrl, language?, lyrics? }  lyrics = the artist's own lyrics, one line per line (optional, best results)
// Returns { lines:[{t,text}], duration, estimated, source:'pasted'|'heard' }

async function transcribe(blob, model, fields, language) {
  const form = new FormData();
  form.append('file', blob, 'song.mp3');
  form.append('model', model);
  for (const [k, v] of fields) form.append(k, v);
  if (language === 'Spanish') form.append('language', 'es');
  const r = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST', headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` }, body: form, signal: AbortSignal.timeout(110000),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error((d.error && d.error.message) || ('error ' + r.status)); e.status = r.status; throw e; }
  return d;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const gate = await checkAndCount(req, 'transcribe');
  if (!gate.ok) return res.status(gate.status).json({ error: gate.error, plan: gate.plan || null });

  const { audioUrl, language } = req.body || {};
  const pasted = typeof (req.body || {}).lyrics === 'string'
    ? req.body.lyrics.split('\n').map(l => l.trim()).filter(l => l && !/^\[.*\]$/.test(l)).slice(0, 400) : [];
  if (!audioUrl || !audioUrl.startsWith(process.env.SUPABASE_URL)) return res.status(400).json({ error: 'Invalid audio reference' });

  try {
    const audioRes = await fetch(audioUrl);
    if (!audioRes.ok) throw new Error('Could not fetch the uploaded audio');
    const audioBlob = await audioRes.blob();

    const textModel = process.env.LYRICS_STT_MODEL || 'gpt-transcribe';
    const [timed, heard] = await Promise.allSettled([
      transcribe(audioBlob, 'whisper-1', [['response_format', 'verbose_json'], ['timestamp_granularities[]', 'word'], ['timestamp_granularities[]', 'segment']], language),
      pasted.length >= 2 || textModel === 'whisper-1' ? Promise.resolve(null) : transcribe(audioBlob, textModel, [['response_format', 'json']], language),
    ]);
    const w = timed.status === 'fulfilled' ? timed.value : null;
    const h = heard.status === 'fulfilled' ? heard.value : null;
    if (timed.status === 'rejected') console.error('transcribe whisper-1', timed.reason && timed.reason.message);
    if (heard.status === 'rejected') console.error('transcribe', textModel, heard.reason && heard.reason.message);
    if (!w && !h) return res.status(400).json({ error: (timed.reason && timed.reason.message) || 'Transcription failed' });

    const duration = (w && w.duration) || (h && h.duration) || null;
    const words = w && Array.isArray(w.words) ? w.words.filter(x => x && typeof x.start === 'number' && String(x.word || '').trim()) : [];
    let lines = [], estimated = false, source = pasted.length >= 2 ? 'pasted' : 'heard';

    if (words.length >= 3) {
      lines = alignLyrics({ words, pasted: source === 'pasted' ? pasted : null, heardText: h && h.text, segments: (w && w.segments) || [], duration });
    } else if (w && Array.isArray(w.segments) && w.segments.length) {
      lines = w.segments.map(s => ({ t: Math.max(0, s.start - 0.1), text: String(s.text || '').trim() })).filter(l => l.text.length > 1);
    }
    if (!lines.length) {   // no timing at all: spread the words over the song so Manual Sync can fix it
      const text = source === 'pasted' ? pasted.join('\n') : String((h && h.text) || (w && w.text) || '');
      const parts = source === 'pasted' ? pasted : text.split(/(?<=[.!?])\s+|\n+/).map(x => x.trim()).filter(x => x.length > 1);
      const dur = Number(duration) || parts.length * 3.5;
      lines = parts.map((text, i) => ({ t: Math.round((i * dur / Math.max(1, parts.length)) * 10) / 10, text }));
      estimated = true;
    }
    if (!lines.length) return res.status(400).json({ error: 'Could not detect vocals in this track — is it an instrumental?' });

    logGeneration(gate.userId, 'transcribe', { language: language || 'auto', duration, source, words: words.length }, { lineCount: lines.length, estimated });
    return res.status(200).json({ lines, duration, estimated, source });
  } catch (err) {
    console.error('Transcribe error:', err);
    res.status(500).json({ error: 'Transcription failed — try again or paste lyrics manually.' });
  }
}
