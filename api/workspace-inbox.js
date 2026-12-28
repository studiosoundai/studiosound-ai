import { randomUUID } from 'node:crypto';
import { db } from './_watch.js';
import { workspaceAccess, canAct, managerDenied } from './workspace.js';
import { thread, byOwner, exchange, prefsOf, sendReady, replyReady, unsubKey, SITE, crewContext } from './_crew.js';
import { buildBrief, sendBrief, todayNY } from './_brief.js';

// Lil Stoppp's inbox in My Studio (Inbox & calendar).
// GET                                    -> { messages, emailEnabled, email, prefs, mailReady, replyReady, lilAddress }
//   lilAddress: the artist's private address for Lil Stoppp (write anytime from their StudioSound email)
// GET ?unsub=<owner>&k=<key>             -> one-click "turn off crew emails" from any crew email (no login)
// POST { action:'message', key, body }   -> Lil answers (AI, with what the crew knows), saved once per key
// POST { action:'preferences', enabled?, prefs? } -> crew emails on/off (to the verified StudioSound email),
//                                            and which ones: weekly, release, alerts, voice
// Owner only (managers can't read or send as the artist). Workspace accounts only.

const page = msg => `<!doctype html><html><body style="font-family:Arial,sans-serif;background:#f4f5f7;color:#111;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;"><div style="background:#fff;border-radius:14px;padding:28px;max-width:420px;text-align:center;line-height:1.5;"><div style="font-weight:800;font-size:18px;margin-bottom:10px;">StudioSound<span style="color:#00b894;">.ai</span></div>${msg}<div style="margin-top:16px;"><a href="${SITE}/app.html#workspace" style="color:#00a88a;font-weight:700;">Open My Studio</a></div></div></body></html>`;

// crew emails off (unsubscribe link or the switch): remembered, so the default weekly email doesn't come back on its own
async function emailsOff(owner) {
  const [row] = (await db('ss_inbox_threads?' + byOwner(owner) + '&select=prefs')) || [];
  await db('ss_inbox_threads?' + byOwner(owner), { method: 'PATCH', body: { email: null, reply_key: randomUUID(), prefs: { ...((row && row.prefs) || {}), email_choice: 'off' } } });
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    if (req.method === 'GET' && req.query && req.query.unsub) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      const owner = String(req.query.unsub), k = String(req.query.k || '');
      if (!/^[0-9a-f-]{36}$/i.test(owner) || k !== unsubKey(owner)) return res.status(400).send(page('That link didn’t work. You can turn crew emails off in My Studio → Inbox &amp; calendar.'));
      await emailsOff(owner);
      return res.status(200).send(page('Done. Crew emails are off. Your crew’s updates still show in My Studio, and you can turn emails back on there anytime.'));
    }
    if (req.method === 'POST' && req.query && req.query.unsub) {   // mail apps' one-click unsubscribe
      const owner = String(req.query.unsub), k = String(req.query.k || '');
      if (/^[0-9a-f-]{36}$/i.test(owner) && k === unsubKey(owner)) await emailsOff(owner);
      return res.status(200).end();
    }
    if (!['GET', 'POST'].includes(req.method)) return res.status(405).json({ error: 'method' });
    const w = await workspaceAccess(req);
    if (!w.ok) return res.status(w.status).json({ error: w.reason === 'signin' ? 'Sign in to Studio Sound.' : 'Your crew inbox is part of the Artist Workspace.' });
    // managers read the artist's crew messages; full-control managers can also message Lil; emails stay the artist's call
    const owner = w.accountId;
    const t = await thread(owner);
    const state = () => ({ emailEnabled: !!t.email, email: t.email || null, prefs: prefsOf(t), mailReady: sendReady(), replyReady: replyReady(),
      weeklyDefault: !t.email && prefsOf(t).email_choice !== 'off' && sendReady(), accountEmail: w.actingAs ? null : (w.accountEmail || null),
      lilAddress: t.email && replyReady() && t.reply_key ? 'lil+' + t.reply_key + '@' + process.env.SS_REPLY_DOMAIN : null });
    if (req.method === 'GET') {
      const rows = await db('ss_inbox_messages?' + byOwner(owner) + '&select=id,role,channel,kind,body,created_at&order=id.desc&limit=100');
      return res.json({ messages: (rows || []).reverse(), ...state() });
    }
    const b = req.body || {};
    if (b.action === 'preferences' && w.actingAs) return res.status(403).json({ error: 'Only the artist can change where their crew emails go.' });
    if (b.action === 'message' && !canAct(w)) return res.status(403).json({ error: managerDenied });
    if (b.action === 'preferences') {
      const patch = {};
      if (b.enabled === true) {
        if (!sendReady()) return res.status(409).json({ error: 'Crew emails aren’t switched on yet.' });
        // only the artist's own verified StudioSound email
        const r = await fetch(process.env.SUPABASE_URL + '/auth/v1/user', { headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: req.headers.authorization || '' } });
        const me = r.ok ? await r.json() : null;
        if (!me || me.id !== owner || !me.email || !me.email_confirmed_at) return res.status(409).json({ error: 'Verify your StudioSound email first.' });
        patch.email = String(me.email).toLowerCase(); patch.reply_key = randomUUID();
        patch.prefs = { ...prefsOf(t), email_choice: 'on' };
      } else if (b.enabled === false) { patch.email = null; patch.reply_key = randomUUID(); patch.prefs = { ...prefsOf(t), email_choice: 'off' }; }
      if (b.prefs && typeof b.prefs === 'object') {
        const p = patch.prefs || prefsOf(t);
        for (const k of ['daily', 'weekly', 'release', 'alerts', 'voice', 'credit']) if (typeof b.prefs[k] === 'boolean') p[k] = b.prefs[k];
        if (b.prefs.lil_style === 'fun' || b.prefs.lil_style === 'pro') p.lil_style = b.prefs.lil_style;
        patch.prefs = p;
      }
      if (!Object.keys(patch).length) return res.status(400).json({ error: 'Nothing to change.' });
      await db('ss_inbox_threads?' + byOwner(owner), { method: 'PATCH', body: patch });
      Object.assign(t, patch);
      return res.json(state());
    }
    if (b.action === 'brief') {   // "Send me today's brief": builds it now, saves it here and emails it when crew emails are on
      if (!canAct(w)) return res.status(403).json({ error: managerDenied });
      const ctx = await crewContext(owner, w.accountEmail), st = ctx.state || {};
      const names = { lil: st.agent || 'Lil Stoppp', release: 'Jules', social: 'Dev', fox: 'Blixy', finance: 'Carmen' };
      const r = await sendBrief(t, await buildBrief(owner, ctx, names), 'daily-' + todayNY(), { force: true });
      return res.json({ ...r, emailEnabled: !!t.email });
    }
    if (b.action === 'message') {
      if (typeof b.key !== 'string' || !/^[a-f0-9-]{36}$/i.test(b.key) || typeof b.body !== 'string' || !b.body.trim() || b.body.length > 2000) return res.status(400).json({ error: 'Write a message up to 2,000 characters.' });
      const reply = await exchange(owner, w.accountEmail, b.key, 'app', (w.actingAs ? '[From ' + w.actorEmail + ', manager] ' : '') + b.body.trim());
      return res.json({ saved: true, reply: reply && { id: reply.id, body: reply.body, created_at: reply.created_at } });
    }
    return res.status(400).json({ error: 'Unknown action.' });
  } catch (e) {
    console.error('workspace-inbox', e && e.message);
    return res.status(503).json({ error: 'Your crew inbox is unavailable. Try again.' });
  }
}
