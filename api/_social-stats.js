// Social numbers for the crew: followers and reach per connected account, and how each post/clip did.
// Pulled from bundle.social's analytics (Pro plan and up) once a day by the crew cron and on demand from Dev's desk;
// stored in workspace_social_snapshots (one row per account per day) and on workspace_social_posts.stats.
// Read by Dev's desk, Lil's briefing, the weekly crew email and Lil's answers (api/_crew.js crewContext).

import { db } from './_watch.js';
import { bs, channels, storedProfile, socialReady, DESTINATIONS, TYPE } from './_social.js';

const NAME = { instagram: 'Instagram', facebook: 'Facebook', threads: 'Threads', youtube: 'YouTube', tiktok: 'TikTok' };
const nonneg = v => Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.round(Number(v)) : null;
const dayOf = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const ago = (day, n) => { const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };

// One account's numbers: latest values and the follower count about a week earlier (from bundle.social's own history).
async function accountNumbers(teamId, platform) {
  const d = await bs('analytics/social-account?teamId=' + encodeURIComponent(teamId) + '&platformType=' + TYPE[platform]);
  const items = (d.items || []).filter(i => i && !i.deletedAt).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const last = items[items.length - 1];
  if (!last) {   // nothing collected yet (newly connected): ask for a first reading; bundle.social caps this at 6 a day per account
    try { await bs('analytics/social-account/force', { method: 'POST', body: { teamId, platformType: TYPE[platform] } }); } catch (e) {}
    return null;
  }
  const weekAgo = Date.parse(last.createdAt) - 7 * 86400000;
  const before = [...items].reverse().find(i => Date.parse(i.createdAt) <= weekAgo + 12 * 3600000) || null;
  return {
    followers: nonneg(last.followers), following: nonneg(last.following), views: nonneg(last.views), impressions: nonneg(last.impressions),
    likes: nonneg(last.likes), comments: nonneg(last.comments), post_count: nonneg(last.postCount),
    followers_week_ago: before ? nonneg(before.followers) : null, measured_at: last.createdAt || null,
  };
}

// Pull everything for one artist. Returns { available, accounts, posts } or { available:false, reason }.
export async function refreshSocial(owner) {
  if (!socialReady()) return { available: false, reason: 'not_setup' };
  const today = dayOf();
  let accounts = 0, posts = 0, connected = 0; const waiting = [];
  try {
    for (const destination of DESTINATIONS) {
      const teamId = await storedProfile(owner, destination);
      if (!teamId) continue;
      for (const ch of await channels(teamId)) {
        connected++;
        const n = await accountNumbers(teamId, ch.platform);
        if (!n) { waiting.push(NAME[ch.platform] || ch.platform); continue; }
        await db('workspace_social_snapshots?on_conflict=owner_id,destination,platform,day', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: { owner_id: owner, destination, platform: ch.platform, day: today, label: ch.label, ...n, pulled_at: new Date().toISOString() } });
        accounts++;
      }
    }
    // Posts that went out in the last 30 days: views, likes, comments, shares, saves
    const since = new Date(Date.now() - 30 * 86400000).toISOString();
    const rows = (await db('workspace_social_posts?owner_id=eq.' + encodeURIComponent(owner) + '&provider_id=not.is.null&status=in.(published,scheduled,processing)&due_at=gte.' + since + '&due_at=lte.' + new Date().toISOString() + '&select=id,provider_id,platform&limit=300')) || [];
    const byPlatform = {};
    for (const r of rows) (byPlatform[r.platform] = byPlatform[r.platform] || []).push(r);
    for (const [platform, list] of Object.entries(byPlatform)) {
      const ids = [...new Set(list.map(r => r.provider_id))];
      for (let i = 0; i < ids.length; i += 40) {
        const chunk = ids.slice(i, i + 40);
        const d = await bs('analytics/post/bulk?' + chunk.map(id => 'postIds=' + encodeURIComponent(id)).join('&') + '&platformType=' + TYPE[platform] + '&limit=' + chunk.length);
        for (const res of d.results || []) {
          const items = (res.items || []).filter(x => x && !x.deletedAt).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
          const x = items[items.length - 1];
          if (!x) continue;
          const stats = { views: nonneg(x.views), impressions: nonneg(x.impressions), likes: nonneg(x.likes), comments: nonneg(x.comments), shares: nonneg(x.shares), saves: nonneg(x.saves), at: x.createdAt || null };
          await db('workspace_social_posts?owner_id=eq.' + encodeURIComponent(owner) + '&provider_id=eq.' + encodeURIComponent(res.postId) + '&platform=eq.' + platform,
            { method: 'PATCH', body: { stats, stats_at: new Date().toISOString(), ...(x.views > 0 || x.likes > 0 ? { status: 'published' } : {}) } });
          posts++;
        }
      }
    }
    return { available: true, accounts, posts, connected, waiting };
  } catch (e) {
    // bundle.social answers 402/403 for analytics on plans without them; posting still works
    if (e.httpStatus === 503 || e.httpStatus === 402 || e.httpStatus === 403) return { available: false, reason: 'plan' };
    throw e;
  }
}

// What the crew says about social. Reads only our own tables (fast, no bundle.social calls).
export async function socialSummary(owner) {
  const today = dayOf();
  const snaps = (await db('workspace_social_snapshots?owner_id=eq.' + encodeURIComponent(owner) + '&day=gte.' + ago(today, 21) + '&order=day.desc&limit=200')) || [];
  const latest = new Map();
  for (const s of snaps) { const k = s.destination + '|' + s.platform; if (!latest.has(k)) latest.set(k, s); }
  const accounts = [...latest.values()].map(s => {
    const week = snaps.find(o => o.destination === s.destination && o.platform === s.platform && o.day <= ago(s.day, 6));
    const was = s.followers_week_ago != null ? s.followers_week_ago : week ? week.followers : null;
    return { platform: s.platform, name: NAME[s.platform] || s.platform, destination: s.destination, label: s.label, day: s.day,
      followers: s.followers, followers_change: s.followers != null && was != null ? s.followers - was : null, views: s.views, likes: s.likes, posts: s.post_count };
  }).sort((a, b) => (b.followers || 0) - (a.followers || 0));
  const since = new Date(Date.now() - 14 * 86400000).toISOString();
  const rows = (await db('workspace_social_posts?owner_id=eq.' + encodeURIComponent(owner) + '&stats=not.is.null&due_at=gte.' + since + '&select=platform,caption,public_url,clip_index,series_id,due_at,stats&order=due_at.desc&limit=200')) || [];
  const posts = rows.filter(r => r.stats && r.stats.views != null).map(r => ({ platform: r.platform, name: NAME[r.platform] || r.platform, clip: r.clip_index != null ? r.clip_index + 1 : null,
    caption: String(r.caption || '').slice(0, 80), url: r.public_url || null, day: String(r.due_at || '').slice(0, 10), ...r.stats }));
  const top = [...posts].sort((a, b) => (b.views || 0) - (a.views || 0)).slice(0, 5);
  // average views per post by platform, to spot the one that isn't landing
  const avg = {};
  for (const p of posts) { const a = avg[p.platform] = avg[p.platform] || { name: p.name, n: 0, views: 0 }; a.n++; a.views += p.views || 0; }
  const platforms = Object.entries(avg).filter(([, a]) => a.n >= 2).map(([k, a]) => ({ platform: k, name: a.name, posts: a.n, avg_views: Math.round(a.views / a.n) })).sort((a, b) => b.avg_views - a.avg_views);
  const weak = platforms.length >= 2 && platforms[platforms.length - 1].avg_views < 0.25 * platforms[0].avg_views ? platforms[platforms.length - 1] : null;
  return { updated: snaps[0] ? snaps[0].day : null, accounts, top, platforms, weak };
}

const num = n => n == null ? '—' : Number(n) >= 10000 ? (Number(n) / 1000).toFixed(Number(n) >= 100000 ? 0 : 1).replace(/\.0$/, '') + 'K' : Number(n).toLocaleString('en-US');
const signed = n => n == null || n === 0 ? '' : ' (' + (n > 0 ? '+' : '') + num(n).replace(/^-/, '−') + ' this week)';
// Plain-English lines for Dev's part of the briefing / weekly email.
export function socialLines(s) {
  if (!s || (!s.accounts.length && !s.top.length)) return [];
  const lines = [];
  const acc = s.accounts.filter(a => a.followers != null).slice(0, 5);
  if (acc.length) lines.push('Followers: ' + acc.map(a => a.name + ' ' + num(a.followers) + signed(a.followers_change)).join(', ') + '.');
  const best = s.top[0];
  if (best && best.views) lines.push((best.clip ? 'Clip ' + best.clip : 'Your best post') + ' is leading: ' + num(best.views) + ' views on ' + best.name + (best.likes ? ', ' + num(best.likes) + ' likes' : '') + (best.saves ? ', ' + num(best.saves) + ' saves' : '') + '.');
  if (s.weak) lines.push(s.weak.name + ' isn’t landing yet (' + num(s.weak.avg_views) + ' views a post vs ' + num(s.platforms[0].avg_views) + ' on ' + s.platforms[0].name + '). Try a different hook there, or post there less.');
  return lines;
}
// Something worth an alert: a big follower jump, or a post passing 10K views for the first time.
export function socialAlerts(s, seen = {}) {
  const out = [], next = { ...seen };
  if (!s) return { alerts: out, seen: next };
  for (const a of s.accounts) {
    const k = 'f_' + a.destination + '_' + a.platform;
    if (a.followers_change != null && a.followers_change >= 50 && a.followers && a.followers_change >= 0.15 * (a.followers - a.followers_change) && seen[k] !== a.day)
      { out.push(a.name + ' jumped ' + num(a.followers_change) + ' followers this week (now ' + num(a.followers) + ').'); next[k] = a.day; }
  }
  const STEPS = [1e3, 5e3, 1e4, 25e3, 5e4, 1e5, 25e4, 5e5, 1e6, 25e5, 5e6, 1e7];
  for (const a of s.accounts) {
    if (a.followers == null) continue;
    const k = 'm_' + a.destination + '_' + a.platform, top = STEPS.filter(x => a.followers >= x).pop() || 0;
    if (seen[k] == null) { next[k] = top; continue; }   // first look: just remember where they are
    if (top > seen[k]) {
      const label = top >= 1e6 ? (top / 1e6) + 'M' : (top / 1e3) + 'K';
      out.push(`${a.name} passed ${label} followers (now ${num(a.followers)}). Want Kai to make a thank-you graphic for it? Ask me on my desk.`);
      next[k] = top; next.milestone = { text: `Make a thank-you graphic for my ${label} ${a.name} followers and post it`, at: new Date().toISOString() };
    }
  }
  const hits = new Set(seen.socialHits || []);
  for (const p of s.top) {
    const k = p.platform + '|' + p.day + '|' + (p.clip || p.caption.slice(0, 20));
    if ((p.views || 0) >= 10000 && !hits.has(k)) { out.push((p.clip ? 'Clip ' + p.clip : 'A post') + ' passed ' + num(p.views) + ' views on ' + p.name + '.'); hits.add(k); }
  }
  next.socialHits = [...hits].slice(-50);
  return { alerts: out, seen: next };
}
