import { checkAndCount, logGeneration } from './_usage.js';
import { db } from './_watch.js';
import { socialSummary } from './_social-stats.js';

// The artist's own numbers inside StudioSound: their latest Song Report Card (for this song if there is one),
// connected socials and their YouTube Studio numbers. The plan leans on these before anything found on the web.
async function artistNumbers(owner, song) {
  const out = {};
  const safe = p => p.catch(() => null);
  const [cards, yt, social] = await Promise.all([
    safe(db('assets?user_id=eq.' + encodeURIComponent(owner) + '&tool=eq.Report%20Card&order=created_at.desc&limit=6&select=name,data,created_at')),
    safe(db('youtube_snapshots?user_id=eq.' + encodeURIComponent(owner) + '&order=taken_on.desc&limit=1&select=taken_on,data')),
    safe(socialSummary(owner))
  ]);
  const list = (cards || []).filter(c => c && c.data && (c.data.card || c.data.metrics));
  const want = String(song || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const card = (want && list.find(c => String(c.name || '').toLowerCase().replace(/[^a-z0-9]/g, '').includes(want))) || list[0];
  if (card) {
    const c = card.data.card || {}, m = card.data.metrics || {};
    out.report_card = {
      song: card.name, date: String(card.created_at || '').slice(0, 10), verdict: c.verdict, headline: c.headline,
      numbers: c.numbers, working: c.working, watch: c.watch, where: c.where, moves: c.moves,
      stats: Array.isArray(m.stats) ? m.stats.slice(0, 30) : [], trend: m.trend, top_countries: (m.top_countries || []).slice(0, 5), top_cities: (m.top_cities || []).slice(0, 5)
    };
  }
  const snap = yt && yt[0] && yt[0].data;
  if (snap) out.youtube = { as_of: yt[0].taken_on, week: snap.week, prev_week: snap.prev_week, formats: snap.formats, traffic: snap.traffic, top_videos: (snap.top_videos || []).slice(0, 5).map(v => ({ title: v.title, views: v.views, short: v.seconds != null && v.seconds <= 60 })) };
  const acc = social && (social.accounts || []).filter(a => a.followers != null);
  if (acc && acc.length) out.socials = acc.map(a => ({ platform: a.name || a.platform, followers: a.followers, change_this_week: a.followers_change, views: a.views }));
  return Object.keys(out).length ? out : null;
}

// STAGE 1 — Research the artist across the live web
async function researchArtist(artistName, artistHandle, genre, city) {
  if (!artistName) return null;
  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + process.env.OPENAI_API_KEY
      },
      body: JSON.stringify({
        model: process.env.SEARCH_MODEL || 'gpt-5-search-api',
        web_search_options: { search_context_size: 'medium' },
        messages: [
          {
            role: 'user',
            content: `Research the independent music artist "${artistName}"${artistHandle ? ' (social handle: ' + artistHandle + ')' : ''} (genre: ${genre}${city ? ', based in ' + city : ''}). CRITICAL: many artists share the same name — use the social handle "${artistHandle}" to identify the EXACT artist by matching that handle across Instagram, TikTok, and other platforms, and make sure every finding is about this specific person only. Search the web and report concise bullet notes on:

1. DSP PRESENCE: Do they appear on Spotify / Apple Music / SoundCloud / YouTube? Any follower counts, monthly listener numbers, or notable releases you can find.
2. SOCIALS: Instagram / TikTok / X / YouTube handles and rough audience sizes if findable.
3. SIMILAR ARTISTS: 3-5 comparable artists in ${genre} at a similar or slightly bigger level, and specifically WHAT those artists are doing right now to market their music (content formats, posting patterns, campaigns).
4. GENRE TRENDS: What marketing tactics are currently working for independent ${genre} artists (last few months) — short-form content styles, platform features, campaign types.
5. LOCAL SCENE: ${city ? 'Music scene opportunities in ' + city + ' — venues, radio, playlists, press, events an independent artist should target.' : 'Skip.'}

If you can't find the artist at all, say "ARTIST NOT FOUND ONLINE" and still complete items 3-5. Keep it factual — only report what you actually find, never invent numbers.`
          }
        ]
      })
    });
    const data = await res.json();
    if (data.error) { console.error('Research error:', data.error); return null; }
    return data.choices && data.choices[0] && data.choices[0].message.content;
  } catch (e) {
    console.error('Research failed:', e);
    return null;
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // ===== GATE: verify user + check/count monthly limit =====
  const gate = await checkAndCount(req, 'release_plan');
  if (!gate.ok) {
    return res.status(gate.status).json({ error: gate.error, plan: gate.plan || null });
  }
  // ==========================================================

  const { projectName, releaseDate, genre, careerStage, city, details, artistName, artistHandle, budget } = req.body;

  try {
    // STAGE 1: live web research on the artist + their lane
    const [research, numbers] = await Promise.all([
      researchArtist(artistName, artistHandle, genre, city),
      gate.userId ? artistNumbers(gate.userId, projectName).catch(() => null) : null
    ]);
    const numbersBlock = numbers
      ? `THE ARTIST'S OWN NUMBERS (from StudioSound: their latest Song Report Card, their connected socials and their YouTube Studio). These are real and beat anything from the web. Build the plan around them:
- Double down on the platforms and formats that are growing: if a DSP is up (for example Amazon Music), give it its own steps (claim that platform's artist profile, pitch its playlists through the distributor, point fans there in posts and links); if a content format is working (for example YouTube Shorts), make it the backbone of the posting schedule with a set cadence.
- Treat what's slipping as something to fix or to spend less time on, and say which.
- The summary and artist_snapshot must name at least two of these numbers in plain words (no jargon), and every timeline step should follow from them where it can.
- Never invent a number that isn't here.
${JSON.stringify(numbers).slice(0, 9000)}`
      : '';

    const researchBlock = research
      ? `LIVE WEB RESEARCH ON THIS ARTIST AND THEIR LANE (gathered just now — build the plan around this):
${research}`
      : `No web research available — build the plan from the details provided, and include a step for claiming Spotify for Artists and Apple Music for Artists profiles.`;

    // STAGE 2: turn research into a personalized plan
    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + process.env.OPENAI_API_KEY
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        response_format: { type: 'json_object' },   // always valid JSON (it once wrote "days_from_release": +2)
        messages: [
          {
            role: 'system',
            content: `You are the release strategist independent artists wish they could afford — a mix of label marketing director, playlist plugger, and short-form content strategist. Your plans are SPECIFIC: exact platforms, exact posting cadences, exact dollar allocations, named tactics. Never generic advice like "post on social media." You know the current independent-artist playbook: dedicated fan pages on TikTok/Reels/Shorts posting 2-3x daily, pre-save campaigns, SubmitHub/Groover playlist pitching, Spotify editorial pitching via Spotify for Artists 4+ weeks out, Discord/broadcast-channel fan communities, content batching days, sped-up/slowed versions for TikTok, local press and radio, collab posts, and paid micro-campaigns on Meta/TikTok when budget allows. When you have real research on the artist, reference their actual numbers, platforms, similar artists, and city by name throughout the plan.`
          },
          {
            role: 'user',
            content: `Build a deeply personalized 30-day release plan.

PROJECT:
- Project Name: ${projectName}
- Release Date: ${releaseDate}
- Genre: ${genre}
- Career Stage: ${careerStage}
- City: ${city}
- Budget: ${budget || 'not specified — assume near-zero and prioritize organic'}
- Artist name: ${artistName || 'not provided'} (social: ${artistHandle || 'not provided'})
- Artist's own description: ${details || 'None provided'}

${numbersBlock}

${researchBlock}

Return ONLY valid JSON (no markdown, no other text) with this exact shape:
{
  "summary": "3-4 sentence strategy overview written directly to the artist, referencing their real situation (their own numbers first, then the research)",
  "built_from": [ "up to 4 short lines naming the artist's own numbers that shaped this plan, e.g. 'Amazon Music streams up 40% on your last Report Card', 'Shorts brought most of your YouTube views'. Empty array if no artist numbers were given." ],
  "artist_snapshot": "2-3 sentences on where they stand right now (cite real findings: platforms, audience sizes, comparable artists) and the single biggest lever for this release",
  "budget_breakdown": [ { "item": "what to spend on", "amount": "$X", "why": "one sentence" } ],
  "trend_tactics": [ "5 specific tactics working RIGHT NOW in their genre at their size — pulled from the research where possible, each concrete enough to start today" ],
  "timeline": [ { "date": "specific date or 'X weeks out'", "days_from_release": "whole number of days from release day for this step: negative before release (e.g. -21), 0 on release day, positive after", "tool": "the StudioSound tool that does this step, or empty: art (cover art), lyric (lyric video / visualizer clip), ads (paid ads), master (mastering), check (release checklist / distributor upload / metadata), merch (merch), trim (cutting a snippet or TikTok sound), writer (lyrics), forecast (earnings)", "task": "short action title", "detail": "specific actionable detail: platform names, exact posting counts, best times for their city timezone, genre-specific angles, similar-artist examples where relevant" } ]
}

Rules: 12-14 timeline items covering 4 weeks pre-release through 1 week post-release. Budget breakdown must sum to their stated budget (or be an empty array if no budget given). Every timeline item must be executable without asking a single follow-up question.`
          }
        ],
        max_tokens: 3000
      })
    });

    const data = await response.json();
    if (data.error) {
      return res.status(400).json({ error: data.error.message });
    }

    let content = data.choices[0].message.content;
    content = content.replace(/```json/g, '').replace(/```/g, '').trim();
    let plan;
    try { plan = JSON.parse(content); }
    catch (e) {
      try { plan = JSON.parse(content.replace(/:\s*\+(\d)/g, ': $1').replace(/,\s*([}\]])/g, '$1')); }   // "+2" and trailing commas
      catch (e2) { console.error('generate-plan parse', e2.message); return res.status(502).json({ error: 'The plan didn’t come back right. Press Build release plan again.' }); }
    }

    // Real calendar dates for every step (so the plan can go straight onto the artist's calendar)
    const TOOLS = ['art', 'lyric', 'ads', 'master', 'check', 'merch', 'trim', 'writer', 'forecast'];
    const rel = /^\d{4}-\d{2}-\d{2}$/.test(String(releaseDate || '')) ? new Date(releaseDate + 'T12:00:00Z') : null;
    if (Array.isArray(plan.timeline)) {
      plan.timeline.forEach(item => {
        const d = parseInt(item.days_from_release, 10);
        if (rel && Number.isFinite(d) && d >= -90 && d <= 60) {
          item.days_from_release = d;
          item.iso = new Date(rel.getTime() + d * 86400000).toISOString().slice(0, 10);
        } else delete item.days_from_release;
        item.tool = TOOLS.includes(String(item.tool || '').toLowerCase()) ? String(item.tool).toLowerCase() : '';
      });
    }
    if (rel) plan.release_date = releaseDate;
    plan.built_from = numbers && Array.isArray(plan.built_from) ? plan.built_from.map(x => String(x || '').slice(0, 160)).filter(Boolean).slice(0, 4) : [];

    // Log the full generation — inputs, research, and output — to the dataset
    logGeneration(gate.userId, 'release_plan',
      { projectName, releaseDate, genre, careerStage, city, details, artistName, artistHandle, budget, research, numbers },
      plan
    );

    return res.status(200).json(plan);
  } catch (err) {
    console.error('Plan error:', err);
    res.status(500).json({ error: err.message });
  }
}
