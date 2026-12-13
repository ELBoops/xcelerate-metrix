// Integration test: local CSV repository, fake HTTP AI provider, no external services.
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {AddressInfo} from 'node:net';
for(const key of ['SUPABASE_URL','SUPABASE_SERVICE_ROLE_KEY','SUPABASE_SECRET_KEY','SUPABASE_SERVICE_KEY','WEB_ADMINS','WEB_SUPERVISORS','WEB_SUPERVISOR_GROUPS'])process.env[key]='';
process.env.COOKIE_SECURE='0';const state=fs.mkdtempSync(path.join(os.tmpdir(),'metrix-workspace-'));process.env.LOCAL_STATE_DIR=state;
const {hashPassword,createWebAuth}=await import('../src/web-auth.js');const {createApp}=await import('../src/server.js');
process.env.WEB_SUPERVISORS='lead:'+hashPassword('test-password-123');process.env.WEB_SUPERVISOR_GROUPS='lead=SV1,SV3';process.env.AI_API_KEY='fake-key';process.env.AI_MODEL='mock-model';
let received:any=null;
const provider=http.createServer(async(req,res)=>{let text='';for await(const chunk of req)text+=chunk;received=JSON.parse(text);res.setHeader('Content-Type','application/json');res.end(JSON.stringify({choices:[{message:{content:'Ответ тестового AI'}}]}));}).listen(0,'127.0.0.1');await new Promise<void>(r=>provider.once('listening',r));process.env.AI_BASE_URL=`http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;
const app=createApp({webAuth:createWebAuth({admins:'admin:'+hashPassword('test-admin-password')}),internalToken:'test-internal'}).listen(0,'127.0.0.1');await new Promise<void>(r=>app.once('listening',r));const base=`http://127.0.0.1:${(app.address() as AddressInfo).port}`;
let cookie='';async function call(url:string,body?:unknown){const res=await fetch(base+url,{method:body===undefined?'GET':'POST',headers:{cookie,'Content-Type':'application/json','X-Requested-With':'metrix-web'},body:body===undefined?undefined:JSON.stringify(body)});const json=await res.json().catch(()=>null);return{status:res.status,json,headers:res.headers};}
try{
  assert.match(await (await fetch(base+'/')).text(),/Вход в metrix/);
  assert.equal((await call('/api/analytics/me')).status,401);assert.equal((await call('/api/reps')).status,401);
  const login=await call('/api/analytics/login',{role:'supervisor',login:'lead',password:'test-password-123'});assert.equal(login.status,200);cookie=login.headers.get('set-cookie')!.split(';')[0];
  const me=await call('/api/analytics/me');assert.equal(me.status,200);assert.deepEqual(me.json.groups.map((x:any)=>x.supervisor_id).sort(),['SV1','SV3']);
  assert.equal((await call('/api/analytics/summary',{supervisor_ids:['SV2']})).status,403);assert.equal((await call('/api/admin/supervisors/free-reps')).status,401);assert.equal((await call('/api/insights')).status,401);
  const combined=await call('/api/analytics/summary',{supervisor_ids:['SV1','SV3','SV1']});assert.equal(combined.status,200);assert.equal(combined.json.reps.length,12);assert.equal(combined.json.totals.new_count,180);assert.ok(Math.abs(combined.json.totals.potential_kzt-16480989.4)<.01);
  assert.equal((await call('/api/analytics/reps/R07')).status,404);const rep=combined.json.reps[0];assert.equal((await call('/api/analytics/reps/'+rep.rep_id)).status,200);
  const ask=await call('/api/analytics/ask',{supervisor_ids:['SV1','SV3'],question:'Сравни'});assert.equal(ask.status,200);assert.equal(ask.json.answer,'Ответ тестового AI');const payload=JSON.parse(received.messages[1].content);assert.deepEqual(payload.data.groups,['SV1','SV3']);assert.ok(payload.data.reps.every((x:any)=>!('rep_name' in x)));assert.equal((await call('/api/analytics/ask',{supervisor_ids:['SV1'],question:'Сравни'})).status,429);
  assert.equal((await call('/api/analytics/logout',{role:'supervisor'})).status,200);assert.equal((await call('/api/analytics/me')).status,401);cookie='';
  const a=await call('/api/analytics/login',{role:'admin',login:'admin',password:'test-admin-password'});assert.equal(a.status,200);cookie=a.headers.get('set-cookie')!.split(';')[0];assert.equal((await call('/api/analytics/me')).json.groups.length,5);assert.equal((await call('/api/supervisors')).status,200);
  console.log('PASS: HTTP login, two-group scope, 403/401 restrictions, real CSV totals, mock provider, throttling, logout, admin');
}finally{app.close();provider.close();fs.rmSync(state,{recursive:true,force:true});}
