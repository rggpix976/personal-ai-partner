import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {idValid,matching,route} from '../src/push-contract.mjs';
const require=createRequire(import.meta.url);
const {googleVerified,validToken,pushData}=require('../functions/contract.cjs');
const a='a'.repeat(32),b='b'.repeat(32),c='c'.repeat(32);
test('accept only a local, fixed message route',()=>{
 assert.equal(route(a),'/?message='+a);
 for(const x of ['//external.example','https://example.com','../foo','<script>',null])assert.equal(route(x),'/');
 assert.equal(idValid(a),true);
});
test('never show old-device, another-account or invalid pushes',()=>{
 const data=pushData(a,b);
 assert.deepEqual(Object.keys(data).sort(),['deviceId','kind','messageId']);
 assert.equal(matching(data,{enabled:true,deviceId:a}),true);
 assert.equal(matching(data,{enabled:true,deviceId:c}),false);
 assert.equal(matching(data,{enabled:false,deviceId:a}),false);
 assert.equal(matching({...data,messageId:'https://example.com'},{enabled:true,deviceId:a}),false);
 assert.throws(()=>pushData(a,'//example.com'));
});
test('only verified Google accounts and bounded valid device tokens',()=>{
 assert.equal(googleVerified({token:{firebase:{sign_in_provider:'google.com'},email_verified:true}}),true);
 assert.equal(googleVerified({token:{firebase:{sign_in_provider:'password'},email_verified:true}}),false);
 assert.equal(googleVerified({token:{firebase:{sign_in_provider:'google.com'},email_verified:false}}),false);
 assert.equal(validToken('Abc:_-'.repeat(10)),true);
 assert.equal(validToken('x'.repeat(4097)),false);
 assert.equal(validToken('x'.repeat(40)+' '),false);
});
