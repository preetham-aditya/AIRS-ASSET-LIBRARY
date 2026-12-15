import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTeacherAssetClient } from '../integration/teacher-assets.mjs';
const token = (role) => `x.${Buffer.from(JSON.stringify({role,sub:'fixture'})).toString('base64url')}.x`;
const base = {url:'https://example.supabase.co',publishableKey:'sb_publishable_fixture',accessToken:token('authenticated')};
const hash = 'a'.repeat(64);
const delivery = {asset_id:'TEST-1',version_id:'fixture',sha256:hash,bytes:100,
  storage_bucket:'airs-models',storage_path:`TEST-1/${hash}/model.glb`,license_code:'CC0',attribution:'Fixture'};

test('signed retrieval resolves approved database version with the user JWT before signing', async () => {
  const calls=[];
  const client=createTeacherAssetClient({...base,fetchImpl:async(url,options)=>{
    calls.push({url,options});
    return {ok:true,json:async()=>calls.length===1?[delivery]:{signedURL:`/object/sign/airs-models/${delivery.storage_path}?token=test`}};
  }});
  const result=await client.signedDelivery('TEST-1');
  assert.equal(calls.length,2);
  assert.equal(calls[0].url,`${base.url}/rest/v1/rpc/get_delivery`);
  assert.equal(calls[1].url,`${base.url}/storage/v1/object/sign/airs-models/${delivery.storage_path}`);
  assert.ok(calls.every(c=>c.options.headers.Authorization===`Bearer ${base.accessToken}`));
  assert.equal(calls[0].options.headers['Content-Profile'],'airs_asset_library');
  assert.equal(result.expiresIn,60);
  assert.equal(new URL(result.signedUrl).origin,base.url);
});
test('unpublished or unauthorized result never reaches the signing endpoint', async () => {
  let calls=0;
  const client=createTeacherAssetClient({...base,fetchImpl:async()=>{calls++;return {ok:true,json:async()=>[]};}});
  await assert.rejects(()=>client.signedDelivery('TEST-1'),/unavailable/);
  assert.equal(calls,1);
});
test('server secrets, service tokens, arbitrary paths and excessive URL lifetimes are rejected', async () => {
  assert.throws(()=>createTeacherAssetClient({...base,publishableKey:'sb_secret_fixture'}),/publishable/);
  assert.throws(()=>createTeacherAssetClient({...base,accessToken:token('service_role')}),/authenticated/);
  const client=createTeacherAssetClient({...base,fetchImpl:()=>{throw new Error('should not fetch');}});
  await assert.rejects(()=>client.signedDelivery('../secret'),/Invalid asset/);
  await assert.rejects(()=>client.signedDelivery('TEST-1',301),/expiry/);
});
test('wrong object identity or external signed destination is rejected', async () => {
  const wrong=createTeacherAssetClient({...base,fetchImpl:async()=>({ok:true,json:async()=>[{...delivery,storage_path:'secret'}]})});
  await assert.rejects(()=>wrong.signedDelivery('TEST-1'),/identity/);
  let calls=0;
  const external=createTeacherAssetClient({...base,fetchImpl:async()=>({ok:true,json:async()=>++calls===1?[delivery]:{signedURL:'https://external.test/key'}})});
  await assert.rejects(()=>external.signedDelivery('TEST-1'),/destination/);
});
