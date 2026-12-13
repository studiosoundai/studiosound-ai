import { accountUser } from './_usage.js';

// Earnings from a screenshot: the artist screenshots their distributor's earnings page (Stop One, DistroKid,
// TuneCore, CD Baby...) and we read the monthly totals off it. Used by Earnings Forecast and Carmen's desk.
// POST { image: dataURL }  (signed in; one screenshot per request, the browser shrinks it first)
//   -> { months: [{ month: 'YYYY-MM', amount }], currency, note }
// CSV files stay the most accurate way in: a screenshot only shows what's on the screen.
// Env: OPENAI_API_KEY, EARNINGS_MODEL (optional; falls back to REPORT_MODEL, then gpt-4o)

const MODEL = process.env.EARNINGS_MODEL || process.env.REPORT_MODEL || 'gpt-4o';
const CURRENCIES = ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'NZD', 'NGN', 'ZAR', 'BRL', 'MXN', 'JPY', 'INR'];

const PROMPT = `You read an independent artist's earnings screenshot from a music distributor or royalty dashboard.
Return ONLY JSON:
{"months":[{"month":"YYYY-MM","amount":0.00}],"currency":"USD","note":""}
Rules:
- One entry per calendar month, with that month's TOTAL earnings (add up stores/platforms if the screen breaks a month down by store).
- Use the month the money was earned or reported for, exactly as the screen labels it. Never guess a year that isn't shown; if the year is missing, use the most recent year that fits the order on screen and say so in "note".
- Ignore all-time totals, balances, withdrawals, payouts and pending amounts. Only monthly earnings.
- Amounts are plain numbers (no symbols, no commas). Use the currency shown; default to USD only if none is shown.
- If you can read a chart but not exact numbers, give your best reading and say "read from a chart, check these" in "note".
- If there are no monthly earnings on the screen, return {"months":[],"currency":"USD","note":"what the screen shows instead, in a few words"}.`;

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const user = await accountUser(req);
  if (!user) return res.status(401).json({ error: 'Sign in again to read your earnings.' });
  if (user.denied) return res.status(user.status || 403).json({ error: user.error || 'Not allowed.' });
  if (!process.env.OPENAI_API_KEY) return res.status(503).json({ error: 'Screenshot reading isn’t switched on yet.' });

  const image = String((req.body && req.body.image) || '');
  if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(image)) return res.status(400).json({ error: 'Choose a PNG, JPG or WebP screenshot.' });
  if (image.length > 3_500_000) return res.status(413).json({ error: 'That screenshot is too large. Try a smaller one.' });

  try {
    const r = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.OPENAI_API_KEY },
      body: JSON.stringify({
        model: MODEL, temperature: 0, max_tokens: 1200, response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: [{ type: 'text', text: PROMPT }, { type: 'image_url', image_url: { url: image, detail: 'high' } }] }],
      }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.error) { console.error('earnings-read', d.error && d.error.message); return res.status(502).json({ error: 'Couldn’t read that screenshot. Try again, or type the months in.' }); }
    let out = {};
    try { out = JSON.parse(d.choices[0].message.content); } catch (e) { out = {}; }
    const byMonth = new Map();
    for (const m of Array.isArray(out.months) ? out.months : []) {
      const month = String(m && m.month || '').trim();
      const amount = Number(m && m.amount);
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !Number.isFinite(amount) || amount < 0 || amount > 10_000_000) continue;
      byMonth.set(month, Math.round(amount * 100) / 100);
    }
    const months = [...byMonth].sort((a, b) => a[0].localeCompare(b[0])).map(([month, amount]) => ({ month, amount }));
    const currency = CURRENCIES.includes(String(out.currency || '').toUpperCase()) ? String(out.currency).toUpperCase() : 'USD';
    return res.status(200).json({ months, currency, note: String(out.note || '').slice(0, 200) });
  } catch (e) {
    console.error('earnings-read', e && e.message);
    return res.status(502).json({ error: 'Couldn’t read that screenshot. Try again, or type the months in.' });
  }
}
