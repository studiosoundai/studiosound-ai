import { db } from './_watch.js';
import { crewDigest, releaseMove, saveMessage, sendCrewEmail, markEmailed, crewEmailHtml, plainText } from './_crew.js';
import { todaysEvents } from './workspace-calendar.js';

// Lil Stoppp's daily brief (every morning, 9am New York, and "Send me today's brief" in Lil's inbox):
// today's calendar, today's release move, what Dev has posting today and waiting for approval, the crew's numbers,
// anything that moved overnight, and what needs the artist. Saved to the in-app inbox; emailed when crew emails are on.

const ZONE = 'America/New_York';
export const todayNY = () => new Date().toLocaleDateString('en-CA', { timeZone: ZONE });
const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');
const PNAME = { instagram: 'Instagram', facebook: 'Facebook', threads: 'Threads', tiktok: 'TikTok', youtube: 'YouTube' };

async function postsToday(owner, day) {
  const rows = (await db('workspace_social_posts?owner_id=eq.' + encodeURIComponent(owner) + '&select=platform,status,due_at&status=in.(draft,scheduled,submitting,processing,provider_review)&limit=400').catch(() => null)) || [];
  const waiting = rows.filter(r => r.status === 'draft').length;
  const today = rows.filter(r => r.status !== 'draft' && r.due_at && new Date(r.due_at).toLocaleDateString('en-CA', { timeZone: ZONE }) === day);
  return { waiting, today: today.length, platforms: [...new Set(today.map(r => PNAME[r.platform] || r.platform))] };
}

export async function buildBrief(owner, ctx, names, alerts = [], fans = {}) {
  const st = ctx.state || {}, day = todayNY();
  const pretty = new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });
  const d = crewDigest(ctx, names), sections = [], needs = [...d.needs];
  const lil = [];
  let events = null;
  try { events = await todaysEvents(owner); } catch (e) { events = null; }
  if (events) lil.push(events.length ? 'On the calendar today: ' + events.slice(0, 6).map(e => e.time + ' ' + e.title + (e.room ? ' (' + e.room + ')' : '')).join('; ') + '.' : 'Nothing on the calendar today.');
  const move = releaseMove(st);
  if (move) lil.push((move.days === 0 ? 'Release day. ' : 'Today’s move: ') + move.text, ...move.extra.map(x => 'Also today: ' + x + '.'));
  lil.push(...alerts);
  sections.push({ who: names.lil, lines: lil });
  const posts = await postsToday(owner, day);
  const dev = (d.sections.find(s => s.who === names.social) || { lines: [] }).lines.slice();
  if (posts.today) dev.unshift(plural(posts.today, 'post') + ' going out today on ' + posts.platforms.join(', ') + '.');
  if (fans.line) dev.push(fans.line);
  if (fans.need) needs.unshift(fans.need);
  if (Array.isArray(fans.needs)) needs.unshift(...fans.needs);
  if (posts.waiting) needs.unshift('Approve ' + plural(posts.waiting, 'post draft') + ' on ' + names.social + '’s desk.');
  for (const s of d.sections) sections.push(s.who === names.social ? { who: s.who, lines: dev } : s);
  if (dev.length && !d.sections.some(s => s.who === names.social)) sections.push({ who: names.social, lines: dev });
  const filled = sections.filter(s => s.lines.length);
  return {
    title: 'Your brief for ' + pretty,
    intro: st.song ? (d.days > 0 ? `${plural(d.days, 'day')} to “${st.song}”.` : d.days === 0 ? `“${st.song}” is out today.` : `Here’s where “${st.song}” stands.`) : 'Here’s what your crew is seeing today.',
    sections: filled.length ? sections : [{ who: names.lil, lines: ['A quiet day. Connect your socials, calendar and YouTube in the Workspace and I’ll have more for you every morning.'] }],
    needs,
  };
}

// save to the inbox (once per day) and email it when crew emails are on; force re-sends today's brief (the inbox button)
export async function sendBrief(t, content, key, { force = false } = {}) {
  const body = [content.title, content.intro, ...content.sections.filter(s => s.lines.length).map(s => s.who + ': ' + s.lines.join(' ')), content.needs.length ? 'Needs you: ' + content.needs.join(' ') : ''].filter(Boolean).join('\n\n');
  const { row, fresh } = await saveMessage(t.owner_id, key, 'assistant', 'app', body, 'daily');
  if (!row || !t.email || (!fresh && !force) || (row.emailed_at && !force)) return { saved: fresh, emailed: false };
  const sent = await sendCrewEmail(t, { subject: content.title, html: crewEmailHtml({ ...content, owner: t.owner_id, replyNote: process.env.SS_REPLY_DOMAIN ? 'Reply to this email to ask Lil Stoppp anything.' : '' }), text: plainText(content), key: key + (force ? '-' + Date.now() : '') });
  if (sent) await markEmailed(t.owner_id, row.id);
  return { saved: fresh, emailed: sent };
}

// "Lil, email me my numbers from this week": the artist asked, so it goes out now.
// Crew emails off? It still goes to the account email, because they asked for this one.
// Asking twice within 10 minutes doesn't send a second copy.
export const asksForNumbersEmail = q => {
  const s = String(q || '');
  return /\b(e-?mail|mail|send)\b[\s\S]{0,80}\b(brief(ing|s)?|numbers|stats|updates?|reports?|recap|summary|week|weekly|streams|analytics|rundown)\b/i.test(s)
      || /\b(brief(ing|s)?|numbers|stats|recap|summary|reports?|analytics|rundown)\b[\s\S]{0,60}\b(e-?mail|to my email|in my inbox|g-?mail)\b/i.test(s);
};
// "email me my brief / today's briefing / the rundown" means today's brief (what Lil's desk shows), not the weekly numbers
export const wantsTodaysBrief = q => /\b(brief(ing|s)?|rundown|daily|today'?s (update|plan|moves?)|my day)\b/i.test(String(q || '')) && !/\b(week|weekly|this week'?s numbers)\b/i.test(String(q || ''));
export async function emailTodaysBrief(owner, accountEmail) {
  const { thread, crewContext } = await import('./_crew.js');
  const t = await thread(owner);
  const to = (t && t.email) || accountEmail;
  if (!to) return { sent: false, reason: 'no_email' };
  const ctx = await crewContext(owner, accountEmail || to), st = ctx.state || {};
  const names = { lil: st.agent || 'Lil Stoppp', release: 'Jules', social: 'Dev', fox: 'Blixy', finance: 'Carmen' };
  const r = await sendBrief({ ...t, email: to }, await buildBrief(owner, ctx, names), 'daily-' + todayNY(), { force: true });
  return { sent: !!r.emailed, to, brief: true, hasNumbers: true };
}
// one entry point for "email me …": today's brief or this week's numbers; '' when they didn't ask for either
export async function emailOnAsk(owner, accountEmail, text) {
  if (!asksForNumbersEmail(text)) return '';
  try { return numbersEmailNote(wantsTodaysBrief(text) ? await emailTodaysBrief(owner, accountEmail) : await emailNumbers(owner, accountEmail)); }
  catch (e) { console.error('lil email brief', e.message); return numbersEmailNote({}); }
}
export async function emailNumbers(owner, accountEmail) {
  const { thread, crewContext } = await import('./_crew.js');
  const t = await thread(owner);
  const to = (t && t.email) || accountEmail;
  if (!to) return { sent: false, reason: 'no_email' };
  const ctx = await crewContext(owner, accountEmail || to), st = ctx.state || {};
  const names = { lil: st.agent || 'Lil Stoppp', release: 'Jules', social: 'Dev', fox: 'Blixy', finance: 'Carmen' };
  const d = crewDigest(ctx, names);
  try {
    const { inboxCounts } = await import('./_social-inbox.js');
    const f = await inboxCounts(owner, new Date(Date.now() - 7 * 864e5).toISOString());
    if (f && (f.comments || f.dms)) {
      const line = `${f.comments} new comment${f.comments === 1 ? '' : 's'} and ${f.dms} DM${f.dms === 1 ? '' : 's'} this week.`;
      const dev = d.sections.find(x => x.who === names.social);
      if (dev) dev.lines.push(line); else d.sections.push({ who: names.social, lines: [line] });
    }
  } catch (e) {}
  const filled = d.sections.filter(s => s.lines.length);
  const content = {
    title: 'Your numbers this week',
    intro: st.song ? `Here’s where you stand${d.days > 0 ? `, ${d.days} day${d.days === 1 ? '' : 's'} out from “${st.song}”` : d.days === 0 ? ` on release day for “${st.song}”` : ` with “${st.song}”`}.` : 'Here’s what your crew is seeing this week.',
    sections: filled.length ? filled : [{ who: names.lil, lines: ['No numbers have come in yet. Connect YouTube in the Song Report Card and your socials on Dev’s desk, and they’ll show up here every week.'] }],
    needs: d.needs,
  };
  const bucket = Math.floor(Date.now() / 6e5);
  const r = await sendBrief({ ...t, email: to }, content, 'numbers-' + bucket);
  return { sent: !!r.emailed, already: !r.saved && !r.emailed, to, hasNumbers: filled.length > 0 };
}
export function numbersEmailNote(r) {
  if (!r) return '';
  if (r.sent && r.brief) return `DONE JUST NOW: you emailed the artist today’s brief at ${r.to}. Confirm it’s on the way and that it’s also saved in their inbox here.`;
  if (r.sent) return `DONE JUST NOW: you emailed the artist “Your numbers this week” at ${r.to}${r.hasNumbers ? '' : ' (it says no numbers have come in yet and how to connect them)'}. Confirm it’s on the way and mention it’s also saved in their inbox here.`;
  if (r.already) return `DONE A FEW MINUTES AGO: “Your numbers this week” was already emailed to ${r.to}. Say it’s already in their email and inbox.`;
  if (r.reason === 'no_email') return 'COULD NOT EMAIL: there’s no email address on this account. Say the numbers are in My Studio and that they can turn on crew emails in Lil’s inbox.';
  return 'COULD NOT EMAIL: the email didn’t go out just now. Say the numbers are saved in their inbox here and to ask again in a minute.';
}
