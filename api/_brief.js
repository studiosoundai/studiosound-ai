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
