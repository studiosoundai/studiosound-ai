import { accountUser, isFounder, logGeneration } from './_usage.js';

// Clipper: a music video, interview or live set in -> the best short moments out, ready to cut into vertical clips.
// The video itself never leaves the artist's browser. The browser sends its speech as small 16 kHz WAV pieces
// (uploaded to storage), we transcribe them with word timings, then pick the moments. The browser cuts and
// records the clips (subtitles and all), like lyric videos.
//
//   { action:'transcribe', chunks:[{url, offset}] }  -> { words:[{w,s,e}], segments:[{s,e,text}], duration }
//   { action:'moments', segments, duration, kind, artist, title, count, length, energy? } -> { moments:[..] }
//
// In pilot: StudioSound team only. Opening it to artists = set CLIPPER_OPEN=1 and give it limits in _usage.js.

const KINDS = { music: 'music video', interview: 'interview', live: 'live performance', podcast: 'podcast or talk', vlog: 'vlog or behind the scenes', other: 'video' };
const TYPES = ['performance', 'interview', 'behind the scenes', 'lyric', 'announcement', 'funny', 'story', 'other'];

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const b = req.body || {};
  try {
    const user = await accountUser(req, { write: true });
    if (!user) return res.status(401).json({ error: 'Sign in first.' });
    if (user.denied) return res.status(user.status).json({ error: user.error });
    if (process.env.CLIPPER_OPEN !== '1' && !isFounder(user.actor_email || user.email)) return res.status(403).json({ error: 'The Clipper is in a private pilot right now.' });

    if (b.action === 'ping') return res.json({ ok: true });

    if (b.action === 'transcribe') {
      const base = String(process.env.SUPABASE_URL || '').replace(/\/$/, '');
      const chunks = (Array.isArray(b.chunks) ? b.chunks : []).slice(0, 6)
        .filter(c => c && typeof c.url === 'string' && c.url.startsWith(base + '/storage/v1/object/public/assets/' + user.id + '/transcribe-'));
      if (!chunks.length) return res.status(400).json({ error: 'The audio didn’t upload. Try again.' });
      const parts = await Promise.all(chunks.map(async c => {
        const audio = await fetch(c.url, { signal: AbortSignal.timeout(60000) });
        if (!audio.ok) throw Object.assign(new Error('audio fetch ' + audio.status), { status: 502 });
        const form = new FormData();
        form.append('file', await audio.blob(), 'speech.wav');
        form.append('model', 'whisper-1');
        form.append('response_format', 'verbose_json');
        form.append('timestamp_granularities[]', 'word');
        form.append('timestamp_granularities[]', 'segment');
        const r = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.OPENAI_API_KEY }, body: form, signal: AbortSignal.timeout(240000) });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw Object.assign(new Error((d.error && d.error.message) || 'transcribe ' + r.status), { status: 502 });
        return { d, offset: Math.max(0, Number(c.offset) || 0) };
      }));
      // the pieces are only for transcribing: remove them
      removeFiles(chunks.map(c => c.url.split('/storage/v1/object/public/assets/')[1])).catch(() => {});
      const words = [], segments = [];
      let duration = 0;
      for (const { d, offset } of parts) {
        for (const w of d.words || []) if (w && typeof w.start === 'number' && String(w.word || '').trim()) words.push({ w: String(w.word).trim(), s: r2(w.start + offset), e: r2((w.end || w.start) + offset) });
        for (const s of d.segments || []) if (s && String(s.text || '').trim()) segments.push({ s: r2(s.start + offset), e: r2(s.end + offset), text: String(s.text).trim() });
        duration = Math.max(duration, offset + (Number(d.duration) || 0));
      }
      words.sort((a, b) => a.s - b.s); segments.sort((a, b) => a.s - b.s);
      logGeneration(user.id, 'clipper_transcribe', { pieces: chunks.length }, { words: words.length, duration: Math.round(duration) });
      return res.json({ words, segments, duration: r2(duration) });
    }

    if (b.action === 'moments') {
      const duration = Number(b.duration) || 0;
      const segments = (Array.isArray(b.segments) ? b.segments : []).filter(s => s && isFinite(s.s) && isFinite(s.e)).slice(0, 2500);
      if (duration < 10) return res.status(400).json({ error: 'That video is too short to clip.' });
      const kind = KINDS[b.kind] || KINDS.other;
      const count = Math.min(12, Math.max(1, Math.round(Number(b.count) || 6)));
      const [minLen, maxLen] = b.length === 'long' ? [30, 60] : b.length === 'short' ? [8, 20] : [15, 35];
      const moments = await pickMoments({ segments, duration, kind, count, minLen, maxLen, artist: clean(b.artist, 80), title: clean(b.title, 120), energy: Array.isArray(b.energy) ? b.energy.slice(0, 1800) : null });
      logGeneration(user.id, 'clipper_moments', { kind, count, duration: Math.round(duration) }, { moments: moments.length });
      if (!moments.length) return res.status(422).json({ error: 'I couldn’t find clear moments in this one. Try a different video type or pick the moments by hand.' });
      return res.json({ moments });
    }

    return res.status(400).json({ error: 'Unknown action.' });
  } catch (e) {
    console.error('clipper', e.message);
    return res.status(e.status || 500).json({ error: e.status === 502 ? 'Transcribing didn’t go through. Try again in a minute.' : 'Something went wrong.' });
  }
}

const r2 = n => Math.round(n * 100) / 100;
const clean = (v, n) => String(v || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
const mmss = t => Math.floor(t / 60) + ':' + String(Math.floor(t % 60)).padStart(2, '0') + '.' + Math.floor((t % 1) * 10);

export async function pickMoments({ segments, duration, kind, count, minLen, maxLen, artist, title, energy }) {
  const transcript = segments.map(s => '[' + mmss(s.s) + '-' + mmss(s.e) + '] ' + clean(s.text, 400)).join('\n').slice(0, 60000);
  // loudness, one value per 2 seconds (0-9), helps find choruses, drops and crowd moments when there are few words
  const loud = energy && energy.length ? energy.map(v => Math.max(0, Math.min(9, Math.round(Number(v) * 9)))).join('') : '';
  const sys = `You are a top short-form video editor for independent music artists. From a ${kind}${artist ? ' by ' + artist : ''}${title ? ' ("' + title + '")' : ''}, pick the ${count} best moments to cut into vertical TikTok / Reels / Shorts clips.
A great moment: hooks in the first 2 seconds, stands on its own without context, and ends on a complete thought or a musical high (chorus, drop, punchline, crowd reaction, strong opinion, funny or emotional beat). For music videos and performances favour the chorus/hook and the most energetic parts (the loudness strip helps). For interviews favour strong opinions, stories with a payoff, quotable lines and surprising facts; never cut mid-sentence.
Each moment is ${minLen}-${maxLen} seconds, moments must not overlap, and start/end must come from the transcript times (start a moment at the start of a line, end it at the end of a line) unless the moment is music with no words.
Reply ONLY with JSON: {"moments":[{"start":seconds,"end":seconds,"title":"short name for the team, max 6 words","hook":"on-screen hook text for the first seconds, max 8 words, no hashtags, no emojis","caption":"post caption, 1-2 short lines, in the artist's voice, no emojis","hashtags":["3-5 relevant hashtags without #"],"type":"${TYPES.join('|')}","why":"one short sentence: why this will hold attention","score":1-10}]} best first.`;
  const user = `Video length: ${mmss(duration)} (${Math.round(duration)} s).\n${loud ? 'Loudness every 2 s from 0:00 (0 quiet - 9 loud):\n' + loud + '\n' : ''}Transcript with times:\n${transcript || '(no words, it is music or ambience)'}`;
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST', headers: { Authorization: 'Bearer ' + process.env.OPENAI_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: process.env.CLIPPER_MODEL || 'gpt-4o', temperature: 0.4, response_format: { type: 'json_object' }, max_tokens: 2500, messages: [{ role: 'system', content: sys }, { role: 'user', content: user }] }),
    signal: AbortSignal.timeout(90000),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error((d.error && d.error.message) || 'moments ' + r.status), { status: 502 });
  let out = [];
  try { out = JSON.parse(d.choices[0].message.content).moments || []; } catch (e) { out = []; }
  return tidyMoments(out, { segments, duration, minLen, maxLen, count });
}

// keep the model honest: inside the video, right length, snapped to whole lines, no overlaps
export function tidyMoments(list, { segments, duration, minLen, maxLen, count }) {
  const snapStart = t => { const s = segments.find(x => x.s <= t + 0.6 && x.e > t); return s ? s.s : t; };
  const snapEnd = t => { const s = segments.find(x => x.s < t && x.e >= t - 0.6); return s ? s.e : t; };
  const kept = [];
  for (const m of Array.isArray(list) ? list : []) {
    let s = Number(m && m.start), e = Number(m && m.end);
    if (!isFinite(s) || !isFinite(e)) continue;
    s = Math.max(0, snapStart(s)); e = Math.min(duration, snapEnd(e));
    if (e - s > maxLen + 5) e = s + maxLen;
    if (e - s < Math.min(minLen, duration) - 3) e = Math.min(duration, s + minLen);
    if (e - s < 4) continue;
    if (kept.some(k => s < k.end - 1 && e > k.start + 1)) continue;
    kept.push({ start: r2(s), end: r2(Math.min(e, s + 90)), title: clean(m.title, 60) || 'Moment ' + (kept.length + 1), hook: clean(m.hook, 80),
      caption: clean(m.caption, 300), hashtags: (Array.isArray(m.hashtags) ? m.hashtags : []).map(h => clean(h, 40).replace(/^#/, '').replace(/\s+/g, '')).filter(Boolean).slice(0, 5),
      type: TYPES.includes(m.type) ? m.type : 'other', why: clean(m.why, 200), score: Math.min(10, Math.max(1, Math.round(Number(m.score) || 5))) });
    if (kept.length >= count) break;
  }
  return kept;
}

async function removeFiles(paths) {
  const base = String(process.env.SUPABASE_URL || '').replace(/\/$/, ''), key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  await fetch(base + '/storage/v1/object/assets', { method: 'DELETE', headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes: paths }) });
}

