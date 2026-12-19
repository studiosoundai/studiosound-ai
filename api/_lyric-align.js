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
function endsFor(times, sung, map) {   // when each word finishes (matched: the sung word's end; others: a short beat after it starts)
  return map.map((k, i) => (k >= 0 ? Math.max(sung[k].end, times[i] + 0.15) : times[i] + 0.3));
}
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
    const map = alignTokens(target, sung), times = timesFor(target, sung, map, duration);
    if (!times) return [];
    const ends = endsFor(times, sung, map);
    const out = pasted.map((text, li) => {
      const ks = lineOf.map((l, k) => (l === li ? k : -1)).filter(k => k >= 0);
      return { t: ks.length ? times[ks[0]] : null, text, end: ks.length ? ends[ks[ks.length - 1]] : null, words: ks.map(k => ({ w: target[k].raw, t: times[k] })) };
    });
    for (let i = 0; i < out.length; i++) if (out[i].t == null) out[i].t = i ? out[i - 1].t + 1.5 : 0;   // a line of only symbols
    for (let i = 1; i < out.length; i++) if (out[i].t <= out[i - 1].t) out[i].t = out[i - 1].t + 0.3;
    return out.map(l => ({ t: round(l.t), text: l.text, ...(l.words.length ? { end: Math.round((l.end || l.t + 2) * 100) / 100, words: l.words.map(x => ({ w: x.w, t: Math.round(x.t * 100) / 100 })) } : {}) }));
  }

  // 2) No pasted lyrics: use the most accurate words we have, timed by whisper.
  const target = heardText && tokens(heardText).length >= Math.min(6, sung.length) ? tokens(heardText) : sung.map(w => ({ raw: w.raw, n: w.n }));
  const map = alignTokens(target, sung), times = timesFor(target, sung, map, duration);
  if (!times) return [];
  const ends = endsFor(times, sung, map);
  // break into lines where a new phrase starts: a capitalised word (the transcript capitalises phrase starts),
  // a sentence end, a long breath, or 9 words. Then fold 1-2 word scraps into the phrase they belong to.
  const pronounI = w => /^I(['’](m|ll|d|ve))?$/i.test(w.replace(/[^\p{L}'’]/gu, ''));
  let lines = [], cur = null;
  for (let i = 0; i < target.length; i++) {
    const raw = target[i].raw, gap = i ? times[i] - times[i - 1] : 0, prevRaw = i ? target[i - 1].raw : '', n = cur ? cur.words.length : 0;
    const capital = /^[\p{Lu}¿¡]/u.test(raw) && !pronounI(raw);
    const lower = /^\p{Ll}/u.test(raw);   // a lowercase word after a breath usually finishes the phrase
    const brk = !cur || gap > 3 || (gap > 1.4 && !(lower && n < 5)) || (/[.!?…]$/.test(prevRaw) && n >= 2) || (capital && n >= 3 && gap > 0.12)
      || (pronounI(raw) && n >= 5 && gap > 0.3) || (gap > 0.75 && n >= 4 && !lower) || n >= 9 || (n >= 6 && /[,;:]$/.test(prevRaw));
    if (brk) { cur = { t: times[i], end: times[i], words: [], wt: [] }; lines.push(cur); }
    cur.words.push(raw); cur.wt.push(times[i]); cur.end = ends[i];
  }
  for (let pass = 0; pass < 2; pass++) {
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i], next = lines[i + 1], prev = out[out.length - 1];
      if (l.words.length <= 2 && next && next.t - l.end < 2 && l.words.length + next.words.length <= 10) { next.t = l.t; next.words = l.words.concat(next.words); next.wt = l.wt.concat(next.wt); continue; }
      if (l.words.length <= 2 && prev && l.t - prev.end < 2 && prev.words.length + l.words.length <= 10) { prev.words.push(...l.words); prev.wt.push(...l.wt); prev.end = l.end; continue; }
      out.push(l);
    }
    lines = out;
  }
  return lines.map(l => ({ t: round(l.t), text: l.words.join(' ').replace(/\s+([,.!?;:])/g, '$1').trim(), end: Math.round(l.end * 100) / 100, words: l.words.map((w, k) => ({ w, t: Math.round(l.wt[k] * 100) / 100 })) })).filter(l => l.text.length > 1);
}
