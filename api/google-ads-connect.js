import { resolveAccount, isOps } from './_usage.js';
import { buildYouTubeAd, ytCopy } from './_ytads.js';
import { gadsConfigured, gadsReady, serviceAccountEmail, consentUrl, readState, exchangeCode, saveAuth, authInfo, gads, gaql, CID, LOGIN_CID, GADS_VERSION } from './_gads.js';

// Team-only: connect StudioSound's Google Ads account once (YouTube boosts run through it).
// POST { action: 'start' } -> { url }  (open it, sign in with the Google account that owns the StudioSound Ads manager account)
// GET  ?code&state             (Google sends you back here; stores the connection)
// POST { action: 'check' }     -> what we can see: accounts, names, status (never the token)
const page = (title, text) => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<body style="font-family:system-ui,sans-serif;background:#0b0b0d;color:#f2f2f2;display:grid;place-items:center;min-height:100vh;margin:0">
<div style="max-width:440px;padding:28px;border:1px solid #2a2a2e;border-radius:16px"><h2 style="margin:0 0 10px">${title}</h2><p style="color:#bbb;line-height:1.5">${text}</p>
<p><a href="/app.html" style="color:#00ffd1">Back to StudioSound</a></p></div></body>`;
// start page: refreshes your StudioSound session (same sign-in as the app), checks it's the team account, then opens Google
const START_SCRIPT = `<script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2"></script><script>(async()=>{const m=document.getElementById("m");
try{const sb=supabase.createClient("https://ewkuvwokbyioqxnrzqbu.supabase.co","sb_publishable_nwQuhWEaNLUUVYrMk9hufQ_8EnJ8e84");
const {data}=await sb.auth.getSession();const s=data&&data.session;
if(!s){m.innerHTML="You’re not signed in to StudioSound in this browser. <a style=\\"color:#00ffd1\\" href=\\"/app.html\\">Sign in as thestudiosoundai@gmail.com</a>, then open this page again.";return;}
const who=(s.user&&s.user.email)||"";
const r=await fetch("/api/google-ads-connect",{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+s.access_token},body:JSON.stringify({action:"start"})});
const d=await r.json().catch(()=>({}));
if(!r.ok){m.textContent=(r.status===403?"You’re signed in as "+who+". Sign out and sign in as thestudiosoundai@gmail.com, then open this page again.":(d.error||"Could not start."));return;}
m.textContent="Opening Google…";location.href=d.url;}catch(e){m.textContent="Could not start: "+e.message;}})();</script>`;
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'GET') {
      const q = req.query || {};
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (q.trial === 'yt1') {   // TEMPORARY format check: Google validates a fixed sample ad and saves nothing (no inputs taken)
        res.setHeader('Content-Type', 'application/json');
        try { const r = await buildYouTubeAd({ name: 'StudioSound format check', videoId: 'dQw4w9WgXcQ', link: 'https://www.stoponeartists.com/release/1865-black-flag', dailyCents: 560, days: 3,
          audience: { countries: ['US', 'GB'] }, fans: ['bandman rill', 'mcvertt', 'jersey club'], copy: ytCopy({ artist: '1865 Black Flag', song: 'WAVE' }), validateOnly: true });
          return res.status(200).send(JSON.stringify(r)); }
        catch (e) { return res.status(200).send(JSON.stringify({ ok: false, error: String(e.message).slice(0, 400), detail: e.detail })); }
      }
      if (q.status) {   // public yes/no health check: no ids, names or tokens
        res.setHeader('Content-Type', 'application/json');
        const out = { ready: gadsReady(), service_account: !!serviceAccountEmail() };
        if (out.ready) { try { const [r] = await gaql('SELECT customer.status FROM customer LIMIT 1'); out.reachable = !!r; out.status = r && r.customer && r.customer.status; } catch (e) { out.reachable = false; out.error = String(e.message).slice(0, 160); } }
        return res.status(200).send(JSON.stringify(out));
      }
      if (q.error) return res.status(400).send(page('Not connected', 'Google said: ' + esc(q.error) + '. Try again from the team page.'));
      if (!q.code && !q.state) {   // start page: uses your StudioSound sign-in in this browser, then sends you to Google
        return res.status(200).send(page('Connect Google Ads', '<span id="m">Checking your StudioSound sign-in…</span>' + START_SCRIPT));
      }
      const uid = readState(q.state);
      if (!uid || !q.code) return res.status(400).send(page('Link expired', 'Start the Google Ads connection again from the team page.'));
      const t = await exchangeCode(String(q.code));
      if (!t.refresh_token) return res.status(400).send(page('Almost', 'Google didn’t send a lasting connection. Start again and approve on the consent screen.'));
      if (!String(t.scope || '').includes('adwords')) return res.status(400).send(page('Missing permission', 'Tick the Google Ads permission on Google’s screen and try again.'));
      let email = null; try { const p = JSON.parse(Buffer.from(String(t.id_token || '').split('.')[1] || '', 'base64url').toString() || '{}'); email = p.email || null; } catch (e) { /* no id token */ }
      await saveAuth(t.refresh_token, uid, email);
      return res.status(200).send(page('Google Ads connected', 'StudioSound can now run YouTube boosts through the StudioSound Ads account. You can close this tab.'));
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST.' });
    const a = await resolveAccount(req);
    if (!a.ok || a.actingAs || !isOps(a.user && a.user.email)) return res.status(403).json({ error: 'Team only.' });
    const b = req.body || {};
    if (b.action === 'start') {
      if (!gadsConfigured()) return res.status(409).json({ error: 'Add GOOGLE_ADS_CLIENT_ID and GOOGLE_ADS_CLIENT_SECRET in Vercel first.' });
      return res.json({ url: consentUrl(a.user.id) });
    }
    if (b.action === 'check') {
      const sa = serviceAccountEmail();
      const out = { configured: gadsReady(), service_account: sa, version: GADS_VERSION(), manager: LOGIN_CID(), account: CID(), connection: sa ? 'service account' : await authInfo().catch(() => null) };
      const tryit = async (k, fn) => { try { out[k] = await fn(); } catch (e) { out[k] = { error: String(e.message || e).slice(0, 240), detail: e.detail || undefined }; } };
      if (out.connection) {
        await tryit('accessible', async () => (await gads('customers:listAccessibleCustomers', null, 'GET', null)).resourceNames);
        await tryit('ads_account', async () => { const [r] = await gaql('SELECT customer.descriptive_name, customer.currency_code, customer.time_zone, customer.status, customer.manager FROM customer LIMIT 1'); return r && r.customer; });
        await tryit('campaigns', async () => (await gaql('SELECT campaign.id, campaign.name, campaign.status FROM campaign LIMIT 20')).map(r => r.campaign));
      }
      return res.json(out);
    }
    return res.status(400).json({ error: 'Unknown action.' });
  } catch (e) {
    console.error('google-ads-connect', e.message);
    if (req.method === 'GET') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.status(500).send(page('Something went wrong', esc(e.message))); }
    return res.status(e.status || 500).json({ error: e.message });
  }
}
