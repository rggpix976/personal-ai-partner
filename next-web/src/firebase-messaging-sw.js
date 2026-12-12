import { initializeApp } from 'firebase/app';
import { getMessaging,onBackgroundMessage } from 'firebase/messaging/sw';
import { readBinding } from './device.js';
import { matching,route,genericTitle,genericBody } from './push-contract.mjs';
self.addEventListener('install',event=>event.waitUntil(self.skipWaiting()));
self.addEventListener('activate',event=>event.waitUntil(self.clients.claim()));
// Register before Messaging so this worker owns notification click routing.
self.addEventListener('notificationclick',event=>{
 if(event.notification.data?.source!=='partner-push')return;
 event.stopImmediatePropagation();
 event.notification.close();
 event.waitUntil((async()=>{
   try{
     const b=await readBinding();
     const {deviceId,messageId}=event.notification.data;
     if(!matching({kind:'partner_chat',deviceId,messageId},b))return;
     const dest=new URL(route(messageId),self.location.origin).href;
     const windows=await self.clients.matchAll({type:'window',includeUncontrolled:true}).catch(()=>[]);
     for(const client of windows){
       const url=new URL(client.url);
       if(url.origin!==self.location.origin||url.pathname!=='/')continue;
       // Android can hand back a custom tab that no longer supports navigate().
       try{
         const opened=client.url===dest?client:await client.navigate(dest);
         if(opened){await opened.focus();return;}
       }catch{/* Try opening a normal browser window below. */}
     }
     const opened=await self.clients.openWindow(dest);
     if(opened?.focus)await opened.focus().catch(()=>{});
   }catch{/* No navigation on a stale or invalid subscription. */}
 })());
});
importScripts('/firebase-config.js');
if(self.PARTNER_CONFIG?.firebase){
 const messaging=getMessaging(initializeApp(self.PARTNER_CONFIG.firebase));
 onBackgroundMessage(messaging,async payload=>{
   try{
     const b=await readBinding(), data=payload.data;
     if(!matching(data,b))return;
     await self.registration.showNotification(genericTitle,{body:genericBody,tag:'partner-'+data.messageId,icon:'/icon.svg',data:{source:'partner-push',deviceId:data.deviceId,messageId:data.messageId}});
   }catch{/* Do not log private token or identity. */}
 });
}
