import {readFile} from 'node:fs/promises';
import {initializeTestEnvironment,assertFails,assertSucceeds} from '@firebase/rules-unit-testing';
import {collection,doc,getDoc,getDocs,setDoc,deleteDoc,serverTimestamp} from 'firebase/firestore';
const env=await initializeTestEnvironment({projectId:'demo-partner',firestore:{rules:await readFile('firestore.rules','utf8')}});
try{
 await env.withSecurityRulesDisabled(async ctx=>{
  const db=ctx.firestore();
  for(const uid of ['alice','bob']){
    await setDoc(doc(db,'pilotUsers',uid),{enabled:true});
    await setDoc(doc(db,'users',uid,'messages','test'),{text:'test'});
    await setDoc(doc(db,'users',uid,'devices','secret'),{token:'not-public'});
  }
 });
 const verified={email_verified:true,firebase:{sign_in_provider:'google.com'}};
 const owner=env.authenticatedContext('alice',verified).firestore();
 const stranger=env.authenticatedContext('eve',verified).firestore();
 const password=env.authenticatedContext('alice',{email_verified:true,firebase:{sign_in_provider:'password'}}).firestore();
 const anon=env.unauthenticatedContext().firestore();
 await assertSucceeds(getDoc(doc(owner,'pilotUsers','alice')));
 await assertSucceeds(getDocs(collection(owner,'users','alice','messages')));
 await assertFails(getDoc(doc(owner,'users','bob','messages','test')));
 await assertFails(getDoc(doc(owner,'users','alice','devices','secret')));
 await assertFails(setDoc(doc(owner,'users','alice','messages','evil'),{text:'fabricated'}));
 await assertFails(setDoc(doc(stranger,'pilotUsers','eve'),{enabled:true}));
 await assertFails(getDoc(doc(anon,'users','alice','messages','test')));
 await assertFails(getDoc(doc(password,'users','alice','messages','test')));
 const id='a'.repeat(32);
 const device=doc(owner,'pilotManualDevices','alice','devices',id);
 const enrollment={token:'a'.repeat(64),updatedAt:serverTimestamp()};
 await assertSucceeds(setDoc(device,enrollment));
 await assertFails(getDoc(device));
 await assertFails(setDoc(doc(owner,'pilotManualDevices','bob','devices',id),enrollment));
 await assertFails(setDoc(doc(stranger,'pilotManualDevices','eve','devices',id),enrollment));
 await assertFails(setDoc(device,{...enrollment,extra:'no'}));
 await assertFails(setDoc(doc(owner,'pilotManualDevices','alice','devices','bad'),enrollment));
 await assertFails(setDoc(device,{...enrollment,updatedAt:new Date(0)}));
 await assertFails(deleteDoc(doc(stranger,'pilotManualDevices','alice','devices',id)));
 await assertSucceeds(deleteDoc(device));
 console.log('PASS: pilot allowlist, owner reads only, server-only token/message writes, provider and anonymous denials, and write-only device registration (17).');
}finally{await env.cleanup();}
