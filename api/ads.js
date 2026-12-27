import { workspaceAccess, canAct, managerDenied } from './workspace.js';
import { db } from './_watch.js';
import { profile } from './_billing.js';
import { adsReady, quote, startCheckout, campaigns, FEE_PCT, graph, brandIds, partnerMedia, partnerCreative, buildAd, devAudience, cleanLink, fanSignals, rankPosts, ttQueue, ttUpdate } from './_ads.js';
import { isOps, isFounder } from './_usage.js';
import { gadsReady } from './_gads.js';
import { ytVideoId, ytVideoInfo } from './_ytads.js';

// Ads on Dev's desk. POST { action: 'list' } -> { ready, feePct, campaigns }
//                  POST { action: 'quote', daily, days } -> { budget_cents, fee_cents, total_cents, ... }
//                  POST { action: 'checkout', post_id, daily, days } -> { url } (Stripe Checkout: one all-in price; our share is inside it)
const SITE = (process.env.SITE_URL || 'https://studiosound.ai').replace(/\/$/, '');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST.' });
    const w = await workspaceAccess(req);
    if (!w.ok) return res.status(w.status || 403).json({ error: w.reason === 'signin' ? 'Sign in to Studio Sound.' : 'Ads are part of the Artist Workspace.' });
    const b = req.body || {}, owner = w.accountId;
    // Team-only, read-only: can the Meta token see our Page and ad account? Returns names and statuses, never the token.
    // TikTok boosts run by hand: the team's queue and actions (live / results / done / fail)
    if (b.action === 'tt_queue' || b.action === 'tt_update') {
      const em = w.accountEmail || '';
      if (!isOps(em) && !isFounder(em)) return res.status(403).json({ error: 'Team only.' });
      if (b.action === 'tt_queue') return res.json({ boosts: await ttQueue() });
      return res.json({ status: await ttUpdate(String(b.id || ''), String(b.step || ''), b.data || {}) });
    }
    if (b.action === 'meta_check') {
      const em = w.accountEmail || '';
      if (!isOps(em) && !isFounder(em)) return res.status(403).json({ error: 'Team only.' });
      const out = { ready: adsReady() };
      const tryit = async (k, fn) => { try { out[k] = await fn(); } catch (e) { out[k] = { error: String(e.message || e).slice(0, 200) }; } };
      await tryit('me', async () => { const d = await graph('me?fields=id,name'); return { name: d.name }; });
      await tryit('permissions', async () => { const d = await graph('me/permissions'); return (d.data || []).filter(p => p.status === 'granted').map(p => p.permission); });
      await tryit('page', async () => { const d = await graph(process.env.META_PAGE_ID + '?fields=id,name,is_published'); return { id: d.id, name: d.name, published: d.is_published }; });
      await tryit('ad_account', async () => { const d = await graph('act_' + process.env.META_AD_ACCOUNT_ID + '?fields=name,account_status,currency,timezone_name,disable_reason,funding_source_details'); return { name: d.name, status: d.account_status, currency: d.currency, timezone: d.timezone_name, disable_reason: d.disable_reason, has_payment_method: !!d.funding_source_details }; });
      await tryit('brand', async () => brandIds());
      if (b.permalink && /^https:\/\/(www\.)?instagram\.com\//.test(b.permalink)) await tryit('post_lookup', async () => partnerMedia(b.permalink));
      if (b.pixel && /^\d{10,20}$/.test(String(b.pixel))) await tryit('pixel', async () => {   // can our ad account use this pixel?
        const px = await graph(b.pixel + '?fields=id,name,owner_business,last_fired_time,is_unavailable', null, 'GET');
        let on_account = null; try { const l = await graph('act_' + process.env.META_AD_ACCOUNT_ID + '/adspixels?fields=id,name&limit=50', null, 'GET'); on_account = (l.data || []).some(p => p.id === String(b.pixel)); } catch (e) { on_account = 'unknown: ' + e.message.slice(0, 80); }
        return { name: px.name, owner: px.owner_business && px.owner_business.name, last_fired: px.last_fired_time, unavailable: px.is_unavailable, on_account };
      });
      if (b.interest_q) await tryit('interest_search', async () => (await graph('search', { type: 'adinterest', q: String(b.interest_q).slice(0, 60), limit: 6 }, 'GET')).data);
      if (b.fans_for) await tryit('fans', async () => fanSignals(b.fans_for, b.song, b.genre, b.caption));
      if (b.preflight && out.post_lookup && out.post_lookup.id) await tryit('creative', async () => ({ id: (await partnerCreative('StudioSound check · ' + new Date().toISOString().slice(0, 16), out.post_lookup.id, out.post_lookup.ig, b.link ? cleanLink(b.link) : null)).id }));   // builds the ad creative only: nothing runs, nothing is spent
      if (b.preflight === 'full' && out.creative && out.creative.id) await tryit('paused_ad', async () => {   // whole ad, paused, then deleted: nothing runs, nothing is spent
        const start = new Date(Date.now() + 3600e3), end = new Date(start.getTime() + 864e5);
        const built = await buildAd({ name: 'StudioSound check · paused', daily_cents: 400, start, end, creativeId: out.creative.id, status: 'PAUSED', link: b.link ? cleanLink(b.link) : null, audience: { countries: ['US', 'GB'], age_min: 18, age_max: 34, interests: (out.fans && out.fans.interests) || [] } });
        let deleted = false; try { await graph(built.campaign.id, { status: 'DELETED' }); deleted = true; } catch (e) { /* left paused */ }
        return { campaign: built.campaign.id, adset: built.adset.id, ad: built.ad.id, pixel: built.pixel || null, excluded_streamers: built.excluded || null, deleted };
      });
      if (b.preflight === 'full') await tryit('cleanup', async () => { const d = await graph('act_' + process.env.META_AD_ACCOUNT_ID + '/campaigns?fields=id,name,effective_status&limit=50'); let n = 0;
        for (const c of d.data || []) if (c.name === 'StudioSound check · paused' && c.effective_status !== 'DELETED') { try { await graph(c.id, { status: 'DELETED' }); n++; } catch (e) { /* skip */ } } return n; });
      await tryit('page_on_account', async () => { const d = await graph('act_' + process.env.META_AD_ACCOUNT_ID + '/promote_pages?fields=id,name'); return (d.data || []).map(p => p.name + ' ' + p.id); });
      return res.json(out);
    }
    if (b.action === 'list') return res.json({ ready: adsReady(), feePct: FEE_PCT(), campaigns: await campaigns(owner), audience: await devAudience(owner).catch(() => ({ countries: ['US'], age_min: 18, age_max: 65, source: 'default' })) });
    if (b.action === 'ig_rank') return res.json(await rankPosts(owner).catch(e => ({ pick: null, ranked: [], error: e.message })));   // Dev's pick of which post to boost
    if (b.action === 'fans') {   // Dev's research: fans of similar artists for the audience
      if (!adsReady()) return res.json({ artists: [], interests: [] });
      return res.json(await fanSignals(b.artist, b.song, b.genre, b.caption));
    }
    if (b.action === 'quote') return res.json(quote(b.daily, b.days));
    // YouTube boosts: the artist's videos Dev can boost (connected channel's top videos + uploads through Dev), best first
    if (b.action === 'yt_videos') {
      const out = [], seen = new Set();
      const [snap] = (await db('youtube_snapshots?user_id=eq.' + encodeURIComponent(owner) + '&order=taken_on.desc&limit=1&select=data').catch(() => null)) || [];
      for (const v of ((snap && snap.data && snap.data.top_videos) || [])) if (v.id && !seen.has(v.id)) { seen.add(v.id); out.push({ id: v.id, title: v.title, views: v.views || 0, watched: v.avg_percent_watched || 0, seconds: v.seconds || 0, source: 'channel' }); }
      const ups = (await db('workspace_youtube_uploads?owner_id=eq.' + encodeURIComponent(owner) + '&video_id=not.is.null&order=created_at.desc&limit=10&select=video_id,payload,privacy').catch(() => null)) || [];
      for (const u of ups) if (!seen.has(u.video_id) && u.privacy !== 'private') { seen.add(u.video_id); out.push({ id: u.video_id, title: (u.payload && u.payload.snippet && u.payload.snippet.title) || 'Your upload', views: 0, watched: 0, source: 'upload' }); }
      // Dev's pick: what already holds attention (views weighted by how much of it people watch)
      for (const v of out) v.score = Math.round((v.views || 1) * (0.5 + (v.watched || 30) / 100));
      out.sort((a, b2) => b2.score - a.score);
      return res.json({ ready: gadsReady(), min_daily: 7, videos: out.slice(0, 12), pick: out[0] ? out[0].id : null });
    }
    if (b.action === 'checkout' && b.platform === 'tiktok') {
      if (!canAct(w) || w.actingAs) return res.status(403).json({ error: w.actingAs ? 'The artist pays for their own ads. Ask them to boost it from their account.' : managerDenied });
      const code = String(b.code || '').trim();
      if (code.length < 20 || code.length > 300 || /\s/.test(code)) return res.status(400).json({ error: 'Paste the whole Spark ad code from TikTok (Ad settings → Generate code).' });
      const video_url = /^https:\/\/(www\.|vm\.|vt\.)?tiktok\.com\/\S{3,300}$/.test(String(b.video_url || '').trim()) ? String(b.video_url).trim() : null;
      const me = await profile(owner, 'stripe_customer');
      return res.json(await startCheckout({ owner, email: w.accountEmail, customer: me && me.stripe_customer, tiktok: { code, video_url, fans: b.fans, artist: b.artist }, daily: b.daily, days: b.days, site: SITE, link: b.link, audience: b.audience }));
    }
    if (b.action === 'checkout' && b.platform === 'youtube') {
      if (!canAct(w) || w.actingAs) return res.status(403).json({ error: w.actingAs ? 'The artist pays for their own ads. Ask them to boost it from their account.' : managerDenied });
      if (!gadsReady()) return res.status(409).json({ error: 'YouTube boosts aren’t switched on yet.' });
      const id = ytVideoId(b.video);
      if (!id) return res.status(400).json({ error: 'Paste a YouTube link, or pick one of your videos.' });
      const video = await ytVideoInfo(id);
      const me = await profile(owner, 'stripe_customer');
      return res.json(await startCheckout({ owner, email: w.accountEmail, customer: me && me.stripe_customer, video, yt: { artist: b.artist, song: b.song, fans: b.fans, logo: b.logo, also: b.also }, daily: b.daily, days: b.days, site: SITE, link: b.link, audience: b.audience }));
    }
    if (b.action === 'checkout') {
      if (!canAct(w) || w.actingAs) return res.status(403).json({ error: w.actingAs ? 'The artist pays for their own ads. Ask them to boost it from their account.' : managerDenied });
      if (!adsReady()) return res.status(409).json({ error: 'Ads aren’t switched on yet.' });
      if (!uuid.test(b.post_id || '')) return res.status(400).json({ error: 'Pick a post.' });
      const [post] = (await db('workspace_social_posts?id=eq.' + b.post_id + '&owner_id=eq.' + encodeURIComponent(owner) + '&select=id,owner_id,platform,status,provider_id')) || [];
      const me = await profile(owner, 'stripe_customer');
      return res.json(await startCheckout({ owner, email: w.accountEmail, customer: me && me.stripe_customer, post, daily: b.daily, days: b.days, site: SITE, link: b.link, audience: b.audience }));
    }
    return res.status(400).json({ error: 'Choose an ads action.' });
  } catch (e) {
    if (!e.httpStatus) console.error('ads', e && e.message);
    return res.status(e.httpStatus || 503).json({ error: e.httpStatus ? e.message : 'Ads are unavailable right now. Try again.' });
  }
}
