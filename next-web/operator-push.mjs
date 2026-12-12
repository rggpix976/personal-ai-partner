
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
const project=process.env.PARTNER_PILOT_PROJECT||'';
if(!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project)){
 console.error('Set PARTNER_PILOT_PROJECT to your dedicated Firebase test project ID.');
 process.exit(1);
}
const root='https://firestore.googleapis.com/v1/projects/'+project+'/databases/(default)/documents';
const [mode,uid,deviceId]=process.argv.slice(2);
const validMode=(mode==='devices'&&deviceId===undefined)||(mode==='send'&&/^[a-f0-9]{32}$/.test(deviceId||''));
if(!validMode||!/^[A-Za-z0-9_-]{1,128}$/.test(uid||'')){
 console.error('Usage: node operator-push.mjs devices <uid> | send <uid> <device-id>');
 process.exit(1);
}
try{
 const access=execFileSync('gcloud',['auth','print-access-token','--quiet'],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
 if(!access)throw new Error('Google authorization required');
 async function call(url,body){
   const response=await fetch(url,{method:body===undefined?'GET':'POST',headers:{Authorization:'Bearer '+access,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
   if(!response.ok)throw new Error(new URL(url).hostname+' returned HTTP '+response.status);
   return await response.json();
 }
 await call(root+'/pilotUsers/'+uid);
 const collection=root+'/pilotManualDevices/'+uid+'/devices';
 if(mode==='devices'){
   const docs=(await call(collection+'?pageSize=20')).documents||[];
   const ids=docs.map(d=>d.name.split('/').at(-1)).filter(id=>/^[a-f0-9]{32}$/.test(id));
   console.log(ids.length?ids.join('\n'):'No registered test devices.');
 } else {
   const device=await call(collection+'/'+deviceId);
   const token=device.fields?.token?.stringValue||'';
   if(token.length<32||token.length>4096||!/^[A-Za-z0-9:_-]+$/.test(token))throw new Error('Invalid device registration');
   const messageId=randomBytes(16).toString('hex');
   await call(root+'/users/'+uid+'/messages?documentId='+messageId,{
     fields:{text:{stringValue:'\u901a\u77e5\u304b\u3089\u3001\u3044\u3064\u3082\u306e\u30c1\u30e3\u30c3\u30c8\u306b\u623b\u3063\u3066\u3053\u308c\u305f\u306d\u3002'},kind:{stringValue:'pilot_test'},createdAt:{timestampValue:new Date().toISOString()}}
   });
   await call('https://fcm.googleapis.com/v1/projects/'+project+'/messages:send',{
     message:{token,data:{kind:'partner_chat',deviceId,messageId},webpush:{headers:{TTL:'300',Urgency:'high'}}}
   });
   console.log('FCM accepted one fixed test push.');
 }
}catch(error){console.error('Pilot operation stopped: '+error.message);process.exitCode=1;}
