import { initializeApp } from 'firebase/app';
import { getMessaging,onBackgroundMessage } from 'firebase/messaging/sw';
import { readBinding } from './device.js';
import { matching,route,genericTitle,genericBody } from './push-contract.mjs';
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
     for(const client of await self.clients.matchAll({type:'window',includeUncontrolled:true})){
       if(new URL(client.url).origin!==self.location.origin)continue;
       const opened=await client.navigate(dest);
       if(opened){await opened.focus();return;}
     }
     await self.clients.openWindow(dest);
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
