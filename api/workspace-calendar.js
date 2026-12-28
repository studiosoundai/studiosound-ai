import { createHash, randomBytes } from 'node:crypto';
import { db } from './_watch.js';
import { lock, unlock } from './_youtube.js';
import { workspaceAccess } from './workspace.js';
import { calendarScope, readGoogleEvents, writeReleaseEvents } from './_google-events.js';

// Google Calendar in the Artist Workspace (from the Black Flag pilot handoff).
// GET ?week=N                          -> { connected, timeZone, events, updatedAt } the artist's schedule for the room
// POST { action:'start' }              -> { url } Google consent (calendar events, read and add)
// POST { action:'push', events:[...] } -> { added, updated } release milestones as all-day events (no copies on re-push)
// POST { action:'disconnect' }         -> { connected:false } forgets the Google connection
// GET ?state=&code=                    -> Google returns here after consent
// Owner only, workspace accounts only. Same Google OAuth client as YouTube; redirect URI <site>/api/workspace-calendar.
// Env: GOOGLE_CALENDAR_CLIENT_ID/SECRET (optional, else GOOGLE_CLIENT_ID/SECRET), GOOGLE_CALENDAR_REDIRECT_URI (optional)
// Table: workspace_google_calendars (sql/workspace-calendar.sql)

const table = 'workspace_google_calendars', cookie = 'ss_calendar_flow';
const digest = v => createHash('sha256').update(v).digest('base64url');
const random = () => randomBytes(32).toString('base64url');
const windows = new Map();
const host = req => 'https://' + String(req.headers['x-forwarded-host'] || req.headers.host || 'studiosound.ai').split(',')[0].trim();
const config = req => ({
  id: process.env.GOOGLE_CALENDAR_CLIENT_ID || process.env.GOOGLE_CLIENT_ID,
  secret: process.env.GOOGLE_CALENDAR_CLIENT_SECRET || process.env.GOOGLE_CLIENT_SECRET,
  redirect: process.env.GOOGLE_CALENDAR_REDIRECT_URI || host(req) + '/api/workspace-calendar',
});
function setCookie(res, value, age) { res.setHeader('Set-Cookie', cookie + '=' + value + '; HttpOnly; Secure; SameSite=Lax; Path=/api/workspace-calendar; Max-Age=' + age); }
async function tokenRequest(c, params) {
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({ client_id: c.id, client_secret: c.secret, ...params }), signal: AbortSignal.timeout(10000) });
  const d = await r.json(); if (!r.ok) { const e = new Error('Google authorization failed'); e.expired = d.error === 'invalid_grant'; throw e; } return d;
}
async function accessFor(c, secret) {
  const key = digest(secret), prior = windows.get(key); if (prior && prior.until > Date.now()) return prior.token;
  const d = await tokenRequest(c, { grant_type: 'refresh_token', refresh_token: unlock(secret) });
  if (windows.size >= 100) windows.delete(windows.keys().next().value);
  windows.set(key, { token: d.access_token, until: Date.now() + Math.max(0, (d.expires_in || 3600) - 120) * 1000 }); return d.access_token;
}
const returning = { Prefer: 'return=representation' };
const byUser = id => table + '?user_id=eq.' + encodeURIComponent(id);
const esc = t => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function receipt(res, message, code = 200) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.setHeader('Referrer-Policy', 'no-referrer');
  return res.status(code).send('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>StudioSound · Google Calendar</title><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#07080c;color:#e9edf5;font-family:system-ui,sans-serif"><div style="max-width:420px;padding:32px;text-align:center"><div style="color:#00ffd1;font-weight:800;letter-spacing:.08em;font-size:12px">STUDIOSOUND.AI</div><h1 style="font-size:20px;margin:14px 0 8px">Google Calendar</h1><p style="color:#9aa3b5;line-height:1.5">' + esc(message) + '</p><p style="color:#9aa3b5">You can close this tab.</p></div></body>');
}
const DAY = /^\d{4}-\d{2}-\d{2}$/;

// Lil Stoppp adds events the artist asked for ("put my session Friday at 7 on my calendar").
// items: [{ key, title, date:'YYYY-MM-DD', time?:'HH:MM', hours?, location?, note? }] -> { added, updated } | { error:'not_connected'|'reconnect'|'unavailable' }
export async function addEvents(owner, items) {
  const c = config({ headers: {} });
  if (!c.id || !c.secret) return { error: 'unavailable' };
  const [link] = (await db(byUser(owner) + '&select=refresh_secret')) || [];
  if (!link || !link.refresh_secret) return { error: 'not_connected' };
  try { return await writeReleaseEvents(await accessFor(c, link.refresh_secret), items); }
  catch (e) { if (e.expired || e.status === 401 || e.status === 403) { windows.delete(digest(link.refresh_secret)); return { error: 'reconnect' }; } throw e; }
}

// Is the artist's Google Calendar connected? (Lil answers "connect my calendar" with the real state)
export async function calendarLinked(owner) {
  const [link] = (await db(byUser(owner) + '&select=refresh_secret')) || [];
  return !!(link && link.refresh_secret);
}

// Lil's daily brief: today's calendar (studio sessions, shows) for one artist; null when no calendar is connected.
export async function todaysEvents(owner, zone = 'America/New_York', offset = 0) {
  const c = config({ headers: {} });
  if (!c.id || !c.secret) return null;
  const [link] = (await db(byUser(owner) + '&select=refresh_secret')) || [];
  if (!link || !link.refresh_secret) return null;
  const d = await readGoogleEvents(await accessFor(c, link.refresh_secret), 0);
  const day = new Date(Date.now() + offset * 864e5).toLocaleDateString('en-CA', { timeZone: zone });
  const dayOf = v => /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : new Date(v).toLocaleDateString('en-CA', { timeZone: zone });
  return d.events.filter(e => dayOf(e.start) <= day && (e.allDay ? e.end > day : dayOf(e.end) >= day))
    .sort((a, b) => String(a.start).localeCompare(String(b.start)))
    .map(e => ({ id: String(e.start) + '|' + e.title, title: e.title, room: e.room, time: e.allDay ? 'All day' : new Date(e.start).toLocaleTimeString('en-US', { timeZone: zone, hour: 'numeric', minute: '2-digit' }) }));
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  const c = config(req), q = req.query || {}, cb = req.method === 'GET' && ('state' in q || 'code' in q || 'error' in q);
  try {
    if (cb) {
      const browser = String(req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(cookie + '='))?.slice(cookie.length + 1);
      if (!browser || typeof q.state !== 'string' || q.state.length > 100) return receipt(res, 'This connection request expired. Start again in your workspace.', 400);
      const state = digest(q.state), match = table + '?pending_key=eq.' + state + '&browser_key=eq.' + digest(browser) + '&expires_at=gt.' + encodeURIComponent(new Date().toISOString()) + '&processing=eq.false';
      const [flow] = await db(match + '&select=user_id,verifier,redirect', { method: 'PATCH', headers: returning, body: { processing: true } });
      if (!flow) return receipt(res, 'This connection request expired. Start again in your workspace.', 400);
      setCookie(res, '', 0);
      const target = byUser(flow.user_id) + '&pending_key=eq.' + state, clear = { pending_key: null, browser_key: null, verifier: null, expires_at: null, processing: false, redirect: null };
      if (q.error || !q.code) { await db(target, { method: 'PATCH', body: clear }); return receipt(res, 'The calendar connection was cancelled.'); }
      const t = await tokenRequest(c, { grant_type: 'authorization_code', code: String(q.code), code_verifier: unlock(flow.verifier), redirect_uri: flow.redirect || c.redirect });
      if (!String(t.scope || '').split(' ').includes(calendarScope) || !t.refresh_token) { await db(target, { method: 'PATCH', body: clear }); return receipt(res, 'Calendar access wasn’t granted. Reconnect and allow access to your calendar events.', 403); }
      const saved = await db(target + '&select=user_id', { method: 'PATCH', headers: returning, body: { ...clear, refresh_secret: lock(t.refresh_token) } });
      return saved && saved.length ? receipt(res, 'Google Calendar is connected. Your crew can show your schedule and add your release dates.') : receipt(res, 'A newer connection request replaced this one.', 409);
    }
    if (!['GET', 'POST'].includes(req.method)) return res.status(405).json({ error: 'method' });
    const w = await workspaceAccess(req);
    if (!w.ok) return res.status(w.status || 401).json({ error: w.reason === 'signin' ? 'sign_in' : 'premium_owner' });
    if (w.actingAs) return res.status(403).json({ error: 'premium_owner' });
    const target = byUser(w.accountId), b = req.body || {};
    if (req.method === 'POST' && b.action === 'disconnect') {
      const [old] = await db(target + '&select=refresh_secret');
      if (old && old.refresh_secret) { try { await fetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(unlock(old.refresh_secret)), { method: 'POST', signal: AbortSignal.timeout(8000) }); } catch (e) {} }
      await db(target, { method: 'DELETE' }); setCookie(res, '', 0); return res.json({ connected: false });
    }
    if (!c.id || !c.secret) return res.status(503).json({ error: 'calendar_setup' });
    if (req.method === 'POST' && b.action === 'start') {
      const state = random(), browser = random(), verifier = random();
      await db(table + '?on_conflict=user_id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates' }, body: {
        user_id: w.accountId, pending_key: digest(state), browser_key: digest(browser), verifier: lock(verifier), redirect: c.redirect, processing: false, expires_at: new Date(Date.now() + 600000).toISOString() } });
      setCookie(res, browser, 600);
      const params = new URLSearchParams({ client_id: c.id, redirect_uri: c.redirect, response_type: 'code', scope: calendarScope,
        access_type: 'offline', prompt: 'consent', state, code_challenge: digest(verifier), code_challenge_method: 'S256' });
      return res.json({ url: 'https://accounts.google.com/o/oauth2/v2/auth?' + params });
    }
    const [link] = await db(target + '&select=refresh_secret');
    if (req.method === 'POST' && b.action === 'push') {
      if (!link || !link.refresh_secret) return res.status(409).json({ error: 'not_connected' });
      const items = (Array.isArray(b.events) ? b.events : []).slice(0, 40)
        .filter(e => e && typeof e.key === 'string' && e.key && typeof e.title === 'string' && e.title.trim() && DAY.test(e.date || ''))
        .map(e => ({ key: e.key.slice(0, 120), title: e.title.trim().slice(0, 140), date: e.date, note: typeof e.note === 'string' ? e.note.slice(0, 400) : '' }));
      if (!items.length) return res.status(400).json({ error: 'no_events' });
      try { return res.json(await writeReleaseEvents(await accessFor(c, link.refresh_secret), items)); }
      catch (e) { if (e.expired || e.status === 401 || e.status === 403) { windows.delete(digest(link.refresh_secret)); return res.status(409).json({ error: 'reconnect' }); } throw e; }
    }
    if (req.method !== 'GET') return res.status(400).json({ error: 'action' });
    const week = Number(q.week || 0); if (!Number.isInteger(week) || Math.abs(week) > 52) return res.status(400).json({ error: 'week' });
    if (!link || !link.refresh_secret) return res.json({ connected: false });
    try { return res.json(await readGoogleEvents(await accessFor(c, link.refresh_secret), week)); }
    catch (e) { if (e.expired || e.status === 401) { windows.delete(digest(link.refresh_secret)); return res.status(409).json({ error: 'reconnect' }); } throw e; }
  } catch (e) {
    console.error('workspace-calendar', e && e.message);
    return cb ? receipt(res, 'Google Calendar couldn’t finish connecting. Try again in your workspace.', 503) : res.status(503).json({ error: 'calendar_unavailable' });
  }
}
