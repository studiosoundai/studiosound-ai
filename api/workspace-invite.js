// api/workspace-invite.js
// Artist Workspace is invite-only while Google reviews the app.
//
// Artists (signed in, their own account):
//   GET                                   -> { status: 'none'|'pending'|'approved'|'declined', request, access }
//   POST { action:'request', artist_name, platform, handle, followers, link, genre, note }
//   POST { action:'redeem', code }        -> joins the pilot (+ gifted Premium if the code includes it)
// Owner (OWNER_EMAILS / first FOUNDER_EMAILS), for the Staff page:
//   GET ?admin=1                          -> { requests, codes, counts }
//   POST { action:'approve', id, months } -> approve (+ gift Premium for months: 0, 1, 3, 6, 12), email the artist
//   POST { action:'decline', id }
//   POST { action:'code', code?, uses, months, note } -> create an invite code
//   POST { action:'code_off', code }
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY, FOUNDER_EMAILS / OWNER_EMAILS

import { resolveAccount, isOwner, planOf } from './_usage.js';
import { resend, TEAM_ALERTS } from './_crew.js';
import { inPilot } from './workspace.js';

const env = () => ({ url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY });
async function db(path, { method = 'GET', body, prefer } = {}) {
  const { url, key } = env();
  const headers = { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
  if (prefer) headers.Prefer = prefer;
  const r = await fetch(`${url}/rest/v1/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text();
  if (!r.ok) { const e = new Error(t || `db ${r.status}`); e.status = r.status; throw e; }
  return t ? JSON.parse(t) : null;
}
const MONTHS = [0, 1, 3, 6, 12];
const PLATFORMS = ['instagram', 'tiktok', 'youtube', 'x', 'spotify', 'other'];
const COLS = 'id,user_id,email,artist_name,platform,handle,followers,link,genre,note,status,code_used,gift_months,created_at,decided_at';
const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const esc = t => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const goodLink = v => { try { const u = new URL(v); return /^https?:$/.test(u.protocol) ? u.href.slice(0, 300) : ''; } catch (e) { return ''; } };

async function giftPremium(email, months, note) {
  if (!months) return null;
  try { return await db('rpc/gift_give', { method: 'POST', body: { p_email: email, p_plan: 'premium', p_months: months, p_note: note } }); }
  catch (e) { console.error('gift', e.message); return null; }
}

function mail(html) {
  return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;color:#111;line-height:1.6;font-size:15px;">${html}
  <p style="color:#777;font-size:12px;margin-top:28px;">StudioSound.ai · Create. Release. Elevate.</p></div>`;
}
async function emailArtist(to, name, months) {
  try {
    await resend('emails', { method: 'POST', headers: { 'Idempotency-Key': 'ss-ws-invite-' + to }, body: JSON.stringify({
      from: 'StudioSound.ai <hello@studiosound.ai>', to: [to], subject: 'You’re in: your Artist Workspace is ready',
      html: mail(`<h2 style="font-size:22px;margin:0 0 12px;">You’re in${name ? ', ' + esc(name) : ''}.</h2>
        <p>Your Artist Workspace is open. It’s your own crew: they run your release plan, make your covers and clips, post to your socials and watch your numbers, and they check with you before anything goes out.</p>
        ${months ? `<p>Premium is on us for ${months} month${months === 1 ? '' : 's'}, so every tool in the Studio is unlocked too.</p>` : ''}
        <p><a href="https://studiosound.ai/app.html#workspace" style="display:inline-block;background:#00FFD1;color:#05050a;font-weight:700;text-decoration:none;padding:12px 22px;border-radius:999px;">Open your studio</a></p>
        <p>Start by telling your crew about your next release. Reply to this email if you get stuck; a real person reads it.</p>`) }) });
  } catch (e) { console.error('invite email', e.message); }
}
async function alertOwner(r) {
  try {
    const big = r.followers >= 10000 ? ' (' + (r.followers >= 1e6 ? (r.followers / 1e6).toFixed(1) + 'M' : Math.round(r.followers / 1000) + 'K') + ' followers)' : '';
    await resend('emails', { method: 'POST', body: JSON.stringify({
      from: 'StudioSound.ai <hello@studiosound.ai>', to: TEAM_ALERTS(), reply_to: r.email, subject: 'Workspace invite request: ' + (r.artist_name || r.email) + big,
      html: mail(`<p><b>${esc(r.artist_name || '')}</b> asked for an Artist Workspace invite.</p>
        <p>${esc(r.platform || '')} ${esc(r.handle || '')} · ${r.followers != null ? Number(r.followers).toLocaleString('en-US') + ' followers' : 'followers not given'}<br>
        ${r.genre ? esc(r.genre) + '<br>' : ''}${r.link ? `<a href="${esc(r.link)}">${esc(r.link)}</a><br>` : ''}${esc(r.email)}</p>
        ${r.note ? `<p>&ldquo;${esc(r.note)}&rdquo;</p>` : ''}
        <p><a href="https://studiosound.ai/app.html#team">Review it on the Staff page</a></p>`) }) });
  } catch (e) { console.error('invite alert', e.message); }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  const acct = await resolveAccount(req);
  if (!acct.ok) return res.status(acct.status).json({ error: acct.message || acct.error });
  const user = acct.user, email = String(user.email || '').toLowerCase();
  const owner = isOwner(email) && !acct.actingAs;
  const body = req.body || {};
  const q = req.query || {};

  try {
    // ---------- owner ----------
    if (owner && (q.admin || ['approve', 'decline', 'code', 'code_off'].includes(body.action))) {
      if (req.method === 'POST' && (body.action === 'approve' || body.action === 'decline')) {
        const rows = await db(`workspace_invites?id=eq.${encodeURIComponent(body.id)}&select=${COLS}`);
        const r = rows && rows[0];
        if (!r) return res.status(404).json({ error: 'That request is gone.' });
        const months = body.action === 'approve' && MONTHS.includes(Number(body.months)) ? Number(body.months) : 0;
        await db(`workspace_invites?id=eq.${r.id}`, { method: 'PATCH', prefer: 'return=minimal', body: { status: body.action === 'approve' ? 'approved' : 'declined', decided_at: new Date().toISOString(), decided_by: email, gift_months: months || null } });
        if (body.action === 'approve') {
          const plan = r.user_id ? await planOf(r.user_id) : 'free';
          if (months && plan !== 'premium') await giftPremium(r.email, months, 'Workspace invite');
          await emailArtist(r.email, r.artist_name, plan !== 'premium' ? months : 0);
        }
      }
      if (req.method === 'POST' && body.action === 'code') {
        const code = (clip(body.code, 24) || 'SS-' + Math.random().toString(36).slice(2, 8)).toUpperCase().replace(/[^A-Z0-9-]/g, '');
        if (code.length < 4) return res.status(400).json({ error: 'Codes need at least 4 letters or numbers.' });
        const uses = Math.min(500, Math.max(1, parseInt(body.uses, 10) || 1));
        const months = MONTHS.includes(Number(body.months)) ? Number(body.months) : 1;
        try { await db('workspace_codes', { method: 'POST', prefer: 'return=minimal', body: { code, max_uses: uses, gift_months: months, note: clip(body.note, 80) || null, created_by: email } }); }
        catch (e) { if (e.status === 409) return res.status(409).json({ error: 'That code already exists.' }); throw e; }
      }
      if (req.method === 'POST' && body.action === 'code_off') {
        await db(`workspace_codes?code=eq.${encodeURIComponent(String(body.code || '').toUpperCase())}`, { method: 'PATCH', prefer: 'return=minimal', body: { active: false } });
      }
      const [requests, codes] = await Promise.all([
        db(`workspace_invites?select=${COLS}&order=status.desc,followers.desc.nullslast,created_at.desc&limit=300`),
        db('workspace_codes?select=code,max_uses,uses,gift_months,note,active,created_at&order=created_at.desc&limit=100'),
      ]);
      const counts = { pending: 0, approved: 0, declined: 0 };
      (requests || []).forEach(r => { counts[r.status] = (counts[r.status] || 0) + 1; });
      const pilotList = String(process.env.WORKSPACE_PILOT_USERS || '').split(',').filter(x => x.trim()).length;
      return res.status(200).json({ owner: true, requests: requests || [], codes: codes || [], counts, pilotList });
    }
    if (q.admin) return res.status(200).json({ owner: false });

    // ---------- artist ----------
    if (acct.actingAs) return res.status(403).json({ error: 'Switch back to your own account to ask for an invite.' });
    const mineRows = await db(`workspace_invites?user_id=eq.${user.id}&select=${COLS}`);
    const mine = mineRows && mineRows[0] || null;
    const access = await inPilot(user.id, email);

    if (req.method === 'GET') return res.status(200).json({ status: access ? 'approved' : mine ? mine.status : 'none', request: mine, access });

    if (req.method === 'POST' && body.action === 'request') {
      if (access) return res.status(200).json({ status: 'approved', access: true });
      const followers = body.followers === '' || body.followers == null ? null : Math.max(0, Math.min(2e9, Math.round(Number(String(body.followers).replace(/[^\d.]/g, '')) || 0)));
      const row = {
        user_id: user.id, email,
        artist_name: clip(body.artist_name, 80), platform: PLATFORMS.includes(body.platform) ? body.platform : 'other',
        handle: (h => h && !/^https?:/i.test(h) ? '@' + h.replace(/^@+/, '') : h)(clip(body.handle, 80)), followers, link: goodLink(clip(body.link, 300)) || null,
        genre: clip(body.genre, 60) || null, note: clip(body.note, 400) || null,
      };
      if (!row.artist_name) return res.status(400).json({ error: 'Add your artist name.' });
      if (!row.handle) return res.status(400).json({ error: 'Add your main social handle so we can see your work.' });
      if (mine && mine.status === 'declined') return res.status(200).json({ status: 'declined', request: mine });
      if (mine) await db(`workspace_invites?id=eq.${mine.id}`, { method: 'PATCH', prefer: 'return=minimal', body: row });
      else { await db('workspace_invites', { method: 'POST', prefer: 'return=minimal', body: row }); await alertOwner(row); }
      const after = await db(`workspace_invites?user_id=eq.${user.id}&select=${COLS}`);
      return res.status(200).json({ status: 'pending', request: after && after[0] });
    }

    if (req.method === 'POST' && body.action === 'redeem') {
      if (access) return res.status(200).json({ status: 'approved', access: true });
      const code = String(body.code || '').trim().toUpperCase();
      if (!/^[A-Z0-9-]{4,24}$/.test(code)) return res.status(400).json({ error: 'That code doesn’t look right. Check it and try again.' });
      const months = await db('rpc/workspace_code_use', { method: 'POST', body: { p_code: code } });
      if (months == null) return res.status(400).json({ error: 'That code isn’t valid or has been used up.' });
      const row = { user_id: user.id, email, status: 'approved', code_used: code, gift_months: months || null, decided_at: new Date().toISOString(), decided_by: 'code' };
      if (mine) await db(`workspace_invites?id=eq.${mine.id}`, { method: 'PATCH', prefer: 'return=minimal', body: row });
      else await db('workspace_invites', { method: 'POST', prefer: 'return=minimal', body: { ...row, artist_name: clip(body.artist_name, 80) || null } });
      const plan = await planOf(user.id);
      if (months && plan !== 'premium') await giftPremium(email, months, 'Workspace code ' + code);
      return res.status(200).json({ status: 'approved', access: true, gift_months: plan !== 'premium' ? months : 0 });
    }
    return res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    console.error('workspace-invite', e);
    if (/workspace_invites|workspace_codes|workspace_code_use/.test(e.message || '')) return res.status(500).json({ error: 'Invites aren’t set up yet. Run workspace-invites.sql in Supabase first.' });
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
}
