import { db, SITE } from './_watch.js';
import { portalReady, portalPages, pickPage, portalTraffic } from './_stopone.js';

// Shared by the Monday numbers email (cron-numbers-monday.js) and the Monday crew update (cron-crew-updates.js).
// Workspace artists get their numbers inside the crew update; everyone else gets the numbers email. One Monday email each.

const DAY = 86400000;
const fmt = n => Number(n || 0).toLocaleString('en-US');
export const within = (p, ms) => Promise.race([Promise.resolve(p).catch(() => null), new Promise(r => setTimeout(() => r(null), ms))]);

// opens the Report Card with the song filled in, ready for this week's screenshots
export const cardLink = song => `${SITE()}/app.html?rc=${encodeURIComponent(song)}#report`;

// the songs they ran a Report Card on in the last 8 weeks, newest first (up to 3)
export async function reportSongs(uid) {
  const since = new Date(Date.now() - 56 * DAY).toISOString();
  const rows = (await db(`generations?user_id=eq.${uid}&tool=eq.report_card&created_at=gte.${since}&select=inputs&order=created_at.desc&limit=30`).catch(() => [])) || [];
  const out = [];
  for (const r of rows) {
    const t = String((r.inputs && r.inputs.title) || '').trim().slice(0, 120);
    if (t && out.length < 3 && !out.some(x => x.toLowerCase() === t.toLowerCase())) out.push(t);
  }
  return out;
}

// their Stop One artist page, last 28 days: { views, clicks, signups } or null
export async function stopOneNumbers(email, artist) {
  if (!portalReady() || !email) return null;
  const r = await within((async () => {
    const p = pickPage(await portalPages(email), artist);
    return p ? portalTraffic(email, p.id) : null;
  })(), 9000);
  const t = r && r.traffic;
  if (!t || (t.views == null && t.clicks == null)) return null;
  return { views: t.views, clicks: t.clicks, signups: r.fanCaptures ?? null };
}

export const stopOneLine = s => s ? `Stop One page, last 28 days: ${fmt(s.views)} views and ${fmt(s.clicks)} taps to your music${s.signups ? `, ${fmt(s.signups)} new fan signups` : ''}.` : '';
export const deeperLine = 'For deeper numbers, add this week’s screenshots to your Song Report Card: Spotify for Artists (your song) and the Distribution Dashboard (your song, 1m).';
