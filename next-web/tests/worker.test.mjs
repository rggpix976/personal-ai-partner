
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {build} from 'esbuild';
const a='a'.repeat(32), b='b'.repeat(32), c='c'.repeat(32);
const {outputFiles}=await build({entryPoints:['src/firebase-messaging-sw.js'],bundle:true,format:'iife',write:false,plugins:[{name:'browser-fixtures',setup(build){
 build.onResolve({filter:/^(firebase\/(app|messaging\/sw)|\.\/device\.js)$/},args=>({path:args.path,namespace:'mock'}));
 build.onLoad({filter:/.*/,namespace:'mock'},({path})=>({contents:path==='firebase/app'?'export const initializeApp=()=>({});':path==='firebase/messaging/sw'?'export const getMessaging=()=>({});export const onBackgroundMessage=(_m,f)=>{self.background=f};':'export const readBinding=async()=>self.binding;'}));
}}]});
function worker(){
 const calls=[], handlers={};
 const self={PARTNER_CONFIG:{firebase:{}},location:{origin:'https://pilot.example'},binding:{deviceId:a,enabled:true},addEventListener:(n,fn)=>{handlers[n]=fn;},
 registration:{showNotification:async(...arg)=>calls.push(['notification',...arg])},
 clients:{matchAll:async()=>[],openWindow:async(url)=>calls.push(['opened',url])}};
 vm.runInNewContext(outputFiles[0].text,{self,URL,importScripts:()=>{}});
 function click(data){
   let result;
   handlers.notificationclick({notification:{data,close(){}},stopImmediatePropagation(){},waitUntil(p){result=p;}});
   return result;
 }
 return {self,calls,click};
}
test('worker displays generic push and opens its exact message on tap',async()=>{
 const {self,calls,click}=worker();
 await self.background({data:{kind:'partner_chat',deviceId:a,messageId:b,privateText:'private'}});
 assert.equal(calls.length,1);
 assert.equal(calls[0][1],'推しから、ひとこと。');
 assert.equal(calls[0][2].body,'チャットを開く');
 assert.equal(JSON.stringify(calls).includes('private'),false);
 await click(calls[0][2].data);
 assert.deepEqual(calls.at(-1),['opened','https://pilot.example/?message='+b]);
});
test('worker ignores wrong-device and stale taps after logout',async()=>{
 const {self,calls,click}=worker();
 await self.background({data:{kind:'partner_chat',deviceId:c,messageId:b}});
 assert.equal(calls.length,0);
 await self.background({data:{kind:'partner_chat',deviceId:a,messageId:b}});
 self.binding=undefined;
 await click(calls[0][2].data);
 assert.equal(calls.length,1);
});

test('click opens a normal window when Android rejects navigation in an existing custom tab',async()=>{
 const {self,calls,click}=worker();
 self.clients.matchAll=async()=>[
   {url:'https://pilot.example/__/auth/handler',navigate(){throw Error('auth tab must not be touched');}},
   {url:'https://pilot.example/',navigate:async()=>{throw Error('Cannot navigate custom tab');}}
 ];
 await self.background({data:{kind:'partner_chat',deviceId:a,messageId:b}});
 await click(calls[0][2].data);
 assert.deepEqual(calls.at(-1),['opened','https://pilot.example/?message='+b]);
});
test('click opens the exact message if listing browser windows fails',async()=>{
 const {self,calls,click}=worker();
 self.clients.matchAll=async()=>{throw Error('Browser windows unavailable');};
 await self.background({data:{kind:'partner_chat',deviceId:a,messageId:b}});
 await click(calls[0][2].data);
 assert.deepEqual(calls.at(-1),['opened','https://pilot.example/?message='+b]);
});
