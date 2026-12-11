const {onCall,HttpsError}=require('firebase-functions/v2/https');
const {initializeApp}=require('firebase-admin/app');
const {getFirestore,FieldValue,Timestamp}=require('firebase-admin/firestore');
const {getMessaging}=require('firebase-admin/messaging');
const {validId,validToken,googleVerified,pushData,newId}=require('./contract.cjs');
initializeApp();
const db=getFirestore(), opts={region:'asia-northeast1',maxInstances:2};
async function pilot(request){
 if(!googleVerified(request.auth))throw new HttpsError('unauthenticated','Google sign-in required.');
 const uid=request.auth.uid;
 if(!(await db.doc('pilotUsers/'+uid).get()).exists)throw new HttpsError('permission-denied','Pilot only.');
 return db.collection('users').doc(uid);
}
function deviceRef(user,data){
 if(!validId(data?.deviceId))throw new HttpsError('invalid-argument','Invalid device.');
 return user.collection('devices').doc(data.deviceId);
}
exports.registerPushDevice=onCall(opts,async req=>{
 const user=await pilot(req),ref=deviceRef(user,req.data);
 if(!validToken(req.data?.token))throw new HttpsError('invalid-argument','Invalid subscription.');
 await db.runTransaction(async tx=>{
   const list=await tx.get(user.collection('devices').limit(6));
   if(list.size>=5&&!list.docs.some(d=>d.id===ref.id))throw new HttpsError('resource-exhausted','Device limit reached.');
   tx.set(ref,{token:req.data.token,updatedAt:FieldValue.serverTimestamp()});
 });
 return {enabled:true};
});
exports.removePushDevice=onCall(opts,async req=>{
 const user=await pilot(req);await deviceRef(user,req.data).delete();return {enabled:false};
});
exports.sendPilotNotification=onCall(opts,async req=>{
 const user=await pilot(req),dev=deviceRef(user,req.data),rate=user.collection('internal').doc('pilotRate');
 const msg=user.collection('messages').doc(newId());
 const token=await db.runTransaction(async tx=>{
   const [limit,device]=await Promise.all([tx.get(rate),tx.get(dev)]);
   if(!device.exists)throw new HttpsError('failed-precondition','This device is not enrolled.');
   const last=limit.data()?.last?.toMillis()||0, now=Date.now(), day=new Date(now).toISOString().slice(0,10);
   const sent=limit.data()?.day===day?(limit.data().count||0):0;
   if(now-last<60000||sent>=10)throw new HttpsError('resource-exhausted','Pilot send limit.');
   tx.set(rate,{last:Timestamp.fromMillis(now),day,count:sent+1});
   tx.create(msg,{text:'通知から、ちゃんとこのチャットに戻ってこれたね。',kind:'pilot_test',createdAt:FieldValue.serverTimestamp()});
   return device.data().token;
 });
 try{
   await getMessaging().send({token,data:pushData(dev.id,msg.id),webpush:{headers:{TTL:'900',Urgency:'high'}}});
   return {sent:true};
 }catch(error){
   if(error?.code==='messaging/registration-token-not-registered'){
     await db.runTransaction(async tx=>{const d=await tx.get(dev);if(d.data()?.token===token)tx.delete(dev);});
   }
   return {sent:false};
 }
});
