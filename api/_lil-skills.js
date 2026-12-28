// Lil Stoppp's skills: things he does himself when the artist asks, in the inbox chat, by email reply
// or on his desk (typed or by voice). Each skill runs first and leaves a fact line for Lil's answer
// ("DONE ...", "NEED ...", "COULD NOT ..."), so he only ever claims what actually happened.
// Desk-only extras come back as `go` links (open a desk) and `split` (a split sheet to review and send).
//
// Env (optional):
//   STOPONE_TEAM_EMAIL    playlist pitches and advance requests go here (default info@stoponedistribution.com)
//   STUDIO_BOOKING_EMAIL  700 Studios session requests go here (default hello@studiosound.ai)
//   ARTIST_INVITE_MONTHS  free Premium months that come with an invite an artist sends (default 0)
import { db } from './_watch.js';
import { llmJson, ran, mark, todayNY } from './_autopilot.js';
import { youtubeComments } from './_comments.js';
import { draftReplies } from './_social-inbox.js';
import { socialSummary, socialLines } from './_social-stats.js';
import { adsReady, quote, FEE_PCT } from './_ads.js';
import { resend } from './_crew.js';
import { addEvents, calendarLinked } from './workspace-calendar.js';
import { flagNotify } from './_post-notify.js';
import { authUser } from './_welcome.js';

const enc = encodeURIComponent;
const clip = (s, n = 200) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const esc = t => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const TEAM = () => process.env.STOPONE_TEAM_EMAIL || 'info@stoponedistribution.com';
const STUDIO = () => process.env.STUDIO_BOOKING_EMAIL || 'hello@studiosound.ai';
const month = () => todayNY().slice(0, 7);

export { LIL_CAN } from './_lil-can.js';

export const TESTS = {
  capabilities: /\bwhat (can|else can|all can) you do\b|\bwhat do you do\b|\bhow can you help\b|\bwhat are you able to\b/i,
  top_fans: /\b(top|biggest|best|most active|loyal|realest|day ?ones?|number one)\b[\w\s']{0,15}\bfans?\b|\bwho (comments|shows (me )?(the most )?love|supports me)( the most)?\b/i,
  reply_all: /\b(reply|respond|answer)\b[\w\s']{0,20}\b(all|every|everyone|my|the|new)\b[\w\s']{0,15}\b(comments?|dms?|messages?)\b/i,
  post_today: /\bwhat (should|can|do|could) i post\b|\b(post|content|video) ideas?\b|\bwhat to post\b|\bidea for (a |my |today'?s )?(post|video|content)\b/i,
  advance: /\b(an|my|a royalty|royalty|the|get an|qualify for an?|for an) advance\b|\badvance (on|money|request|application|from stop ?one)\b|\badvances?\b[\w\s']{0,20}\b(qualify|get|eligible|how much)\b/i,
  advance_apply: /\b(apply|send|submit|request|sign me up)\b[\w\s']{0,30}\badvance\b|\badvance\b[\w\s']{0,20}\b(application|request)\b/i,
  pitch: /\bpitch\b(?![\w\s-]{0,10}\b(correct|shift|perfect|tun))[\w\s'“”"]{0,30}\b(playlist|song|track|single|it|this|record|me)\b|\b(get|put) (me|it|my song|my track|this|[“"][^”"]+[”"]) on (a |some |more )?playlists?\b|\bsubmit\b[\w\s'“”"]{0,40}\bplaylists?\b|\bplaylist (placement|submission|pitch)/i,
  session: /\bbook\b[\w\s']{0,30}\b(session|studio|room|studio time)\b|\bstudio time\b/i,
  boost: /\bboost\b|\brun (an |some )?ads?\b|\bads? (for|on|behind)\b|\b(put|spend) \$?\d+[\w\s]{0,20}\b(on|behind)\b/i,
  invite: /\binvite\b(?![\w\s']{0,25}\bcollab)(?=[\s\S]*(@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|\b(producer|engineer|manager|friend|artist|singer|rapper|dj|to studiosound|to the workspace)\b))/i,
  split: /\bsplit ?sheets?\b|\b(do|make|send|write) (the |my |our )?splits?\b|\bsplits? (with|for)\b/i,
  hooks: /\bhash ?tags?\b|\b(hooks?|captions?)\b[\s\S]{0,40}\b(post|posts|posting|tiktoks?|reels?|instagram|ig|shorts?|videos?|content|socials?|clips?)\b|\b(post|posts|tiktoks?|reels?|instagram|shorts?|videos?|socials?|clips?)\b[\s\S]{0,40}\b(hooks?|captions?)\b/i,
  calendar_add: /\b(add|put|schedule|set|save|block|book|mark|create)\b[\s\S]{0,60}\b(on|in|to|into)\b (my |the |our )?(google )?calendar\b|\bcalendar\b[\s\S]{0,20}\b(add|put|save)\b|\bremind me\b/i,
  artist_name: /\b(call me|my (artist|stage) name is|change my (artist |stage )?name to|use (the name|my artist name)|put my (artist )?name as|i go by)\b/i,
  calendar_connect: /\b(connect|link|hook ?up|sync|set ?up|attach|add)\b[\w\s']{0,25}\b(google )?(calendar|gcal|google cal)\b(?![\s\S]{0,40}\b(on|for|at)\b [\w\s]{0,15}\d)|\b(calendar|gcal)\b[\w\s']{0,20}\b(connect(ed)?|link(ed)?|sync(ed)?|hooked up)\b/i,
  email_link: /\b(e-?mail|send|text)\b[\w\s']{0,12}\bme\b[\s\S]{0,40}\b(link|links|url|video|post|cover|flyer|artwork|file|result|it|that|them)\b/i,
  notify: /\b(notify|let me know|tell me|e-?mail me|text me|ping me|alert me|send me)\b[\s\S]{0,50}\b(when|once|after|as soon as)\b[\s\S]{0,40}\b(post(ed|s)?|live|up|out|upload(ed)?|done|ready|finished)\b/i,
};
export const wantsSkill = t => {
  const s = String(t || ''), out = Object.keys(TESTS).filter(k => TESTS[k].test(s));
  const numbers = /\b(numbers|stats|brief(ing|s)?|recap|analytics|streams|rundown)\b/i.test(s);
  return out.filter(k => !(k === 'email_link' && (numbers || out.includes('notify'))));
};

function mail(html) {
  return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;color:#111;line-height:1.6;font-size:15px;">${html}
  <p style="color:#777;font-size:12px;margin-top:28px;">Sent by Lil Stoppp for the artist through StudioSound.ai · Create. Release. Elevate.</p></div>`;
}
async function send({ to, cc, replyTo, subject, html, key }) {
  if (!process.env.RESEND_API_KEY) return false;
  try {
    await resend('emails', { method: 'POST', headers: key ? { 'Idempotency-Key': 'ss-lil-' + key } : {}, body: JSON.stringify({
      from: 'StudioSound.ai <hello@studiosound.ai>', to: Array.isArray(to) ? to : [to], ...(cc && cc.length ? { cc } : {}),
      ...(replyTo ? { reply_to: replyTo } : {}), subject, html: mail(html) }) });
    return true;
  } catch (e) { console.error('lil skill email', e.message); return false; }
}

// ---------- fans ----------
export async function topFans(owner) {
  const tally = new Map();
  const add = (name, platform, text, at) => {
    const n = clip(name, 60); if (!n || /^(fan|someone|unknown)$/i.test(n)) return;
    const k = platform + '|' + n.toLowerCase();
    const r = tally.get(k) || { name: n, platform, count: 0, last: '', at: '' };
    r.count++; if (!r.at || at > r.at) { r.at = at || ''; r.last = clip(text, 120); }
    tally.set(k, r);
  };
  const y = await youtubeComments(owner, 100).catch(() => ({ items: [] }));
  for (const c of y.items || []) if (!c.own) add(c.author, 'YouTube', c.text, c.at);
  const since = new Date(Date.now() - 90 * 864e5).toISOString();
  const rows = (await db(`workspace_social_inbox?owner_id=eq.${enc(owner)}&received_at=gte.${since}&select=platform,author,body,received_at&limit=1000`).catch(() => null)) || [];
  for (const r of rows) add(r.author, String(r.platform || '').replace(/^\w/, m => m.toUpperCase()), r.body, r.received_at);
  const list = [...tally.values()].sort((a, b) => b.count - a.count || (b.at > a.at ? 1 : -1)).slice(0, 5);
  return { list, youtube: !!y.connected, inboxRows: rows.length, scanned: (y.items || []).length + rows.length };
}
function fansLine(f) {
  if (!f.list.length) return `DONE: checked for top fans but found no comments yet (${f.youtube ? 'no public YouTube comments' : 'YouTube isn’t connected (connect it in the Song Report Card)'}; Instagram/Facebook/TikTok comments reach Dev once those accounts are connected with message access). Say so and how to fix it.`;
  return 'DONE: top fans by number of comments (latest ~100 YouTube comments and 90 days of Instagram/Facebook/TikTok): '
    + f.list.map((x, i) => `${i + 1}. ${x.name} on ${x.platform}, ${x.count} comment${x.count === 1 ? '' : 's'} (latest: “${x.last}”)`).join('; ')
    + '. Name them, then offer a shoutout post thanking them (only Instagram handles can be tagged; YouTube names are just names) and offer to have Dev reply to their latest comments. If they asked for the shoutout post, write it as a post.';
}

// ---------- replies ----------
async function replyAll(owner, st) {
  const r = await draftReplies(owner, { artist: st.artist, song: st.song }).catch(() => ({ drafted: 0 }));
  const waiting = (await db(`workspace_social_inbox?owner_id=eq.${enc(owner)}&status=eq.drafted&select=id`).catch(() => null)) || [];
  return { drafted: r.drafted || 0, ready: waiting.length };
}

// ---------- post idea ----------
async function postIdeaFacts(owner) {
  const out = [];
  try { const s = await socialSummary(owner); out.push(...socialLines(s)); if (s.top.length) out.push('Their best recent posts: ' + s.top.slice(0, 3).map(p => `${p.name} ${p.views} views “${p.caption}”`).join('; ') + '.'); } catch (e) {}
  return out;
}

// ---------- advance ----------
async function latestForecast(owner) {
  const [g] = (await db(`generations?user_id=eq.${enc(owner)}&tool=eq.forecast&order=created_at.desc&limit=1&select=inputs,created_at`).catch(() => null)) || [];
  if (!g || !g.inputs) return null;
  return { at: String(g.created_at).slice(0, 10), stats: g.inputs.stats, scenarios: g.inputs.scenarios };
}
const short = o => clip(JSON.stringify(o || {}), 700);

// ---------- split sheet ----------
export function checkSplit(sp, artistEmail = '', artistName = '') {
  const self = String(artistEmail || '').toLowerCase();
  const people = (Array.isArray(sp && sp.people) ? sp.people : []).slice(0, 12).map(p => ({
    name: /^(me|i|myself|artist)$/i.test(String(p.name || '').trim()) ? clip(artistName || 'Me', 80) : clip(p.name, 80), role: clip(p.role, 60), share: Math.round(Number(p.share) * 100) / 100,
    email: (String(p.email || '').match(EMAIL_RE) || [''])[0].toLowerCase(), pro: clip(p.pro, 40) }));
  const song = clip(sp && sp.song, 120);
  const total = Math.round(people.reduce((a, p) => a + (isFinite(p.share) ? p.share : 0), 0) * 100) / 100;
  const missing = [];
  if (!song) missing.push('the song title');
  if (people.length < 2) missing.push('everyone on the song (at least two people)');
  if (people.some(p => !p.name)) missing.push('a name for each person');
  if (people.some(p => !isFinite(p.share) || p.share <= 0)) missing.push('each person’s percentage');
  else if (Math.abs(total - 100) > 0.01) missing.push(`percentages that add up to 100 (they add up to ${total})`);
  if (people.length >= 2 && !people.some(p => p.email && p.email !== self)) missing.push('the email of at least one other person on the song (' + people.filter(p => !p.email || p.email === self).map(p => p.name).filter(n => n && n !== artistName).join(', ') + ')');
  return { song, people, total, missing };
}
export async function sendSplit(owner, artistEmail, artistName, sp) {
  const c = checkSplit(sp, artistEmail, artistName);
  if (c.missing.length) return { sent: false, missing: c.missing };
  const to = [...new Set(c.people.map(p => p.email).filter(e => e && e !== String(artistEmail).toLowerCase()))];
  if (!to.length) return { sent: false, missing: ['the email of at least one other person on the song'] };
  const ref = c.song.toLowerCase() + '|' + c.people.map(p => p.name + p.share).join(',');
  const rows = c.people.map(p => `<tr><td style="padding:8px;border-bottom:1px solid #eee;">${esc(p.name)}</td><td style="padding:8px;border-bottom:1px solid #eee;">${esc(p.role || '')}</td><td style="padding:8px;border-bottom:1px solid #eee;text-align:right;"><b>${p.share}%</b></td><td style="padding:8px;border-bottom:1px solid #eee;">${esc(p.pro || '')}</td></tr>`).join('');
  const ok = await send({ to, cc: artistEmail ? [artistEmail] : [], replyTo: artistEmail, key: 'split-' + owner + '-' + Buffer.from(ref).toString('base64url').slice(0, 60),
    subject: `Split sheet for “${c.song}”` + (artistName ? ` from ${artistName}` : ''),
    html: `<h2 style="font-size:20px;margin:0 0 10px;">Split sheet: “${esc(c.song)}”</h2>
      <p>${esc(artistName || 'The artist')} is sending the songwriting and publishing splits for “${esc(c.song)}” so everyone agrees before the song is released.</p>
      <table style="width:100%;border-collapse:collapse;font-size:14px;"><tr style="text-align:left;color:#555;"><th style="padding:8px;">Name</th><th style="padding:8px;">Role</th><th style="padding:8px;text-align:right;">Share</th><th style="padding:8px;">PRO</th></tr>${rows}
      <tr><td style="padding:8px;" colspan="2"><b>Total</b></td><td style="padding:8px;text-align:right;"><b>${c.total}%</b></td><td></td></tr></table>
      <p><b>Reply “I agree” to confirm,</b> or reply with any changes. Replies go straight to ${esc(artistName || 'the artist')}.</p>
      <p style="color:#555;font-size:13px;">This email records what was agreed. For a signed copy, the artist can make a printable split sheet in StudioSound’s free Split Sheet tool.</p>` });
  if (ok) await mark(owner, 'split_sent', ref.slice(0, 200), { song: c.song, to }).catch(() => {});
  return { sent: ok, to, song: c.song };
}

// ---------- run ----------
// o: { owner, email (account email), artist, text, mode: 'desk'|'chat', st (room state), canAct, stopPage }
// an unfinished split sheet waits 30 minutes for the artist's answers ("his email is …", "make it 60/40")
const DRAFT_MS = 30 * 60 * 1000;
async function splitDraft(owner) {
  try { const r = await ran(owner, 'split_draft', 'current'); return r && r.detail && r.detail.at > Date.now() - DRAFT_MS ? r.detail.draft : null; } catch (e) { return null; }
}
async function saveSplitDraft(owner, draft) {
  try {
    await db('workspace_autopilot?owner_id=eq.' + encodeURIComponent(owner) + '&kind=eq.split_draft', { method: 'DELETE' });
    if (draft) await db('workspace_autopilot', { method: 'POST', body: { owner_id: owner, kind: 'split_draft', ref: 'current', detail: { draft, at: Date.now() } } });
  } catch (e) { console.error('split draft', e.message); }
}
export async function runSkills(o) {
  const want = wantsSkill(o.text), lines = [], go = [];
  let split = null, comments = false, rename = null;
  if (o.mode === 'desk' && !want.length) {
    const draft = await splitDraft(o.owner);
    const t = String(o.text).trim();
    const answers = draft && (new RegExp(EMAIL_RE.source).test(t) || /\d\s*%|\b\d{1,3}\s*\/\s*\d{1,3}\b|\b(bmi|ascap|sesac|gmr|socan|prs)\b/i.test(t)
      || (draft.complete && /\b(split|percent|change|instead|swap|remove|add)\b/i.test(t))
      || (!draft.complete && t.length < 80 && !/\?$/.test(t) && !/^(post|make|send|schedule|what|how|can|could|show|play|add|email|find|book|boost|pitch)\b/i.test(t)));
    if (answers) want.push('split');
  }
  if (!want.length) return { lines, go, split, comments, hooks: null };
  const st = o.st || {}, who = o.artist || st.artist || '';

  if (want.includes('capabilities')) lines.push('THEY ASKED WHAT YOU CAN DO: give them a quick, fun rundown of 6-8 of the things below in your own words, and suggest one to try right now.');

  if (want.includes('top_fans')) { comments = true; try { lines.push(fansLine(await topFans(o.owner))); } catch (e) { lines.push('COULD NOT: the fan list didn’t load just now; say to ask again in a minute.'); } }

  if (want.includes('reply_all')) {
    if (!o.canAct) lines.push('COULD NOT: managers can’t send replies for the artist.');
    else {
      const r = await replyAll(o.owner, { artist: who, song: st.song });
      lines.push(r.ready ? `DONE: Dev drafted replies; ${r.ready} repl${r.ready === 1 ? 'y is' : 'ies are'} ready on Dev’s desk under Comments & DMs. Nothing goes out until they tap Send all (or send them one by one). YouTube comment replies aren’t available yet.`
        : 'DONE: checked Dev’s inbox: no new Instagram/Facebook/TikTok comments or DMs waiting for a reply. If they expected some, those accounts need to be connected with message access on Dev’s desk. YouTube comment replies aren’t available yet.');
      if (r.ready) go.push({ desk: 'social', anchor: 'devInbox', label: 'Review ' + r.ready + ' repl' + (r.ready === 1 ? 'y' : 'ies') + ' on Dev’s desk' });
    }
  }

  if (want.includes('post_today')) {
    comments = true;
    const f = await postIdeaFacts(o.owner);
    lines.push((f.length ? 'RECENT POST NUMBERS: ' + f.join(' ') + '\n' : '')
      + 'THEY WANT A POST IDEA FOR TODAY: give ONE specific post: which platforms, what to show (use what they have: the cover, lyric video, clips, studio footage, a fan comment to react to), the hook for the first 2 seconds, the caption ready to paste, and the best time today. Base it on the numbers and comments here. You may use up to 7 short lines for this one. Offer to have Dev draft it.');
  }

  if (want.includes('advance')) {
    const fc = await latestForecast(o.owner).catch(() => null);
    if (!fc) lines.push('NEED: to check an advance, Carmen needs their earnings first: run the Earnings Forecast (Carmen’s desk, upload a royalty CSV or add monthly earnings). Then say “apply for my advance”. Advances come from Stop One Distribution and depend on monthly earnings and future revenue.');
    else if (want.includes('advance_apply')) {
      if (!o.canAct) lines.push('COULD NOT: only the artist can request an advance.');
      else if (await ran(o.owner, 'advance_req', month())) lines.push('DONE EARLIER: their advance request already went to Stop One’s team this month; the team replies by email.');
      else {
        const ok = await send({ to: TEAM(), replyTo: o.email, key: 'adv-' + o.owner + '-' + month(), subject: 'Advance request: ' + (who || o.email),
          html: `<p><b>${esc(who || 'An artist')}</b> asked Lil Stoppp to request a royalty advance.</p><p>Email: ${esc(o.email)}<br>Current release: ${esc(st.song || 'none set')}${st.date ? ' (' + esc(st.date) + ')' : ''}</p><p>Their latest Earnings Forecast (${esc(fc.at)}):<br><code style="font-size:12px;">${esc(short(fc.stats))}</code><br><code style="font-size:12px;">${esc(short(fc.scenarios))}</code></p><p>Reply to this email to reach the artist.</p>` });
        if (ok) await mark(o.owner, 'advance_req', month(), {}).catch(() => {});
        lines.push(ok ? `DONE: sent their advance request with their Earnings Forecast to Stop One’s advance team. The team checks the criteria and replies by email to ${o.email}. No promises on amount.` : 'COULD NOT: the request didn’t send just now; say to ask again in a minute.');
      }
    } else lines.push(`FACTS FOR AN ADVANCE QUESTION: Stop One Distribution gives advances to artists who meet its criteria, based on monthly earnings and future revenue. Their latest Earnings Forecast (${fc.at}): stats ${short(fc.stats)}; projections ${short(fc.scenarios)}. Explain in plain words what the forecast suggests, never promise an amount, and tell them to say “apply for my advance” and you’ll send it to Stop One’s team.`);
  }

  if (want.includes('pitch')) {
    if (!o.canAct) lines.push('COULD NOT: only the artist can send a playlist pitch.');
    else {
      const named = (String(o.text).match(/[“"]([^”"]{2,80})[”"]/) || [])[1];
      const song = clip(named || st.song, 120);
      const links = [...new Set((String(o.text).match(/https:\/\/\S+/g) || []).concat(o.stopPage && o.stopPage.spotify_link ? [o.stopPage.spotify_link] : [], o.stopPage && o.stopPage.apple_music_link ? [o.stopPage.apple_music_link] : []))].slice(0, 4);
      if (!song) lines.push('NEED: which song to pitch (and a Spotify link if it’s out).');
      else if (await ran(o.owner, 'pitch', song.toLowerCase())) lines.push(`DONE EARLIER: “${song}” was already pitched to Stop One’s playlist team; they reply by email.`);
      else {
        const ok = await send({ to: TEAM(), replyTo: o.email, key: 'pitch-' + o.owner + '-' + Buffer.from(song.toLowerCase()).toString('base64url').slice(0, 40), subject: `Playlist pitch: ${who || o.email} – “${song}”`,
          html: `<p><b>${esc(who || 'An artist')}</b> asked Lil Stoppp to pitch “${esc(song)}” to Stop One’s playlist team.</p><p>Release date: ${esc(st.song === song && st.date ? st.date : 'not given')}<br>Email: ${esc(o.email)}</p>${links.length ? '<p>Links:<br>' + links.map(l => `<a href="${esc(l)}">${esc(l)}</a>`).join('<br>') + '</p>' : ''}<p>What they said: “${esc(clip(o.text, 600))}”</p><p>Reply to this email to reach the artist.</p>` });
        if (ok) await mark(o.owner, 'pitch', song.toLowerCase(), { links }).catch(() => {});
        lines.push(ok ? `DONE: pitched “${song}” to Stop One’s playlist team${links.length ? ' with the links' : ''}. They review it and reply by email to ${o.email}; pitching works best 7-14 days before release. No guarantees on placement.` : 'COULD NOT: the pitch didn’t send just now; say to ask again in a minute.');
      }
    }
  }

  if (want.includes('session')) {
    if (!o.canAct) lines.push('COULD NOT: only the artist can request studio time.');
    else {
      const p = await llmJson('Pull a recording-studio booking request out of the message. Today is ' + todayNY() + ' (New York). Reply JSON {"date":"YYYY-MM-DD or null","time":"HH:MM 24h or null","hours":number or null,"room":"string or null","engineer":true/false/null,"notes":"anything else, short"}. Never guess a date or time that wasn’t said; resolve words like "tomorrow" or "Friday" from today.', String(o.text).slice(0, 800), 200) || {};
      const date = /^\d{4}-\d{2}-\d{2}$/.test(p.date || '') ? p.date : null, time = /^\d{2}:\d{2}$/.test(p.time || '') ? p.time : null;
      if (!date || !time) lines.push('NEED: to request studio time at 700 Studios, ask for the day and start time (and how many hours, and whether they want an engineer).');
      else if (await ran(o.owner, 'session_req', date + ' ' + time)) lines.push(`DONE EARLIER: the request for ${date} at ${time} already went to 700 Studios.`);
      else {
        const pretty = new Date(date + 'T' + time + ':00').toLocaleString('en-US', { weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
        const ok = await send({ to: STUDIO(), replyTo: o.email, key: 'sess-' + o.owner + '-' + date + time, subject: `Session request: ${who || o.email}, ${pretty}`,
          html: `<p><b>${esc(who || 'An artist')}</b> asked Lil Stoppp to book studio time at 700 Studios.</p><p><b>${esc(pretty)}</b> (New York time)${p.hours ? ' · ' + esc(p.hours) + ' hours' : ''}${p.room ? ' · ' + esc(p.room) : ''}${p.engineer === true ? ' · with an engineer' : p.engineer === false ? ' · no engineer' : ''}</p>${p.notes ? `<p>Notes: ${esc(clip(p.notes, 300))}</p>` : ''}<p>Email: ${esc(o.email)}</p><p>Reply to this email to confirm with the artist.</p>` });
        if (ok) await mark(o.owner, 'session_req', date + ' ' + time, {}).catch(() => {});
        lines.push(ok ? `DONE: requested a session at 700 Studios for ${pretty}${p.hours ? ', ' + p.hours + ' hours' : ''}. The studio confirms by email to ${o.email}. Once it’s on their Google Calendar, you remind them and ask for the session clips after.` : 'COULD NOT: the request didn’t send just now; say to ask again in a minute.');
      }
    }
  }

  if (want.includes('boost')) {
    if (!adsReady()) lines.push('NOT YET: boosting posts with ads is built but not switched on yet; it’s coming soon. Don’t promise a date.');
    else {
      let best = null; try { best = (await socialSummary(o.owner)).top.find(p => p.platform === 'instagram'); } catch (e) {}
      const q = quote(5, 5);
      lines.push(`DONE: boosting is ready. ${best ? `Their best Instagram post lately: “${best.caption}” with ${best.views} views. ` : ''}They pick the post and budget on Dev’s desk (Posting queue → Boost with ads on a published Instagram post): for example $5 a day for 5 days is $${(q.total_cents / 100).toFixed(0)}, paid once; if the ad can't run they get it all back.`);
      go.push({ desk: 'social', anchor: 'postRows', label: 'Boost a post on Dev’s desk' });
    }
  }

  if (want.includes('invite')) {
    const emails = [...new Set((String(o.text).match(EMAIL_RE) || []).map(e => e.toLowerCase()))].filter(e => e !== String(o.email).toLowerCase()).slice(0, 3);
    if (!o.canAct) lines.push('COULD NOT: managers can’t send invites for the artist.');
    else if (!emails.length) lines.push('NEED: the email address of the person to invite (a producer, engineer, manager or artist friend).');
    else {
      const sent = [], already = [], limit = [];
      const used = (await db(`workspace_autopilot?owner_id=eq.${enc(o.owner)}&kind=eq.invite_sent&created_at=gte.${month()}-01&select=ref`).catch(() => null)) || [];
      let left = 5 - used.length;
      for (const to of emails) {
        if (await ran(o.owner, 'invite_sent', to)) { already.push(to); continue; }
        if (left <= 0) { limit.push(to); continue; }
        const months = Math.max(0, Math.min(12, parseInt(process.env.ARTIST_INVITE_MONTHS || '0', 10) || 0));
        const code = 'SS-' + Math.random().toString(36).slice(2, 8).toUpperCase();
        try { await db('workspace_codes', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: { code, max_uses: 1, gift_months: months, note: clip('Invite from ' + (who || o.email), 80), created_by: o.email } }); } catch (e) { continue; }
        const ok = await send({ to, replyTo: o.email, key: 'inv-' + o.owner + '-' + to, subject: `${who || 'An artist'} invited you to StudioSound`,
          html: `<h2 style="font-size:20px;margin:0 0 10px;">${esc(who || 'An artist')} invited you to StudioSound.</h2>
            <p>StudioSound is where independent artists make covers, masters and lyric videos, plan releases and run their socials, with a crew of AI agents in the Artist Workspace that does the work with you.</p>
            <p>Your invite code for the Artist Workspace: <b style="font-size:18px;letter-spacing:1px;">${code}</b> (one use).${months ? ` It comes with ${months} month${months === 1 ? '' : 's'} of Premium.` : ' The Workspace is part of Premium.'}</p>
            <p><a href="https://studiosound.ai/app.html#workspace" style="display:inline-block;background:#00FFD1;color:#05050a;font-weight:700;text-decoration:none;padding:12px 22px;border-radius:999px;">Join and use your code</a></p>
            <p>Sign up free, open My Studio, choose “I have a code” and enter it. Reply to this email to reach ${esc(who || 'the artist')}.</p>` });
        if (ok) { await mark(o.owner, 'invite_sent', to, { code }).catch(() => {}); sent.push(to); left--; }
      }
      lines.push((sent.length ? `DONE: emailed a StudioSound invite with a one-use Workspace code to ${sent.join(', ')}. ` : '') + (already.length ? `Already invited before: ${already.join(', ')}. ` : '') + (limit.length ? `Not sent (5 invites a month): ${limit.join(', ')}. ` : '') + (!sent.length && !already.length && !limit.length ? 'COULD NOT: the invite didn’t send just now; say to ask again in a minute.' : ''));
    }
  }

  if (want.includes('split')) {
    if (o.mode !== 'desk') lines.push('NEED: split sheets are done on your desk in My Studio so they can check the names and percentages before anything is sent. Tell them to ask you there (e.g. “split sheet for WAVE: me 50% writer, Beat King 50% producer beatking@email.com”).');
    else {
      const draft = await splitDraft(o.owner);
      const p = await llmJson((draft ? 'Here is the split sheet drafted so far: ' + JSON.stringify({ song: draft.song, people: draft.people }) + '. Update it with the new message (add people, emails, PROs, roles, change percentages or the song as they say), keeping everything else. ' : '') + 'Pull a song split sheet out of the message. Reply JSON {"song":"","people":[{"name":"","role":"writer/producer/featured artist/etc","share":number percent,"email":"","pro":"BMI/ASCAP/SESAC/etc or empty"}]}. "me"/"I" is the artist: ' + (who || 'the artist') + ' with email ' + o.email + '. Use only what was said; never invent names, emails or percentages; a 50/50 between two people means 50 each.', String(o.text).slice(0, 1500), 500) || {};
      if (!p.song && st.song && /\b(this|the|my) (song|track|single)\b|\bit\b/i.test(o.text)) p.song = st.song;
      const c = checkSplit(p, o.email, who);
      await saveSplitDraft(o.owner, { song: c.song, people: c.people, complete: !c.missing.length });   // kept so "make it 60/40" still works
      if (c.missing.length) lines.push('NEED for the split sheet: ' + c.missing.join(', ') + '. Ask for exactly that.' + (c.people.length ? ' So far: ' + c.people.map(x => `${x.name || '?'} ${isFinite(x.share) ? x.share + '%' : '?'}${x.email ? ' ' + x.email : ''}`).join(', ') + '.' : ''));
      else { split = { song: c.song, people: c.people, total: c.total }; lines.push(`DONE: drafted the split sheet for “${c.song}”: ${c.people.map(x => `${x.name} ${x.share}%${x.role ? ' (' + x.role + ')' : ''}`).join(', ')}. It’s right below for them to check; when they tap Send, everyone with an email gets it to reply “I agree”.`); }
    }
  }
  let hooks = null;
  if (want.includes('hooks')) {
    try {
      hooks = await hookPack({ owner: o.owner, artist: who, song: st.song, about: o.text, genre: st.genre });
      if (!hooks.hooks.length) { hooks = null; lines.push('COULD NOT: the hooks didn’t come through just now; say to ask again in a minute.'); }
      else if (o.mode === 'desk') lines.push(`DONE: wrote ${hooks.hooks.length} hooks, ${hooks.captions.length} captions and hashtag sets for Instagram, TikTok and YouTube; they’re right below with copy buttons and “Use in a post”. In one or two sentences, say which hook you’d lead with and why. Don’t list them all again.`);
      else lines.push('DONE: here are the options to give them, in a short list: HOOKS: ' + hooks.hooks.map((h, i) => `${i + 1}) “${h.hook}” (${h.angle})`).join(' ') + ' CAPTIONS: ' + hooks.captions.map((c, i) => `${i + 1}) ${c}`).join(' ') + ` HASHTAGS: Instagram ${hooks.hashtags.instagram.join(' ')} | TikTok ${hooks.hashtags.tiktok.join(' ')} | YouTube ${hooks.hashtags.youtube.join(' ')}. Show all of them (you may use up to 14 short lines) and say which hook you’d lead with.`);
    } catch (e) { lines.push('COULD NOT: the hooks didn’t come through just now; say to ask again in a minute.'); }
  }

  if (want.includes('artist_name')) {
    const m = String(o.text).match(/\b(?:call me|my (?:artist|stage) name is|change my (?:artist |stage )?name to|use (?:the name|my artist name)|put my (?:artist )?name as|i go by)\s*[:\-]?\s*["“']?([^"”'\n.!?,;]{2,40})/i);
    const name = m ? m[1].trim().replace(/\s+(please|pls|instead|from now on|on the (wall|billboard|screen))$/i, '').replace(/\s+/g, ' ') : '';
    if (!o.canAct) lines.push('COULD NOT: only the artist can change their artist name.');
    else if (!name) lines.push('NEED: the exact artist name they want shown.');
    else {
      try {
        const u = await authUser(o.owner);
        const r = await fetch(process.env.SUPABASE_URL + '/auth/v1/admin/users/' + encodeURIComponent(o.owner), { method: 'PUT',
          headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + process.env.SUPABASE_SERVICE_ROLE_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({ user_metadata: Object.assign({}, (u && u.user_metadata) || {}, { artist_name: name }) }) });
        if (!r.ok) throw Error('metadata ' + r.status);
        rename = name;
        lines.push(`DONE: changed their artist name to “${name}”. The studio wall, the crew and their emails use it from now on.`);
      } catch (e) { lines.push('COULD NOT: the name didn’t save just now; say to ask again in a minute.'); }
    }
  }

  if (want.includes('calendar_connect') && !want.includes('calendar_add')) {
    const on = await calendarLinked(o.owner).catch(() => null);
    if (on) lines.push('DONE: their Google Calendar is already connected. Tell them you can put sessions, shows and deadlines on it whenever they ask (day and time).');
    else lines.push('NEED: Google Calendar gets connected by the artist, one time, because Google has them sign in themselves. Tell them exactly: open the Inbox & calendar tab in their studio, tap Connect Google Calendar, and sign in with the Google account whose calendar they use. After that you can add events for them. Never mention Stop One, Stop One links or the artist portal for this.');
  }

  if (want.includes('calendar_add')) {
    if (!o.canAct) lines.push('COULD NOT: only the artist can add to their calendar.');
    else {
      const p = await llmJson('Pull calendar events out of the message. Today is ' + todayNY() + ' (New York). Reply JSON {"events":[{"title":"short event name","date":"YYYY-MM-DD","time":"HH:MM 24h or null for all-day","hours":number or null,"location":"or null","note":"or null"}]}. Resolve words like tomorrow or Friday from today. Never invent a date or time that wasn’t said; if no date was given, return an empty list. Max 10 events.', String(o.text).slice(0, 1500), 500) || {};
      const evs = (Array.isArray(p.events) ? p.events : []).filter(e => e && /^\d{4}-\d{2}-\d{2}$/.test(e.date || '') && clip(e.title, 120)).slice(0, 10)
        .map(e => ({ key: 'lil-' + e.date + '-' + clip(e.title, 60).toLowerCase().replace(/[^a-z0-9]+/g, '-') + (/^\d{2}:\d{2}$/.test(e.time || '') ? '-' + e.time.replace(':', '') : ''),
          title: clip(e.title, 120), date: e.date, time: /^\d{2}:\d{2}$/.test(e.time || '') ? e.time : undefined, hours: Number(e.hours) > 0 ? Math.min(24, Number(e.hours)) : undefined, location: clip(e.location, 120) || undefined, note: clip(e.note, 300) }));
      if (!evs.length) lines.push('NEED: what to put on their Google Calendar and the date (and time, if it isn’t all day).');
      else {
        const r = await addEvents(o.owner, evs).catch(e => ({ error: 'failed' }));
        const what = evs.map(e => `“${e.title}” on ${new Date(e.date + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })}${e.time ? ' at ' + new Date('2000-01-01T' + e.time + ':00Z').toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }) : ' (all day)'}`).join(', ');
        if (r.error === 'not_connected') lines.push('NEED: Google Calendar isn’t connected yet. Tell them to tap Connect Google Calendar in Inbox & calendar on your desk (one time), then ask again. Never send them to the Stop One portal for this.');
        else if (r.error === 'reconnect') lines.push('NEED: their Google Calendar connection expired. Tell them to reconnect it in Inbox & calendar on your desk, then ask again.');
        else if (r.error) lines.push('COULD NOT: Google Calendar didn’t answer just now; say to ask again in a minute.');
        else lines.push(`DONE: added to their Google Calendar: ${what}${evs.some(e => e.time) ? ' (with a reminder an hour before)' : ''}.`);
      }
    }
  }

  if (want.includes('notify')) {
    if (!o.canAct) lines.push('COULD NOT: managers can’t set notifications for the artist.');
    else {
      await flagNotify(o.owner).catch(() => {});
      lines.push(`DONE: you’ll email them the link${/\b(posts|them|all|everything)\b/i.test(o.text) ? 's' : ''} at ${o.email} the moment it goes live (posts are checked every 10 minutes, YouTube uploads right away), and drop the same note in their inbox here. This works for the next 3 days.`);
    }
  }

  if (want.includes('email_link')) {
    const r = await emailLatest(o).catch(e => ({ error: e.message }));
    if (r.sent) lines.push(`DONE: you just emailed them ${r.count} link${r.count === 1 ? '' : 's'} at ${o.email}: ${r.what}. Tell them it’s in their email now.`);
    else if (r.none && !/\b(link|links|url|video|post|cover|flyer|artwork|file|clip|song|beat)\b/i.test(o.text)) {
      try { const B = await import('./_brief.js'); lines.push(B.numbersEmailNote(await B.emailTodaysBrief(o.owner, o.email))); }
      catch (e) { lines.push('COULD NOT: the email didn’t send just now; say to ask again in a minute.'); }
    }
    else if (r.none) lines.push('NEED: nothing has been posted or saved in the last 3 days to send yet. If they meant something that’s still being made, offer to email the link the moment it’s posted (they can say “email me the link when it’s posted”).');
    else lines.push('COULD NOT: the email didn’t send just now; say to ask again in a minute.');
  }
  return { lines, go, split, comments, hooks, rename };
}

// Hooks, captions and hashtags for a post: several options to pick from, tuned per platform.
// Built from the song, the artist's own words about the post, and what's been working on their accounts.
// Hashtags follow current best practice (a few relevant tags beat 30 generic ones); there's no live trend feed.
export async function hookPack({ owner, artist, song, about, genre }) {
  let working = '';
  try { const sm = await socialSummary(owner); if (sm.top.length) working = 'Their best recent posts: ' + sm.top.slice(0, 3).map(p => `${p.name}: “${p.caption}” (${p.views} views)`).join('; ') + '.'; } catch (e) {}
  const p = await llmJson(`You write social media hooks for independent music artists. Reply JSON:
{"hooks":[{"hook":"on-screen text or first spoken line for the first 2 seconds, max 12 words","angle":"2-4 words, e.g. curiosity, relatable, flex, behind the scenes, challenge"}] (exactly 6, all different angles),
 "captions":[ "ready-to-paste caption, 1-3 short lines, no hashtags, may end with a call to action" ] (exactly 3),
 "hashtags":{"instagram":["5 tags"],"tiktok":["4 tags"],"youtube":["3 tags, include #Shorts"]}}
Rules: hooks stop the scroll (curiosity gaps, bold claims, relatable moments, POV, a story in one line), sound like a real artist talking, specific to this song and post, never corny, no emojis in hooks. Strong styles to learn from (don't copy): "POV: you just found your new favorite song", "I almost didn't put this one out", "Made this at 3am after the worst day of my year", "If you're going through it right now, this one's for you", "Tell me this isn't the hardest intro you've heard this year". Banned clichés: hits different, vibes, energy, fire, banger, crazy, wait for it, game changer.
Hashtags: start with #, no spaces, mix 1-2 broad music tags, 2 genre or scene tags, and 1 branded tag from the song or artist name; nothing banned or spammy (#follow4follow, #like4like). Use only what you know; don't invent stats.`,
    `Artist: ${artist || 'unknown'}\nSong: ${song || 'unknown'}\nGenre/sound: ${genre || 'unknown'}\nWhat the post is about: ${String(about || '').slice(0, 600) || 'promoting the song'}\n${working}`, 900) || {};
  const tag = t => '#' + String(t || '').replace(/^#+/, '').replace(/[^\p{L}\p{N}_]/gu, '').slice(0, 40);
  const tags = a => [...new Set((Array.isArray(a) ? a : []).map(tag).filter(t => t.length > 2))].slice(0, 8);
  const yt = tags(p.hashtags && p.hashtags.youtube);
  if (!yt.some(t => /^#shorts$/i.test(t))) yt.unshift('#Shorts');
  return {
    hooks: (Array.isArray(p.hooks) ? p.hooks : []).map(h => ({ hook: clip(h && h.hook, 120), angle: clip(h && h.angle, 30) })).filter(h => h.hook).slice(0, 8),
    captions: (Array.isArray(p.captions) ? p.captions : []).map(c => clip(c, 400)).filter(Boolean).slice(0, 4),
    hashtags: { instagram: tags(p.hashtags && p.hashtags.instagram), tiktok: tags(p.hashtags && p.hashtags.tiktok), youtube: yt.slice(0, 4) },
  };
}

// "Email me the link": the newest live posts, YouTube uploads and files in My Assets from the last 3 days
async function emailLatest(o) {
  const since = new Date(Date.now() - 3 * 864e5).toISOString(), items = [];
  const posts = (await db(`workspace_social_posts?owner_id=eq.${enc(o.owner)}&created_at=gte.${since}&order=created_at.desc&limit=8&select=platform,status,public_url,caption`).catch(() => null)) || [];
  for (const p of posts) if (p.status === 'published' && p.public_url) items.push({ label: (p.platform[0].toUpperCase() + p.platform.slice(1)) + ' post: “' + clip(p.caption, 50) + '”', url: p.public_url });
  const yt = (await db(`workspace_youtube_uploads?owner_id=eq.${enc(o.owner)}&video_id=not.is.null&order=created_at.desc&limit=3&select=video_id,payload,privacy`).catch(() => null)) || [];
  for (const v of yt) items.push({ label: 'YouTube: “' + clip(v.payload && v.payload.snippet && v.payload.snippet.title, 60) + '”' + (v.privacy && v.privacy !== 'public' ? ' (' + v.privacy + ')' : ''), url: 'https://youtu.be/' + v.video_id });
  try {   // newest finished files in My Assets (lyric videos, flyers, covers)
    const r = await fetch(process.env.SUPABASE_URL + '/storage/v1/object/list/assets', { method: 'POST', headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + process.env.SUPABASE_SERVICE_ROLE_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefix: o.owner + '/', limit: 30, sortBy: { column: 'created_at', order: 'desc' } }), signal: AbortSignal.timeout(8000) });
    const files = r.ok ? await r.json() : [];
    if (!r.ok) console.error('lil links: assets list', r.status, (await r.text().catch(() => '')).slice(0, 200));
    for (const f of files) {
      if (!f || !f.name || (f.created_at && f.created_at < since) || !/\.(mp4|webm|mov|jpg|jpeg|png)$/i.test(f.name) || /^transcribe-/.test(f.name)) continue;
      const kind = /\.(mp4|webm|mov)$/i.test(f.name) ? (/lyric/i.test(f.name) ? 'Lyric video' : 'Video') : (/^post-/.test(f.name) ? 'Post image' : 'Image');
      items.push({ label: kind + ' (' + f.name.replace(/\.[a-z0-9]+$/i, '').slice(0, 40) + ')', url: process.env.SUPABASE_URL + '/storage/v1/object/public/assets/' + o.owner + '/' + f.name });
      if (items.length >= 10) break;
    }
  } catch (e) { console.error('lil links: assets', e.message); }
  if (!items.length) return { none: true };
  const ok = await send({ to: o.email, key: 'links-' + o.owner + '-' + Math.floor(Date.now() / 6e5), subject: 'Your links from Lil Stoppp',
    html: `<p>Here’s what you asked for:</p><ul style="padding-left:18px;">${items.map(i => `<li style="margin:6px 0;">${esc(i.label)}: <a href="${esc(i.url)}">${esc(i.url)}</a></li>`).join('')}</ul><p>Everything is also in My Studio: <a href="https://studiosound.ai/app.html#workspace">studiosound.ai</a></p>` });
  return ok ? { sent: true, count: items.length, what: items.slice(0, 4).map(i => i.label).join('; ') } : { error: 'send' };
}
