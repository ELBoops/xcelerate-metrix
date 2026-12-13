import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {parseRequest,requestStore,pending,visibleRequests} from '../src/team-requests.js';
async function main(){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'metrix-requests-'));
 try{
 const file=path.join(dir,'requests.json'),store=requestStore(file);
 const r=parseRequest({kind:'merge',login:'Lead',groups:['SV1','SV3','SV1'],reason:'Совместная работа'},'lead','supervisor');
 assert.deepEqual(r.groups,['SV1','SV3']);assert.equal(r.login,'lead');assert.equal(r.status,'pending');
 assert.throws(()=>parseRequest({kind:'merge',login:'lead',groups:['SV1','SV1'],reason:'abc'},'lead','supervisor'));
 assert.throws(()=>parseRequest({kind:'assign',login:'lead',groups:['invalid'],reason:'abc'},'lead','supervisor'));
 assert.throws(()=>parseRequest({kind:'transfer',group_id:'SV1',from:'SV1',rep_id:'R01',reason:'abc'},'lead','supervisor'));
 const other=parseRequest({kind:'create',login:'other',group_id:'SV6',name:'Команда',reason:'abc'},'other','supervisor');
 await Promise.all([r,other].map(x=>store.serial(async()=>{const s=store.read();s.requests.push(x);store.write(s);})));const s=requestStore(file).read();
 assert.equal(s.requests.length,2);assert.equal(visibleRequests(s,'lead','supervisor').length,1);assert.equal(visibleRequests(s,'lead','admin').length,2);assert.equal(visibleRequests(s,'stranger','supervisor').length,0);
 pending(s,r.id).status='approved';store.write(s);assert.throws(()=>pending(store.read(),r.id));assert.throws(()=>pending(s,'missing'));
 console.log('team requests: validation, persistence, serialization, visibility, duplicate decision OK');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
}main().catch(e=>{console.error(e);process.exitCode=1;});
