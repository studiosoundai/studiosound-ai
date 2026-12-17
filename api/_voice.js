// Lil Stoppp's voice: text to MP3.
// Google Cloud Text-to-Speech (natural Chirp 3 HD voices; OpenAI's text-to-speech models shut down on
// January 6, 2027, so we don't build on them). Returns a Buffer, or null when voice isn't set up,
// in which case the app falls back to the browser's own voice.
// Env: GOOGLE_TTS_API_KEY (or GOOGLE_API_KEY with the Cloud Text-to-Speech API allowed),
//      VOICE_NAME (optional, default en-US-Chirp3-HD-Achird: young, friendly, relaxed)

// Lil Stoppp comes in two styles the artist picks on Lil's desk. Each has its own voice, pace and way of talking.
//   VOICE_NAME     overrides the laid-back voice   (default Achird: young, friendly, relaxed)
//   VOICE_NAME_PRO overrides the young professional (default Iapetus: young, clear, polished)
export const LIL_STYLES = {
  fun: {
    label: 'Laid-back', voice: () => process.env.VOICE_NAME || 'en-US-Chirp3-HD-Achird', rate: 1.07,
    tone: 'He is young and fun to talk to, like the homie at the studio who actually gets things done: relaxed, a little playful, light everyday slang ("bet", "say less", "we good") used sparingly, never corny. Calm and confident, not hyped: no exclamation-point spam, no all-caps, no emojis, no hype words like "insane" or "fire". Short and direct.',
    sample: 'What’s good, it’s Lil Stoppp. So WAVE drops January third. Kai’s wrapping the cover, Dev’s got your posts lined up, and Jules has the plan. We’re in good shape. Anything you need, just say it.',
  },
  pro: {
    label: 'Young professional', voice: () => process.env.VOICE_NAME_PRO || 'en-US-Chirp3-HD-Iapetus', rate: 1.03,
    tone: 'He is a young professional: polished, sharp and personable, like a rising artist manager at a good label. Clear, complete sentences, warm but businesslike, no slang, no emojis, no hype. He leads with what matters and what happens next. Short and direct.',
    sample: 'Morning, it’s Lil Stoppp. Quick update on WAVE, out January third. Kai is finishing the cover, Dev has your release posts scheduled, and Jules has the full rollout. Everything is on track. Let me know what you need.',
  },
};
export const styleOf = s => (LIL_STYLES[s] ? s : 'fun');
const VOICES = style => [LIL_STYLES[styleOf(style)].voice(), 'en-US-Neural2-D'];
// Voices to audition for Lil (Google Chirp 3 HD, US English, male): pick one, then set VOICE_NAME
// Shortlist for a younger, fun-but-chill Lil (Fenrir and Sadachbia run too hyped; Charon, Orus, Algenib sound older)
export const LIL_VOICES = ['Achird', 'Zubenelgenubi', 'Puck', 'Umbriel', 'Iapetus'].map(v => 'en-US-Chirp3-HD-' + v);

export async function speak(text, only, style, rateOverride) {
  const key = process.env.GOOGLE_TTS_API_KEY || process.env.GOOGLE_API_KEY;
  if (!key || !text) return null;
  const rate = rateOverride || LIL_STYLES[styleOf(style)].rate;
  for (const name of only ? [only] : [...new Set(VOICES(style))]) {
    try {
      const r = await fetch('https://texttospeech.googleapis.com/v1/text:synthesize?key=' + encodeURIComponent(key), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20000),
        body: JSON.stringify({ input: { text: String(text).slice(0, 4500) }, voice: { languageCode: name.slice(0, 5), name }, audioConfig: { audioEncoding: 'MP3', speakingRate: rate } }),
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok && d.audioContent) return Buffer.from(d.audioContent, 'base64');
      console.error('voice speak', name, r.status, d.error && d.error.message);
      if (r.status === 403 || r.status === 401) return null;   // key not allowed for Text-to-Speech: use the browser voice
    } catch (e) { console.error('voice speak', name, e && e.message); }
  }
  return null;
}

// The Studio Assistant has its own voice, different from Lil's: warm, clear, a woman's voice.
// STUDIO_VOICE overrides the English voice (default Sulafat); Spanish replies use the same voice in US Spanish.
const SPANISH = /\b(que|qué|para|como|cómo|tu|tus|canción|está|puedes|también|porque|pero|muy|lanzamiento)\b/gi;
export async function speakStudio(text) {
  const clean = String(text || '').replace(/\*\*|__|[#>`]/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/^\s*(-|\d+\.)\s+/gm, '').replace(/\s+/g, ' ').trim().slice(0, 1400);
  if (!clean) return null;
  const words = clean.split(' ').length, es = (clean.match(SPANISH) || []).length;
  const en = process.env.STUDIO_VOICE || 'en-US-Chirp3-HD-Sulafat';
  const name = es >= 3 && es / words > 0.08 ? 'es-US-Chirp3-HD-' + en.split('-').pop() : en;
  return (await speak(clean, name, null, 1.03)) || (name !== en ? await speak(clean, en, null, 1.03) : null);
}

// The weekly update as something Lil can say in about a minute.
export function spokenWeekly(artist, song, sections, needs, style) {
  const pro = styleOf(style) === 'pro';
  const parts = [`${pro ? 'Good morning' : 'Hey'}${artist ? ' ' + artist : ''}, it’s Lil Stoppp with your crew’s week.`];
  for (const s of sections) if (s.lines && s.lines.length) parts.push(s.who + ' says: ' + s.lines.slice(0, 2).join(' '));
  if (needs && needs.length) parts.push('What needs you: ' + needs.slice(0, 3).join(' '));
  parts.push(pro ? 'Everything else is in My Studio. Talk soon.' : 'Everything else is in My Studio. Let’s get it.');
  return parts.join(' ').replace(/“|”/g, '').replace(/\(([^)]*)\)/g, ', $1,').slice(0, 1400);
}

// Saves an MP3 to StudioSound's public assets bucket under a hard-to-guess name and returns its link.
export async function saveVoiceNote(owner, key, mp3) {
  const url = process.env.SUPABASE_URL, svc = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !svc || !mp3) return null;
  const token = (await import('node:crypto')).randomBytes(12).toString('hex');
  const path = `crew-voice/${owner}/${key}-${token}.mp3`;
  const r = await fetch(`${url}/storage/v1/object/assets/${path}`, { method: 'POST', headers: { Authorization: 'Bearer ' + svc, apikey: svc, 'Content-Type': 'audio/mpeg', 'x-upsert': 'true' }, body: mp3 });
  if (!r.ok) { console.error('voice note upload', r.status); return null; }
  return `${url}/storage/v1/object/public/assets/${path}`;
}
