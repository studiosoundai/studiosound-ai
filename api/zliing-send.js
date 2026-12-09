import { createHash } from 'node:crypto';

// Send a merch mockup to the artist's Zliing account as a held draft
// POST { imageData (data URL), productType, color, title? }
//   -> { ok, has_account, approved_seller, next_url, duplicate? }
// The email always comes from the signed-in StudioSound account, never from the request body.
// Zliing holds the mockup under that email; the artist imports it as a DRAFT and publishes it themselves.
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (to read the signed-in user), ZLIING_HANDOFF_SECRET (or STUDIOSOUND_HANDOFF_SECRET),
//      ZLIING_FUNCTIONS_URL (optional; defaults to the Zliing project)

const ZLIING = (process.env.ZLIING_FUNCTIONS_URL || 'https://jtuqdqncjriolcymedet.supabase.co/functions/v1').replace(/\/$/, '');
const MAX_BYTES = 4 * 1024 * 1024;

async function userFromToken(req) {
  const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (!url || !key || !token) return null;
  try {
    const r = await fetch(`${url}/auth/v1/user`, { headers: { apikey: key, Authorization: `Bearer ${token}` } });
    return r.ok ? await r.json() : null;
  } catch (e) { return null; }
}

function nextUrl(s) {
  if (!s.has_account) return 'https://zliing.com/#signin';
  if (!s.approved_seller) return 'https://zliing.com/#seller';
  return 'https://zliing.com/#products';
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const secret = process.env.ZLIING_HANDOFF_SECRET || process.env.STUDIOSOUND_HANDOFF_SECRET;
  if (!secret) return res.status(503).json({ error: 'Sending to Zliing isn’t set up yet.' });

  const user = await userFromToken(req);
  if (!user || !user.email) return res.status(401).json({ error: 'Please sign in again.' });

  const body = req.body || {};
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(body.imageData || ''));
  if (!m) return res.status(400).json({ error: 'Make a mockup first, then send it.' });
  const bytes = Buffer.from(m[2], 'base64');
  if (bytes.length < 100 || bytes.length > MAX_BYTES) return res.status(400).json({ error: 'That image is too large to send.' });

  const type = String(body.productType || '').slice(0, 40) || 'Merch';
  const color = String(body.color || '').slice(0, 30);
  const meta = user.user_metadata || {};
  const artist = String(meta.full_name || meta.name || '').slice(0, 80);
  const title = (String(body.title || '').trim() || [color, type].filter(Boolean).join(' ')).slice(0, 120);

  // Same account + same image = the same handoff, so tapping twice never makes two drafts.
  const ref = createHash('sha256').update(user.id + ':').update(bytes).digest('hex').slice(0, 48);

  try {
    const r = await fetch(`${ZLIING}/studiosound-handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-handoff-secret': secret },
      body: JSON.stringify({
        email: String(user.email).toLowerCase(),
        artist_name: artist,
        product_type: type,
        title,
        source_ref: ref,
        image_mime: m[1],
        image_base64: m[2]
      }),
      signal: AbortSignal.timeout(20000)
    });
    const data = await r.json().catch(() => ({}));
    if (r.status === 429) return res.status(429).json({ error: 'You already have 20 mockups waiting on Zliing. Import or clear some there first.' });
    if (!r.ok || !data.ok) return res.status(502).json({ error: 'Zliing couldn’t take that just now. Please try again.' });
    const s = { has_account: !!data.has_account, approved_seller: !!data.approved_seller };
    return res.status(200).json({ ok: true, ...s, email: String(user.email).toLowerCase(), duplicate: !!data.duplicate, next_url: nextUrl(s) });
  } catch (e) {
    return res.status(502).json({ error: 'Zliing couldn’t be reached. Please try again.' });
  }
}
