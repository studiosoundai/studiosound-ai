import { googleReady, pullAndSave, refreshAccess, forgetYoutube, unlock } from './_youtube.js';
import { syncLabel, db as billDb } from './_billing.js';
import { addRelease } from './_playlists.js';
import { db, spotifyReady, latestReleases, takeSnapshot, saveSnapshot, sendEmail, releaseEmail, followupEmail } from './_watch.js';

// Daily Release Watch run (Vercel Cron, see vercel.json). For each watched artist, oldest-checked first:
//  1) new release on Spotify (out in the last 14 days, not seen before) -> "congrats, here's your first week" email
//  2) a release we announced 7+ days ago -> "how's it doing? get your Report Card" email
//  3) no snapshot in 7 days -> save this week's free snapshot
//     (and its songs go on top of their Stop One playlist, if they have one)
//  4) connected YouTube channels: pull this week's private YouTube Studio numbers (oldest pull first)
// Stops before Vercel's time limit; whoever wasn't reached goes first tomorrow.
// Env: CRON_SECRET (Vercel sends it automatically to cron runs), plus everything _watch.js uses.

const DAY = 86400000;
// keep numbers (and the YYYY-MM-DD style dates that index them); drop every other YouTube string
const numbersOnly = v => Array.isArray(v) ? v.map(numbersOnly).filter(x => x !== undefined)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, numbersOnly(x)]).filter(([, x]) => x !== undefined && !(x && typeof x === 'object' && !Object.keys(x).length)))
  : typeof v === 'number' || typeof v === 'boolean' ? v : typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v : undefined;
const hasText = v => typeof v === 'string' ? !/^\d{4}-\d{2}-\d{2}/.test(v) : v && typeof v === 'object' ? Object.values(v).some(hasText) : false;
async function trimOldYouTube() {
  const cutoff = new Date(Date.now() - 30 * DAY).toISOString().slice(0, 10);
  let n = 0;
  const yt = await db(`youtube_snapshots?taken_on=lt.${cutoff}&select=user_id,taken_on,data&order=taken_on.asc&limit=200`).catch(() => []) || [];
  for (const r of yt) if (r.data && hasText(r.data)) {
    await db(`youtube_snapshots?user_id=eq.${r.user_id}&taken_on=eq.${r.taken_on}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: { data: numbersOnly(r.data) } }); n++;
  }
  const ms = await db(`music_snapshots?taken_on=lt.${cutoff}&select=user_id,taken_on,data&order=taken_on.asc&limit=200`).catch(() => []) || [];
  for (const r of ms) if (r.data && r.data.youtube && hasText(r.data.youtube)) {
    await db(`music_snapshots?user_id=eq.${r.user_id}&taken_on=eq.${r.taken_on}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: { data: { ...r.data, youtube: numbersOnly(r.data.youtube) } } }); n++;
  }
  return n;
}

export default async function handler(req, res) {
  const auth = req.headers.authorization || '';
  if (!process.env.CRON_SECRET || auth !== 'Bearer ' + process.env.CRON_SECRET) return res.status(401).json({ error: 'Not allowed' });
  const started = Date.now();
  const out = { checked: 0, new_releases: 0, alerts: 0, followups: 0, snapshots: 0, errors: 0, youtube_pulls: 0, youtube_reconnect: 0 };
  const watches = spotifyReady() ? await db('release_watch?select=user_id,spotify_artist_id,artist_name,email,alerts&order=last_checked_at.asc.nullsfirst&limit=400') : [];
  if (!spotifyReady()) out.spotify = 'keys missing';

  for (const w of watches || []) {
    if (Date.now() - started > 32000) break;
    out.checked++;
    try {
      const uid = w.user_id;
      // 1) new releases
      const [rels, seen] = await Promise.all([
        latestReleases(w.spotify_artist_id),
        db(`release_seen?user_id=eq.${uid}&select=spotify_id,name,release_date,image,url,alerted_at,followup_at,baseline`),
      ]);
      const seenIds = new Set((seen || []).map(s => s.spotify_id));
      for (const r of rels) {
        if (seenIds.has(r.spotify_id)) continue;
        const d = String(r.release_date || ''), iso = d.length === 4 ? d + '-01-01' : d.length === 7 ? d + '-01' : d;   // Spotify sometimes gives only a year or month
        const age = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? (Date.now() - new Date(iso + 'T00:00:00Z').getTime()) / DAY : null;
        if (age != null && age < -1) continue;            // not out yet: we'll catch it on release day
        const fresh = age != null && age <= 14;
        const row = Object.assign({ user_id: uid, baseline: !fresh }, r);
        if (fresh) {
          out.new_releases++;
          if (w.alerts && w.email) {
            const m = releaseEmail(uid, w.artist_name, r);
            await sendEmail(w.email, m.subject, m.html);
            row.alerted_at = new Date().toISOString(); out.alerts++;
          }
        }
        await db('release_seen?on_conflict=user_id,spotify_id', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' }, body: row });
        // their Stop One playlist: the new songs go on top (only when they have one and left auto-add on)
        if (fresh) { try { const n = await addRelease(uid, r.spotify_id); if (n) out.playlist_adds = (out.playlist_adds || 0) + n; } catch (e) { console.error('playlist add', uid, e.message); } }
      }

      // 3) weekly snapshot (before follow-ups, so the email can show this week's numbers)
      const snaps = await db(`music_snapshots?user_id=eq.${uid}&select=taken_on,data&order=taken_on.desc&limit=2`) || [];
      let latest = snaps[0] || null, prev = snaps[1] || null;
      if (!latest || Date.now() - new Date(latest.taken_on + 'T12:00:00Z').getTime() >= 7 * DAY - 3600000) {
        const newest = rels.filter(r => String(r.release_date || '') <= new Date().toISOString().slice(0, 10)).sort((a, b) => String(b.release_date || '').localeCompare(String(a.release_date || '')))[0];
        const data = await takeSnapshot(w.spotify_artist_id, w.artist_name, newest && newest.name, latest && latest.data);
        await saveSnapshot(uid, w.spotify_artist_id, data);
        prev = latest; latest = { taken_on: new Date().toISOString().slice(0, 10), data };
        out.snapshots++;
      }

      // 2) one-week check-ins
      for (const s of seen || []) {
        if (!s.alerted_at || s.followup_at) continue;
        if (Date.now() - new Date(s.alerted_at).getTime() < 7 * DAY) continue;
        if (w.alerts && w.email) {
          const m = followupEmail(uid, w.artist_name, s, latest && latest.data, prev && prev.data);
          await sendEmail(w.email, m.subject, m.html);
          out.followups++;
        }
        await db(`release_seen?user_id=eq.${uid}&spotify_id=eq.${encodeURIComponent(s.spotify_id)}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: { followup_at: new Date().toISOString() } });
      }
      await db(`release_watch?user_id=eq.${uid}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: { last_checked_at: new Date().toISOString() } });
    } catch (e) {
      out.errors++;
      console.error('release watch', w.user_id, e.message);
      try { await db(`release_watch?user_id=eq.${w.user_id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: { last_checked_at: new Date().toISOString() } }); } catch (x) {}
    }
  }
  // 4) YouTube Studio numbers, once a week per connected channel (gets its own time so a busy day doesn't starve it)
  if (googleReady()) {
    const ytStart = Date.now();
    try {
      const weekAgo = new Date(Date.now() - 7 * DAY + 3600000).toISOString();
      const links = await db(`youtube_links?select=user_id,last_pull_at,last_error&or=(last_pull_at.is.null,last_pull_at.lt.${weekAgo})&order=last_pull_at.asc.nullsfirst&limit=200`);
      for (const l of links || []) {
        if (Date.now() - started > 40000 || (Date.now() - ytStart > 15000 && Date.now() - started > 32000)) break;   // a pull can take up to ~20s, Vercel stops at 60s
        if (l.last_error === 'reconnect') continue;      // Google ended the connection: the artist taps Reconnect in the Studio
        try { const d = await pullAndSave(l.user_id); if (d) out.youtube_pulls++; else out.youtube_reconnect++; }
        catch (e) { out.errors++; console.error('youtube pull', l.user_id, e.message); }
      }
    } catch (e) { console.error('youtube pass', e.message); }
    // every day: is each connection still allowed by Google? If someone removed StudioSound.ai in their Google
    // account, delete the key, numbers and upload receipts now (YouTube API policy: within 7 days; this does it within a day)
    try {
      const all = await db(`youtube_links?select=user_id,refresh_token,last_error&order=last_pull_at.asc.nullsfirst&limit=500`);
      const checkStart = Date.now();
      for (const l of all || []) {
        if (Date.now() - started > 50000 || Date.now() - checkStart > 12000) break;
        try { if (l.last_error === 'reconnect') throw Object.assign(new Error('ended'), { code: 'invalid_grant' }); await refreshAccess(unlock(l.refresh_token)); }
        catch (e) { if (e.code === 'invalid_grant') { await forgetYoutube(l.user_id); out.youtube_removed = (out.youtube_removed || 0) + 1; } }
      }
    } catch (e) { console.error('youtube cleanup', e.message); }
  }
  // gifted plans (Staff page): end the ones that ran out, keep the live ones applied
  try { const g = await db('rpc/gift_daily', { method: 'POST', body: {} }); if (g && g.ended) out.gifts_ended = g.ended; }
  catch (e) { if (!/gift_daily|404/.test(e.message || '')) console.error('gift_daily', e.message); }
  // Label plans: re-check every label's seats once a day (covers artists again after a gift or own plan ends)
  try {
    const labels = await billDb('profiles?label_subscription=not.is.null&select=id') || [];
    const stale = await billDb('profiles?covered_by=not.is.null&select=covered_by') || [];
    const ids = [...new Set([...labels.map(l => l.id), ...stale.map(s => s.covered_by)])];
    for (const id of ids) await syncLabel(id);
    if (ids.length) out.labels_synced = ids.length;
  } catch (e) { if (!/label_subscription|covered_by/.test(e.message || '')) console.error('label sync', e.message); }
  // YouTube API data rules: only numbers may be kept past 30 days. Older snapshots keep their YouTube numbers
  // (views, subscribers, counts) and lose YouTube text (video titles, channel names, comments, thumbnails).
  try { out.youtube_trimmed = await trimOldYouTube(); } catch (e) { console.error('youtube retention', e && e.message); }
  return res.status(200).json(Object.assign({ ok: true, watched: (watches || []).length }, out));
}
