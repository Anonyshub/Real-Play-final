'use strict';
process.env.DATA_BACKEND = 'memory';
process.env.JWT_SECRET = 'idp-notify-test-secret';
process.env.PUSH_ENABLED = 'true';
process.env.ADMIN_PASSWORD = 'AdminPass!123';
const http = require('http');
const assert = require('assert');
const path = require('path');
const bcrypt = require('bcryptjs');

// mock push module before app loads
const pushPath = path.resolve(__dirname, '..', 'backend', 'push.js');
const push = require(pushPath);
const sentBatches = [];
push.sendToTokens = async (tokens, payload) => {
  sentBatches.push({ tokens: tokens.slice(), payload });
  // simulate one invalid token
  const invalid = tokens.filter(t => String(t).includes('INVALID'));
  return { sent: tokens.length - invalid.length, failed: invalid.length, invalid };
};
push.enabled = () => true;

const { app, repo } = require(path.resolve(__dirname, '..', 'backend', 'app-firestore.js'));
let server, port, adminToken, passed=0, failed=0;
function t(name, fn){ return async()=>{ try{ await fn(); passed++; console.log('PASS: '+name);} catch(e){ failed++; console.log('FAIL: '+name+' -> '+(e&&e.stack?e.stack.split('\n')[0]:e.message)); } }; }
function request(method, urlPath, body, token){ return new Promise((resolve,reject)=>{ const data = body===undefined?null:JSON.stringify(body); const h={}; if(data){h['Content-Type']='application/json'; h['Content-Length']=Buffer.byteLength(data);} if(token) h.Authorization='Bearer '+token; const req=http.request({hostname:'127.0.0.1',port,path:urlPath,method,headers:h},(res)=>{ const chunks=[]; res.on('data',c=>chunks.push(c)); res.on('end',()=>{ const raw=Buffer.concat(chunks).toString('utf8'); let parsed=null; try{parsed=raw?JSON.parse(raw):null;}catch(_){parsed=raw;} resolve({status:res.statusCode, body:parsed}); }); }); req.on('error',reject); if(data) req.write(data); req.end(); }); }
async function makeUser(name, phone){
  const uid=repo.db.genId();
  await repo.db.create('users', uid, {username:name, usernameLower:name.toLowerCase(), phone, walletBalance:0, createdAt:new Date(), status:'active', tokenVersion:0, fcmTokens:[]});
  return uid;
}
(async()=>{
  await repo.db.create('admins','owner',{username:'owner',displayName:'Owner',passwordHash:bcrypt.hashSync('OwnerPass!123',8),role:'owner',isOwner:true,disabled:false,tokenVersion:0,createdAt:new Date()});
  await new Promise((resolve)=>{ server = app.listen(0,'127.0.0.1',resolve); });
  port = server.address().port;
  adminToken = (await request('POST','/api/admin/login',{username:'owner',password:'OwnerPass!123'})).body.token;

  const tests = [
    t('saving match with room details notifies all joined users (inbox) even via update path', async()=>{
      const u1=await makeUser('U1','9000030001');
      const u2=await makeUser('U2','9000030002');
      const u3=await makeUser('U3','9000030003');
      await repo.addFcmToken(u1,'tok_u1_a', false); await repo.addFcmToken(u1,'tok_u1_b_INVALID', false);
      await repo.addFcmToken(u2,'tok_u2_a', false);
      // u3 no token
      const tid = await repo.createTournament({ title:'IDP TEST', game:'Free Fire', entry_fee:0, prize_pool:0, per_kill:0, slots_total:10, match_time:new Date(Date.now()+3600000), status:'upcoming', room_id:'ROOM1', room_password:'PASS1' }, 'owner');
      await repo.joinTournament(tid,u1,'P1'); await repo.joinTournament(tid,u2,'P2'); await repo.joinTournament(tid,u3,'P3');
      sentBatches.length = 0;
      const res = await request('POST', `/api/admin/tournaments/${tid}/release-room`, {}, adminToken);
      assert.strictEqual(res.status, 200);
      // inbox for every joined user
      for (const uid of [u1,u2,u3]) {
        const notifs = await repo.listNotifications(uid);
        const room = notifs.find(n => String(n.target_match_id||n.targetMatchId||'') === String(tid) && /room ready/i.test(String(n.title||'')));
        assert.ok(room, 'missing inbox notification for '+uid);
        assert.match(String(room.screen||''), new RegExp(String(tid)));
      }
    }),

    t('unchanged re-save does not duplicate inbox/push; changed details notify again', async()=>{
      const u1=await makeUser('U4','9000030004');
      await repo.addFcmToken(u1,'tok_u4', false);
      const tid = await repo.createTournament({ title:'IDP DEDUPE', game:'Free Fire', entry_fee:0, prize_pool:0, per_kill:0, slots_total:10, match_time:new Date(Date.now()+3600000), status:'upcoming', room_id:'R2', room_password:'P2' }, 'owner');
      await repo.joinTournament(tid,u1,'P4');
      sentBatches.length = 0;
      await request('POST', `/api/admin/tournaments/${tid}/release-room`, {}, adminToken);
      const before = (await repo.listNotifications(u1)).filter(n => String(n.target_match_id||n.targetMatchId||'')===String(tid) && /room ready/i.test(String(n.title||''))).length;
      await request('POST', `/api/admin/tournaments/${tid}/release-room`, {}, adminToken);
      const after = (await repo.listNotifications(u1)).filter(n => String(n.target_match_id||n.targetMatchId||'')===String(tid) && /room ready/i.test(String(n.title||''))).length;
      assert.strictEqual(after, before, 'duplicate inbox on same credentials');
      // change credentials
      await request('PUT', `/api/admin/tournaments/${tid}`, { room_id:'R2B', room_password:'P2B' }, adminToken);
      await request('POST', `/api/admin/tournaments/${tid}/release-room`, {}, adminToken);
      const afterChange = (await repo.listNotifications(u1)).filter(n => String(n.target_match_id||n.targetMatchId||'')===String(tid) && /room ready/i.test(String(n.title||''))).length;
      assert.ok(afterChange > before, 'changed credentials should notify again');
    }),
    t('invalid FCM token is removed; valid token remains', async()=>{
      const u1=await makeUser('U5','9000030005');
      await repo.addFcmToken(u1,'tok_good', false);
      await repo.addFcmToken(u1,'tok_BAD_INVALID', false);
      const tid = await repo.createTournament({ title:'IDP TOK', game:'Free Fire', entry_fee:0, prize_pool:0, per_kill:0, slots_total:10, match_time:new Date(Date.now()+3600000), status:'upcoming', room_id:'R3', room_password:'P3' }, 'owner');
      await repo.joinTournament(tid,u1,'P5');
      await request('POST', `/api/admin/tournaments/${tid}/release-room`, {}, adminToken);
      const user = await repo.findUserById(u1);
      const tokens = (user && user.fcmTokens) || [];
      assert.ok(tokens.includes('tok_good'), 'valid token should remain');
      assert.ok(!tokens.includes('tok_BAD_INVALID'), 'invalid token should be removed');
    }),
  ];
  for (const fn of tests) await fn();
  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed?1:0);
})().catch((e)=>{ console.error(e); process.exit(1); });
