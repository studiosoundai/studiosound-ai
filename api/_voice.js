// Lil Stoppp's voice: text to MP3.
// Google Cloud Text-to-Speech (natural Chirp 3 HD voices; OpenAI's text-to-speech models shut down on
// January 6, 2027, so we don't build on them). Returns a Buffer, or null when voice isn't set up,
// in which case the app falls back to the browser's own voice.
// Env: GOOGLE_TTS_API_KEY (or GOOGLE_API_KEY with the Cloud Text-to-Speech API allowed),
//      VOICE_NAME (optional, default en-US-Chirp3-HD-Achird: young, friendly, relaxed)

const VOICES = () => [process.env.VOICE_NAME || 'en-US-Chirp3-HD-Achird', 'en-US-Neural2-D'];
// Voices to audition for Lil (Google Chirp 3 HD, US English, male): pick one, then set VOICE_NAME
// Shortlist for a younger, fun-but-chill Lil (Fenrir and Sadachbia run too hyped; Charon, Orus, Algenib sound older)
export const LIL_VOICES = ['Achird', 'Zubenelgenubi', 'Puck', 'Umbriel', 'Iapetus'].map(v => 'en-US-Chirp3-HD-' + v);

export async function speak(text, only) {
  const key = process.env.GOOGLE_TTS_API_KEY || process.env.GOOGLE_API_KEY;
  if (!key || !text) return null;
  for (const name of only ? [only] : [...new Set(VOICES())]) {
    try {
      const r = await fetch('https://texttospeech.googleapis.com/v1/text:synthesize?key=' + encodeURIComponent(key), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20000),
        body: JSON.stringify({ input: { text: String(text).slice(0, 4500) }, voice: { languageCode: name.slice(0, 5), name }, audioConfig: { audioEncoding: 'MP3', speakingRate: 1.07 } }),
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok && d.audioContent) return Buffer.from(d.audioContent, 'base64');
      console.error('voice speak', name, r.status, d.error && d.error.message);
      if (r.status === 403 || r.status === 401) return null;   // key not allowed for Text-to-Speech: use the browser voice
    } catch (e) { console.error('voice speak', name, e && e.message); }
  }
  return null;
}

// The weekly update as something Lil can say in about a minute.
export function spokenWeekly(artist, song, sections, needs) {
  const parts = [`Hey${artist ? ' ' + artist : ''}, it’s Lil Stoppp with your crew’s week.`];
  for (const s of sections) if (s.lines && s.lines.length) parts.push(s.who + ' says: ' + s.lines.slice(0, 2).join(' '));
  if (needs && needs.length) parts.push('What needs you: ' + needs.slice(0, 3).join(' '));
  parts.push('Everything else is in My Studio. Let’s get it.');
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
