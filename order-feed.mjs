// Mount once per signed-in workspace. The current authenticated user comes from the host session.
export function watchSellerOrders({load,current,publish,interval=60000,doc=document}){
  let stopped=false,running=false;
  async function refresh(){
    if(stopped||running||doc.hidden||!current())return;
    running=true;
    try{
      const snapshot=await load();
      if(!stopped&&current())publish(snapshot);
    }catch(error){if(!stopped&&current())publish({error:error.message});}
    finally{running=false;}
  }
  const timer=setInterval(refresh,interval);
  doc.addEventListener('visibilitychange',refresh);void refresh();
  return ()=>{stopped=true;clearInterval(timer);doc.removeEventListener('visibilitychange',refresh);};
}
