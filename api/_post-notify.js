// "Email me the link when it's posted": the artist asks Lil, Lil flags it, and the moment a post or YouTube upload
// goes live StudioSound emails them the link(s) and drops the same note in Lil's inbox.
//   flagNotify(owner)            Lil sets this when they ask (lasts 3 days)
//   sweep()                      cron every 10 minutes: refreshes flagged artists' pending posts, emails what went live
//   youtubeLive(owner, id, title) called the moment a YouTube upload finishes
import { db } from './_watch.js';
import { mark, ran } from './_autopilot.js';
import { resend, saveMessage } from './_crew.js';
import { check } from './_social.js';

const enc = encodeURIComponent;
const DAYS = 3;
const NAMES = { instagram: 'Instagram', facebook: 'Facebook', tiktok: 'TikTok', youtube: 'YouTube', threads: 'Threads', twitter: 'X', linkedin: 'LinkedIn' };
const esc = t => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export async function flagNotify(owner) {
  return mark(owner, 'notify_posts', new Date().toISOString().slice(0, 16), {});
}
async function flagSince(owner) {
  const since = new Date(Date.now() - DAYS * 864e5).toISOString();
  const rows = (await db(`workspace_autopilot?owner_id=eq.${enc(owner)}&kind=eq.notify_posts&created_at=gte.${since}&order=created_at.asc&limit=1&select=created_at`).catch(() => null)) || [];
  return rows[0] ? rows[0].created_at : null;
}
async function emailOf(owner) {
  const [t] = (await db(`ss_inbox_threads?owner_id=eq.${enc(owner)}&select=email`).catch(() => null)) || [];
  if (t && t.email) return t.email;
  const [p] = (await db(`profiles?id=eq.${enc(owner)}&select=email`).catch(() => null)) || [];
  return p && p.email || null;
}

async function tell(owner, items) {
  if (!items.length) return false;
  const lines = items.map(i => `${i.label}: ${i.url || 'live now (open the app to see it)'}`);
  const text = (items.length === 1 ? 'It’s live. ' : 'They’re live. ') + lines.join(' · ');
  try { await saveMessage(owner, 'live-' + items.map(i => i.key).join('-').slice(0, 120), 'assistant', 'app', text, 'chat'); } catch (e) {}
  const to = await emailOf(owner);
  if (!to || !process.env.RESEND_API_KEY) return false;
  const list = items.map(i => `<li style="margin:6px 0;"><b>${esc(i.label)}</b>${i.url ? `: <a href="${esc(i.url)}" style="color:#00a88a;">${esc(i.url)}</a>` : ' is live.'}</li>`).join('');
  try {
    await resend('emails', { method: 'POST', headers: { 'Idempotency-Key': 'ss-live-' + owner + '-' + items.map(i => i.key).join('-').slice(0, 150) }, body: JSON.stringify({
      from: 'Lil Stoppp from StudioSound <hello@studiosound.ai>', to: [to], subject: items.length === 1 ? `It’s live on ${items[0].platform}` : `Your posts are live (${items.length})`,
      html: `<div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;color:#111;line-height:1.6;font-size:15px;"><p>You asked me to send the link when it went live. Here ${items.length === 1 ? 'it is' : 'they are'}:</p><ul style="padding-left:18px;">${list}</ul><p>Everything else is in My Studio: <a href="https://studiosound.ai/app.html#workspace">studiosound.ai</a></p><p style="color:#777;font-size:12px;margin-top:24px;">Lil Stoppp · your crew at 700 Studios · Create. Release. Elevate.</p></div>` }) });
    return true;
  } catch (e) { console.error('post notify email', e.message); return false; }
}

async function liveFor(owner, since) {
  const from = new Date(Date.parse(since) - 3600e3).toISOString();
  const posts = (await db(`workspace_social_posts?owner_id=eq.${enc(owner)}&created_at=gte.${from}&status=in.(submitting,processing,scheduled,provider_review,published)&select=*`).catch(() => null)) || [];
  const items = [];
  for (const p of posts) {
    let row = p;
    if (p.status !== 'published' && p.provider_id) {
      try {
        const fresh = await check(p);
        if (fresh && fresh.status !== p.status) {
          const [u] = (await db(`workspace_social_posts?id=eq.${enc(p.id)}&owner_id=eq.${enc(owner)}&status=eq.${enc(p.status)}`, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: fresh }).catch(() => null)) || [];
          row = u || { ...p, ...fresh };
        }
      } catch (e) {}
    }
    if (row.status === 'published' && !(await ran(owner, 'post_live', row.id))) items.push({ key: row.id.slice(0, 8), platform: NAMES[row.platform] || row.platform, label: (NAMES[row.platform] || row.platform) + ' post', url: row.public_url || '', id: row.id });
  }
  return items;
}

// the artist's own desk saw a post go live: send the email now instead of waiting for the 10-minute check
export async function sweepOne(owner) {
  const at = await flagSince(owner);
  if (!at) return false;
  const claimed = [];
  for (const i of await liveFor(owner, at)) if (await mark(owner, 'post_live', i.id, {})) claimed.push(i);
  return tell(owner, claimed);
}

export async function sweep() {
  const since = new Date(Date.now() - DAYS * 864e5).toISOString();
  const flags = (await db(`workspace_autopilot?kind=eq.notify_posts&created_at=gte.${since}&select=owner_id,created_at&order=created_at.asc&limit=500`).catch(() => null)) || [];
  const first = new Map();
  for (const f of flags) if (!first.has(f.owner_id)) first.set(f.owner_id, f.created_at);
  const report = { artists: first.size, sent: 0 };
  for (const [owner, at] of first) {
    try {
      const items = await liveFor(owner, at);
      const claimed = [];
      for (const i of items) if (await mark(owner, 'post_live', i.id, {})) claimed.push(i);
      if (await tell(owner, claimed)) report.sent++;
    } catch (e) { console.error('post notify sweep', e.message); }
  }
  return report;
}

export async function youtubeLive(owner, videoId, title, privacy) {
  try {
    if (!(await flagSince(owner))) return false;
    if (!(await mark(owner, 'post_live', 'yt-' + videoId, {}))) return false;
    const label = 'YouTube' + (title ? ` “${String(title).slice(0, 80)}”` : '') + (privacy && privacy !== 'public' ? ` (${privacy})` : '');
    return await tell(owner, [{ key: 'yt' + videoId, platform: 'YouTube', label, url: 'https://youtu.be/' + videoId }]);
  } catch (e) { console.error('youtube notify', e.message); return false; }
}
