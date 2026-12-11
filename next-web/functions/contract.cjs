const {randomBytes}=require('node:crypto');
const ID=/^[a-f0-9]{32}$/;
const validId=(id)=>typeof id==='string'&&ID.test(id);
const validToken=(t)=>typeof t==='string'&&t.length>=32&&t.length<=4096&&/^[A-Za-z0-9:_-]+$/.test(t);
const googleVerified=(auth)=>auth?.token?.firebase?.sign_in_provider==='google.com'&&auth.token.email_verified===true;
const pushData=(deviceId,messageId)=>{
 if(!validId(deviceId)||!validId(messageId))throw new Error('Invalid notification identifiers');
 return {kind:'partner_chat',deviceId,messageId};
};
module.exports={validId,validToken,googleVerified,pushData,newId:()=>randomBytes(16).toString('hex')};
