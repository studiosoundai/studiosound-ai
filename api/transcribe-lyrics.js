import { checkAndCount, logGeneration } from './_usage.js';

// Drop your song → AI pulls the real lyrics WITH timing for auto-synced lyric videos.
// Audio arrives via a Supabase storage URL (uploaded client-side) to stay under
// serverless body limits; we fetch it here and send it to OpenAI speech to text (see below for the model).

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // ===== GATE: verify user + check/count monthly limit =====
  const gate = await checkAndCount(req, 'transcribe');
  if (!gate.ok) {
    return res.status(gate.status).json({ error: gate.error, plan: gate.plan || null });
  }
  // ==========================================================

  const { audioUrl, language } = req.body;
  if (!audioUrl || !audioUrl.startsWith(process.env.SUPABASE_URL)) {
    return res.status(400).json({ error: 'Invalid audio reference' });
  }

  try {
    // Pull the uploaded song from storage
    const audioRes = await fetch(audioUrl);
    if (!audioRes.ok) throw new Error('Could not fetch the uploaded audio');
    const audioBlob = await audioRes.blob();

    // Speech to text with line timing. whisper-1 shuts down on Feb 26, 2027, so the current model goes first
    // (LYRICS_STT_MODEL, default gpt-transcribe). If a model returns no timestamps we try the next one, and if
    // none do, we keep the words and spread them across the song so the artist can fine-tune with Manual Sync.
    const models = [...new Set([process.env.LYRICS_STT_MODEL || 'gpt-transcribe', 'whisper-1'])];
    let data = null, textOnly = null, lastError = null;
    for (const model of models) {
      const form = new FormData();
      form.append('file', audioBlob, 'song.mp3');
      form.append('model', model);
      form.append('response_format', 'verbose_json');
      form.append('timestamp_granularities[]', 'segment');
      if (language === 'Spanish') form.append('language', 'es');
      const r = await fetch('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${process.env.OPENAI_API_KEY}` },
        body: form
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok && Array.isArray(d.segments) && d.segments.length) { data = d; break; }
      if (r.ok && d.text && !textOnly) textOnly = d;
      if (!r.ok) { lastError = (d.error && d.error.message) || ('error ' + r.status); console.error('transcribe', model, lastError); }
    }
    if (!data && !textOnly && lastError) return res.status(400).json({ error: lastError });

    // Map segments to lyric lines with start times
    let estimated = false;
    let lines = data ? (data.segments || [])
      .map(seg => ({ t: Math.max(0, seg.start - 0.15), text: (seg.text || '').trim() }))
      .filter(l => l.text.length > 1) : [];
    if (!lines.length && textOnly && textOnly.text) {
      const parts = String(textOnly.text).split(/(?<=[.!?])\s+|\n+/).map(x => x.trim()).filter(x => x.length > 1);
      const dur = Number(textOnly.duration) || parts.length * 3.5;
      lines = parts.map((text, i) => ({ t: Math.round((i * dur / Math.max(1, parts.length)) * 10) / 10, text }));
      estimated = true;
      data = textOnly;
    }

    if (!lines.length) {
      return res.status(400).json({ error: 'Could not detect vocals in this track — is it an instrumental?' });
    }

    logGeneration(gate.userId, 'transcribe',
      { language: language || 'auto', duration: data.duration || null },
      { lineCount: lines.length }
    );

    return res.status(200).json({ lines: lines, duration: data.duration || null, estimated });
  } catch (err) {
    console.error('Transcribe error:', err);
    res.status(500).json({ error: 'Transcription failed — try again or paste lyrics manually.' });
  }
}
