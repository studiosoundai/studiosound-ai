import { accountUser, isOps } from './_usage.js';
import { db } from './_watch.js';
import { buildIssue, weekOf, recipients, sendBatch, sendPreview, newsHtml, readUnsub, readAct, PREVIEW_TO, BEATS } from './_news.js';

// The StudioSound Weekly.
//   Cron (Authorization: Bearer CRON_SECRET), hourly in the day: Monday builds this week's issue and emails the team a preview
//   with Approve / Send now / Hold buttons. Nothing goes to readers until the team approves it. Approved issues go out
//   Tuesday 11am New York (or right away if approved later). Unapproved at send time: one reminder email, then it waits.
//   GET/POST ?act=approve|send|hold&i=<issue id>&k=<sig> -> the buttons in the team's email (GET shows a confirm button, so
//   mail scanners that open links can't approve anything; POST does it)
//   GET  ?unsub=<email>&k=<sig>  -> unsubscribe page (one click); POST with the same query = one-click unsubscribe from mail apps
//   GET  ?resub=<email>&k=<sig>  -> subscribe again
//   POST { action } as the StudioSound team (back office):
//     'issue' -> this week's issue (or { week }) + audience counts; 'build' -> research and write it now;
//     'save' { id, subject, intro, move, stories, stop_one, stop_one_custom } ; 'hold' / 'release' { id } ;
//     'test' { id } -> preview to you ; 'preview' { id } -> the email's HTML ; 'send_now' { id }

const BATCH = 100;
const page = (title, body) => `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head>
<body style="margin:0;background:#05050a;color:#e9edf5;font-family:Arial,Helvetica,sans-serif;"><div style="max-width:520px;margin:12vh auto;padding:28px;text-align:center;">
<img src="https://studiosound.ai/assets/email/header.jpg" width="200" alt="StudioSound" style="width:200px;height:auto;"><h1 style="font-size:22px;margin:22px 0 10px;">${title}</h1>${body}</div></body></html>`;

export default async function handler(req, res) {
  const q = req.query || {};
  try {
    // ---- unsubscribe / resubscribe (no sign-in; the link is signed) ----
    if (q.unsub || q.resub) {
      const email = readUnsub(q.unsub || q.resub, q.k);
      if (!email) { res.status(400).setHeader('Content-Type', 'text/html'); return res.end(page('That link didn’t work', '<p style="color:#9aa0b4;">Write to hello@studiosound.ai and we’ll take you off the list.</p>')); }
      if (q.unsub && (req.method === 'POST' || req.method === 'GET')) {
        await db('news_unsubscribes?on_conflict=email', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' }, body: { email } });
        if (req.method === 'POST') return res.status(200).json({ ok: true });
        res.setHeader('Content-Type', 'text/html');
        return res.end(page('You’re unsubscribed', `<p style="color:#9aa0b4;line-height:1.6;">${email} won’t get the StudioSound Weekly anymore. Your account and crew emails aren’t affected.</p>
<p><a href="/api/news?resub=${encodeURIComponent(q.unsub)}&k=${encodeURIComponent(q.k)}" style="color:#00FFD1;">Changed your mind? Subscribe again</a></p>`));
      }
      await db('news_unsubscribes?email=eq.' + encodeURIComponent(email), { method: 'DELETE' });
      res.setHeader('Content-Type', 'text/html');
      return res.end(page('You’re back on the list', '<p style="color:#9aa0b4;">The StudioSound Weekly arrives Tuesdays.</p><p><a href="https://studiosound.ai/app.html" style="color:#00FFD1;">Open StudioSound</a></p>'));
    }

    // ---- the team's email buttons ----
    if (q.act) {
      res.setHeader('Content-Type', 'text/html');
      if (!readAct(q.i, q.act, q.k)) { res.status(400); return res.end(page('That link didn’t work', '<p style="color:#9aa0b4;">Open Weekly News in the Studio instead.</p>')); }
      const [issue] = (await db('news_issues?id=eq.' + q.i + '&select=*')) || [];
      if (!issue) { res.status(404); return res.end(page('That issue is gone', '<p style="color:#9aa0b4;">Open Weekly News in the Studio.</p>')); }
      const label = { approve: 'Approve this issue', send: 'Send it to everyone now', hold: 'Hold this issue' }[q.act];
      if (issue.status === 'sent' || issue.status === 'sending') return res.end(page(issue.status === 'sent' ? 'Already sent' : 'Already sending', `<p style="color:#9aa0b4;">“${escH(issue.subject)}” ${issue.status === 'sent' ? 'went to ' + issue.sent_count + ' people.' : 'is going out now.'}</p>`));
      if (req.method !== 'POST') {
        const n = (await recipients()).length;
        const what = q.act === 'hold' ? 'It won’t go out until you approve it again.' : q.act === 'send' ? 'It goes to all ' + n + ' people right now.' : Date.now() >= new Date(issue.send_at).getTime() ? 'Its send time has passed, so it goes to all ' + n + ' people right away.' : 'It goes to all ' + n + ' people ' + nyTime(issue.send_at) + '.';
        return res.end(page(label + '?', `<p style="color:#e9edf5;font-weight:700;">“${escH(issue.subject)}”</p><p style="color:#9aa0b4;line-height:1.6;">${what}</p>
<form method="POST"><button style="margin-top:10px;padding:13px 26px;border:0;border-radius:10px;background:${q.act === 'hold' ? '#ffb4b4' : '#00FFD1'};color:#05050a;font-weight:700;font-size:15px;cursor:pointer;">${label}</button></form>
<p style="margin-top:18px;"><a href="/app.html#news" style="color:#00FFD1;">Edit it in the Studio first</a></p>`));
      }
      if (q.act === 'hold') {
        await db('news_issues?id=eq.' + issue.id, { method: 'PATCH', body: { status: 'held', approved_at: null, updated_at: new Date().toISOString() } });
        return res.end(page('Held', '<p style="color:#9aa0b4;">It won’t go out. Approve it from the Studio’s Weekly News when you’re ready.</p>'));
      }
      const now = new Date().toISOString();
      const due = q.act === 'send' || Date.now() >= new Date(issue.send_at).getTime();
      await db('news_issues?id=eq.' + issue.id, { method: 'PATCH', body: { status: due ? 'sending' : 'draft', approved_at: now, approved_by: 'email', updated_at: now, ...(q.act === 'send' ? { send_at: now } : {}) } });
      if (!due) return res.end(page('Approved', `<p style="color:#9aa0b4;line-height:1.6;">It goes out ${nyTime(issue.send_at)}. You can still edit or hold it in the Studio until then.</p>`));
      const r = await sendRound({ ...issue, status: 'sending' }, 240000);
      return res.end(page(r.status === 'sent' ? 'Sent' : 'Sending', `<p style="color:#9aa0b4;">${r.status === 'sent' ? 'It went to ' + r.total + ' people.' : r.total + ' sent so far. The rest go out within the hour.'}</p>`));
    }

    // ---- cron ----
    const auth = req.headers.authorization || '';
    if (req.method === 'GET' && process.env.CRON_SECRET && auth === 'Bearer ' + process.env.CRON_SECRET) return res.json(await cron(q));

    // ---- the team ----
    if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
    const user = await accountUser(req);
    if (!user || user.denied) return res.status(401).json({ error: 'Sign in first.' });
    if (!isOps(user.actor_email || user.email)) return res.status(403).json({ error: 'The Weekly is run by the StudioSound team.' });
    const b = req.body || {};
    const byId = async () => { const [i] = (await db('news_issues?id=eq.' + encodeURIComponent(b.id || '') + '&select=*')) || []; if (!i) throw Object.assign(new Error('That issue is gone.'), { status: 404 }); return i; };

    if (b.action === 'ping') return res.json({ ok: true });
    if (b.action === 'issue') {
      const week = /^\d{4}-\d{2}-\d{2}$/.test(b.week || '') ? b.week : weekOf();
      const [issue] = (await db('news_issues?week=eq.' + week + '&select=*')) || [];
      const past = (await db('news_issues?select=week,subject,status,sent_count&order=week.desc&limit=8')) || [];
      const [list, outs] = await Promise.all([recipients(), db('news_unsubscribes?select=email&limit=10000').catch(() => [])]);
      return res.json({ week, issue: issue || null, past, audience: list.length, unsubscribed: (outs || []).length, beats: BEATS.map(x => x.who) });
    }
    if (b.action === 'build') {
      const issue = await buildIssue(/^\d{4}-\d{2}-\d{2}$/.test(b.week || '') ? b.week : weekOf());
      return res.json({ issue });
    }
    if (b.action === 'save') {
      const i = await byId();
      if (['sending', 'sent'].includes(i.status)) return res.status(409).json({ error: 'This issue has already gone out.' });
      const who = ['Lil Stoppp', 'Dev', 'Jules', 'Carmen', 'Nova'];
      const patch = { updated_at: new Date().toISOString() };
      if (typeof b.subject === 'string') patch.subject = b.subject.trim().slice(0, 90);
      if (typeof b.intro === 'string') patch.intro = b.intro.trim().slice(0, 600);
      if (typeof b.move === 'string') patch.move = b.move.trim().slice(0, 300);
      if (typeof b.yt_tip === 'string') patch.yt_tip = b.yt_tip.trim().slice(0, 300);
      if (typeof b.stop_one_custom === 'string') patch.stop_one_custom = b.stop_one_custom.trim().slice(0, 1500) || null;
      if (b.stop_one && typeof b.stop_one === 'object') patch.stop_one = b.stop_one.body ? { title: String(b.stop_one.title || 'Stop One update').slice(0, 120), body: String(b.stop_one.body).slice(0, 1000) } : null;
      if (Array.isArray(b.stories)) patch.stories = b.stories.filter(s => s && who.includes(s.who) && s.title && s.body)
        .map(s => ({ who: s.who, title: String(s.title).slice(0, 140), body: String(s.body).slice(0, 1200), url: /^https:\/\//.test(s.url || '') ? String(s.url).slice(0, 500) : '', important: s.important === true, ...(s.section === 'youtube' ? { section: 'youtube' } : {}) })).slice(0, 20);
      const [issue] = (await db('news_issues?id=eq.' + i.id, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: patch })) || [];
      return res.json({ issue });
    }
    if (b.action === 'approve') {
      const i = await byId();
      if (['sending', 'sent'].includes(i.status)) return res.status(409).json({ error: 'This issue has already gone out.' });
      if (!i.subject || !(i.stories || []).length) return res.status(400).json({ error: 'The issue needs a subject and at least one story.' });
      const now = new Date().toISOString(), due = Date.now() >= new Date(i.send_at).getTime();
      await db('news_issues?id=eq.' + i.id, { method: 'PATCH', body: { status: due ? 'sending' : 'draft', approved_at: now, approved_by: user.actor_email || user.email, updated_at: now } });
      if (due) return res.json(await sendRound({ ...i, status: 'sending' }, 45000));
      return res.json({ status: 'approved' });
    }
    if (b.action === 'hold' || b.action === 'release') {
      const i = await byId();
      if (['sending', 'sent'].includes(i.status)) return res.status(409).json({ error: 'This issue has already gone out.' });
      const [issue] = (await db('news_issues?id=eq.' + i.id, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: { status: b.action === 'hold' ? 'held' : 'draft', ...(b.action === 'hold' ? { approved_at: null } : {}), updated_at: new Date().toISOString() } })) || [];
      return res.json({ issue });
    }
    if (b.action === 'preview') { const i = await byId(); return res.json({ html: newsHtml(i, user.email) }); }
    if (b.action === 'test') { const i = await byId(); await sendPreview(i, [user.actor_email || user.email], 'Test copy for you. Nothing has gone to readers.', { actions: !i.approved_at }); return res.json({ ok: true, to: user.actor_email || user.email }); }
    if (b.action === 'send_now') {
      const i = await byId();
      if (i.status === 'sent') return res.status(409).json({ error: 'Already sent.' });
      if (!i.subject || !(i.stories || []).length) return res.status(400).json({ error: 'The issue needs a subject and at least one story.' });
      await db('news_issues?id=eq.' + i.id, { method: 'PATCH', body: { status: 'sending', send_at: new Date().toISOString(), approved_at: new Date().toISOString(), approved_by: user.actor_email || user.email } });
      return res.json(await sendRound({ ...i, status: 'sending' }, 45000));
    }
    return res.status(400).json({ error: 'Unknown action.' });
  } catch (e) {
    console.error('news', e.message);
    return res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong.' });
  }
}

// one round of sending: as many batches as fit in the time; marks the issue sent when everyone has it
async function sendRound(issue, budget) {
  const start = Date.now();
  let sent = 0;
  while (Date.now() - start < budget) {
    const done = new Set(((await db('news_sends?issue_id=eq.' + issue.id + '&select=email&limit=100000')) || []).map(r => r.email));
    const todo = (await recipients()).filter(e => !done.has(e)).slice(0, BATCH);
    if (!todo.length) {
      await db('news_issues?id=eq.' + issue.id, { method: 'PATCH', body: { status: 'sent', sent_count: done.size, updated_at: new Date().toISOString() } });
      return { status: 'sent', sent, total: done.size };
    }
    sent += await sendBatch(issue, todo);
    await new Promise(r => setTimeout(r, 600));   // stay under the email service's rate limit
  }
  const total = ((await db('news_sends?issue_id=eq.' + issue.id + '&select=email&limit=100000')) || []).length;
  await db('news_issues?id=eq.' + issue.id, { method: 'PATCH', body: { sent_count: total } });
  return { status: 'sending', sent, total };
}

const nyTime = iso => new Date(iso).toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'long', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' New York time';
const escH = t => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function cron(q) {
  const day = new Date().toLocaleDateString('en-US', { weekday: 'short', timeZone: 'America/New_York' });
  const week = weekOf(), out = { day, week };
  // finish anything still going out (any week)
  const [going] = (await db('news_issues?status=eq.sending&select=*&order=week.desc&limit=1')) || [];
  if (going) { Object.assign(out, { finishing: going.week }, await sendRound(going, 45000)); return out; }
  const [issue] = (await db('news_issues?week=eq.' + week + '&select=*')) || [];
  // Monday (or a manual ?build=1): research and write, then the team's preview with Approve / Send now / Hold
  if ((day === 'Mon' || q.build === '1') && (!issue || (issue.status === 'draft' && !issue.approved_at && q.build === '1'))) {
    const built = await buildIssue(week);
    out.built = !!built;
    if (built && (built.stories || []).length) { try { await sendPreview(built, PREVIEW_TO(), '', { actions: true }); out.preview = true; } catch (e) { out.preview_error = e.message; } }
    return out;
  }
  if (!issue || issue.status !== 'draft' || !(issue.stories || []).length || !issue.send_at || Date.now() < new Date(issue.send_at).getTime()) return out;
  // send time: approved -> it goes out; not approved -> one reminder, then it waits for the OK
  if (issue.approved_at) {
    await db('news_issues?id=eq.' + issue.id, { method: 'PATCH', body: { status: 'sending' } });
    Object.assign(out, await sendRound({ ...issue, status: 'sending' }, 45000));
  } else if (!issue.reminded_at) {
    try {
      await sendPreview(issue, PREVIEW_TO(), 'It was due to go out now. Approve it and it goes to everyone right away.', { actions: true, heading: 'Reminder: the StudioSound Weekly is waiting for your OK', subjectPrefix: '[Waiting for your OK] ' });
      await db('news_issues?id=eq.' + issue.id, { method: 'PATCH', body: { reminded_at: new Date().toISOString() } });
      out.reminded = true;
    } catch (e) { out.remind_error = e.message; }
  }
  return out;
}
