import { db } from './_watch.js';

// studiosound.ai/go/<code>: a page's link-in-bio for a campaign. Counts the tap, then opens the campaign's link.
export default async function handler(req, res) {
  const c = String((req.query && req.query.c) || '');
  let to = null;
  if (/^[A-Za-z0-9]{4,12}$/.test(c)) {
    try { to = await db('rpc/campaign_click', { method: 'POST', body: { c } }); } catch (e) { console.error('go', e.message); }
  }
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  res.writeHead(302, { Location: typeof to === 'string' && /^https:\/\//i.test(to) ? to : 'https://studiosound.ai/' });
  res.end();
}
