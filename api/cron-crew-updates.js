import { refreshSocial } from './_social-stats.js';
import { stopOneDay } from './workspace-command.js';
import { db } from './_watch.js';
import { randomUUID } from 'node:crypto';
import { workspaceEligible } from './workspace.js';
import { speak, spokenWeekly, saveVoiceNote } from './_voice.js';
import { buildBrief, sendBrief } from './_brief.js';
import { draftReplies, inboxCounts } from './_social-inbox.js';
import { runAutopilot } from './_autopilot.js';
import { adsTick } from './_ads.js';
import { todaysEvents } from './workspace-calendar.js';
import { spotify, spotifyReady } from './_watch.js';
import { reportSongs, stopOneNumbers, stopOneLine, deeperLine, cardLink } from './_numbers.js';
import { crewContext, crewDigest, releaseMove, findAlerts, saveMessage, sendCrewEmail, markEmailed, crewEmailHtml, plainText, prefsOf, byOwner } from './_crew.js';

// Daily crew run (Vercel cron, 9am New York). For every Artist Workspace account that has opened its inbox:
//   - every day but Monday (opt-in, off by default to keep the run light): Lil's daily brief, with today's calendar, release move, posts and alerts in one email
//   - release week (7 days up to the drop): Lil's move for today (its own email only when the daily brief is off)
//   - alerts: only when something moved (new Deezer playlists, Apple Music chart entries, Zliing orders, YouTube spike)
//   - Mondays: the weekly crew update (Jules, Dev, Blixy, Carmen + what needs the artist)
// Everything lands in the in-app inbox; it's also emailed when the artist turned crew emails on. The Monday weekly
// update is emailed to every Workspace artist by default (their verified account email) unless they turned crew emails
// off or unsubscribed; the rest stays opt-in.
// Batches: Vercel runs this every 15 minutes from 9:07 to 11:52am New York. Each run works through the artists not
// done today (alert_state.ran_on) for ~50 seconds, so no artist is skipped as the roster grows. Ads and the Stop One
// release-day step run once, on the first run of the day.
// Manual run: GET with Authorization: Bearer CRON_SECRET, ?weekly=1 to send the weekly update on any day.
// Env: CRON_SECRET, plus what _crew.js uses.

const todayNY = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const isMondayNY = () => new Date().toLocaleDateString('en-US', { weekday: 'short', timeZone: 'America/New_York' }) === 'Mon';

async function ssUser(id) {
  try {
    const r = await fetch(process.env.SUPABASE_URL + '/auth/v1/admin/users/' + id, { headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + process.env.SUPABASE_SERVICE_ROLE_KEY } });
    const u = r.ok ? await r.json() : null;
    const x = (u && u.user) || u || {};
    return { email: x.email ? String(x.email).toLowerCase() : null, verified: !!x.email_confirmed_at };
  } catch (e) { return { email: null, verified: false }; }
}
// every artist, all pages (500 at a time)
async function allThreads() {
  const out = [];
  for (let from = 0; from < 20000; from += 500) {
    const page = (await db('ss_inbox_threads?select=owner_id,email,reply_key,prefs,alert_state&order=owner_id&limit=500&offset=' + from)) || [];
    out.push(...page);
    if (page.length < 500) break;
  }
  return out;
}
async function markRan(t, day) {
  t.alert_state = { ...(t.alert_state || {}), ran_on: day };
  await db('ss_inbox_threads?' + byOwner(t.owner_id), { method: 'PATCH', body: { alert_state: t.alert_state } });
}
async function newReplyKey(t) {
  const key = randomUUID();
  await db('ss_inbox_threads?' + byOwner(t.owner_id), { method: 'PATCH', body: { reply_key: key } });
  t.reply_key = key; return key;
}

async function post(t, key, kind, content, subject) {
  const body = [content.title, content.intro, ...(content.sections || []).filter(s => s.lines.length).map(s => s.who + ': ' + s.lines.join(' ')), (content.needs || []).length ? 'Needs you: ' + content.needs.join(' ') : ''].filter(Boolean).join('\n');
  const { row, fresh } = await saveMessage(t.owner_id, key, 'assistant', 'app', body, kind);
  if (!fresh || !row || row.emailed_at || !t.email) return { saved: fresh, emailed: false };
  const sent = await sendCrewEmail(t, { subject, html: crewEmailHtml({ ...content, owner: t.owner_id, replyNote: process.env.SS_REPLY_DOMAIN ? 'Reply to this email to ask Lil Stoppp anything.' : '' }), text: plainText(content), key: key + '-' + t.owner_id });
  if (sent) await markEmailed(t.owner_id, row.id);
  return { saved: true, emailed: sent };
}

export default async function handler(req, res) {
  const auth = req.headers.authorization || '';
  if (!process.env.CRON_SECRET || auth !== 'Bearer ' + process.env.CRON_SECRET) return res.status(401).json({ error: 'Not allowed' });
  const started = Date.now(), day = todayNY(), weekly = isMondayNY() || (req.query && req.query.weekly === '1');
  const report = { checked: 0, release: 0, alerts: 0, weekly: 0, emailed: 0, skipped: 0, errors: 0, done_earlier: 0 };
  const now = new Date(), firstRun = (now.getUTCHours() === 14 && now.getUTCMinutes() < 15) || (req.query && req.query.first === '1');
  try {
    if (firstRun) { try { report.ads = await adsTick(); } catch (e) { console.error('ads tick', e && e.message); } }   // launch paid ads, read results, refund unspent budget
    const threads = await allThreads();
    for (const t of threads) {
      if ((t.alert_state || {}).ran_on === day) { report.done_earlier++; continue; }
      if (Date.now() - started > 50000) { report.unfinished = true; break; }
      try {
        const who = await ssUser(t.owner_id), email = who.email;
        if (!email || !(await workspaceEligible(t.owner_id, email))) { report.skipped++; await markRan(t, day); continue; }
        report.checked++;
        try { await refreshSocial(t.owner_id); } catch (e) { console.error('social numbers', e && e.message); }   // bundle.social analytics (Pro plan)
        const prefs = prefsOf(t), ctx = await crewContext(t.owner_id, email), st = ctx.state || {};
        const names = { lil: st.agent || 'Lil Stoppp', release: 'Jules', social: 'Dev', fox: 'Blixy', finance: 'Carmen' };
        // new comments and DMs: Lil drafts the replies now so they're waiting when the artist opens Dev's desk
        let fans = null;
        try { await draftReplies(t.owner_id, { artist: st.artist, song: st.song }); fans = await inboxCounts(t.owner_id, new Date(Date.now() - (weekly ? 7 : 1) * 864e5).toISOString()); } catch (e) { console.error('fan replies', e && e.message); }
        const fanLine = fans && (fans.comments || fans.dms) ? `${fans.comments} new comment${fans.comments === 1 ? '' : 's'} and ${fans.dms} DM${fans.dms === 1 ? '' : 's'}${weekly ? ' this week' : ''}. ${fans.drafted ? `I drafted replies to ${fans.drafted}.` : ''}`.trim() : '';
        const fanNeed = fans && fans.drafted ? `Send or skip ${fans.drafted} repl${fans.drafted === 1 ? 'y' : 'ies'} Lil wrote, on ${names.social}’s desk (Comments & DMs).` : '';
        // the crew's autopilot: release-week posts, Stop One links, release-day fan email, doubling down, studio sessions
        let artist = '';
        try { const scope = JSON.parse(st.releaseScope || '[]'); if (typeof scope[0] === 'string' && !/^[0-9a-f-]{36}$/i.test(scope[0])) artist = scope[0]; } catch (e) {}
        const auto = await runAutopilot(t.owner_id, st, email, artist, ctx, { spotify, spotifyReady, todaysEvents }).catch(e => { console.error('autopilot', e && e.message); return { lines: [], needs: [] }; });
        report.autopilot = (report.autopilot || 0) + auto.lines.length;
        const found = findAlerts(ctx, t.alert_state || {});
        const alertLines = t.alert_state && prefs.alerts ? found.alerts : [];
        // the daily brief carries the release move and the alerts; Mondays get the weekly crew update instead
        const daily = prefs.daily && !weekly;
        if (daily) {
          const r = await sendBrief(t, await buildBrief(t.owner_id, ctx, names, [...auto.lines, ...alertLines], { line: fanLine, need: fanNeed, needs: auto.needs }), 'daily-' + day);
          if (r.saved) report.daily = (report.daily || 0) + 1; if (r.emailed) report.emailed++;
        }
        // no daily brief: what the crew did on its own still gets one message (Mondays it rides in the weekly update)
        if (!daily && !weekly && (auto.lines.length || auto.needs.length)) {
          const r = await post(t, 'autopilot-' + day, 'alert', { title: 'Your crew handled a few things', sections: [{ who: names.lil, lines: auto.lines }], needs: auto.needs }, `${names.lil}: ${(auto.lines[0] || auto.needs[0]).slice(0, 70)}`);
          if (r.saved) report.alerts++; if (r.emailed) report.emailed++;
        }
        // release week
        const move = releaseMove(st);
        if (move && prefs.release && !daily) {
          const r = await post(t, move.key, 'release', { title: move.days === 0 ? `“${st.song}” is out today` : `${move.days} day${move.days === 1 ? '' : 's'} to “${st.song}”`, intro: move.text, sections: move.extra.length ? [{ who: 'Also on the plan today', lines: move.extra }] : [] },
            move.days === 0 ? `It’s out: “${st.song}”` : `${names.lil}: today’s move for “${st.song}”`);
          if (r.saved) report.release++; if (r.emailed) report.emailed++;
        }
        // alerts (the first run only records where things stand)
        if (!daily && alertLines.length) {
          const r = await post(t, 'alerts-' + day, 'alert', { title: 'Something moved', sections: [{ who: names.lil, lines: found.alerts }] }, `${names.lil}: ${found.alerts[0].slice(0, 70)}`);
          if (r.saved) report.alerts++; if (r.emailed) report.emailed++;
        }
        t.alert_state = found.seen;   // saved with today's ran_on below
        // Monday crew update
        if (weekly && prefs.weekly) {
          const d = crewDigest(ctx, names);
          if (fanLine) { const dev = d.sections.find(x => x.who === names.social); if (dev) dev.lines.push(fanLine); else d.sections.push({ who: names.social, lines: [fanLine] }); }
          if (fanNeed) d.needs.unshift(fanNeed);
          // their numbers (this replaces the separate Monday numbers email for Workspace artists)
          let links = [];
          try {
            const [stop, songs] = await Promise.all([stopOneNumbers(email, st.artist || artist), reportSongs(t.owner_id)]);
            const sl = stopOneLine(stop);
            if (sl) { const dev = d.sections.find(x => x.who === names.social); if (dev) dev.lines.push(sl); else d.sections.push({ who: names.social, lines: [sl] }); }
            if (songs.length) {
              const jules = d.sections.find(x => x.who === names.release); if (jules) jules.lines.push(deeperLine); else d.sections.unshift({ who: names.release, lines: [deeperLine] });
              links = songs.map(s => ({ url: cardLink(s), label: `Full Report Card: “${s}”`, icon: 'go' }));
            }
          } catch (e) { console.error('crew numbers', e && e.message); }
          if (auto.lines.length) { const lil = d.sections.find(x => x.who === names.lil); if (lil) lil.lines.unshift(...auto.lines); else d.sections.unshift({ who: names.lil, lines: auto.lines }); }
          d.needs.unshift(...auto.needs);
          if (d.sections.some(s => s.lines.length) || d.needs.length) {
            let voiceUrl = null;
            if (prefs.voice && t.email) {   // a one-minute voice note from Lil, linked in the email
              try { voiceUrl = await saveVoiceNote(t.owner_id, 'weekly-' + day, await speak(spokenWeekly('', st.song, d.sections, d.needs, prefsOf(t).lil_style), null, prefsOf(t).lil_style)); } catch (e) { voiceUrl = null; }
            }
            // the weekly update is emailed by default: their verified account email, unless they turned crew emails off
            const weeklyTo = t.email ? t : (who.verified && prefs.email_choice !== 'off' ? { ...t, email, reply_key: t.reply_key || await newReplyKey(t) } : t);
            const r = await post(weeklyTo, 'weekly-' + day, 'weekly', { title: 'Your crew’s week', intro: st.song ? `Here’s where “${st.song}” stands.` : 'Here’s what your crew is seeing.', sections: d.sections, needs: d.needs, voiceUrl, links }, `Your crew’s week${st.song ? ' · ' + st.song : ''}`);
            if (r.saved) report.weekly++; if (r.emailed) report.emailed++;
          }
        }
      } catch (e) { report.errors++; console.error('crew update', t.owner_id, e && e.message); }
      try { await markRan(t, day); } catch (e) {}
    }
    report.left = threads.filter(t => (t.alert_state || {}).ran_on !== day).length;
    if (firstRun) try { report.stopOne = await stopOneDay(); } catch (e) { console.error('stop one day', e && e.message); report.errors++; }   // release day: Stop One artist page
    return res.status(200).json(report);
  } catch (e) {
    console.error('cron-crew-updates', e && e.message);
    return res.status(500).json({ error: 'failed', ...report });
  }
}
