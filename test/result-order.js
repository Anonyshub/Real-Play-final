'use strict';
process.env.DATA_BACKEND = 'memory';
process.env.JWT_SECRET = 'result-order-test-secret';
process.env.PUSH_ENABLED = 'false';
const http = require('http');
const assert = require('assert');
const path = require('path');
const bcrypt = require('bcryptjs');
const { app, repo } = require(path.resolve(__dirname, '..', 'backend', 'app-firestore.js'));
let server, port, ownerToken, passed=0, failed=0;
function t(name, fn){ return async()=>{ try{ await fn(); passed++; console.log('PASS: '+name);} catch(e){ failed++; console.log('FAIL: '+name+' -> '+(e&&e.stack?e.stack.split('\n')[0]:e.message)); } }; }
function request(method, urlPath, body, token){ return new Promise((resolve,reject)=>{ const data = body===undefined?null:JSON.stringify(body); const h={}; if(data){h['Content-Type']='application/json'; h['Content-Length']=Buffer.byteLength(data);} if(token) h.Authorization='Bearer '+token; const req=http.request({hostname:'127.0.0.1',port,path:urlPath,method,headers:h},(res)=>{ const chunks=[]; res.on('data',c=>chunks.push(c)); res.on('end',()=>{ const raw=Buffer.concat(chunks).toString('utf8'); let parsed=null; try{parsed=raw?JSON.parse(raw):null;}catch(_){parsed=raw;} resolve({status:res.statusCode, body:parsed}); }); }); req.on('error',reject); if(data) req.write(data); req.end(); }); }
async function makeUser(name, phone){ const uid=repo.db.genId(); await repo.db.create('users', uid, {username:name, usernameLower:name.toLowerCase(), phone, walletBalance:0, createdAt:new Date(), status:'active', tokenVersion:0}); return uid; }
(async()=>{
  await repo.db.create('admins','owner',{username:'owner',displayName:'Owner',passwordHash:bcrypt.hashSync('OwnerPass!2026',8),role:'owner',isOwner:true,disabled:false,tokenVersion:0,createdAt:new Date()});
  await new Promise((resolve)=>{ server = app.listen(0,'127.0.0.1',resolve); });
  port = server.address().port;
  ownerToken = (await request('POST','/api/admin/login',{username:'owner',password:'OwnerPass!2026'})).body.token;
  const tests = [
    t('publishResult stores results sorted by position asc (ties kills desc)', async()=>{
      const u1=await makeUser('A','9000020001'); const u2=await makeUser('B','9000020002'); const u3=await makeUser('C','9000020003');
      const tid = await repo.createTournament({ title:'ORDER TEST', game:'Free Fire', entry_fee:0, prize_pool:0, per_kill:10, slots_total:10, match_time:new Date(Date.now()+3600000), status:'upcoming', position_prizes:[{position:1,amount:100},{position:3,amount:30},{position:5,amount:10}] }, 'owner');
      await repo.joinTournament(tid,u1,'A1'); await repo.joinTournament(tid,u2,'B2'); await repo.joinTournament(tid,u3,'C3');
      await repo.db.update('tournaments', String(tid), { status:'ongoing', startTime:new Date(Date.now()-3600000), ongoingAt:new Date(Date.now()-3600000) });
      const r = await repo.publishResult(tid, [
        { userId:u2, position:5, kills:1 },
        { userId:u3, position:1, kills:4 },
        { userId:u1, position:3, kills:2 },
      ], 'owner');
      assert.deepStrictEqual(r.results.map(x=>Number(x.position)), [1,3,5]);
      assert.deepStrictEqual(r.results.map(x=>String(x.userId)), [String(u3), String(u1), String(u2)]);
      const stored = await repo.getTournament(tid);
      const rows = stored.publishedResults || stored.published_results || [];
      assert.deepStrictEqual(rows.map(x=>Number(x.position)), [1,3,5]);
    }),
  ];
  for (const fn of tests) await fn();
  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed?1:0);
})().catch((e)=>{ console.error(e); process.exit(1); });
