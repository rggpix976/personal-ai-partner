const db=()=>new Promise((resolve,reject)=>{
 const req=indexedDB.open('partner-push-binding',1);
 req.onupgradeneeded=()=>req.result.createObjectStore('local');
 req.onsuccess=()=>resolve(req.result);
 req.onerror=()=>reject(req.error);
});
async function run(mode,operation){
 const conn=await db();
 try{return await new Promise((resolve,reject)=>{
   const tx=conn.transaction('local',mode);
   const request=operation(tx.objectStore('local'));
   tx.oncomplete=()=>resolve(request.result);
   tx.onabort=()=>reject(tx.error);
   tx.onerror=()=>reject(tx.error);
 });}finally{conn.close();}
}
export const readBinding=()=>run('readonly',store=>store.get('binding'));
export const saveBinding=(value)=>run('readwrite',store=>store.put(value,'binding'));
export const clearBinding=()=>run('readwrite',store=>store.delete('binding'));
