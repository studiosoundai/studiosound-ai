// Lyric timing for the Lyric Video Creator.
// whisper-1 tells us WHEN each word is sung (word timestamps) but often mishears sung vocals.
// The artist's pasted lyrics (best) or the newer model's transcript (good) tell us WHAT was sung.
// This lines the two up word by word (global alignment, like a diff), so each lyric line gets the start
// time of its first sung word. Lines with no matched words are placed between their neighbours.

const norm = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, '');
const tokens = s => String(s || '').split(/\s+/).map(raw => ({ raw, n: norm(raw) })).filter(t => t.n);

function similar(a, b) {
  if (a === b) return 3;
  if (a.length >= 3 && b.length >= 3 && (a.startsWith(b.slice(0, 3)) || b.startsWith(a.slice(0, 3)))) return 1;
  if ((a.length <= 3 || b.length <= 3) && (a.startsWith(b) || b.startsWith(a))) return 1;
  return -2;
}

// Needleman–Wunsch over word tokens; returns for each target token the index of the matched sung word (or -1).
export function alignTokens(target, sung) {
  const n = target.length, m = sung.length, GAP = -1;
  if (!n || !m) return new Array(n).fill(-1);
  const W = m + 1, score = new Float32Array((n + 1) * W), move = new Uint8Array((n + 1) * W); // 1 diag, 2 up (skip target), 3 left (skip sung)
  for (let i = 1; i <= n; i++) { score[i * W] = i * GAP; move[i * W] = 2; }
  for (let j = 1; j <= m; j++) { score[j] = j * GAP * 0.5; move[j] = 3; }   // whisper often hears extra words (ad-libs): cheaper to skip
  for (let i = 1; i <= n; i++) {
    const a = target[i - 1].n;
    for (let j = 1; j <= m; j++) {
      const d = score[(i - 1) * W + j - 1] + similar(a, sung[j - 1].n);
      const u = score[(i - 1) * W + j] + GAP;
      const l = score[i * W + j - 1] + GAP * 0.5;
      if (d >= u && d >= l) { score[i * W + j] = d; move[i * W + j] = 1; }
      else if (u >= l) { score[i * W + j] = u; move[i * W + j] = 2; }
      else { score[i * W + j] = l; move[i * W + j] = 3; }
    }
  }
  const map = new Array(n).fill(-1);
  let i = n, j = m;
  while (i > 0 && j > 0) {
    const mv = move[i * W + j];
    if (mv === 1) { if (similar(target[i - 1].n, sung[j - 1].n) > 0) map[i - 1] = j - 1; i--; j--; }
    else if (mv === 2) i--;
    else j--;
  }
  return map;
}

// Give every target token a time: matched tokens use the sung word's start, others are interpolated.
function timesFor(target, sung, map, duration) {
  const t = map.map(k => (k >= 0 ? sung[k].start : null));
  const known = t.map((v, i) => (v == null ? -1 : i)).filter(i => i >= 0);
  if (!known.length) return null;
  const end = Number(duration) || (sung.length ? sung[sung.length - 1].end || sung[sung.length - 1].start + 2 : 0);
  for (let i = 0; i < t.length; i++) {
    if (t[i] != null) continue;
    const prev = known.filter(k => k < i).pop(), next = known.find(k => k > i);
    if (prev == null) t[i] = Math.max(0, t[next] - (next - i) * 0.35);
    else if (next == null) t[i] = Math.min(end, t[prev] + (i - prev) * 0.35);
    else t[i] = t[prev] + (t[next] - t[prev]) * (i - prev) / (next - prev);
  }
  for (let i = 1; i < t.length; i++) if (t[i] < t[i - 1]) t[i] = t[i - 1];   // never go backwards
  return t;
}

const lead = 0.12;   // show each line a hair before the first word lands
const round = v => Math.max(0, Math.round((v - lead) * 100) / 100);

export function alignLyrics({ words, pasted, heardText, duration }) {
  const sung = (words || []).map(w => ({ n: norm(w.word), raw: String(w.word || '').trim(), start: Number(w.start) || 0, end: Number(w.end) || Number(w.start) || 0 })).filter(w => w.n);
  if (!sung.length) return [];

  // 1) The artist's own lyrics: keep their lines exactly, just time them.
  if (pasted && pasted.length) {
    const target = [], lineOf = [];
    pasted.forEach((line, li) => { for (const tk of tokens(line)) { target.push(tk); lineOf.push(li); } });
    const times = timesFor(target, sung, alignTokens(target, sung), duration);
    if (!times) return [];
    const out = pasted.map((text, li) => { const k = lineOf.indexOf(li); return { t: k >= 0 ? times[k] : null, text }; });
    for (let i = 0; i < out.length; i++) if (out[i].t == null) out[i].t = i ? out[i - 1].t + 1.5 : 0;   // a line of only symbols
    for (let i = 1; i < out.length; i++) if (out[i].t <= out[i - 1].t) out[i].t = out[i - 1].t + 0.3;
    return out.map(l => ({ t: round(l.t), text: l.text }));
  }

  // 2) No pasted lyrics: use the most accurate words we have, timed by whisper.
  const target = heardText && tokens(heardText).length >= Math.min(6, sung.length) ? tokens(heardText) : sung.map(w => ({ raw: w.raw, n: w.n }));
  const times = timesFor(target, sung, alignTokens(target, sung), duration);
  if (!times) return [];
  // break into lines at pauses, sentence ends, or 8 words
  const lines = [];
  let cur = null;
  for (let i = 0; i < target.length; i++) {
    const gap = i ? times[i] - times[i - 1] : 0;
    const prevRaw = i ? target[i - 1].raw : '';
    if (!cur || gap > 0.7 || /[.!?…]$/.test(prevRaw) || cur.words.length >= 8 || (cur.words.length >= 5 && /[,;:]$/.test(prevRaw))) {
      cur = { t: times[i], words: [] }; lines.push(cur);
    }
    cur.words.push(target[i].raw);
  }
  return lines.map(l => ({ t: round(l.t), text: l.words.join(' ').replace(/\s+([,.!?;:])/g, '$1').trim() })).filter(l => l.text.length > 1);
}
