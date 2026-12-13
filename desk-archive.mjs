const roles=new Set(['fox','lil','design','release','engineer','social','finance','merch']);
export function createDeskArchive(client,userId,session){
  async function directory(release,role){
    if(!roles.has(role))throw Error('Unknown studio desk.');
    await session();
    const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(release));
    const key=Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
    return [userId,key,role].join('/');
  }
  const bucket=()=>client.storage.from('workspace-results');
  return {
    async attach(blob){
      await session();const path=userId+'/'+crypto.randomUUID()+'.jpg';
      const {error}=await client.storage.from('workspace-post-media').upload(path,blob,{upsert:false,contentType:'image/jpeg'});
      if(error)throw Error('Could not attach the cover. Try again.');return path;
    },
    async claim(release,role){
      const folder=await directory(release,role);
      const path=folder.slice(0,folder.lastIndexOf('/'))+'/run-claims/'+role+'.json';
      const body=new Blob([JSON.stringify({startedAt:new Date().toISOString()})],{type:'application/json'});
      const {error}=await bucket().upload(path,body,{upsert:false,contentType:'application/json'});
      if(!error)return true;
      if(Number(error.statusCode)===409||error.error==='Duplicate'||/already exists/i.test(error.message||''))return false;
      throw Error('The studio could not reserve this task. Try again.');
    },
    async save(release,role,record){
      const path=await directory(release,role),body=new Blob([JSON.stringify(record)],{type:'application/json'});
      if(body.size>16777216)throw Error('This result exceeds the 16 MB archive limit.');
      const name=Date.now()+'-'+crypto.randomUUID()+'.json';
      const {error}=await bucket().upload(path+'/'+name,body,{upsert:false,contentType:'application/json'});
      if(error)throw Error('Could not save this result in Studio Sound.');
    },
    async load(release,role){
      const path=await directory(release,role);
      const {data,error}=await bucket().list(path,{limit:1,sortBy:{column:'created_at',order:'desc'}});
      if(error)throw Error('Could not load saved work.');
      if(!data?.length)return null;
      const object=await bucket().download(path+'/'+data[0].name);
      if(object.error)throw Error('Could not load saved work.');
      const record=JSON.parse(await object.data.text());await session();return record;
    }
  };
}
