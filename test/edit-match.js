'use strict';
process.env.DATA_BACKEND = 'memory';
process.env.JWT_SECRET = 'edit-match-test-secret';
process.env.PUSH_ENABLED = 'false';
const http = require('http');
const assert = require('assert');
const path = require('path');
const bcrypt = require('bcryptjs');
const { app, repo } = require(path.resolve(__dirname, '..', 'backend', 'app-firestore.js'));
let server, port, adminToken, passed=0, failed=0;
function t(name, fn){ return async()=>{ try{ await fn(); passed++; console.log('PASS: '+name);} catch(e){ failed++; console.log('FAIL: '+name+' -> '+(e&&e.stack?e.stack.split('\n')[0]:e.message)); } }; }
function request(method, urlPath, body, token){ return new Promise((resolve,reject)=>{ const data = body===undefined?null:JSON.stringify(body); const h={}; if(data){h['Content-Type']='application/json'; h['Content-Length']=Buffer.byteLength(data);} if(token) h.Authorization='Bearer '+token; const req=http.request({hostname:'127.0.0.1',port,path:urlPath,method,headers:h},(res)=>{ const chunks=[]; res.on('data',c=>chunks.push(c)); res.on('end',()=>{ const raw=Buffer.concat(chunks).toString('utf8'); let parsed=null; try{parsed=raw?JSON.parse(raw):null;}catch(_){parsed=raw;} resolve({status:res.statusCode, body:parsed}); }); }); req.on('error',reject); if(data) req.write(data); req.end(); }); }
(async()=>{
  await repo.db.create('admins','owner',{username:'owner',displayName:'Owner',passwordHash:bcrypt.hashSync('OwnerPass!123',8),role:'owner',isOwner:true,disabled:false,tokenVersion:0,createdAt:new Date()});
  await new Promise((resolve)=>{ server = app.listen(0,'127.0.0.1',resolve); });
  port = server.address().port;
  adminToken = (await request('POST','/api/admin/login',{username:'owner',password:'OwnerPass!123'})).body.token;
  const tests = [
    t('edit match time keeps same id and does not create new game/match (no game_id required)', async()=>{
      const gid = await repo.createGame({ title:'BR Full Map', defaultRules:'r' });
      const tid = await repo.createTournament({ title:'Edit Me', game_id:gid, game:'BR Full Map', entry_fee:10, prize_pool:100, per_kill:1, slots_total:10, match_time:new Date(Date.now()+3600000), status:'upcoming' }, 'owner');
      const gamesBefore = (await repo.listGames()).length;
      const toursBefore = (await repo.listTournaments()).length;
      const newTime = new Date(Date.now()+7200000).toISOString().slice(0,16);
      const res = await request('PUT', `/api/admin/tournaments/${tid}`, { match_time: newTime, status:'upcoming' }, adminToken);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const gamesAfter = (await repo.listGames()).length;
      const toursAfter = (await repo.listTournaments()).length;
      assert.strictEqual(gamesAfter, gamesBefore, 'no new game created');
      assert.strictEqual(toursAfter, toursBefore, 'no new match created');
      const tdoc = await repo.getTournament(tid);
      assert.ok(tdoc, 'same match still exists');
      assert.strictEqual(String(tdoc.id), String(tid));
    }),

    t('edit legacy match with no gameId succeeds without game selection', async()=>{
      const tid = await repo.createTournament({ title:'Legacy', game:'Old Game', entry_fee:0, prize_pool:0, per_kill:0, slots_total:10, match_time:new Date(Date.now()+3600000), status:'result' }, 'owner');
      // force legacy state
      await repo.db.update('tournaments', String(tid), { gameId: null, game: 'Old Game' });
      const res = await request('PUT', `/api/admin/tournaments/${tid}`, { title:'Legacy Updated', status:'result' }, adminToken);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const tdoc = await repo.getTournament(tid);
      assert.strictEqual(tdoc.title, 'Legacy Updated');
    }),

    t('admin save handler does not block edit when game_id is missing (source guard)', async()=>{
      const fs = require('fs');
      const src = fs.readFileSync(path.resolve(__dirname,'..','admin','index.html'),'utf8');
      assert.ok(src.includes("if (!id && !body.game_id) return toast('Select a game. Add one under Games if the list is empty.', 'error');"), 'edit path must not require game_id');
      assert.ok(!src.includes("if (!body.game_id) return toast('Select a game. Add one under Games if the list is empty.', 'error');"), 'old blocking validation must be gone');
    }),
  ];
  for (const fn of tests) await fn();
  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed?1:0);
})().catch((e)=>{ console.error(e); process.exit(1); });
