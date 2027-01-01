import { resolveAccount, isOps } from './_usage.js';
import { playlistsReady, consentUrl, readState, exchangeCode, saveCompanyAuth, companyInfo, SCOPES } from './_playlists.js';

// Team-only: connect Stop One's Spotify account once. Every artist's Stop One playlist is created on that account.
// GET                  -> start page: checks your StudioSound sign-in in this browser (team account), then opens Spotify
// GET ?code&state      -> Spotify sends you back here; stores the connection (locked)
// POST { action:'start' } -> { url }     POST { action:'check' } -> { connected, account }
// Spotify dashboard: add https://studiosound.ai/api/stop-one-playlist as a Redirect URI of the StudioSound app.
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const page = (title, text) => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<body style="font-family:system-ui,sans-serif;background:#0b0b0d;color:#f2f2f2;display:grid;place-items:center;min-height:100vh;margin:0">
<div style="max-width:440px;padding:28px;border:1px solid #2a2a2e;border-radius:16px"><h2 style="margin:0 0 10px">${title}</h2><p style="color:#bbb;line-height:1.5">${text}</p>
<p><a href="/app.html" style="color:#00ffd1">Back to StudioSound</a></p></div></body>`;
const START = `<script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2"></script><script>(async()=>{const m=document.getElementById("m");
try{const sb=supabase.createClient("https://ewkuvwokbyioqxnrzqbu.supabase.co","sb_publishable_nwQuhWEaNLUUVYrMk9hufQ_8EnJ8e84");
const {data}=await sb.auth.getSession();const s=data&&data.session;
if(!s){m.innerHTML="You’re not signed in to StudioSound in this browser. <a style=\\"color:#00ffd1\\" href=\\"/app.html\\">Sign in as thestudiosoundai@gmail.com</a>, then open this page again.";return;}
const who=(s.user&&s.user.email)||"";
const r=await fetch("/api/stop-one-playlist",{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+s.access_token},body:JSON.stringify({action:"start"})});
const d=await r.json().catch(()=>({}));
if(!r.ok){m.textContent=(r.status===403?"You’re signed in as "+who+". Sign out and sign in as thestudiosoundai@gmail.com, then open this page again.":(d.error||"Could not start."));return;}
m.textContent="Opening Spotify… Sign in with Stop One’s Spotify account.";location.href=d.url;}catch(e){m.textContent="Could not start: "+e.message;}})();</script>`;

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'GET') {
      const q = req.query || {};
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (q.error) return res.status(400).send(page('Not connected', 'Spotify said: ' + esc(q.error) + '. Try again from this page.'));
      if (!q.code && !q.state) return res.status(200).send(page('Connect Stop One’s Spotify', '<span id="m">Checking your StudioSound sign-in…</span>' + START));
      const uid = readState(q.state);
      if (!uid || !q.code) return res.status(400).send(page('Link expired', 'Open this page again to restart the connection.'));
      const t = await exchangeCode(String(q.code), req);
      if (!t.refresh_token) return res.status(400).send(page('Almost', 'Spotify didn’t send a lasting connection. Try again.'));
      const granted = String(t.scope || '').split(' ');
      if (!granted.includes('playlist-modify-public')) return res.status(400).send(page('Missing permission', 'Spotify didn’t allow playlist changes. Try again and approve every permission.'));
      const me = await saveCompanyAuth(t, uid);
      return res.status(200).send(page('Spotify connected', 'Stop One playlists will be created on <b>' + esc(me.display_name || me.id || 'this Spotify account') + '</b>. You can close this tab.'));
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST.' });
    const a = await resolveAccount(req);
    if (!a.ok || a.actingAs || !isOps(a.user && a.user.email)) return res.status(403).json({ error: 'Team only.' });
    const b = req.body || {};
    if (!playlistsReady()) return res.status(409).json({ error: 'Add SPOTIFY_PLAYLIST_CLIENT_ID and SPOTIFY_PLAYLIST_CLIENT_SECRET (the Stop One Artist Pages app) in Vercel first.' });
    if (b.action === 'start') return res.json({ url: consentUrl(req, a.user.id), scopes: SCOPES });
    if (b.action === 'check') { const c = await companyInfo(); return res.json({ connected: !!c, account: c ? (c.display_name || c.spotify_user_id) : null, since: c && c.connected_at }); }
    return res.status(400).json({ error: 'Unknown action.' });
  } catch (e) {
    console.error('stop-one-playlist', e && e.message);
    if (req.method === 'GET') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.status(500).send(page('Something went wrong', esc(e.message || 'Try again.'))); }
    return res.status(e.status || 500).json({ error: e.message || 'Something went wrong.' });
  }
}
