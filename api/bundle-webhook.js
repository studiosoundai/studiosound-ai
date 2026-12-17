import { createHmac, timingSafeEqual } from 'node:crypto';
import { ingest, ownerOfTeam } from './_social-inbox.js';
import { dmLimitAlert } from './_autopilot.js';

// bundle.social organization webhook (https://studiosound.ai/api/bundle-webhook): new comments on the artists'
// posts (comment.received) and new DMs (conversation.message.created). Signed with HMAC-SHA256 of the raw body
// (hex, header x-signature). Must answer 2xx within 15 seconds, including events we don't handle.
// Env: BUNDLE_WEBHOOK_SECRET (the signing secret from bundle.social → Organization → Webhooks)

export const config = { api: { bodyParser: false } };

export function validBundleSignature(raw, signature, secret) {
  if (!secret || typeof signature !== 'string' || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(raw).digest('hex');
  return timingSafeEqual(Buffer.from(expected), Buffer.from(signature.toLowerCase()));
}

async function rawBody(req) {
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body);
  const chunks = []; let bytes = 0;
  for await (const chunk of req) { bytes += chunk.length; if (bytes > 1048576) throw Object.assign(new Error('big'), { status: 413 }); chunks.push(Buffer.from(chunk)); }
  return Buffer.concat(chunks);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  let raw;
  try { raw = await rawBody(req); } catch (e) { return res.status(e.status || 400).end(); }
  if (!validBundleSignature(raw, req.headers['x-signature'], process.env.BUNDLE_WEBHOOK_SECRET)) return res.status(401).end();
  let event; try { event = JSON.parse(raw.toString('utf8')); } catch (e) { return res.status(400).end(); }
  try { await ingest(event); } catch (e) { console.error('bundle webhook', event && event.type, e && e.message); return res.status(500).end(); }   // bundle.social retries
  // a DM just went out (comment-to-DM or a reply): keep an eye on the monthly allowance
  if (event && event.type === 'conversation.message.created' && event.data && event.data.direction === 'OUTBOUND') {
    try { const owner = await ownerOfTeam(event.data.teamId); if (owner) await dmLimitAlert(owner); } catch (e) { console.error('dm limit', e && e.message); }
  }
  return res.status(200).json({ ok: true });
}
