import { createHmac, timingSafeEqual } from 'node:crypto';
import { db } from './_watch.js';
import { workspaceEligible } from './workspace.js';
import { approveByEmail } from './workspace-command.js';
import { exchange, resend, sendCrewEmail, markEmailed, crewEmailHtml, plainText } from './_crew.js';

// Email replies to Lil Stoppp (from the Black Flag pilot handoff, widened to every workspace account).
// Resend calls this for event email.received. Each artist's crew emails come from a private reply address
// (<reply_key>@SS_REPLY_DOMAIN); a reply is accepted only from the artist's own opted-in email.
// Plain-text replies only; attachments are ignored. Approvals and actions stay in My Studio.
// Env: RESEND_API_KEY, RESEND_WEBHOOK_SECRET (whsec_...), SS_REPLY_DOMAIN

export const config = { api: { bodyParser: false } };

export function validSignature(payload, headers, secret, now = Date.now()) {
  const id = headers['svix-id'], ts = headers['svix-timestamp'];
  if (!secret || !secret.startsWith('whsec_') || !id || !/^\d+$/.test(ts || '') || Math.abs(now / 1000 - Number(ts)) > 300) return false;
  const expected = createHmac('sha256', Buffer.from(secret.slice(6), 'base64')).update(id + '.' + ts + '.').update(payload).digest();
  return String(headers['svix-signature'] || '').split(' ').some(v => {
    if (!v.startsWith('v1,')) return false;
    const b = Buffer.from(v.slice(3), 'base64');
    return b.length === expected.length && timingSafeEqual(expected, b);
  });
}

async function rawBody(req) {
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body);
  const chunks = []; let bytes = 0;
  for await (const chunk of req) { bytes += chunk.length; if (bytes > 262144) throw Object.assign(new Error('big'), { status: 413 }); chunks.push(Buffer.from(chunk)); }
  return Buffer.concat(chunks);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  try {
    const raw = await rawBody(req);
    if (!validSignature(raw, req.headers, process.env.RESEND_WEBHOOK_SECRET)) return res.status(401).end();
    const event = JSON.parse(raw.toString('utf8'));
    if (event.type !== 'email.received') return res.status(204).end();
    const id = event.data && event.data.email_id;
    if (!/^[a-f0-9-]{36}$/i.test(id || '')) return res.status(400).end();
    const domain = String(process.env.SS_REPLY_DOMAIN || '').toLowerCase();
    if (!domain) return res.status(204).end();
    const mail = await resend('emails/receiving/' + id);
    const recipient = (mail.to || []).map(x => String(x).toLowerCase().replace(/^.*<|>.*$/g, '')).find(x => x.endsWith('@' + domain));
    const token = recipient && recipient.split('@')[0].replace(/^lil\+/, '');   // <key>@ (replies) or lil+<key>@ (written fresh)
    if (!token || !/^[a-f0-9-]{36}$/.test(token)) return res.status(204).end();
    const [t] = await db('ss_inbox_threads?reply_key=eq.' + token);
    const sender = ((String(mail.from || '').match(/<([^<>]+)>$/) || [])[1] || mail.from || '').trim().toLowerCase();
    if (!t || !t.email || t.email !== sender || !(await workspaceEligible(t.owner_id, t.email))) return res.status(204).end();
    const headers = Object.fromEntries(Object.entries(mail.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    if ((headers['auto-submitted'] && headers['auto-submitted'] !== 'no') || headers['list-id']) return res.status(204).end();
    const body = String(mail.text || '').split(/\r?\n(?:On .+wrote:|>|-----Original Message-----)/)[0].trim().slice(0, 2000);
    if (!body) return res.status(204).end();
    const approved = await approveByEmail(t.owner_id, body);   // "yes" to the cover + master email keeps the release run going
    if (approved) {
      const content = { title: 'Approved', intro: 'Got it. Open My Studio and the crew picks up there: merch, lyric videos and clips for ' + approved.plan.song + '.', owner: t.owner_id, replyNote: 'Reply to this email to keep talking with Lil Stoppp.' };
      await sendCrewEmail(t, { subject: 'Re: ' + String(mail.subject || approved.plan.song).replace(/^re:\s*/i, '').slice(0, 120), html: crewEmailHtml(content), text: plainText(content), key: 'approved-' + id });
      return res.status(204).end();
    }
    const reply = await exchange(t.owner_id, t.email, 'email-' + id, 'email', body);
    if (reply && !reply.emailed_at) {
      const content = { title: 'Lil Stoppp', intro: reply.body, owner: t.owner_id, replyNote: 'Reply to this email to keep talking with Lil Stoppp.' };
      if (await sendCrewEmail(t, { subject: 'Re: ' + String(mail.subject || 'Your studio').replace(/^re:\s*/i, '').slice(0, 120), html: crewEmailHtml(content), text: plainText(content), key: 'reply-' + reply.id })) await markEmailed(t.owner_id, reply.id);
    }
    return res.status(204).end();
  } catch (e) {
    console.error('workspace-inbox-receive', e && e.message);
    return res.status(e.status === 413 ? 413 : 503).end();
  }
}
