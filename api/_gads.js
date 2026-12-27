import crypto from 'node:crypto';
import { db } from './_watch.js';

// Google Ads (YouTube boosts): StudioSound's own Google Ads account, reached through the StudioSound Ads Cloud project.
// Env: GOOGLE_ADS_CLIENT_ID, GOOGLE_ADS_CLIENT_SECRET (OAuth client of that project), GOOGLE_ADS_LOGIN_CUSTOMER_ID (manager, digits),
//      GOOGLE_ADS_CUSTOMER_ID (StudioSound Ads, digits), optional GOOGLE_ADS_API_VERSION, GOOGLE_ADS_DEVELOPER_TOKEN (ignored by Google now).
// The refresh token lives in google_ads_auth (service role only), set once by the team through /api/google-ads-connect.
export const GADS_VERSION = () => process.env.GOOGLE_ADS_API_VERSION || 'v26';
export const SCOPE = 'https://www.googleapis.com/auth/adwords';
export const REDIRECT = () => (process.env.SITE_URL || 'https://studiosound.ai').replace(/\/$/, '') + '/api/google-ads-connect';
const digits = v => String(v || '').replace(/\D/g, '');
export const LOGIN_CID = () => digits(process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID || '7835148893');
export const CID = () => digits(process.env.GOOGLE_ADS_CUSTOMER_ID || '3156524509');
export const gadsConfigured = () => !!(process.env.GOOGLE_ADS_CLIENT_ID && process.env.GOOGLE_ADS_CLIENT_SECRET);

const secret = () => process.env.CRON_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
export function stateFor(uid) {
  const exp = Date.now() + 15 * 60e3, body = uid + '.' + exp;
  return body + '.' + crypto.createHmac('sha256', secret()).update('gads|' + body).digest('base64url').slice(0, 32);
}
export function readState(state) {
  const [uid, exp, sig] = String(state || '').split('.');
  if (!uid || !exp || !sig || Date.now() > Number(exp)) return null;
  const want = crypto.createHmac('sha256', secret()).update('gads|' + uid + '.' + exp).digest('base64url').slice(0, 32);
  return sig.length === want.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want)) ? uid : null;
}
export function consentUrl(uid) {
  const p = new URLSearchParams({ client_id: process.env.GOOGLE_ADS_CLIENT_ID, redirect_uri: REDIRECT(), response_type: 'code', scope: SCOPE,
    access_type: 'offline', prompt: 'consent', include_granted_scopes: 'false', state: stateFor(uid) });
  return 'https://accounts.google.com/o/oauth2/v2/auth?' + p;
}
async function tokenCall(params) {
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: process.env.GOOGLE_ADS_CLIENT_ID, client_secret: process.env.GOOGLE_ADS_CLIENT_SECRET, ...params }), signal: AbortSignal.timeout(20000) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Google sign-in: ' + (d.error_description || d.error || r.status));
  return d;
}
export async function exchangeCode(code) { return tokenCall({ code, grant_type: 'authorization_code', redirect_uri: REDIRECT() }); }

export async function saveAuth(refresh_token, connected_by, email) {
  await db('google_ads_auth?id=eq.1', { method: 'DELETE' });
  await db('google_ads_auth', { method: 'POST', body: { id: 1, refresh_token, connected_by, email: email || null, connected_at: new Date().toISOString() } });
}
export async function authInfo() {
  const [row] = (await db('google_ads_auth?id=eq.1&select=email,connected_at,connected_by')) || [];
  return row || null;
}
let cached = { token: null, until: 0 };
async function accessToken() {
  if (cached.token && Date.now() < cached.until) return cached.token;
  const [row] = (await db('google_ads_auth?id=eq.1&select=refresh_token')) || [];
  if (!row || !row.refresh_token) throw Object.assign(new Error('Google Ads isn’t connected yet.'), { status: 409 });
  const d = await tokenCall({ refresh_token: row.refresh_token, grant_type: 'refresh_token' });
  cached = { token: d.access_token, until: Date.now() + Math.max(60, (d.expires_in || 3600) - 120) * 1000 };
  return cached.token;
}
// Google Ads REST call. path like 'customers/123/googleAds:search'
export async function gads(path, body = null, method = body ? 'POST' : 'GET', login = LOGIN_CID()) {
  const headers = { Authorization: 'Bearer ' + await accessToken(), 'Content-Type': 'application/json' };
  if (login) headers['login-customer-id'] = login;
  if (process.env.GOOGLE_ADS_DEVELOPER_TOKEN) headers['developer-token'] = process.env.GOOGLE_ADS_DEVELOPER_TOKEN;
  const r = await fetch('https://googleads.googleapis.com/' + GADS_VERSION() + '/' + path, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    const det = (((d.error || {}).details || [])[0] || {}).errors || [];
    throw Object.assign(new Error((det[0] && det[0].message) || (d.error && d.error.message) || ('Google Ads ' + r.status)), { status: r.status, detail: det.slice(0, 3) });
  }
  return d;
}
export async function gaql(query, cid = CID()) { return (await gads('customers/' + cid + '/googleAds:search', { query })).results || []; }
