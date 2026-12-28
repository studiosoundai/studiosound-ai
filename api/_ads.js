import { db, sendEmail } from './_watch.js';
import { stripe } from './_billing.js';
import { bs } from './_social.js';
import { sendCrewEmail, crewEmailHtml, SITE, TEAM_ALERTS } from './_crew.js';
import { gadsReady } from './_gads.js';
import { buildYouTubeAd, ytResults, ytCopy, videoKey } from './_ytads.js';

// Ads (Dev): the artist picks a published Instagram post, a daily amount ($5–$100) and how many days (1–30), and pays
// one all-in price up front (daily × days). StudioSound's share (ADS_FEE_PCT, 20%) is kept inside that price: the rest is
// the ad budget (daily_cents is what the artist pays per day; the platform gets budget_cents / days a day). StudioSound launches it from its own Meta ad account as a
// partnership ad on the artist's post (the artist approves StudioSound once as a brand partner in Instagram), the
// morning run reports results, and whatever budget Meta didn't spend is refunded when it ends. If the ad can't run,
// the budget is refunded in full (the fee too).
// Env: META_ADS_TOKEN (system user token with ads_management), META_AD_ACCOUNT_ID (digits, without act_),
//      META_PAGE_ID (StudioSound's Facebook Page), optional META_API_VERSION, ADS_FEE_PCT (default 20).

const T = 'workspace_ad_campaigns';
const enc = encodeURIComponent;
const fail = (message, status = 400) => Object.assign(new Error(message), { httpStatus: status });
export const FEE_PCT = () => Math.min(50, Math.max(0, Number(process.env.ADS_FEE_PCT || 20)));
export const adsReady = () => !!(process.env.META_ADS_TOKEN && /^\d+$/.test(process.env.META_AD_ACCOUNT_ID || '') && /^\d+$/.test(process.env.META_PAGE_ID || ''));

// YouTube (Google Demand Gen) needs at least $5 a day reaching the ad, so YouTube boosts start at $7 a day
// TikTok needs at least $20 a day per ad group, so TikTok boosts start at $25 a day
export const MIN_DAILY = platform => platform === 'youtube' ? 700 : platform === 'tiktok' ? 2500 : 500;
export function quote(daily, days, platform = 'instagram') {
  const d = Math.round(Number(daily) * 100), n = Math.round(Number(days)), min = MIN_DAILY(platform);
  if (!(d >= min && d <= 10000)) throw fail('Pick a daily budget between $' + min / 100 + ' and $100.');
  if (!(n >= 1 && n <= 30)) throw fail('Run it for 1 to 30 days.');
  const adDaily = Math.round(d * (100 - FEE_PCT()) / 100), total = d * n, budget = adDaily * n;
  return { daily_cents: d, days: n, budget_cents: budget, fee_cents: total - budget, total_cents: total, price_daily_cents: d, ad_daily_cents: adDaily };
}

// Where the ad sends people (the artist's music link page) and who sees it.
export function cleanLink(v) {
  if (!v) return null;
  try { const u = new URL(String(v).trim()); if (u.protocol !== 'https:' || u.href.length > 500 || /instagram\.com$/i.test(u.hostname)) throw 0; return u.href; }
  catch (e) { throw fail('Use the full https:// link to your music page.'); }
}
// tag the link so the music page's Google Analytics shows this traffic came from a StudioSound boost
function tagLink(url, postId) {
  if (!url) return null;
  const u = new URL(url); if ([...u.searchParams.keys()].some(k => k.startsWith('utm_'))) return url;
  u.searchParams.set('utm_source', 'instagram'); u.searchParams.set('utm_medium', 'paid_social'); u.searchParams.set('utm_campaign', 'studiosound_boost'); u.searchParams.set('utm_content', String(postId).slice(0, 8));
  return u.href;
}
// The Stop One music pages carry this Meta pixel; once it's shared with our ad account, boosts optimize for real page visits
// and count taps on the streaming buttons (StreamClick).
export const PIXEL = () => process.env.META_PIXEL_ID || '872706318719781';
let pixelCache = { at: 0, ok: false };
export async function pixelReady() {
  if (Date.now() - pixelCache.at < 30 * 60e3) return pixelCache.ok;
  let ok = false; try { const l = await graph('act_' + process.env.META_AD_ACCOUNT_ID + '/adspixels?fields=id&limit=100', null, 'GET'); ok = (l.data || []).some(p => p.id === PIXEL()); } catch (e) { ok = false; }
  pixelCache = { at: Date.now(), ok }; return ok;
}
const ISO = /^[A-Z]{2}$/;
export function cleanAudience(a) {
  if (!a || typeof a !== 'object') return null;
  const countries = [...new Set((Array.isArray(a.countries) ? a.countries : []).map(c => String(c).toUpperCase()).filter(c => ISO.test(c)))].slice(0, 12);
  const lo = Math.round(Number(a.age_min)), hi = Math.round(Number(a.age_max));
  if (!countries.length) throw fail('Pick at least one country.');
  const age_min = lo >= 18 && lo <= 65 ? lo : 18, age_max = hi >= age_min && hi <= 65 ? hi : 65;
  const interests = (Array.isArray(a.interests) ? a.interests : []).filter(i => i && /^\d{5,20}$/.test(String(i.id)) && typeof i.name === 'string' && i.name.length <= 80).slice(0, 8).map(i => ({ id: String(i.id), name: i.name }));
  return { countries, age_min, age_max, ...(interests.length ? { interests } : {}) };
}
// Fans of similar artists: Dev researches comparable artists on the web, then finds them in Meta's interest list.
// They go to Meta as audience suggestions (Advantage+ audience still looks beyond them when that works better).
export async function fanSignals(artist, song, genre, caption = '') {
  const name = String(artist || '').trim().slice(0, 80);
  if (!name) return { artists: [], interests: [] };
  const cap = String(caption || '').replace(/\s+/g, ' ').slice(0, 400);
  const ask = `Music ad targeting research for an independent release. Artist or label name in our app: "${name}"${song ? '. Song: "' + String(song).slice(0, 80) + '"' : ''}${genre ? '. Genre: ' + String(genre).slice(0, 60) : ''}${cap ? '. Post caption (credits, featured @handles): ' + cap : ''}.
Important: the name may be a small artist or a label. If it matches a famous act, do NOT assume it is them: work from the song, the featured artists in the caption and the genre. Look the featured artists up on the web.
Then pick targeting for Meta ads. Meta's interest list only has well-known artists, so:
1. ARTISTS: 10 well-known artists (household names in this lane, with big fan bases) whose fans would enjoy this record. Same sound and scene, not just famous.
2. GENRES: 3 broad genre interests as Meta names them, chosen from names like: Hip hop music, Rapping, Contemporary R&B, Rhythm and blues music, Dance music, Electronic dance music, Afrobeat, Reggaeton, Latin music (genre), Pop music, Rock music, Punk rock, Hardcore punk, Country music, Gospel music, Jazz, Soul music, Independent music.
Reply with exactly two lines:
ARTISTS: name1; name2; ...
GENRES: term1; term2; term3`;
  let text = '';
  try {
    const r = await fetch('https://api.openai.com/v1/chat/completions', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.OPENAI_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: process.env.SEARCH_MODEL || 'gpt-5-search-api', web_search_options: {}, messages: [{ role: 'user', content: ask }] }), signal: AbortSignal.timeout(45000) });
    const d = await r.json(); text = (d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content) || '';
  } catch (e) { console.error('ads fans', e.message); }
  const list = k => ((text.match(new RegExp(k + ':\\s*(.+)', 'i')) || [])[1] || '').split(/[;,]/).map(x => x.replace(/[*_"“”\[\]]/g, '').trim()).filter(x => x && x.length < 60 && x.toLowerCase() !== name.toLowerCase());
  const artists = list('ARTISTS').slice(0, 10), genres = list('GENRES').slice(0, 3);
  const norm = x => String(x).toLowerCase().replace(/\((musician|rapper|singer|band|artist|music|dj|producer|group)\)/g, '').replace(/[^a-z0-9]/g, '');
  const look = async q => {
    try {
      const r = await graph('search', { type: 'adinterest', q, limit: 6 }, 'GET');
      const hit = (r.data || []).find(i => norm(i.name) === norm(q));
      return hit && Number(hit.audience_size_lower_bound || 0) >= 50000 ? { id: String(hit.id), name: hit.name.replace(/\s*\((musician|rapper|singer|band|artist)\)$/i, '') } : null;
    } catch (e) { return null; }
  };
  const [a, g] = await Promise.all([Promise.all(artists.map(look)), Promise.all(genres.map(look))]);
  const interests = [];
  for (const f of [...a.filter(Boolean).slice(0, 6), ...g.filter(Boolean)]) if (!interests.some(i => i.id === f.id)) interests.push(f);
  if (interests.length < 3) for (const q of ['Spotify', 'SoundCloud']) { const f = await look(q); if (f && !interests.some(i => i.id === f.id)) interests.push(f); }   // people who stream music
  return { artists, interests: interests.slice(0, 9) };
}

// Dev's pick: the countries and ages of the artist's YouTube viewers when we have them, else the US, 18+
export async function devAudience(owner) {
  const [snap] = (await db('youtube_snapshots?user_id=eq.' + enc(owner) + '&order=taken_on.desc&limit=1&select=data')) || [];
  const d = (snap && snap.data) || {};
  const total = (d.countries || []).reduce((n, c) => n + (Number(c.views) || 0), 0);
  const countries = (d.countries || []).filter(c => ISO.test(String(c.country || '')) && total && c.views / total >= 0.05).slice(0, 4).map(c => c.country);
  const ages = (d.audience || []).filter(a => a.share >= 10).map(a => String(a.age).match(/\d+/g) || []).filter(m => m.length);
  let age_min = 18, age_max = 65;
  if (ages.length) { age_min = Math.max(18, Math.min(...ages.map(m => +m[0]))); age_max = Math.min(65, Math.max(...ages.map(m => +(m[1] || 65)))); }
  if (!countries.length) return { countries: ['US'], age_min: 18, age_max: 65, source: 'default' };
  return { countries, age_min, age_max, source: 'youtube' };
}

// Meta Graph API (form-encoded writes, as the Marketing API docs use)
const GRAPH = () => 'https://graph.facebook.com/' + (process.env.META_API_VERSION || 'v23.0') + '/';
export async function graph(path, params = null, method = params ? 'POST' : 'GET') {
  const url = new URL(GRAPH() + path);
  let body;
  if (method === 'GET') { for (const [k, v] of Object.entries(params || {})) url.searchParams.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v)); }
  else { body = new URLSearchParams(); for (const [k, v] of Object.entries(params || {})) body.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v)); }
  url.searchParams.set('access_token', process.env.META_ADS_TOKEN);
  const r = await fetch(url, { method, body, redirect: 'error', signal: AbortSignal.timeout(25000) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) {
    const e = d.error || {};
    console.error('meta ads', method, path.split('?')[0], r.status, e.code, e.error_subcode, String(e.message || '').slice(0, 200));
    throw Object.assign(fail(e.error_user_msg || e.message || 'Meta didn’t accept that.', 502), { meta: { code: e.code, sub: e.error_subcode, msg: e.message } });
  }
  return d;
}
// the creator hasn't allowed StudioSound to boost their posts yet (partnership ad permission)
const PERMISSION = e => e && e.meta && (/partner|branded|permission|not authorized|ad.?account.*access|sponsor/i.test(String(e.meta.msg || '') + ' ' + e.message) || [10, 200, 294].includes(e.meta.code));

// Which post to boost: the one already winning on its own (views per day, weighted by how much people engage)
export async function rankPosts(owner) {
  const posts = (await db('workspace_social_posts?owner_id=eq.' + enc(owner) + '&platform=eq.instagram&status=eq.published&provider_id=not.is.null&order=created_at.desc&limit=20&select=id,provider_id,caption,created_at').catch(() => null)) || [];
  if (!posts.length) return { pick: null, ranked: [] };
  let res = [];
  try { res = (await bs('analytics/post/bulk?platformType=INSTAGRAM&limit=20&' + posts.map(p => 'postIds=' + encodeURIComponent(p.provider_id)).join('&'))).results || []; } catch (e) { return { pick: null, ranked: [], error: e.message }; }
  const byProv = Object.fromEntries(res.map(x => [x.postId, (x.items || []).slice().sort((a, b) => Date.parse(b.updatedAt || b.createdAt || 0) - Date.parse(a.updatedAt || a.createdAt || 0))[0]]));
  const ranked = posts.map(p => {
    const a = byProv[p.provider_id]; if (!a) return null;
    const views = Math.max(a.views || 0, a.impressions || 0), days = Math.max(1, (Date.now() - Date.parse(p.created_at)) / 864e5);
    const eng = views ? ((a.likes || 0) + 2 * (a.comments || 0) + 3 * (a.shares || 0) + 3 * (a.saves || 0)) / views : 0;
    return { post_id: p.id, views, likes: a.likes || 0, comments: a.comments || 0, shares: a.shares || 0, saves: a.saves || 0, eng: Math.round(eng * 1000) / 10, score: Math.sqrt(views / days) * (1 + 20 * eng) };
  }).filter(x => x && x.views > 0).sort((a, b) => b.score - a.score);
  const seen = { posts: posts.length, answered: res.length, with_stats: res.filter(x => (x.items || []).length).length, errors: [...new Set(res.map(x => x.error).filter(Boolean))].slice(0, 2) };
  if (!ranked.length) return { pick: null, ranked: [], seen };
  const top = ranked[0], rest = ranked.slice(1), avg = rest.length ? rest.reduce((n, x) => n + x.eng, 0) / rest.length : 0;
  const why = rest.length && avg > 0 && top.eng >= avg * 1.4 ? 'People engage with it ' + (top.eng / avg).toFixed(1) + 'x more than your other posts.' : top.views + ' views on its own, the strongest of your recent posts.';
  return { pick: top.post_id, why, ranked: ranked.slice(0, 8), seen };
}

// StudioSound-wide benchmark: cost per tap of finished boosts on the same platform (gets sharper as more boosts run)
let benchCache = { at: 0, data: {} };
async function benchmarks() {
  if (Date.now() - benchCache.at < 30 * 60e3) return benchCache.data;
  const rows = (await db(T + '?status=in.(completed,active)&select=platform,results&limit=500').catch(() => null)) || [];
  const data = {};
  for (const r of rows) { const x = r.results || {}; const taps = x.page_visits || x.link_taps || 0; if (taps >= 5 && x.spend_cents > 0) (data[r.platform] = data[r.platform] || []).push(x.spend_cents / taps); }
  benchCache = { at: Date.now(), data }; return data;
}
function betterThan(row, r, bench) {
  const list = (bench || {})[row.platform] || []; const taps = r && (r.page_visits || r.link_taps);
  if (list.length < 8 || !taps) return null;
  const mine = r.spend_cents / taps; return Math.round(100 * list.filter(c => c > mine).length / list.length);
}

export async function campaigns(owner) {
  const rows = (await db(T + '?owner_id=eq.' + enc(owner) + '&status=neq.pending_payment&order=created_at.desc&limit=30&select=id,post_id,platform,daily_cents,days,budget_cents,fee_cents,total_cents,status,starts_at,ends_at,results,refunded_cents,error,created_at,link_url,targeting')) || [];
  const bench = await benchmarks().catch(() => ({}));
  return rows.map(r => ({ ...r, report: boostReport(r, r.results, bench) }));
}

// 1. checkout: a campaign row waiting for payment + a Stripe Checkout session for budget + fee
// video: { id, title } for a YouTube boost (no Instagram post); yt: { artist, song, fans: [names], logo }
export async function startCheckout({ owner, email, customer, post, video, yt = {}, tiktok = null, daily, days, site, link, audience }) {
  const platform = tiktok ? 'tiktok' : video ? 'youtube' : 'instagram';
  if (!video && !tiktok) {
    if (!post || post.owner_id !== owner) throw fail('Pick one of your posts.', 404);
    if (post.platform !== 'instagram') throw fail('Ads run on Instagram posts for now.');
    if (post.status !== 'published' || !post.provider_id) throw fail('Boost a post after it’s live on Instagram.');
  }
  const q = quote(daily, days, platform);
  const { price_daily_cents, ad_daily_cents, ...fields } = q;
  const postId = tiktok ? videoKey('tt:' + tiktok.code) : video ? videoKey(video.id) : post.id;
  const link_url = tagLink(cleanLink(link), postId);
  let targeting = cleanAudience(audience) || await devAudience(owner);
  if (tiktok) {   // TikTok (by hand for now): the team launches it in TikTok Ads Manager as a Spark Ad from the artist's code
    if (!link_url) throw fail('Add the link to your music page: TikTok boosts send people there.');
    const fans = (Array.isArray(tiktok.fans) ? tiktok.fans : []).map(x => String(x).slice(0, 60)).filter(Boolean).slice(0, 10);
    targeting = { ...targeting, tt: { code: tiktok.code, video_url: tiktok.video_url || null, fans, email: email || null, artist: String(tiktok.artist || '').slice(0, 60) } };
  }
  if (video) {
    if (!link_url) throw fail('Add the link to your music page: YouTube boosts send people there.');
    const fans = (Array.isArray(yt.fans) ? yt.fans : []).map(x => String(x).slice(0, 60)).filter(Boolean).slice(0, 10);
    const logo = /^https:\/\/[^\s]{5,500}$/.test(String(yt.logo || '')) ? yt.logo : null;
    const also = (Array.isArray(yt.also) ? yt.also : []).map(v => String(v)).filter(v => /^[\w-]{11}$/.test(v) && v !== video.id).slice(0, 2);
    targeting = { ...targeting, yt: { video_id: video.id, also, title: String(video.title || '').slice(0, 120), artist: String(yt.artist || '').slice(0, 60), song: String(yt.song || '').slice(0, 80), fans, logo } };
    // Google checks the whole ad before the artist pays (nothing is saved or spent)
    const check = extra => buildYouTubeAd({ name: 'StudioSound check', videoId: video.id, extraVideos: extra, link: link_url, dailyCents: q.ad_daily_cents, days: q.days, audience: targeting, fans, copy: ytCopy({ ...targeting.yt, title: targeting.yt.title }), logoUrl: logo, validateOnly: true });
    try { try { await check(also); } catch (e) { if (!also.length) throw e; await check([]); targeting.yt.also = []; } }   // a second video is a bonus, never a blocker
    catch (e) { console.error('yt preflight', e.message); throw fail('YouTube won’t accept this ad yet: ' + String(e.message).slice(0, 160)); }
  }
  const [row] = (await db(T, { method: 'POST', headers: { Prefer: 'return=representation' }, body: { owner_id: owner, post_id: postId, platform, link_url, targeting, ...fields } })) || [];
  if (!row) throw fail('Couldn’t start that ad. Try again.', 503);
  const p = new URLSearchParams();
  p.append('mode', 'payment');
  if (customer) p.append('customer', customer); else { p.append('customer_email', email); p.append('customer_creation', 'always'); }
  p.append('client_reference_id', owner);
  p.append('line_items[0][price_data][currency]', 'usd');
  p.append('line_items[0][price_data][unit_amount]', String(q.total_cents));
  p.append('line_items[0][price_data][product_data][name]', `${tiktok ? 'TikTok' : video ? 'YouTube' : 'Instagram'} boost: $${(price_daily_cents / 100).toFixed(0)}/day for ${q.days} day${q.days === 1 ? '' : 's'}`);
  p.append('line_items[0][price_data][product_data][description]', tiktok ? 'Your TikTok promoted as a Spark Ad. If it can’t run, you’re refunded in full.' : video ? 'Your video promoted on YouTube. If it can’t run, you’re refunded in full.' : 'Your post promoted as an Instagram ad. If it can’t run, you’re refunded in full.');
  p.append('line_items[0][quantity]', '1');
  for (const [k, v] of Object.entries({ user_id: owner, kind: 'ads', campaign_id: row.id })) p.append('metadata[' + k + ']', v);
  p.append('payment_intent_data[metadata][kind]', 'ads');
  p.append('payment_intent_data[metadata][campaign_id]', row.id);
  p.append('success_url', site + '/app.html?ads=1');
  p.append('cancel_url', site + '/app.html');
  const s = await stripe('checkout/sessions', { method: 'POST', form: p, idem: 'ads-' + row.id });
  await db(T + '?id=eq.' + row.id, { method: 'PATCH', body: { checkout_id: s.id } });
  return { url: s.url, quote: q };
}

// 2. Stripe says it's paid (webhook): record it and try to launch right away
export async function markPaid(campaignId, session) {
  if (!/^[0-9a-f-]{36}$/i.test(campaignId || '')) return null;
  const rows = await db(T + '?id=eq.' + campaignId + '&status=eq.pending_payment', { method: 'PATCH', headers: { Prefer: 'return=representation' },
    body: { status: 'paid', payment_intent: session.payment_intent || null, updated_at: new Date().toISOString() } });
  const row = rows && rows[0];
  if (row && adsReady()) { try { await launch(row); } catch (e) { console.error('ads launch', e.message); } }
  return row || null;
}

async function igMediaId(postId) {
  const [post] = (await db('workspace_social_posts?id=eq.' + enc(postId) + '&select=provider_id,platform')) || [];
  if (!post || !post.provider_id) return null;
  const p = await bs('post/' + post.provider_id);
  const ext = p && p.externalData && p.externalData.INSTAGRAM;
  return ext && /^\d+$/.test(String(ext.id || '')) ? String(ext.id) : null;
}

// StudioSound's own business and Instagram account (env overrides, else read from the ad account and the Page)
let brandCache = null;
export async function brandIds() {
  if (brandCache) return brandCache;
  const business = process.env.META_BUSINESS_ID || ((await graph('act_' + process.env.META_AD_ACCOUNT_ID + '?fields=business', null, 'GET')).business || {}).id || null;
  const ig = process.env.META_IG_USER_ID || ((await graph(process.env.META_PAGE_ID + '?fields=instagram_business_account', null, 'GET')).instagram_business_account || {}).id || null;
  return (brandCache = { business, ig });
}
// The creator's post as Meta's partnership-ads index sees it (the id a partnership ad has to use).
// Needs instagram_basic + instagram_branded_content_ads_brand on the token.
export async function partnerMedia(permalink) {
  const { business, ig } = await brandIds();
  if (!business || !ig) throw fail('StudioSound’s Instagram account isn’t linked to the ad setup yet.', 409);
  const d = await graph(business + '/partnership-ads-advertisable-content', { ig_user_id: ig, permalinks: [permalink], fields: 'content_id,permalink,partnership_info' }, 'GET');
  const item = (d.data || [])[0] || null;
  const pi = Array.isArray(item && item.partnership_info) ? item.partnership_info[0] : item && item.partnership_info;   // Meta sends it as a list
  return item && { id: String(item.content_id), info: pi || {}, ig };
}

// The partnership creative for the creator's post. Meta sometimes wants an Instagram video imported into the ad account
// first ("upload it to Facebook before creating the ad"): import it with advideos, then try again while it processes.
const NEEDS_IMPORT = e => /upload it to Facebook|upload the video|advideos/i.test(String((e && e.meta && e.meta.msg) || '') + ' ' + String(e && e.message));
export async function partnerCreative(name, media, ig, link = null) {
  const act = 'act_' + process.env.META_AD_ACCOUNT_ID;
  const make = () => graph(act + '/adcreatives', { name, object_id: process.env.META_PAGE_ID, source_instagram_media_id: media,
    facebook_branded_content: { sponsor_page_id: process.env.META_PAGE_ID }, instagram_branded_content: { sponsor_id: ig }, branded_content: { ad_format: 1 },
    ...(link ? { call_to_action: { type: 'LISTEN_NOW', value: { link } } } : {}) });
  try { return await make(); } catch (e) { if (!NEEDS_IMPORT(e)) throw e; }
  const video = await graph(act + '/advideos', { source_instagram_media_id: media });
  for (let i = 0; i < 6; i++) {
    await new Promise(r => setTimeout(r, 4000));
    try { const st = await graph(video.id + '?fields=status', null, 'GET'); if (st.status && st.status.video_status === 'error') throw fail('Meta couldn’t import this video.'); } catch (e) { if (e.message === 'Meta couldn’t import this video.') throw e; }
    try { return await make(); } catch (e) { if (!NEEDS_IMPORT(e)) throw e; }
  }
  throw Object.assign(fail('Meta is still processing the video. Trying again shortly.'), { retry: true });
}

// People who already tapped a streaming button on this music page (pixel StreamClick, last 180 days): no point paying to reach them again
const streamersCache = {};
export async function streamersAudience(link) {
  const path = new URL(link).pathname.replace(/\/+$/, '') || '/';
  if (streamersCache[path]) return streamersCache[path];
  const act = 'act_' + process.env.META_AD_ACCOUNT_ID, name = 'StudioSound streamed ' + path.slice(0, 80);
  const list = await graph(act + '/customaudiences?fields=id,name&limit=200', null, 'GET');
  let hit = (list.data || []).find(a => a.name === name);
  if (!hit) hit = await graph(act + '/customaudiences', { name, prefill: true, description: 'Tapped a streaming button on ' + path,
    rule: { inclusions: { operator: 'or', rules: [{ event_sources: [{ id: PIXEL(), type: 'pixel' }], retention_seconds: 15552000,
      filter: { operator: 'and', filters: [{ field: 'event', operator: 'eq', value: 'StreamClick' }, { field: 'url', operator: 'i_contains', value: path }] } }] } } });
  return (streamersCache[path] = hit.id);
}

// campaign -> ad set -> ad. status PAUSED is the no-spend trial run.
export async function buildAd({ name, daily_cents, start, end, creativeId, campaignId = null, status = 'ACTIVE', link = null, audience = null }) {
  const pixel = link && /(^|\.)stoponeartists\.com$/i.test(new URL(link).hostname) && await pixelReady() ? PIXEL() : null;
  let exclude = null; if (pixel) { try { exclude = await streamersAudience(link); } catch (e) { console.error('streamers audience', e.message); } }
  const aud = audience || { countries: ['US'], age_min: 18, age_max: 65 };
  const act = 'act_' + process.env.META_AD_ACCOUNT_ID;
  const campaign = campaignId ? { id: campaignId } : await graph(act + '/campaigns', { name, objective: link ? 'OUTCOME_TRAFFIC' : 'OUTCOME_ENGAGEMENT', status, special_ad_categories: [], is_adset_budget_sharing_enabled: false });
  try {
  const adset = await graph(act + '/adsets', { name, campaign_id: campaign.id, daily_budget: daily_cents, billing_event: 'IMPRESSIONS', ...(link ? { optimization_goal: pixel ? 'LANDING_PAGE_VIEWS' : 'LINK_CLICKS', destination_type: 'WEBSITE' } : { optimization_goal: 'POST_ENGAGEMENT', destination_type: 'ON_POST' }),   // engagement on the post itself (else Meta asks for a website)
   
    bid_strategy: 'LOWEST_COST_WITHOUT_CAP', start_time: start.toISOString(), end_time: end.toISOString(), status,
    targeting: { geo_locations: { countries: aud.countries }, age_min: Math.min(aud.age_min, 25), age_max: 65,   // with Advantage+ audience the hard limits stay wide; the artist's range goes in as a suggestion
      ...(aud.age_min > 18 || aud.age_max < 65 ? { age_range: [aud.age_min, aud.age_max] } : {}), ...(aud.interests && aud.interests.length ? { flexible_spec: [{ interests: aud.interests }] } : {}), ...(exclude ? { excluded_custom_audiences: [{ id: exclude }] } : {}), publisher_platforms: ['instagram'], instagram_positions: ['stream', 'reels', 'story'], targeting_automation: { advantage_audience: 1 } } });
  const ad = await graph(act + '/ads', { name, adset_id: adset.id, creative: { creative_id: creativeId }, status, ...(pixel ? { tracking_specs: [{ 'action.type': ['offsite_conversion'], fb_pixel: [pixel] }] } : {}) });
  return { campaign, adset, ad, pixel, excluded: exclude };
  } catch (e) { e.step = e.step || 'adset/ad'; if (!campaignId) { try { await graph(campaign.id, { status: 'DELETED' }); } catch (x) { /* best effort */ } } throw e; }   // don't leave a half-built campaign behind
}

// 3. launch on Meta: campaign -> ad set (daily budget, start now, end after N days) -> partnership creative -> ad
// YouTube: build the live ad in StudioSound Ads (Google)
async function launchYouTube(row) {
  if (!gadsReady() || row.status !== 'paid') return row.status;
  const attempts = (row.attempts || 0) + 1, t = row.targeting || {}, y = t.yt || {};
  const patch = body => db(T + '?id=eq.' + row.id, { method: 'PATCH', body: { ...body, attempts, updated_at: new Date().toISOString() } });
  try {
    const args = { name: 'StudioSound · ' + row.id.slice(0, 8), videoId: y.video_id, extraVideos: y.also || [], link: row.link_url, dailyCents: adDaily(row), days: row.days, audience: t, fans: y.fans || [], copy: ytCopy(y), logoUrl: y.logo };
    let built; try { built = await buildYouTubeAd(args); } catch (e) { if (!(y.fans || []).length && !(y.also || []).length) throw e; built = await buildYouTubeAd({ ...args, fans: [], extraVideos: [] }); }   // the fan audience is a bonus, never a blocker
    await patch({ status: 'active', meta_campaign_id: built.campaign, meta_adset_id: built.adGroup, meta_ad_id: built.ad, starts_at: built.start.toISOString(), ends_at: built.end.toISOString(), targeting: { ...t, geo: built.geo }, error: null });
    return 'active';
  } catch (e) {
    const transient = /RESOURCE_TEMPORARILY|INTERNAL|DEADLINE|UNAVAILABLE|timeout|fetch failed/i.test(e.message) || (e.status >= 500);
    if (transient && attempts < 6) await patch({ error: e.message });
    else { await patch({ status: 'failed', error: String(e.message).slice(0, 300) }); await refund(row, row.total_cents, 'YouTube couldn’t run this ad'); }
    return 'error';
  }
}

// TikTok: tell the team once; they launch it by hand and mark it live from the ops page
async function launchTikTok(row) {
  const t = row.targeting || {}, tt = t.tt || {};
  if (row.status !== 'paid' || tt.alerted) return row.status;
  const html = `<p><strong>New TikTok boost to launch</strong></p>
<p>${(row.total_cents / 100).toFixed(2)} paid: $${(row.daily_cents / 100).toFixed(0)}/day for ${row.days} days. Give TikTok <strong>$${(adDaily(row) / 100).toFixed(2)}/day</strong> (ad group daily budget), ${row.days} days.</p>
<p>Artist: ${tt.artist || '—'} (${tt.email || 'no email'})<br/>Spark ad code: <code>${String(tt.code || '').replace(/[<>&]/g, '')}</code>${tt.video_url ? '<br/>Video: ' + tt.video_url : ''}</p>
<p>Objective: Traffic → Website. URL: ${row.link_url}<br/>Countries: ${(t.countries || ['US']).join(', ')} · Ages ${t.age_min || 18}–${t.age_max >= 65 ? '55+' : (t.age_max || 65)}${(tt.fans || []).length ? '<br/>Interests / similar artists: ' + tt.fans.join(', ') : ''}</p>
<p><a href="${SITE}/ops-tiktok.html">Open the TikTok boost queue</a> to mark it live, add results, finish or refund.</p>`;
  for (const to of TEAM_ALERTS()) { try { await sendEmail(to, 'New TikTok boost to launch: $' + (row.total_cents / 100).toFixed(0), html); } catch (e) { console.error('tt alert', e.message); } }
  await db(T + '?id=eq.' + row.id, { method: 'PATCH', body: { targeting: { ...t, tt: { ...tt, alerted: new Date().toISOString() } }, error: 'Waiting for the StudioSound team to launch it on TikTok.', updated_at: new Date().toISOString() } });
  return 'waiting';
}
// the team's side: queue, mark live, enter results, finish (refunds what wasn't spent) or refuse (full refund)
export async function ttQueue() {
  return (await db(T + '?platform=eq.tiktok&status=in.(paid,active,completed,failed,refunded)&order=created_at.desc&limit=50&select=*')) || [];
}
export async function ttUpdate(id, action, d = {}) {
  const [row] = (await db(T + '?id=eq.' + enc(id) + '&platform=eq.tiktok&select=*')) || [];
  if (!row) throw fail('Boost not found.', 404);
  const now = new Date().toISOString(), patch = body => db(T + '?id=eq.' + row.id, { method: 'PATCH', body: { ...body, updated_at: now } });
  const n = v => Math.max(0, Math.round(Number(v) || 0));
  if (action === 'live') { if (row.status !== 'paid') throw fail('Only paid boosts can go live.'); await patch({ status: 'active', starts_at: now, ends_at: new Date(Date.now() + row.days * 864e5).toISOString(), meta_campaign_id: String(d.ref || '').slice(0, 80) || null, error: null }); return 'active'; }
  if (action === 'results' || action === 'done') {
    const results = { ...(row.results || {}), platform: 'tiktok', impressions: n(d.impressions), reach: n(d.reach), video_views: n(d.views), link_taps: n(d.clicks), clicks: n(d.clicks), page_visits: 0, stream_taps: n(d.streams), spend_cents: Math.round(Number(d.spend || 0) * 100), by_country: [], by_age: [], by_place: [], frequency: 0, at: now };
    if (results.spend_cents > row.budget_cents) throw fail('Spend can’t be more than the ad budget ($' + (row.budget_cents / 100).toFixed(2) + ').');
    if (action === 'results') { await patch({ results }); return 'saved'; }
    if (row.status !== 'active') throw fail('Mark it live first.');
    await patch({ status: 'completed', results, ends_at: now });
    const unspent = row.budget_cents - results.spend_cents;
    if (unspent >= 100) await refund({ ...row, status: 'completed' }, unspent, 'Unspent ad budget');
    await emailReport(row, results);
    return 'completed';
  }
  if (action === 'fail') { if (!['paid', 'active'].includes(row.status)) throw fail('Nothing to refund.'); await patch({ status: 'failed', error: String(d.reason || 'TikTok couldn’t run this ad.').slice(0, 300) }); await refund(row, row.total_cents, String(d.reason || 'TikTok couldn’t run this ad').slice(0, 120)); return 'refunded'; }
  throw fail('Unknown action.');
}

export async function launch(row) {
  if (row.platform === 'tiktok') return launchTikTok(row);
  if (row.platform === 'youtube') return launchYouTube(row);
  if (!adsReady() || !['paid', 'needs_permission'].includes(row.status)) return row.status;
  const act = 'act_' + process.env.META_AD_ACCOUNT_ID, attempts = (row.attempts || 0) + 1;
  const patch = body => db(T + '?id=eq.' + row.id, { method: 'PATCH', body: { ...body, attempts, updated_at: new Date().toISOString() } });
  try {
    const [post] = (await db('workspace_social_posts?id=eq.' + enc(row.post_id) + '&select=public_url')) || [];
    if (!post || !post.public_url) throw Object.assign(fail('Instagram hasn’t confirmed this post yet.'), { retry: true });
    const found = await partnerMedia(post.public_url);
    const ok = found && /authori[sz]ed|approved|granted|active/i.test(String(found.info.permission_status || '')) && /ready|eligible/i.test(String(found.info.ad_eligibility || '')) && !/inelig/i.test(String(found.info.ad_eligibility || ''));
    if (!ok) {   // Meta can't offer this post to StudioSound yet: wait for the partner permission (refunded after 3 days if it never comes)
      const why = found && (found.info.eligibility_errors || []).map(x => x.message).filter(Boolean).join(' ');
      throw Object.assign(fail(why || 'Waiting for Instagram to let StudioSound boost this post.'), { meta: { code: 200, msg: 'partner permission' } });
    }
    const media = found.id;
    const start = new Date(Date.now() + 10 * 60000), end = new Date(start.getTime() + row.days * 864e5);
    const name = 'StudioSound · ' + row.id.slice(0, 8);
    const creative = row.meta_creative_id ? { id: row.meta_creative_id } : await partnerCreative(name, media, found.ig, row.link_url || null);
    await patch({ meta_creative_id: creative.id });
    const { campaign, adset, ad } = await buildAd({ name, daily_cents: adDaily(row), start, end, creativeId: creative.id, campaignId: row.meta_campaign_id, status: 'ACTIVE', link: row.link_url || null, audience: row.targeting || null });
    await patch({ status: 'active', meta_campaign_id: campaign.id, meta_adset_id: adset.id, meta_ad_id: ad.id, starts_at: start.toISOString(), ends_at: end.toISOString(), error: null });
    return 'active';
  } catch (e) {
    if (PERMISSION(e)) { await patch({ status: 'needs_permission', error: (/partner permission/.test(e.meta?.msg || '') && e.message && !/^Waiting/.test(e.message) ? e.message + ' ' : '') + 'Allow StudioSound to boost your posts in Instagram: Settings → Business tools and controls → Branded content → Approve StudioSound as a partner.' }); }
    else if (e.retry && attempts < 6) { await patch({ error: e.message }); }
    else { await patch({ status: 'failed', error: String(e.message).slice(0, 300) }); await refund(row, row.total_cents, 'Meta couldn’t run this ad'); }
    return 'error';
  }
}

export async function refund(row, cents, reason) {
  const amount = Math.max(0, Math.min(cents, row.total_cents - (row.refunded_cents || 0)));
  if (!amount || !row.payment_intent) return 0;
  const p = new URLSearchParams(); p.append('payment_intent', row.payment_intent); p.append('amount', String(amount)); p.append('metadata[campaign_id]', row.id); p.append('metadata[reason]', reason.slice(0, 200));
  await stripe('refunds', { method: 'POST', form: p, idem: 'ads-refund-' + row.id + '-' + amount });
  const full = amount + (row.refunded_cents || 0) >= row.total_cents;
  await db(T + '?id=eq.' + row.id, { method: 'PATCH', body: { refunded_cents: (row.refunded_cents || 0) + amount, ...(full ? { status: 'refunded' } : {}), updated_at: new Date().toISOString() } });
  return amount;
}

// what the platform gets per day (the artist's daily price minus our share)
export const adDaily = row => Math.floor(row.budget_cents / Math.max(1, row.days));

// ----- Results, in words a 16-year-old gets -----
const num = n => Math.round(n).toLocaleString('en-US');
const money = c => c < 100 ? Math.round(c) + '¢' : '$' + (c / 100).toFixed(2);
const PLACE = { instagram_reels: 'Reels', reels: 'Reels', instagram_stories: 'Stories', story: 'Stories', feed: 'the feed', stream: 'the feed', explore: 'Explore', instagram_explore: 'Explore', instagram_profile_feed: 'profile pages' };
const COUNTRY = { US: 'the US', GB: 'the UK', CA: 'Canada', AU: 'Australia', MX: 'Mexico', NG: 'Nigeria', GH: 'Ghana', ZA: 'South Africa', JM: 'Jamaica', DE: 'Germany', FR: 'France', BR: 'Brazil', PR: 'Puerto Rico', DO: 'the Dominican Republic', CO: 'Colombia' };
async function readResults(row) {
  if (row.platform === 'tiktok') return row.results || {};   // the team enters TikTok numbers by hand
  if (row.platform === 'youtube') return ytResults(row.meta_campaign_id, (row.targeting || {}).geo || {});
  const fields = 'impressions,reach,spend,clicks,inline_link_clicks,frequency,actions';
  const one = async (extra = {}) => { const d = await graph(row.meta_ad_id + '/insights', { fields, date_preset: 'maximum', ...extra }, 'GET'); return d.data || []; };
  const [all, byAge, byCountry, byPlace] = await Promise.all([one(), one({ breakdowns: 'age' }).catch(() => []), one({ breakdowns: 'country' }).catch(() => []), one({ breakdowns: 'publisher_platform,platform_position', fields: 'impressions,spend,inline_link_clicks' }).catch(() => [])   /* Meta refuses actions with this breakdown */]);
  const x = all[0] || {};
  const act = (r, k) => Number(((r.actions || []).find(a => a.action_type === k) || {}).value || 0);
  const stream = r => (r.actions || []).filter(a => /custom/.test(a.action_type) && /stream/i.test(a.action_type) || a.action_type === 'offsite_conversion.fb_pixel_custom').reduce((n, a) => n + Number(a.value || 0), 0);
  const taps = r => Number(r.inline_link_clicks || 0) || act(r, 'link_click');
  const split = (rows, key) => rows.map(r => ({ k: String(r[key] || ''), taps: taps(r), views: Number(r.impressions || 0), spend_cents: Math.round(Number(r.spend || 0) * 100) })).filter(r => r.k).sort((a, b) => b.taps - a.taps || b.views - a.views).slice(0, 6);
  return { impressions: Number(x.impressions || 0), reach: Number(x.reach || 0), spend_cents: Math.round(Number(x.spend || 0) * 100), clicks: Number(x.clicks || 0),
    link_taps: taps(x), page_visits: act(x, 'landing_page_view'), stream_taps: stream(x), engagements: act(x, 'post_engagement'), likes: act(x, 'like') + act(x, 'post_reaction'),
    frequency: Number(x.frequency || 0), by_age: split(byAge, 'age'), by_country: split(byCountry, 'country'), by_place: split(byPlace, 'platform_position'), at: new Date().toISOString() };
}
// the report card: what happened, why, and whether to keep going
export function boostReport(row, r, bench = null) {
  if (!r || !r.impressions) return null;
  const finished = row.status === 'completed' || (row.ends_at && Date.now() > Date.parse(row.ends_at));
  const hours = row.starts_at ? (Math.min(Date.now(), Date.parse(row.ends_at || Date.now())) - Date.parse(row.starts_at)) / 36e5 : 0;
  const link = !!row.link_url, taps = link ? (r.page_visits || r.link_taps) : (r.engagements || r.likes);
  const rate = r.impressions ? taps / r.impressions : 0, per = taps ? r.spend_cents / taps : 0;
  const oneIn = rate > 0 ? Math.max(1, Math.round(1 / rate)) : 0;
  const yt = row.platform === 'youtube' || row.platform === 'tiktok', where = row.platform === 'tiktok' ? 'TikTok' : 'YouTube';
  const lines = [yt ? 'Your video was shown ' + num(r.impressions) + ' times on ' + where + (r.video_views ? ', and ' + num(r.video_views) + ' people watched it' : '') + '.'
    : num(r.reach) + ' people saw it' + (r.frequency >= 1.2 ? ' (about ' + r.frequency.toFixed(1) + ' times each)' : '') + '.'];
  if (link) {
    lines.push(num(taps) + ' ' + (r.page_visits ? 'opened your music page' : 'tapped through to your music page') + (oneIn ? ': about 1 in ' + num(oneIn) + (yt ? ' times it was shown.' : ' people who saw it.') : '.'));
    if (r.stream_taps) lines.push(num(r.stream_taps) + ' of them hit a streaming button.');
  } else lines.push(num(taps) + ' likes, comments, shares and saves' + (oneIn ? ': about 1 in ' + num(oneIn) + ' people who saw it.' : '.'));
  if (taps) lines.push('Each ' + (link ? 'visit' : 'action') + ' cost about ' + money(per) + ' (' + money(r.spend_cents) + ' spent so far).');
  const pct = link ? betterThan(row, r, bench) : null;
  if (pct !== null) lines.push(pct >= 50 ? 'That’s cheaper per listener than ' + pct + '% of boosts on StudioSound.' : 'Most boosts on StudioSound get listeners cheaper than this one so far.');
  // grade: link taps ~1 in 100 is a normal result for music ads; engagement ~1 in 30
  // YouTube taps run lower than Instagram's, so its bar is lower
  const good = yt ? rate >= 0.006 && per <= 60 : link ? rate >= 0.012 && per <= 60 : rate >= 0.04, great = yt ? rate >= 0.012 && per <= 35 : link ? rate >= 0.025 && per <= 30 : rate >= 0.08, weak = yt ? rate < 0.003 || per > 120 : link ? rate < 0.006 || per > 120 : rate < 0.015;
  const why = [];
  const top = (list, label, name) => { if (!list || list.length < 2) return; const t = list.reduce((n, x) => n + (link ? x.taps : x.views), 0); const w = list[0]; const share = t ? (link ? w.taps : w.views) / t : 0; if (share >= 0.35) why.push(label(name(w.k), Math.round(share * 100))); };
  top(r.by_place, (n, p) => n + ' did the most work: ' + p + '% of the ' + (link ? 'taps' : 'views') + '.', k => PLACE[k] || k.replace(/_/g, ' '));
  top(r.by_age, (n, p) => 'People aged ' + n + ' were into it most (' + p + '%).', k => k.replace('-', '–'));
  top(r.by_country, (n, p) => p + '% came from ' + n + '.', k => COUNTRY[k] || k);
  if (great) why.unshift('The first seconds of the clip are stopping people from scrolling, which is the hardest part.');
  let call, verdict;
  if (hours < 20 || r.impressions < 800) { call = 'wait'; verdict = 'Too early to call. Meta spends the first day learning who likes it, so give it at least 24 hours.'; }
  else if (great || good) { call = 'keep'; verdict = (great ? 'This is working really well. ' : 'This is working. ') + 'Keep boosting: more budget should bring more ' + (link ? 'listeners' : 'fans') + ' at about the same price.' + (r.frequency > 3 ? ' People are seeing it a lot, so add a fresh clip or new countries next time.' : ''); }
  else if (weak) { call = 'change'; verdict = 'Pause this one and try a different clip. The first 2 seconds have to grab people. Your post with the most organic views is the best bet.'; }
  else { call = 'tweak'; verdict = 'It’s okay, not great. Run it once more' + (r.by_place && r.by_place[0] ? ' and lean into ' + (PLACE[r.by_place[0].k] || 'what worked') : '') + ', or try a shorter, punchier clip.'; }
  return { headline: finished ? 'Your boost finished' : 'Your boost is running', lines, why: why.slice(0, 3), call, verdict, finished };
}
async function emailReport(row, r) {
  const rep = boostReport({ ...row, status: 'completed' }, r); if (!rep) return;
  const [t] = (await db('ss_inbox_threads?owner_id=eq.' + enc(row.owner_id) + '&select=owner_id,email,reply_key')) || [];
  if (!t || !t.email) return;
  const sections = [{ who: 'dev', lines: [...rep.lines, ...rep.why.map(w => 'Why: ' + w), rep.verdict] }];
  const content = { title: 'Your boost results', intro: 'Here’s how your Instagram boost did, in plain words.', sections, links: [{ label: 'Open Dev’s desk', url: SITE + '/app.html#my-studio' }] };
  const text = [content.intro, '', ...sections[0].lines].join('\n');
  try { await sendCrewEmail(t, { subject: 'Your boost results: ' + rep.lines[1].replace(/:.*$/, ''), html: crewEmailHtml({ ...content, owner: t.owner_id }), text, key: 'boost-report-' + row.id }); } catch (e) { console.error('boost report email', e.message); }
}

// Mid-run check-in: if a boost is clearly not working after its first day, Dev says so while there's budget left
async function midRunAlert(row, results) {
  if ((row.results || {}).alerted || results.alerted) return results;
  const r = boostReport(row, results);
  if (!r || r.finished || r.call !== 'change') return results;
  const [t] = (await db('ss_inbox_threads?owner_id=eq.' + enc(row.owner_id) + '&select=owner_id,email,reply_key')) || [];
  if (t && t.email) {
    const lines = [...r.lines, r.verdict, 'You can leave it running (Meta and Google keep learning), or start a new boost with a different clip. Whatever isn’t spent comes back to you.'];
    const content = { title: 'Dev’s check-in on your boost', intro: 'Your boost is live, but it’s off to a slow start.', sections: [{ who: 'dev', lines }], links: [{ label: 'Open Dev’s desk', url: SITE + '/app.html#my-studio' }] };
    try { await sendCrewEmail(t, { subject: 'Your boost is off to a slow start', html: crewEmailHtml({ ...content, owner: t.owner_id }), text: [content.intro, '', ...lines].join('\n'), key: 'boost-midrun-' + row.id }); } catch (e) { console.error('midrun email', e.message); }
  }
  return { ...results, alerted: true };
}

// every 10 minutes: launch paid boosts that are waiting (e.g. Meta still processing the video)
export async function adsLaunchPending() {
  if (!adsReady()) return 0;
  const rows = (await db(T + '?status=eq.paid&limit=10&select=*')) || [];
  let n = 0; for (const row of rows) { try { if ((await launch(row)) === 'active') n++; } catch (e) { console.error('ads pending', row.id, e.message); } }
  // and keep running boosts' numbers fresh (hourly)
  const live = (await db(T + '?status=eq.active&platform=neq.tiktok&limit=20&select=*')) || [];
  for (const row of live.filter(r => !r.results || !r.results.at || Date.now() - Date.parse(r.results.at) > 55 * 60e3).slice(0, 6)) {
    try { let results = await readResults(row); if ((row.results || {}).alerted) results.alerted = true; results = await midRunAlert(row, results); await db(T + '?id=eq.' + row.id, { method: 'PATCH', body: { results, updated_at: new Date().toISOString() } }); } catch (e) { console.error('ads refresh', row.id, e.message); }
  }
  return n;
}

// 4. every morning: launch what's paid, read results, close out finished ads and refund unspent budget,
//    refund ads still waiting on the partner permission after 3 days
export async function adsTick() {
  const report = { launched: 0, updated: 0, completed: 0, refunded: 0 };
  if (!adsReady()) return report;
  const rows = (await db(T + '?status=in.(paid,needs_permission,active)&limit=100&select=*')) || [];
  for (const row of rows) {
    if (row.platform === 'tiktok') continue;   // run by hand: the team finishes it from the ops page
    try {
      if (row.status !== 'active') {
        if (row.status === 'needs_permission' && Date.now() - Date.parse(row.created_at) > 3 * 864e5) { await db(T + '?id=eq.' + row.id, { method: 'PATCH', body: { status: 'canceled' } }); await refund({ ...row, status: 'canceled' }, row.total_cents, 'Partner permission not given'); report.refunded++; continue; }
        if ((await launch(row)) === 'active') report.launched++;
        continue;
      }
      const results = await readResults(row);
      await db(T + '?id=eq.' + row.id, { method: 'PATCH', body: { results, updated_at: new Date().toISOString() } });
      report.updated++;
      if (row.ends_at && Date.now() > Date.parse(row.ends_at) + 6 * 3600e3) {   // finished (plus a few hours for Meta's numbers to settle)
        await db(T + '?id=eq.' + row.id, { method: 'PATCH', body: { status: 'completed' } });
        const unspent = row.budget_cents - results.spend_cents;
        if (unspent >= 100) { await refund({ ...row, status: 'completed' }, unspent, 'Unspent ad budget'); report.refunded++; }
        await emailReport(row, results);
        report.completed++;
      }
    } catch (e) { console.error('ads tick', row.id, e.message); }
  }
  return report;
}
