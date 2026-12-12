import { initializeApp } from 'firebase/app';
import { getAuth,GoogleAuthProvider,signInWithPopup,signInWithRedirect,getRedirectResult,onAuthStateChanged,signOut,browserLocalPersistence,setPersistence } from 'firebase/auth';
import { getFirestore,doc,getDoc,collection,query,orderBy,limit,onSnapshot,setDoc,deleteDoc,serverTimestamp } from 'firebase/firestore';
import { getFunctions,httpsCallable } from 'firebase/functions';
import { getMessaging,getToken,deleteToken,isSupported,onMessage } from 'firebase/messaging';
import { readBinding,saveBinding,clearBinding } from './device.js';
import { idValid,matching,genericTitle,genericBody } from './push-contract.mjs';
const el=(id)=>document.getElementById(id), status=(value)=>{el('status').textContent=value;};
const signed=(allowed)=>{el('signin').hidden=allowed;el('chat').hidden=!allowed;el('settings').hidden=!allowed;};
const makeId=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');
const requested=new URL(location.href).searchParams.get('message');
const config=globalThis.PARTNER_CONFIG;
if(!config?.firebase?.projectId){ status('接続前のプレビューです。Googleログインと端末通知は、試験用Firebaseを設定したあとに有効になります。'); }
else { void start().catch(()=>status('接続の準備ができませんでした。ページを開き直してください。')); }
async function start(){
 const app=initializeApp(config.firebase), auth=getAuth(app), db=getFirestore(app), fun=getFunctions(app,config.functionsRegion||'asia-northeast1');
 const request=(name,data)=>httpsCallable(fun,name)(data);
 const manual=config.deliveryMode==='operator';
 const registration=(uid,deviceId)=>doc(db,'pilotManualDevices',uid,'devices',deviceId);
 const provider=new GoogleAuthProvider();
 await setPersistence(auth,browserLocalPersistence);
 let user=null,sub=null,revision=0,working=false,localEnabled=false,supported=false,reg=null,messaging=null;
 const pushUi=()=>{el('enable').disabled=working||!user||!supported||localEnabled;el('test').hidden=manual;el('test').disabled=manual||working||!user||!localEnabled;el('off').disabled=working||!user||!localEnabled;el('logout').disabled=working;};
 async function operation(fn){if(working)return;working=true;pushUi();try{await fn();}catch(err){status(err?.code==='functions/resource-exhausted'?'続けて送信できません。少し待ってから試してください。':'操作を完了できませんでした。もう一度お試しください。');}finally{working=false;pushUi();}}
 el('login').disabled=false;
 el('login').onclick=async()=>{
   el('login').disabled=true;
   try{await signInWithPopup(auth,provider);}
   catch(e){if(e?.code==='auth/popup-blocked'){try{await signInWithRedirect(auth,provider);return;}catch{}}
     status('Googleログインを完了できませんでした。');}
   finally{el('login').disabled=false;}
 };
 void getRedirectResult(auth).catch(()=>status('Googleログインを完了できませんでした。'));
 onAuthStateChanged(auth,async candidate=>{
   const turn=++revision;
   user=null;localEnabled=false;
   if(sub){sub();sub=null;}
   el('messages').replaceChildren();signed(false);pushUi();
   try{
     const binding=await readBinding().catch(()=>null);
     if(turn!==revision)return;
     if(binding&&binding.uid!==candidate?.uid)await clearBinding().catch(()=>{});
     if(!candidate||turn!==revision){if(!candidate)status('あなたのGoogleアカウントでログインしてください。');return;}
     const access=await getDoc(doc(db,'pilotUsers',candidate.uid));
     if(turn!==revision)return;
     if(!access.exists()){await signOut(auth);status('このGoogleアカウントは、まだ試験対象に登録されていません。');return;}
     user=candidate;
     signed(true);
     el('greeting').textContent=candidate.displayName?'おかえり、'+candidate.displayName+'さん':'おかえり';
     status('あなた専用のチャットです。');
     sub=onSnapshot(query(collection(db,'users',candidate.uid,'messages'),orderBy('createdAt','desc'),limit(40)),snap=>{
       if(turn!==revision)return;
       const rows=snap.docs.slice().reverse().map(d=>{
         const p=document.createElement('p');p.className='message';p.textContent=d.data().text||'';
         if(idValid(requested)&&d.id===requested){p.classList.add('highlight');p.id='selected-message';}
         return p;
       });
       el('messages').replaceChildren(...rows);
       document.getElementById('selected-message')?.scrollIntoView({block:'nearest'});
     },()=>status('チャットを読み込めませんでした。'));
     supported=Boolean(config.vapidKey&&await isSupported().catch(()=>false));
     if(turn!==revision)return;
     localEnabled=Boolean(binding?.uid===candidate.uid&&binding.enabled&&supported&&Notification.permission==='granted');
     pushUi();
     if(!supported)status('このブラウザでは通知の準備ができていません。対応ブラウザ、またはホーム画面に追加したアプリでお試しください。');
   }catch{if(turn===revision)status('このGoogleアカウントの試験アクセスを確認できませんでした。');}
 });
 async function getMessagingReady(){
   if(!reg)reg=await navigator.serviceWorker.register('/firebase-messaging-sw.js',{scope:'/'});
   const active=await navigator.serviceWorker.ready;
   if(!messaging){
     messaging=getMessaging(app);
     onMessage(messaging,async payload=>{
       try{
         const b=await readBinding(),d=payload.data;
         if(!matching(d,b)||b.uid!==user?.uid)return;
         await active.showNotification(genericTitle,{body:genericBody,tag:'partner-'+d.messageId,icon:'/icon.svg',data:{source:'partner-push',deviceId:d.deviceId,messageId:d.messageId}});
         status('この端末がテスト通知を受け取りました。');
       }catch{status('通知は受け取りましたが、表示を確認できませんでした。');}
     });
   }
   return active;
 }
 el('enable').onclick=()=>operation(async()=>{
   const owner=user;
   const permission=await Notification.requestPermission();
   if(permission!=='granted'){status('通知はオフのままです。');return;}
   if(!owner||auth.currentUser?.uid!==owner.uid)return;
   const active=await getMessagingReady();
   const token=await getToken(messaging,{vapidKey:config.vapidKey,serviceWorkerRegistration:active});
   if(!token||auth.currentUser?.uid!==owner.uid)throw new Error();
   const old=await readBinding();
   const deviceId=old?.uid===owner.uid&&idValid(old.deviceId)?old.deviceId:makeId();
   if(manual)await setDoc(registration(owner.uid,deviceId),{token,updatedAt:serverTimestamp()});
   else await request('registerPushDevice',{deviceId,token});
   if(auth.currentUser?.uid!==owner.uid)return;
   await saveBinding({uid:owner.uid,deviceId,enabled:true});
   localEnabled=true;status('この端末の通知をオンにしました。');
 });
 el('test').onclick=()=>operation(async()=>{
   const b=await readBinding();if(!b?.enabled||b.uid!==user?.uid)throw new Error();
   await getMessagingReady();
   const result=await request('sendPilotNotification',{deviceId:b.deviceId});
   status(result.data.sent?'通知を送信しました。通知欄からこのチャットを開けるか試してください。':'メッセージは保存しましたが、通知を送れませんでした。');
 });
 async function disable(){
   const b=await readBinding();
   await clearBinding();localEnabled=false;
   if(b?.uid!==user?.uid||!b?.deviceId)return;
   // Clear local display gate first; never show or open stale-account notifications.
   const result=await Promise.allSettled([manual?deleteDoc(registration(b.uid,b.deviceId)):request('removePushDevice',{deviceId:b.deviceId}),
     (async()=>{await getMessagingReady();return deleteToken(messaging);})()]);
   if(result.every(r=>r.status==='rejected'))throw new Error();
 }
 el('off').onclick=()=>operation(async()=>{await disable();status('この端末での通知をオフにしました。');});
 el('logout').onclick=()=>operation(async()=>{try{await disable();}finally{await signOut(auth);}});
}
