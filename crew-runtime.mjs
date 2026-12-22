// Studio Sound Artist Workspace crew runtime (from the Black Flag pilot handoff, Phase 2 scope).
import {createDeskArchive} from './desk-archive.mjs';
export const toolPaths={lil:'chat',engineer:'master',design:'generate-art',release:'generate-plan',social:'generate-ads',finance:'generate-forecast'};

// actAs: the artist's user id when a manager is working in that artist's account (everything then runs on the artist's
// account: their plan, their saved work, their files). The server decides what the manager may do (view / full control).
export function createCrewRuntime({client,userId,isOwnAccount,host,signal,actAs=null}){
  const accountId=actAs||userId;
  async function session(){
    if(signal.aborted||!isOwnAccount())throw Error('Open your own artist workspace.');
    const {data,error}=await client.auth.getSession();
    if(signal.aborted||!isOwnAccount()||error||data.session?.user.id!==userId)throw Error('Sign in to your Studio Sound artist account again.');
    return data.session;
  }
  async function api(path,body){
    const auth=await session();
    const r=await fetch('/api/'+path,{method:body===undefined?'GET':'POST',headers:{Authorization:'Bearer '+auth.access_token,'Content-Type':'application/json',...(actAs?{'X-Act-As':actAs}:{})},
      body:body===undefined?undefined:JSON.stringify(body),cache:'no-store',signal});
    const d=await r.json().catch(()=>({}));if(!r.ok){
      const error=Error(d.error==='not_enabled'?'This tool is unavailable on your Studio Sound account.':d.error||'Studio Sound could not complete this request.');
      if(path==='master'&&typeof d.job==='string')error.job=d.job;
      if(path.startsWith('master?job=')&&r.status===404)error.clearJob=true;
      throw error;
    }
    if(signal.aborted||!isOwnAccount())throw Error('The artist account changed.');
    return d;
  }
  // Save a file into the ARTIST's folder. bucket 'assets' -> { path, publicUrl }; 'mastering' -> { path }
  async function store(bucket,blob,{name,ext}){
    await session();
    let path,publicUrl=null;
    if(actAs){
      const s=await api('workspace-upload',{bucket,name,ext});
      const {error}=await client.storage.from(bucket).uploadToSignedUrl(s.path,s.token,blob,{contentType:blob.type||'application/octet-stream'});
      if(error)throw Error('The file couldn’t be uploaded'+(/size|large/i.test(error.message||'')?' (too large).':'. Try again.'));
      path=s.path;publicUrl=s.publicUrl||null;
    }else{
      path=bucket==='mastering'?accountId+'/'+crypto.randomUUID()+'/mix.'+ext:accountId+'/'+name;
      const {error}=await client.storage.from(bucket).upload(path,blob,{upsert:bucket==='assets',contentType:blob.type||'application/octet-stream'});
      if(error)throw Error('The file couldn’t be uploaded'+(/size|large/i.test(error.message||'')?' (too large).':'. Try again.'));
    }
    if(signal.aborted||!isOwnAccount())throw Error('The artist account changed.');
    if(bucket==='assets'&&!publicUrl)publicUrl=client.storage.from('assets').getPublicUrl(path).data.publicUrl;
    return {path,publicUrl};
  }
  async function run(id,ctx,input,progress){
    const {artist,song,date,direction}=ctx,brief=input.note?.trim()||direction;
    if(id==='lil'){const d=await api('chat',{messages:[{role:'user',content:'Artist: '+artist+'\nRelease: '+song+'\nRelease date: '+date+'\n'+input.note}],tool:'plan'});if(!d.reply)throw Error('The assistant returned no reply.');return {text:d.reply};}
    if(id==='design'){
      const d=await api('generate-art',{prompt:'Square release cover for '+song+' by '+artist+'. '+brief});
      const image=d.data?.[0]?.url;if(!/^data:image\/(png|jpeg|webp);base64,/.test(image||''))throw Error('No cover image was returned.');
      return {image};
    }
    if(id==='release')return {report:await api('generate-plan',{projectName:song,releaseDate:date,artistName:artist,details:brief,genre:input.genre||'',careerStage:'',city:'',budget:''})};
    if(id==='social')return {report:await api('generate-ads',{artist,title:song,releaseDate:date,status:date<new Date().toISOString().slice(0,10)?'out':'upcoming',
      platform:input.platform,vibe:brief+' Write for '+ctx.destination+'.',budgetMode:'recommend',goal:'streams'})};
    if(id==='finance'){
      const monthly=input.months;if(!Array.isArray(monthly)||monthly.length<2)throw Error('Enter at least two months of royalties.');
      if(typeof host.fcProject!=='function')throw Error('Open Earnings Forecast in Studio Sound to use the current forecast model.');
      const {stats,scenarios}=host.fcProject(monthly);
      return {report:await api('generate-forecast',{monthly:monthly.slice(-12),stats,scenarios,currency:'USD',genre:'',city:'',releasesPerYear:host.fcSongsPlanned?.()||0})};
    }
    if(id==='engineer'){
      let job=input.job;
      if(!job){
        const f=input.file;if(!f||!f.size||f.size>200*1048576||!(/\.(wav|aif|aiff|flac|mp3|m4a)$/i.test(f.name)))throw Error('Choose a WAV, AIFF, FLAC, MP3 or M4A file under 200 MB.');
        const enabled=await api('master');if(!enabled.enabled)throw Error('Mastering is unavailable on this Studio Sound account.');
        const ext=f.name.split('.').pop().toLowerCase();
        progress('Uploading your mix');let path;try{({path}=await store('mastering',f,{ext}));}catch(e){throw Error('The mix could not be uploaded.');}
        const d=await api('master',{action:'start',input_path:path,file_name:f.name,style:'balanced',loudness:'standard',strength:1});
        if(!d.job)throw Error('Mastering did not return a job.');job=d.job;progress('Mastering preview queued',job);
      }
      for(let i=0;i<80;i++){
        const d=await api('master?job='+encodeURIComponent(job));
        if(d.status==='done'){if(!/^https:\/\//.test(d.preview_url||''))throw Error('This preview is unavailable.');return {audio:d.preview_url,masterJob:job};}
        if(d.status==='failed')throw Object.assign(Error(d.error||'Mastering failed. Choose a mix to try again.'),{clearJob:true});
        progress('Mastering preview · '+(d.status||'queued'),job);
        await new Promise(resolve=>setTimeout(resolve,3000));
      }
      throw Error('The preview is still processing. Check the same job again.');
    }
    throw Error('Unknown team tool.');
  }
  async function merch(imageData,productType,color,title,send){
    if(!/^data:image\/(png|jpeg|webp);base64,/.test(imageData||''))throw Error('Choose artwork for this mockup.');
    if(imageData.length>4*1024*1024)throw Error('Use artwork smaller than 3 MB.');
    if(send){
      const reply=await api('zliing-send',{imageData,productType,color,title});
      if(!reply.ok)throw Error('The Zliing draft was not confirmed.');
      return {sent:true,next:reply.approved_seller?'https://zliing.com/#products':reply.has_account?'https://zliing.com/#seller':'https://zliing.com/#signin'};
    }
    const reply=await api('generate-merch',{imageData,productType,color,prompt:title});
    const image=reply.data?.[0]?.url;
    if(!/^data:image\/(png|jpeg|webp);base64,/.test(image||''))throw Error('No mockup image was returned.');
    return {image,productType,color,title};
  }
  async function lyricCover(image,title){
    await session();
    const field=host.document.getElementById('lv-title');
    if(!field||typeof host.lvLoadBg!=='function'||typeof host.switchTool!=='function')throw Error('Open Lyric Video Creator in Studio Sound.');
    if(field.value.trim()&&field.value.trim()!==title)throw Error('Finish or clear the other lyric-video draft in Studio Sound first.');
    const blob=await (await fetch(image,{signal})).blob();
    await session();field.value=title;host.lvLoadBg({files:[new File([blob],'release-cover.'+(blob.type.split('/')[1]||'png'),{type:blob.type})]});
    host.switchTool('lyric',null);
  }
  const youtube = {
    report: () => api('youtube-connect'),
    publish: body => api('workspace-youtube',body),
    status: () => api('workspace-youtube'),
    openReport: () => { if (!signal.aborted && isOwnAccount()) host.switchTool('report',null); },
    // Lyric Video and Ad Kit videos saved to My Assets, newest first (only public storage links on this Supabase project)
    async videos(){
      await session();
      const {data,error}=await client.from('assets').select('name,tool,data,created_at').eq('user_id',accountId).order('created_at',{ascending:false}).limit(80);
      if(error)throw Error('Your saved videos couldn’t be loaded.');
      if(signal.aborted||!isOwnAccount())throw Error('The artist account changed.');
      let base='';try{base=new URL(client.supabaseUrl||client.storageUrl||'').origin;}catch{}
      const out=[];
      for(const a of data||[]){
        const url=a?.data?.videoUrl;if(typeof url!=='string')continue;
        let u;try{u=new URL(url);}catch{continue;}
        if(u.protocol!=='https:'||(base&&u.origin!==base)||!u.pathname.includes('/storage/v1/object/public/assets/'))continue;
        const ext=/\.webm$/i.test(u.pathname)?'webm':'mp4';
        out.push({name:String(a.name||'StudioSound video').slice(0,100),tool:String(a.tool||'Video'),url:u.href,ext,shape:a.data.shape==='wide'?'wide':a.data.shape==='vertical'?'vertical':null,seconds:Number.isFinite(a.data.seconds)?a.data.seconds:null});
        if(out.length>=20)break;
      }
      return out;
    }
  };
  // Release runs ("Hey Lil Stoppp…"): files the run makes go to the artist's own public assets folder
  const files = {
    async put(blob, name){
      const clean=String(name).replace(/[^A-Za-z0-9_./-]/g,'').replace(/\.\.+/g,'.').replace(/^\/+/,'').slice(0,120);
      if(!clean)throw Error('Bad file name.');
      return (await store('assets',blob,{name:clean})).publicUrl;
    }
  };
  const master = { download:(job,format='wav24')=>api('master',{action:'download',job,format}) };
  const command = body => body===undefined?api('workspace-command'):api('workspace-command',body);
  // Lyric Video Creator, hands-free: Auto-Lyrics, then a silent real-time render saved to My Assets
  async function lyricVideo(opts){
    await session();
    if(typeof host.lvAutoMake!=='function')throw Error('Reload Studio Sound to use the Lyric Video Creator here.');
    const r=await host.lvAutoMake(opts);
    if(signal.aborted||!isOwnAccount())throw Error('The artist account changed.');
    return r;
  }
  // Daily clip drops: a clip cut in the browser -> the artist's own public assets folder (bundle.social fetches it from there)
  const clips = {
    async upload(blob, name){
      const type=String(blob.type||'').split(';')[0],ext=type==='video/webm'?'webm':'mp4';
      const file=blob.type===type?blob:new Blob([blob],{type:type||'video/mp4'});
      return (await store('assets',file,{name:String(name).replace(/[^A-Za-z0-9_-]/g,'').slice(0,80)+'.'+ext})).publicUrl;
    },
    // a photo or video picked on the artist's phone or computer, for a release post -> public link bundle.social can fetch
    async media(file){
      const type=String(file&&file.type||'').toLowerCase(),ext={'image/jpeg':'jpg','image/png':'png','video/mp4':'mp4','video/quicktime':'mov'}[type];
      if(!ext)throw Error('Use a JPG or PNG photo, or an MP4 or MOV video.');
      if(file.size>250*1024*1024)throw Error('That file is over 250 MB. Use a shorter or smaller video.');
      return (await store('assets',file,{name:'post-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,6)+'.'+ext})).publicUrl;
    }
  };
  // Phase 2 (Studio Sound): crew tools, merch, saved desk results, room sync and Zliing orders.
  // YouTube uploads: api/workspace-youtube (Dev's desk). Crew inbox, voice, Google Calendar and social posting (bundle.social) are live.
  // Carmen: a distributor CSV/Excel report or an earnings screenshot -> monthly totals (Earnings Forecast's own reader)
  async function readEarnings(file){
    await session();
    if(typeof host.fcReadFileMonths!=='function')throw Error('Open Earnings Forecast in Studio Sound to read earnings files.');
    const r=await host.fcReadFileMonths(file);
    if(signal.aborted||!isOwnAccount())throw Error('The artist account changed.');
    return {months:(r.months||[]).filter(m=>/^\d{4}-(0[1-9]|1[0-2])$/.test(m.month)&&Number.isFinite(m.amount)&&m.amount>=0),currency:r.currency||'USD',note:r.note||''};
  }
  // Jules: the numbers read from the artist's latest Song Report Card (Spotify for Artists, distributor dashboards)
  async function lastReportCard(){
    await session();
    const {data,error}=await client.from('assets').select('name,data,created_at').eq('user_id',accountId).eq('tool','Report Card').order('created_at',{ascending:false}).limit(1);
    if(error)throw Error('Your Report Card couldn’t be loaded.');
    if(signal.aborted||!isOwnAccount())throw Error('The artist account changed.');
    const a=(data||[])[0];if(!a?.data?.metrics)return null;
    return {name:String(a.name||'Song Report Card'),when:String(a.created_at||'').slice(0,10),metrics:a.data.metrics};
  }
  // A&R Check on a song dropped on Lil's desk: upload to the private mastering folder, then the same four steps the Studio Assistant runs
  async function arCheck(file,meta={},progress=()=>{}){
    const ext=(file.name.match(/\.(wav|aiff?|flac|mp3|m4a)$/i)||[,'mp3'])[1].toLowerCase();
    progress('Uploading your song for the A&R Check…');const {path}=await store('mastering',file,{ext});
    progress('Listening (about a minute)…');const a=await api('ar-check',{action:'analyze',path,title:meta.title||'',artist:meta.artist||''});
    const ly=await api('ar-check',{action:'lyrics',token:a.token}).catch(()=>({}));
    progress('Checking the lane and the hook…');const li=await api('ar-check',{action:'listen',token:a.token}).catch(()=>({}));
    progress('Writing your notes…');
    const rv=await api('ar-check',{action:'review',token:a.token,metrics:a.metrics,lyrics:{text:ly.text||'',first_vocal:ly.first_vocal},vibe:li.vibe||null,scene:li.scene||null,genreScene:li.genreScene||null,title:meta.title||'',artist:meta.artist||''});
    return rv.review||{};
  }
  // a crew result also goes to the artist's My Assets (same as making it in the tool itself), so it's never only on a desk
  async function keep(tool,name,image,data){
    if(signal.aborted||!isOwnAccount()||typeof host.saveAsset!=='function')return null;
    return host.saveAsset(tool,String(name||tool).slice(0,120),image||null,data||null);
  }
  return {keep,arCheck,orders:()=>api('workspace-zliing'),stats:()=>api('release-watch'),readEarnings,lastReportCard,run,merch,lyricCover,youtube,inbox:body=>api('workspace-inbox',body),posts:body=>api('workspace-posts',body),ads:body=>api('ads',body),clips,files,master,command,lyricVideo,voice:body=>api('workspace-voice',body),archive:createDeskArchive(client,userId,session),room:body=>api('workspace-room',body),calendar:(body,week=0)=>api('workspace-calendar?week='+week,body)};
}
