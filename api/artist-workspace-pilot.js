// Place in Studio Sound's api/ directory beside its existing _usage.js.
import { resolveAccount, planOf, isFounder } from './_usage.js';

const reportUrl='https://dupyinyjahkuykzjckwx.supabase.co/functions/v1/studio-sound-artist-page';
export default async function handler(req,res) {
  res.setHeader('Cache-Control','private, no-store');
  if (req.method!=='GET') { res.setHeader('Allow','GET'); return res.status(405).json({error:'method'}); }
  try {
    if(req.query?.view==='public'){
      const r=await fetch(reportUrl+'?view=public',{redirect:'error',signal:AbortSignal.timeout(10000)});
      if(r.ok)res.setHeader('Cache-Control','public, max-age=300');
      return res.status(r.status).json(await r.json());
    }
    const account=await resolveAccount(req);
    if(!account.ok) return res.status(account.status||401).json({error:'sign_in'});
    if(account.actingAs) return res.status(403).json({error:'artist_owner_required'});
    // Founder accounts (FOUNDER_EMAILS) count as Premium here, the same as everywhere else in StudioSound.
    if(!isFounder(account.user?.email) && await planOf(account.accountId)!=='premium') return res.status(403).json({error:'premium'});
    const response=await fetch(reportUrl,{headers:{Authorization:req.headers.authorization},redirect:'error',
      signal:AbortSignal.timeout(20000),cache:'no-store'});
    const body=await response.json();
    if(response.ok && process.env.STOP_ONE_WORLD_URL){
      const world=URL.canParse(process.env.STOP_ONE_WORLD_URL)?new URL(process.env.STOP_ONE_WORLD_URL):null;
      if(world?.protocol==='https:' && !world.username && !world.password)body.worldUrl=world.href;
    }
    return res.status(response.status).json(body);
  } catch { return res.status(503).json({error:'unavailable'}); }
}
