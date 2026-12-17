import { db } from './_watch.js';
import { bs, channels, storedProfile, DESTINATIONS, TYPE } from './_social.js';

// Comments and DMs (Lil + Dev): bundle.social pushes every new comment on the artist's Instagram, Facebook and TikTok
// posts and every new Instagram/Facebook DM to /api/bundle-webhook. They land in workspace_social_inbox, Lil drafts
// replies in the artist's voice (daily, and whenever the artist opens the list), and nothing is sent until the artist
// taps Send. Comment-to-DM funnels run on bundle.social automations: someone comments the keyword, they get the link
// in a private reply. Meta only allows DM replies within 24 hours of the fan's last message.

const T = 'workspace_social_inbox', F = 'workspace_social_funnels';
const enc = encodeURIComponent;
const FROM = { INSTAGRAM: 'instagram', FACEBOOK: 'facebook', TIKTOK: 'tiktok', YOUTUBE: 'youtube', THREADS: 'threads' };
const fail = (message, status = 400) => Object.assign(new Error(message), { httpStatus: status });
const clip = (v, n) => String(v == null ? '' : v).slice(0, n);

export async function ownerOfTeam(teamId) {
  if (typeof teamId !== 'string' || !teamId || teamId.length > 120) return null;
  const [row] = (await db('workspace_social_profiles?profile_id=eq.' + enc(teamId) + '&select=owner_id&limit=1')) || [];
  return row ? row.owner_id : null;
}

// one bundle.social webhook event -> one inbox row (ignores everything else, never throws for unknown events)
export async function ingest(event) {
  const type = event && event.type, d = event && event.data || {};
  let row = null;
  if (type === 'comment.received' && d.comment && d.comment.id) {
    const c = d.comment;
    row = { kind: 'comment', team_id: d.teamId, platform: FROM[d.platform || c.platform] || 'instagram', external_id: clip(c.id, 120),
      post_ref: clip(d.postId || c.postId || c.importedPostId || '', 120) || null, author: clip(c.authorName, 120), author_avatar: /^https:\/\//.test(c.authorAvatarUrl || '') ? clip(c.authorAvatarUrl, 600) : null,
      body: clip(c.text, 2000), received_at: c.publishedAt || new Date().toISOString() };
  } else if (type === 'conversation.message.created' && d.direction === 'INBOUND' && d.id && d.conversationId) {
    row = { kind: 'dm', team_id: d.teamId, platform: FROM[d.platform] || 'instagram', external_id: clip(d.id, 120), conversation_id: clip(d.conversationId, 120),
      author: clip(d.senderName || (d.participant && (d.participant.username || d.participant.name)) || '', 120), body: clip(d.text || (d.attachments && d.attachments.length ? '[sent an attachment]' : ''), 2000),
      received_at: d.sentAt || d.createdAt || new Date().toISOString() };
  }
  if (!row || !row.team_id) return { stored: false };
  const owner = await ownerOfTeam(row.team_id);
  if (!owner) return { stored: false };
  await db(T + '?on_conflict=kind,external_id', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' }, body: { ...row, owner_id: owner } });
  return { stored: true, owner };
}

export const listInbox = owner => db(T + '?owner_id=eq.' + enc(owner) + '&status=in.(new,drafted,failed)&order=received_at.desc&limit=60&select=id,kind,platform,author,author_avatar,body,received_at,status,draft,error,conversation_id');

export async function inboxCounts(owner, sinceIso) {
  const rows = (await db(T + '?owner_id=eq.' + enc(owner) + '&status=in.(new,drafted)&select=kind,status,received_at&limit=500')) || [];
  const fresh = sinceIso ? rows.filter(r => r.received_at >= sinceIso) : rows;
  return { comments: fresh.filter(r => r.kind === 'comment').length, dms: fresh.filter(r => r.kind === 'dm').length, drafted: rows.filter(r => r.status === 'drafted').length, waiting: rows.length };
}

// Lil drafts replies for new comments and DMs in one call; spam, bots and emoji-only get skipped (no reply needed)
export async function draftReplies(owner, { artist, song, link } = {}) {
  const rows = (await db(T + '?owner_id=eq.' + enc(owner) + '&status=eq.new&order=received_at.desc&limit=25&select=id,kind,platform,author,body')) || [];
  if (!rows.length || !process.env.OPENAI_API_KEY) return { drafted: 0 };
  const list = rows.map((r, i) => `${i + 1}. [${r.kind === 'dm' ? 'DM' : 'comment'} on ${r.platform}] ${r.author || 'fan'}: ${r.body.replace(/\s+/g, ' ').slice(0, 400)}`).join('\n');
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST', headers: { Authorization: 'Bearer ' + process.env.OPENAI_API_KEY, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(40000),
    body: JSON.stringify({ model: 'gpt-4o-mini', temperature: 0.7, response_format: { type: 'json_object' }, messages: [
      { role: 'system', content: `You write replies to fans for the independent artist ${artist || 'the artist'}, as the artist, in first person. Short, warm, real: 1 sentence for comments (max 140 characters), 1-2 for DMs. Match the fan's energy and language, no hashtags, at most one emoji, never corporate. ${song ? `Their current release is "${song}".` : ''} ${link ? `If someone asks where to listen or for the link, give ${link}.` : ''} Never promise money, features, collabs, shows or meetings; for business, booking or collab DMs write a polite reply saying their team will follow up. Set "skip": true for spam, bots, scams, hate, or comments that need no reply (lone emoji, tags of friends). Reply ONLY with JSON: {"replies":[{"n":1,"reply":"...","skip":false}]}` },
      { role: 'user', content: list } ] }),
  });
  const d = await r.json().catch(() => ({}));
  let out = []; try { out = JSON.parse(d.choices[0].message.content).replies || []; } catch (e) { return { drafted: 0 }; }
  let drafted = 0;
  for (const x of out) {
    const row = rows[(Number(x.n) || 0) - 1]; if (!row) continue;
    const text = clip(x.reply, row.kind === 'dm' ? 1000 : 300).trim();
    const patch = x.skip || !text ? { status: 'skipped' } : { status: 'drafted', draft: text };
    await db(T + '?id=eq.' + row.id + '&status=eq.new', { method: 'PATCH', body: patch });
    if (patch.status === 'drafted') drafted++;
  }
  return { drafted };
}

// the artist tapped Send: a public comment reply, or a DM in the open conversation
export async function sendReply(owner, id, text) {
  const [row] = (await db(T + '?id=eq.' + enc(id) + '&owner_id=eq.' + enc(owner) + '&select=*')) || [];
  if (!row) throw fail('That message is gone.', 404);
  if (row.status === 'replied') return { already: true };
  const body = String(text || '').trim();
  if (!body) throw fail('Write a reply first.');
  if (body.length > (row.kind === 'dm' ? 1000 : row.platform === 'tiktok' ? 150 : 2200)) throw fail('That reply is too long for ' + row.platform + '.');
  if (row.kind === 'dm' && Date.now() - Date.parse(row.received_at) > 23.5 * 3600e3) {
    await db(T + '?id=eq.' + row.id, { method: 'PATCH', body: { status: 'failed', error: 'Instagram and Facebook only allow replies within 24 hours of the fan’s message.' } });
    throw fail('Instagram and Facebook only allow DM replies within 24 hours of the fan’s message. This one is older.', 409);
  }
  // claim it first so a double tap can't send twice
  const claimed = await db(T + '?id=eq.' + row.id + '&status=in.(new,drafted,failed)', { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: { status: 'replied', draft: body, replied_at: new Date().toISOString(), error: null } });
  if (!claimed || !claimed.length) return { already: true };
  try {
    if (row.kind === 'comment') await bs('comment', { method: 'POST', body: { teamId: row.team_id, fetchedParentCommentId: row.external_id, text: body } });
    else await bs('conversations/' + enc(row.conversation_id) + '/messages', { method: 'POST', body: { content: { text: body } } });
    return { sent: true };
  } catch (e) {
    await db(T + '?id=eq.' + row.id, { method: 'PATCH', body: { status: 'failed', replied_at: null, error: clip(e.message, 300) } });
    throw fail(e.message || 'That reply didn’t go out. Try again.', e.httpStatus || 502);
  }
}

export async function skipItem(owner, id) {
  await db(T + '?id=eq.' + enc(id) + '&owner_id=eq.' + enc(owner), { method: 'PATCH', body: { status: 'skipped' } });
}

// DMs need each Instagram / Facebook account subscribed (after a reconnect that granted messaging)
export async function enableDMs(teamId, platform) {
  if (!['instagram', 'facebook'].includes(platform)) return null;
  try { const d = await bs('social-account/messaging/enable', { method: 'POST', body: { teamId, type: TYPE[platform] } }); return d.messagingStatus || 'ENABLED'; }
  catch (e) { return e.rejected ? 'NEEDS_RECONNECT' : 'UNAVAILABLE'; }
}

// Comment-to-DM: one funnel per connected Instagram / Facebook account, on every post
export async function funnels(owner) {
  return (await db(F + '?owner_id=eq.' + enc(owner) + '&select=platform,team_id,keyword,message,status,flow_id')) || [];
}
export async function setFunnel(owner, { keyword, message, on }) {
  const kw = String(keyword || '').trim().replace(/\s+/g, ' ').slice(0, 40);
  const msg = String(message || '').trim().slice(0, 900);
  if (on && (!kw || !msg)) throw fail('Pick the word fans comment and the message they get.');
  if (on && !/https:\/\//.test(msg)) throw fail('Put the link in the message (starting with https://).');
  const existing = await funnels(owner), results = [];
  for (const destination of DESTINATIONS) {
    const teamId = await storedProfile(owner, destination);
    if (!teamId) continue;
    const accts = (await channels(teamId)).filter(c => c.platform === 'instagram' || c.platform === 'facebook');
    for (const a of accts) {
      const have = existing.find(f => f.team_id === teamId && f.platform === a.platform);
      try {
        if (!on) { if (have) { await bs('automations/' + enc(have.flow_id) + '/pause', { method: 'POST', body: {} }); await db(F + '?owner_id=eq.' + enc(owner) + '&team_id=eq.' + enc(teamId) + '&platform=eq.' + a.platform, { method: 'PATCH', body: { status: 'paused', updated_at: new Date().toISOString() } }); } continue; }
        const definition = { trigger: { type: 'COMMENT_CREATED', platform: TYPE[a.platform], socialAccountId: a.id, keywords: [kw], actionDelaySeconds: 5 },
          steps: [{ type: 'SEND_PRIVATE_REPLY', message: { text: msg } }, { type: 'SEND_PUBLIC_COMMENT_REPLY', text: 'Sent 📩 check your DMs' }] };
        let flowId = have && have.flow_id;
        if (flowId) await bs('automations/' + enc(flowId), { method: 'PATCH', body: { definition } });
        else { const f = await bs('automations', { method: 'POST', body: { teamId, name: 'StudioSound · comment ' + kw + ' → DM', platformScope: TYPE[a.platform], definition } }); flowId = f.id; }
        await bs('automations/' + enc(flowId) + '/publish', { method: 'POST', body: {} });
        await db(F + '?on_conflict=owner_id,team_id,platform', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: { owner_id: owner, team_id: teamId, platform: a.platform, flow_id: flowId, keyword: kw, message: msg, status: 'active', updated_at: new Date().toISOString() } });
        results.push({ platform: a.platform, account: a.label, ok: true });
      } catch (e) {
        results.push({ platform: a.platform, account: a.label, ok: false, error: e.httpStatus === 503 || /plan|set up/i.test(e.message) ? 'Comment-to-DM isn’t switched on for this account yet. Reconnect it with messages allowed.' : e.message });
      }
    }
  }
  if (on && !results.length) throw fail('Connect Instagram or Facebook first.', 409);
  return results;
}

// DM allowance (bundle.social Pro: 200 sent DMs and 200 automation runs per account per month, reset on the 1st, UTC)
const PNAME = { instagram: 'Instagram', facebook: 'Facebook', tiktok: 'TikTok' };
export async function dmUsage(owner) {
  const out = [];
  for (const destination of DESTINATIONS) {
    const teamId = await storedProfile(owner, destination);
    if (!teamId) continue;
    let d; try { d = await bs('organization/usage/messages?limit=100&teamId=' + enc(teamId)); } catch (e) { continue; }
    for (const a of (d && d.items) || []) {
      const platform = FROM[a.type]; if (!platform) continue;
      const msgLeft = Math.max(0, (a.messagesLimit || 0) - (a.messagesUsed || 0)), runLeft = Math.max(0, (a.automationRunsLimit || 0) - (a.automationRunsUsed || 0));
      const limit = Math.min(a.messagesLimit || 0, a.automationRunsLimit || a.messagesLimit || 0) || a.messagesLimit || 0;
      out.push({ id: a.id, platform, account: a.username || a.displayName || '', used: a.messagesUsed || 0, limit: a.messagesLimit || 0, runsUsed: a.automationRunsUsed || 0, runsLimit: a.automationRunsLimit || 0, left: Math.min(msgLeft, runLeft), cap: limit });
    }
  }
  return out;
}
const resetDay = () => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }); };
// one warning per account per level per month: a quarter left, almost out (10 or fewer), out
export async function dmLimitLines(owner, mark) {
  const lines = [], needs = [], month = new Date().toISOString().slice(0, 7);
  let usage = []; try { usage = await dmUsage(owner); } catch (e) { return { lines, needs }; }
  for (const u of usage) {
    if (!u.cap) continue;
    const level = u.left === 0 ? 'out' : u.left <= Math.min(10, Math.ceil(u.cap * 0.05)) ? 'almost' : u.left <= Math.ceil(u.cap * 0.25) ? 'low' : null;
    if (!level) continue;
    const name = (PNAME[u.platform] || u.platform) + (u.account ? ' (@' + u.account.replace(/^@/, '') + ')' : '');
    // only the most urgent level is announced; lower levels are marked too so they don't fire after it
    const order = ['low', 'almost', 'out'], idx = order.indexOf(level);
    let fresh = false;
    for (let i = idx; i >= 0; i--) { const made = await mark(owner, 'dm_limit', month + '|' + u.id + '|' + order[i], { left: u.left }); if (i === idx) fresh = made; }
    if (!fresh) continue;
    if (level === 'out') needs.push(`${name} has used all ${u.cap} DMs for this month. Comment-to-DM and DM replies stop until ${resetDay()}.`);
    else if (level === 'almost') needs.push(`${name} has only ${u.left} DM${u.left === 1 ? '' : 's'} left this month (resets ${resetDay()}). Comment-to-DM stops when it hits 0.`);
    else lines.push(`${name} has ${u.left} of ${u.cap} DMs left this month (resets ${resetDay()}).`);
  }
  return { lines, needs };
}

// Instagram collab invites: other accounts inviting the artist onto their post, reel or carousel. bundle.social can
// list and answer them only for Instagram accounts connected through Facebook login. Invites from handles the artist
// trusts (e.g. Stop One, their producer) are accepted on their own each morning; the rest wait on Dev's desk.
export async function collabInvites(owner) {
  const invites = []; let needsFacebook = false, instagram = false;
  for (const destination of DESTINATIONS) {
    const teamId = await storedProfile(owner, destination);
    if (!teamId) continue;
    if (!(await channels(teamId)).some(c => c.platform === 'instagram')) continue;
    instagram = true;
    try {
      const d = await bs('misc/instagram/collab-invites?limit=50&teamId=' + enc(teamId));
      for (const i of (d && d.items) || []) if (/^\d+$/.test(String(i.mediaId || ''))) invites.push({ team: teamId, media: String(i.mediaId), from: clip(i.ownerUsername, 60), caption: clip(i.caption, 300), image: /^https:\/\//.test(i.mediaUrl || '') ? clip(i.mediaUrl, 800) : null });
    } catch (e) { if (e.httpStatus === 400 || e.rejected || /FACEBOOK|reconnect/i.test(e.message)) needsFacebook = true; else throw e; }
  }
  return { instagram, needsFacebook, invites };
}
export async function answerInvite(owner, team, media, accept) {
  if (!/^\d{1,40}$/.test(String(media || ''))) throw fail('Pick an invite.');
  const mine = await Promise.all(DESTINATIONS.map(d => storedProfile(owner, d)));
  if (!mine.includes(team)) throw fail('That invite isn’t for your account.', 403);
  await bs('misc/instagram/collab-invites', { method: 'POST', body: { teamId: team, mediaId: String(media), accept: !!accept } });
}
const TRUST = 'workspace_autopilot';
export async function collabTrust(owner) {
  const [row] = (await db(TRUST + '?owner_id=eq.' + enc(owner) + '&kind=eq.collab_trust&ref=eq.list&select=detail')) || [];
  return (row && Array.isArray(row.detail.handles)) ? row.detail.handles : [];
}
export async function setCollabTrust(owner, handles) {
  const list = [...new Set((Array.isArray(handles) ? handles : String(handles || '').split(/[\s,]+/)).map(h => String(h).trim().replace(/^@/, '').toLowerCase()).filter(Boolean))];
  for (const h of list) if (!/^[a-z0-9._]{1,30}$/.test(h)) throw fail('“' + h + '” isn’t an Instagram username.');
  if (list.length > 20) throw fail('Up to 20 accounts.');
  await db(TRUST + '?on_conflict=owner_id,kind,ref', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: { owner_id: owner, kind: 'collab_trust', ref: 'list', detail: { handles: list } } });
  return list;
}
// morning run: accept invites from trusted accounts, tell the artist about the rest (once per invite)
export async function collabMorning(owner, mark) {
  const lines = [], needs = [];
  let r; try { r = await collabInvites(owner); } catch (e) { return { lines, needs }; }
  if (!r.invites.length) return { lines, needs };
  const trusted = await collabTrust(owner);
  for (const i of r.invites) {
    const from = String(i.from || '').replace(/^@/, '').toLowerCase();
    if (trusted.includes(from)) {
      try { await answerInvite(owner, i.team, i.media, true); lines.push(`I accepted @${from}’s collab invite, so their post now shows on your profile too.`); } catch (e) {}
    } else if (await mark(owner, 'collab_invite', i.media)) {
      needs.push(`@${from || 'someone'} invited you to collab on their post. Accept or decline on Dev’s desk.`);
    }
  }
  return { lines, needs };
}
