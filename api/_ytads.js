import crypto from 'node:crypto';
import { gads, gaql, CID } from './_gads.js';

// YouTube boosts: a Demand Gen video ad in StudioSound's own Google Ads account (StudioSound Ads), YouTube placements only
// (Shorts, in-feed, in-stream), sending people to the artist's music page. validateOnly = Google checks everything, nothing is saved.
const fail = (m, status = 400) => Object.assign(new Error(m), { status, httpStatus: status });
const cust = () => 'customers/' + CID();

export function ytVideoId(v) {
  const s = String(v || '').trim();
  if (/^[\w-]{11}$/.test(s)) return s;
  try {
    const u = new URL(s);
    if (/(^|\.)youtu\.be$/.test(u.hostname)) return (u.pathname.slice(1).match(/^[\w-]{11}/) || [])[0] || null;
    if (/(^|\.)youtube\.com$/.test(u.hostname)) return u.searchParams.get('v') || (u.pathname.match(/\/(?:shorts|embed|live|v)\/([\w-]{11})/) || [])[1] || null;
  } catch (e) { /* not a url */ }
  return null;
}
// public or unlisted videos answer oEmbed; private and deleted ones don't (Google can't run those either)
export async function ytVideoInfo(id) {
  const r = await fetch('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + id), { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw fail('That video isn’t public on YouTube (or doesn’t exist). Use a public or unlisted video.');
  const d = await r.json();
  return { id, title: d.title || '', channel: d.author_name || '', thumb: d.thumbnail_url || '' };
}
// a stable id for the boost row (the ads table keys boosts by post id)
export const videoKey = id => { const h = crypto.createHash('sha256').update('yt:' + id).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`; };

async function geoTargets(countries) {
  const list = [...new Set((countries || ['US']).filter(c => /^[A-Z]{2}$/.test(c)))].slice(0, 12);
  const rows = await gaql(`SELECT geo_target_constant.resource_name, geo_target_constant.country_code FROM geo_target_constant WHERE geo_target_constant.target_type = 'Country' AND geo_target_constant.country_code IN (${list.map(c => "'" + c + "'").join(',')})`);
  const map = {}; for (const r of rows) { const g = r.geoTargetConstant || {}; if (g.countryCode && !map[g.countryCode]) map[g.countryCode] = g.resourceName; }
  if (!Object.keys(map).length) map.US = 'geoTargetConstants/2840';
  return map;
}
// the ad's square logo: the release cover when it's square, else the StudioSound mark
function imageSize(buf) {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), type: 'png' };
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2; while (i < buf.length) { if (buf[i] !== 0xff) { i++; continue; } const m = buf[i + 1], len = buf.readUInt16BE(i + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7), type: 'jpeg' }; i += 2 + len; }
  }
  return null;
}
async function logoBytes(url) {
  const site = (process.env.SITE_URL || 'https://studiosound.ai').replace(/\/$/, '');
  for (const u of [url, site + '/studiosound-logo.png'].filter(Boolean)) {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(15000) }); if (!r.ok) continue;
      const buf = Buffer.from(await r.arrayBuffer()); const s = imageSize(buf);
      if (s && s.w >= 128 && s.w === s.h && buf.length <= 5 * 1024 * 1024) return buf;
    } catch (e) { /* try the next one */ }
  }
  throw fail('Couldn’t get a square logo for the ad.');
}
const cut = (t, n) => { t = String(t || '').replace(/\s+/g, ' ').trim(); return t.length <= n ? t : t.slice(0, n - 1).replace(/\s+\S*$/, '') + '…'; };
export function ytCopy({ artist, song, title }) {
  const a = cut(artist || 'New music', 25), s = song && song !== 'Your next release' ? song : '';
  return {
    business: a,
    headlines: [cut(s ? `${s} out now` : `New music from ${a}`, 40), cut(`Stream ${s || a} today`, 40), cut(`Listen to ${a}`, 40)],
    long: cut(s ? `${s} by ${a} is out now. Tap to listen on your favorite app.` : `${a} has new music out now. Tap to listen on your favorite app.`, 90),
    descriptions: [cut(`Listen to ${s ? '“' + s + '”' : 'the new release'} on Spotify, Apple Music and more.`, 90), cut(title ? `From the video: ${title}` : `New music from ${a}.`, 90)],
  };
}
const nyDay = d => new Date(d).toLocaleString('sv-SE', { timeZone: 'America/New_York' }).slice(0, 10);

// People who searched for similar artists on Google and YouTube (works for mid-size artists too, unlike Meta's interest list)
async function searchAudience(name, terms, validateOnly) {
  const kw = [...new Set((terms || []).map(t => String(t).toLowerCase().replace(/[^\p{L}\p{N} &'.-]/gu, '').trim()).filter(t => t.length > 1 && t.length < 80))].slice(0, 10);
  if (kw.length < 2) return null;
  const ca = await gads(cust() + '/customAudiences:mutate', { operations: [{ create: { name: name + ' fans', type: 'SEARCH', description: 'People who searched for similar artists', members: kw.map(k => ({ memberType: 'KEYWORD', keyword: k })) } }], validateOnly });
  if (validateOnly) return { checked: kw };
  const caRn = ca.results[0].resourceName;
  const au = await gads(cust() + '/audiences:mutate', { operations: [{ create: { name: name + ' audience', dimensions: [{ audienceSegments: { segments: [{ customAudience: { customAudience: caRn } }] } }] } }] });
  return { audience: au.results[0].resourceName, terms: kw };
}

// Is a streaming-tap goal (GA4 streaming_click imported into Google Ads) live? Then boosts optimize for it, else for taps to the page.
export async function streamGoal() {
  try {
    const rows = await gaql("SELECT conversion_action.name, conversion_action.status, conversion_action.primary_for_goal FROM conversion_action WHERE conversion_action.status = 'ENABLED'");
    const hit = rows.map(r => r.conversionAction || {}).find(c => /stream|click_(spotify|apple|tidal|youtube|amazon|deezer|soundcloud|audiomack|pandora)/i.test(c.name || '') && c.primaryForGoal !== false);   // GA4 events from the Stop One pages, one per streaming button
    return hit ? hit.name : null;
  } catch (e) { return null; }
}

// Build the whole ad. Returns resource names (or, with validateOnly, just that Google accepted it).
export async function buildYouTubeAd({ name, videoId, extraVideos = [], link, dailyCents, days, start, audience = {}, fans = [], copy, logoUrl, validateOnly = false, status = 'ENABLED' }) {
  if (!link) throw fail('YouTube boosts need your music page link.');
  const c = cust(), tmp = n => `${c}/${n}/-${tmp.i++}`; tmp.i = 1;
  const geo = await geoTargets(audience.countries);
  let aud = null; try { aud = await searchAudience(name, fans, validateOnly); } catch (e) { aud = { error: String(e.message).slice(0, 160) }; }   // optional: Google's own targeting still runs without it
  const logo = (await logoBytes(logoUrl)).toString('base64');
  const goal = await streamGoal();
  const budget = tmp('campaignBudgets'), campaign = tmp('campaigns'), adGroup = tmp('adGroups'), video = tmp('assets'), logoAsset = tmp('assets');
  const extras = (extraVideos || []).slice(0, 2).map(id => ({ id, rn: tmp('assets') }));   // Google rotates the videos and leans into the one that works
  // starts now; ends at midnight (New York) of its last day: today counts as day one, so it can't spend more than days x daily
  const startAt = start || new Date(), endAt = new Date(startAt.getTime() + (days - 1) * 864e5);
  const ops = [
    { campaignBudgetOperation: { create: { resourceName: budget, name: name + ' budget', amountMicros: String(dailyCents * 10000), deliveryMethod: 'STANDARD', explicitlyShared: false } } },
    { campaignOperation: { create: { resourceName: campaign, name, status, advertisingChannelType: 'DEMAND_GEN', campaignBudget: budget, ...(goal ? { maximizeConversions: {} } : { targetSpend: {} }),
      endDateTime: nyDay(endAt) + ' 23:59:59', containsEuPoliticalAdvertising: 'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING' } } },
    { adGroupOperation: { create: { resourceName: adGroup, campaign, name: name + ' YouTube', status: 'ENABLED',
      demandGenAdGroupSettings: { channelControls: { selectedChannels: { gmail: false, discover: false, display: false, youtubeInFeed: true, youtubeInStream: true, youtubeShorts: true } } } } } },
    ...Object.values(geo).map(g => ({ adGroupCriterionOperation: { create: { adGroup, status: 'ENABLED', location: { geoTargetConstant: g } } } })),
    ...(aud && aud.audience ? [{ adGroupCriterionOperation: { create: { adGroup, status: 'ENABLED', audience: { audience: aud.audience } } } }] : []),
    { assetOperation: { create: { resourceName: video, name: name + ' video', youtubeVideoAsset: { youtubeVideoId: videoId } } } },
    ...extras.map((x, i) => ({ assetOperation: { create: { resourceName: x.rn, name: name + ' video ' + (i + 2), youtubeVideoAsset: { youtubeVideoId: x.id } } } })),
    { assetOperation: { create: { resourceName: logoAsset, name: name + ' logo', type: 'IMAGE', imageAsset: { data: logo } } } },
    { adGroupAdOperation: { create: { adGroup, status: 'ENABLED', ad: { name, finalUrls: [link], demandGenVideoResponsiveAd: {
      businessName: { text: copy.business }, headlines: copy.headlines.map(text => ({ text })), longHeadlines: [{ text: copy.long }], descriptions: copy.descriptions.map(text => ({ text })),
      videos: [{ asset: video }, ...extras.map(x => ({ asset: x.rn }))], logoImages: [{ asset: logoAsset }] } } } } },
  ];
  const d = await gads(c + '/googleAds:mutate', { mutateOperations: ops, validateOnly, partialFailure: false });
  if (validateOnly) return { ok: true, goal, countries: Object.keys(geo), fans: aud && (aud.checked || aud.terms) || [], fan_error: aud && aud.error };
  const rn = k => ((d.mutateOperationResponses || []).find(r => r[k]) || {})[k]?.resourceName;
  return { goal, campaign: rn('campaignResult'), adGroup: rn('adGroupResult'), ad: rn('adGroupAdResult'), geo, start: startAt, end: new Date(nyDay(endAt) + 'T23:59:59-05:00'), audience: aud && aud.audience };
}

// Results by campaign, in the same shape the report reads
export async function ytResults(campaignRn, geo = {}) {
  const id = String(campaignRn || '').split('/').pop();
  const q = async (sel, from, extra = '') => gaql(`SELECT ${sel} FROM ${from} WHERE campaign.id = ${id}${extra}`).catch(() => []);
  const [tot] = await q('metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.video_trueview_views, metrics.engagements, metrics.conversions', 'campaign');
  const m = (tot && tot.metrics) || {};
  const byCountry = await q('geographic_view.country_criterion_id, metrics.clicks, metrics.impressions, metrics.cost_micros', 'geographic_view');
  const byAge = await q('ad_group_criterion.age_range.type, metrics.clicks, metrics.impressions', 'age_range_view');
  const rev = Object.fromEntries(Object.entries(geo).map(([k, v]) => [String(v).split('/').pop(), k]));
  const split = (rows, key) => rows.map(r => ({ k: key(r), taps: Number((r.metrics || {}).clicks || 0), views: Number((r.metrics || {}).impressions || 0) })).filter(x => x.k).sort((a, b) => b.taps - a.taps || b.views - a.views).slice(0, 6);
  const ageName = t => ({ AGE_RANGE_18_24: '18-24', AGE_RANGE_25_34: '25-34', AGE_RANGE_35_44: '35-44', AGE_RANGE_45_54: '45-54', AGE_RANGE_55_64: '55-64', AGE_RANGE_65_UP: '65+' }[t] || '');
  return { platform: 'youtube', impressions: Number(m.impressions || 0), reach: 0, spend_cents: Math.round(Number(m.costMicros || 0) / 10000), clicks: Number(m.clicks || 0),
    link_taps: Number(m.clicks || 0), page_visits: 0, stream_taps: Math.round(Number(m.conversions || 0)), video_views: Number(m.videoTrueviewViews || 0), engagements: Number(m.engagements || 0), likes: 0, frequency: 0,
    by_country: split(byCountry, r => rev[String((r.geographicView || {}).countryCriterionId)] || ''), by_age: split(byAge, r => ageName(((r.adGroupCriterion || {}).ageRange || {}).type)), by_place: [], at: new Date().toISOString() };
}
