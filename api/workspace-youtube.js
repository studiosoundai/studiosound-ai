import { youtubeLive } from './_post-notify.js';
import {randomBytes,createHash} from 'node:crypto';
import {workspaceAccess,canAct} from './workspace.js';
import {db} from './_watch.js';
import {lock,unlock,myChannel,refreshAccess,SCOPES,baseUrl} from './_youtube.js';
import {uploadScope,metadata,rangeFor,nextByte,fail} from './_youtube-upload.js';

// Artist Workspace: Dev's YouTube desk (from the Black Flag pilot handoff).
// GET                                  -> { enabled, revenueEnabled, receipts }
// POST { action:'authorize' }          -> { url } Google consent for video uploads on the connected channel
// POST { action:'authorizeRevenue' }   -> { url } optional: estimated revenue (monetized channels)
// POST { action:'begin'|'check'|'chunk', id, channel, ... } -> resumable upload, 1 MB chunks, the artist approves each upload
// POST { action:'revenue' }            -> { amount, currency, startDate, endDate }
// GET ?state=&code=                    -> Google returns here after consent
//
// Who: the account owner of a workspace account (workspaceAccess: Premium/founder + pilot list). A full-control manager can
// publish to the channel the artist connected; connecting Google and revenue access stay with the artist.
// The channel must already be connected in the Song Report Card (youtube_links). Same Google OAuth client as analytics.
// Setup: run sql/workspace-youtube.sql; in Google Cloud add the redirect URI <origin>/api/workspace-youtube and the
// youtube.upload scope; while the app is in testing, add the artist's Google account as a test user.
// Env: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, YT_TOKEN_KEY (via _youtube.js), optional SS_YOUTUBE_ORIGIN.

const monetaryScope='https://www.googleapis.com/auth/yt-analytics-monetary.readonly';
// Revenue access stays off until Google approves the monetary scope (it's left out of the first OAuth review).
const revenueOn=()=>process.env.YT_REVENUE_ENABLED==='true';
const returning = {Prefer:'return=representation'};
const origin = req => { try { if (process.env.SS_YOUTUBE_ORIGIN) return new URL(process.env.SS_YOUTUBE_ORIGIN).origin; } catch {} return baseUrl(req); };
const callback = req => origin(req)+'/api/workspace-youtube';
const byOwner = uid => 'youtube_links?user_id=eq.'+encodeURIComponent(uid);
const uploads = uid => 'workspace_youtube_uploads?owner_id=eq.'+encodeURIComponent(uid);
const cookieName = 'ss_youtube_publish_flow';
function cookie(res,value,age) {
  res.setHeader('Set-Cookie',cookieName+'='+value+'; HttpOnly; Secure; SameSite=Lax; Path=/api/workspace-youtube; Max-Age='+age);
}
const esc = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function page(res,status,title,text) {
  res.status(status);
  res.setHeader('Content-Type','text/html; charset=utf-8');
  return res.send('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>StudioSound · YouTube</title>'+
    '<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#07080c;color:#e9edf5;font-family:system-ui,sans-serif">'+
    '<div style="max-width:420px;padding:32px;text-align:center"><div style="color:#00ffd1;font-weight:800;letter-spacing:.08em;font-size:12px">STUDIOSOUND.AI</div>'+
    '<h1 style="font-size:22px;margin:14px 0 8px">'+esc(title)+'</h1><p style="color:#9aa3b5;line-height:1.5">'+esc(text)+'</p></div></body>');
}
async function consent(req,res) {
  const sealed = (req.headers.cookie||'').split(';').map(s=>s.trim()).find(s=>s.startsWith(cookieName+'='))?.slice(cookieName.length+1);
  if (!sealed) fail('Start YouTube authorization again from Dev’s desk.');
  let flow;
  try {flow=JSON.parse(unlock(sealed));} catch {fail('Start a new authorization from Dev’s desk.');}
  cookie(res,'',0);
  if (!flow || flow.expires < Date.now() || flow.state !== req.query.state || !flow.uid) fail('Authorization expired. Open Dev’s desk and try again.');
  if (req.query.error || !req.query.code) fail('Publishing permission was not granted.');
  const token = await fetch('https://oauth2.googleapis.com/token',{method:'POST',body:new URLSearchParams({
    client_id:process.env.GOOGLE_CLIENT_ID,client_secret:process.env.GOOGLE_CLIENT_SECRET,redirect_uri:flow.redirect,
    code:req.query.code,code_verifier:flow.verifier,grant_type:'authorization_code'
  })});
  const grant = await token.json().catch(()=>({}));
  if (!token.ok || !grant.refresh_token || !flow.scopes.every(s=>String(grant.scope).split(' ').includes(s))) fail('Tick every box on Google’s screen (analytics and video upload) for the connected channel.');
  const channel=await myChannel(grant.access_token);
  if (!channel || channel.id!==flow.channel) fail('Choose the same YouTube channel shown in Dev’s desk.');
  const granted=String(grant.scope).split(' ');
  const changed=await db(byOwner(flow.uid)+'&channel_id=eq.'+encodeURIComponent(channel.id)+'&select=channel_id',{method:'PATCH',headers:returning,body:{refresh_token:lock(grant.refresh_token),workspace_upload_channel:granted.includes(uploadScope)?channel.id:null,workspace_revenue_channel:granted.includes(monetaryScope)?channel.id:null}});
  if (!changed || !changed.length) fail('The connected channel changed. Start again from Dev’s desk.');
  return page(res,200,'YouTube access updated','Close this tab, go back to Dev’s desk and choose Refresh status.');
}
async function getAccess(link) {
  const grant=await refreshAccess(unlock(link.refresh_token));
  if (!grant || !grant.access_token) fail('Reconnect YouTube from Dev’s desk.',409);
  const channel=await myChannel(grant.access_token);
  if (channel?.id!==link.channel_id) fail('Reconnect the selected YouTube channel.',409);
  return grant.access_token;
}
function receipt(row) {
  return {id:row.id,title:row.payload.snippet.title,videoId:row.video_id,privacy:row.privacy,publishAt:row.publish_at};
}
async function upload(req,res,uid,link) {
  const b=req.body;
  if (!link || link.workspace_upload_channel!==link.channel_id || b.channel!==link.channel_id) fail('Enable publishing for the channel shown in Dev’s desk.',409);
  if (!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(b.id)) fail('Invalid upload identifier.');
  const target=uploads(uid)+'&id=eq.'+b.id+'&channel_id=eq.'+encodeURIComponent(link.channel_id);
  let [row]=await db(target);
  if (b.action==='begin' && !row) {
    const spec=metadata(b);
    const access=await getAccess(link);
    const payload={...spec,size:b.size,mime:b.mime};
    const init=await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',{method:'POST',headers:{
      Authorization:'Bearer '+access,'Content-Type':'application/json','X-Upload-Content-Type':b.mime,'X-Upload-Content-Length':String(b.size)
    },body:JSON.stringify(spec),redirect:'error'});
    const location=init.headers.get('location');
    if (!init.ok || !location) {
      const why=await init.json().catch(()=>null), reason=why?.error?.errors?.[0]?.reason||'';
      if (/quota/i.test(reason)) fail('YouTube’s daily upload limit for StudioSound is used up. Try again tomorrow.',429);
      if (/uploadLimitExceeded/i.test(reason)) fail('This channel hit YouTube’s upload limit for today. Try again tomorrow.',429);
      fail('YouTube could not start the upload. Check channel access and try again.',502);
    }
    const url=new URL(location);
    if (url.protocol!=='https:' || !(url.hostname==='googleapis.com'||url.hostname.endsWith('.googleapis.com'))) fail('Unexpected upload destination.',502);
    await db('workspace_youtube_uploads?on_conflict=owner_id,id',{method:'POST',headers:{Prefer:'resolution=ignore-duplicates'},body:{owner_id:uid,id:b.id,channel_id:link.channel_id,payload,session_secret:lock(location)}});
    [row]=await db(target);
  }
  if (!row) fail('No matching upload was found.',404);
  if (row.video_id) return res.json(receipt(row));
  const total=row.payload.size;
  if (b.action==='begin' && (total!==b.size || row.payload.snippet.title!==String(b.title||'').trim())) fail('Start a new upload for this file.',409);
  const chunk=b.action==='chunk'?rangeFor(b.data,b.offset,total):null;
  const google=await fetch(unlock(row.session_secret),{method:'PUT',headers:{'Content-Type':row.payload.mime,'Content-Range':chunk?.range||'bytes */'+total},body:chunk?.bytes||Buffer.alloc(0),redirect:'manual',signal:AbortSignal.timeout(40000)});
  if (google.status===308) return res.json({offset:nextByte(google.headers.get('range'))});
  if (google.status===404 || google.status===410) fail('The upload session expired. Check YouTube Studio before starting another upload.',410);
  if (!google.ok) fail('Transfer paused. Resume the same upload to continue.',502);
  const video=await google.json();
  if (!/^[\w-]{11}$/.test(video.id) || video.snippet?.channelId!==link.channel_id) fail('YouTube has not confirmed the video on this channel yet.',502);
  const body={video_id:video.id,privacy:video.status?.privacyStatus||null,publish_at:video.status?.publishAt||null,session_secret:null};
  await db(target,{method:'PATCH',body});
  try { await youtubeLive(uid, video.id, row.payload.snippet.title, body.privacy); } catch (e) {}   // "email me the link when it's up"
  return res.json(receipt({...row,...body}));
}
export default async function handler(req,res) {
  res.setHeader('Cache-Control','private, no-store');
  res.setHeader('Referrer-Policy','no-referrer');
  if (req.method==='GET' && req.query?.state) {
    try { return await consent(req,res); }
    catch (e) {
      console.error('workspace-youtube consent', e && e.message);
      return page(res,e.safeForArtist?400:503,'YouTube wasn’t connected',e.safeForArtist?e.message:'Something went wrong with Google. Try again from Dev’s desk.');
    }
  }
  try {
    const access=await workspaceAccess(req);
    if (!access.ok) fail(access.reason==='signin'?'Sign in to StudioSound again.':'YouTube publishing is part of the Artist Workspace pilot.',access.status||403);
    if (access.actingAs && req.method!=='GET' && !(canAct(access) && ['begin','chunk'].includes(req.body?.action))) fail(canAct(access)?'Only the artist can connect Google or turn on revenue access.':'Your manager access is view only. Ask the artist for full control to publish.',403);
    const uid=access.accountId;
    const [link]=await db(byOwner(uid)+'&select=channel_id,channel_title,workspace_upload_channel,workspace_revenue_channel,refresh_token')||[];
    if (req.method==='GET') {
      const rows=link?await db(uploads(uid)+'&channel_id=eq.'+encodeURIComponent(link.channel_id)+'&video_id=not.is.null&order=created_at.desc&limit=5'):[];
      return res.json({enabled:!!link&&link.workspace_upload_channel===link.channel_id,revenueAvailable:revenueOn(),revenueEnabled:revenueOn()&&!!link&&link.workspace_revenue_channel===link.channel_id,receipts:(rows||[]).map(receipt)});
    }
    if (req.method!=='POST') fail('Unsupported method.',405);
    if (['revenue','authorizeRevenue'].includes(req.body?.action) && !revenueOn()) fail('YouTube revenue isn’t available yet.',403);
    if (req.body?.action==='revenue') {
      if (!link||link.workspace_revenue_channel!==link.channel_id) fail('Connect revenue access in Carmen’s desk.',403);
      const token=await getAccess(link);
      const day=offset=>new Date(Date.now()-offset*86400000).toISOString().slice(0,10);
      const startDate=day(30),endDate=day(3);
      const query=new URLSearchParams({ids:'channel==MINE',startDate,endDate,metrics:'estimatedRevenue',currency:'USD'});
      const response=await fetch('https://youtubeanalytics.googleapis.com/v2/reports?'+query,{headers:{Authorization:'Bearer '+token}});
      if (!response.ok) fail('YouTube revenue is unavailable. Check monetization and channel permissions.',403);
      const data=await response.json();
      return res.json({amount:data.rows?.[0]?.[0]??null,currency:'USD',startDate,endDate});
    }
    if (['authorize','authorizeRevenue'].includes(req.body?.action)) {
      if (!link) fail('Connect your channel in the Song Report Card first.');
      if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) fail('Google isn’t set up on this StudioSound site yet.',503);
      const scopes=[...SCOPES];
      if (req.body.action==='authorize'||link.workspace_upload_channel===link.channel_id) scopes.push(uploadScope);
      if (revenueOn() && (req.body.action==='authorizeRevenue'||link.workspace_revenue_channel===link.channel_id)) scopes.push(monetaryScope);
      const state=randomBytes(32).toString('base64url'),verifier=randomBytes(48).toString('base64url'),redirect=callback(req);
      cookie(res,lock(JSON.stringify({uid,channel:link.channel_id,state,verifier,scopes,redirect,expires:Date.now()+600000})),600);
      const params=new URLSearchParams({client_id:process.env.GOOGLE_CLIENT_ID,redirect_uri:redirect,response_type:'code',scope:scopes.join(' '),access_type:'offline',prompt:'consent',include_granted_scopes:'true',state,code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'});
      return res.json({url:'https://accounts.google.com/o/oauth2/v2/auth?'+params});
    }
    if (['begin','check','chunk'].includes(req.body?.action)) return await upload(req,res,uid,link);
    fail('Unknown action.');
  } catch (e) {
    const known=e.safeForArtist===true && Number.isInteger(e.status)&&e.status>=400&&e.status<=599;
    if (!known) console.error('workspace-youtube', e && e.message);
    return res.status(known?e.status:503).json({error:known?e.message:'YouTube is unavailable. Check setup or reconnect in the Song Report Card.'});
  }
}
