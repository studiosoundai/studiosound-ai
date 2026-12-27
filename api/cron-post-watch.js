import { sweep } from './_post-notify.js';
import { adsLaunchPending } from './_ads.js';

// Every 10 minutes: for artists who asked Lil "email me the link when it's posted" (in the last 3 days),
// refresh their pending posts and email the links of the ones that went live.
// Env: CRON_SECRET (Vercel sends it to cron runs).
export default async function handler(req, res) {
  const auth = req.headers.authorization || '';
  if (!process.env.CRON_SECRET || auth !== 'Bearer ' + process.env.CRON_SECRET) return res.status(401).json({ error: 'Not allowed' });
  try { const out = { ...(await sweep()) }; try { out.ads_launched = await adsLaunchPending(); } catch (e) { console.error('ads pending', e.message); } return res.json(out); }
  catch (e) { console.error('cron-post-watch', e && e.message); return res.status(500).json({ error: 'sweep failed' }); }
}
