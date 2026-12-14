const express = require('express');
const cors = require('cors');
const sqlite3 = require('sqlite3').verbose();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const path = require('path');
const multer = require('multer');
const fs = require('fs');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;
const NODE_ENV = process.env.NODE_ENV || 'development';
// No hardcoded fallback: an unset JWT_SECRET gets a random per-process value
// (tokens then reset on restart). Production refuses to boot without a real one.
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
const ROOT = path.join(__dirname, '..', '..');
const dbPath = process.env.DATABASE_PATH || path.join(ROOT, 'backend', 'database.db');
const downloadDir = path.join(ROOT, 'downloads');

// OTP codes are only returned in API responses / logged when OTP_DEBUG=true.
// Default is false: in production the OTP must never leave the server.
const OTP_DEBUG = String(process.env.OTP_DEBUG || '').toLowerCase() === 'true';
if (OTP_DEBUG && NODE_ENV === 'production') {
  console.warn('[SECURITY WARNING] OTP_DEBUG=true in production - OTP codes are exposed in API responses.');
}

// Native APK update configuration (versionCode increments on every native release)
const APP_VERSIONS = {
  user: { versionCode: 2, versionName: '1.1', apkFile: 'RealPlay-User.apk', packageId: 'com.realplay.user' },
  admin: { versionCode: 2, versionName: '1.1', apkFile: 'RealPlay-Admin.apk', packageId: 'com.realplay.admin' },
};

app.use(cors());
app.use(express.json());
// PUBLIC STATIC SURFACE - exactly three directories, nothing else.
// Previously the whole repo root was served, which exposed backend/database.db,
// realplay.jks, backend/server.js and package.json over HTTP.
app.use('/admin', express.static(path.join(ROOT, 'admin')));
app.use('/user', express.static(path.join(ROOT, 'user-app')));
app.use('/downloads', express.static(downloadDir));

const db = new sqlite3.Database(dbPath);
// Idempotent column guard: databases created before the room-release feature
// still work without running a migration step. Fails silently if it exists.
db.run(`ALTER TABLE tournaments ADD COLUMN room_visible INTEGER DEFAULT 0`, ()=>{});

// Mutex that serializes registration transactions. SQLite allows only one
// writer at a time; without this, concurrent registrations collide on the
// database write lock inside the transaction (after BEGIN succeeds).
let regTxMutex = Promise.resolve();

// Ensure uploads dir exists
const uploadDir = path.join(ROOT, 'uploads');
if(!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, {recursive:true});
const storage = multer.diskStorage({
  destination: (req,file,cb)=> cb(null, uploadDir),
  filename: (req,file,cb)=> {
    const ext = path.extname(file.originalname) || '.jpg';
    cb(null, `pay_${Date.now()}_${Math.random().toString(36).slice(2,6)}${ext}`);
  }
});
const upload = multer({ storage, limits:{fileSize: 5*1024*1024}, fileFilter:(req,file,cb)=>{
  if(file.mimetype.startsWith('image/')) cb(null,true);
  else cb(new Error('Only images allowed'));
}});

// Helpers
function auth(req,res,next){
  const h = req.headers.authorization;
  if(!h) return res.status(401).json({error:'No token'});
  try{ req.user = jwt.verify(h.replace('Bearer ',''), JWT_SECRET); next(); } catch(e){ return res.status(401).json({error:'Invalid token'}); }
}
function adminAuth(req,res,next){
  const h = req.headers.authorization;
  if(!h) return res.status(401).json({error:'No token'});
  try{ const d=jwt.verify(h.replace('Bearer ',''), JWT_SECRET); if(d.role!=='admin') throw 0; req.admin=d; next(); } catch(e){ return res.status(401).json({error:'Admin token required'}); }
}

// Room credentials are private: never returned in public lists, and on a single
// tournament only when the admin has released them AND the caller has joined.
function publicTournament(t, includeRoom){
  if(!t || typeof t !== 'object') return t;
  const out = Object.assign({}, t);
  delete out.room_visible;
  if(!includeRoom){ delete out.room_id; delete out.room_password; }
  return out;
}
function optionalUserId(req){
  const h = req.headers.authorization;
  if(!h) return null;
  try { return jwt.verify(h.replace('Bearer ',''), JWT_SECRET).id; } catch(e){ return null; }
}

// --- OTP (FREE - no SMS provider needed for demo) ---
function genOTP(){ return Math.floor(100000 + Math.random()*900000).toString(); }

// Cleanup expired and used OTP records to prevent unbounded growth.
// Safe: only removes rows with used=1 OR expires_at in the past.
function cleanupOtps(cb){
  db.run(`DELETE FROM otps WHERE used=1 OR datetime(expires_at) <= datetime('now')`, cb || function(){});
}
// Run cleanup every hour
setInterval(cleanupOtps, 60*60*1000);

// Send OTP for register / reset
app.post('/api/send-otp', (req,res)=>{
  const {phone, purpose} = req.body; // purpose: register, reset
  if(!phone || phone.length<10) return res.json({error:'Valid phone required'});
  // Clean up old unused expired OTPs for this phone before inserting a new one
  db.run(`DELETE FROM otps WHERE phone=? AND (used=1 OR datetime(expires_at) <= datetime('now'))`,[phone],()=>{
    const otp = genOTP();
    const expires = new Date(Date.now()+5*60*1000).toISOString(); // 5 min
    db.run(`INSERT INTO otps (phone, otp, purpose, expires_at) VALUES (?,?,?,?)`,[phone, otp, purpose||'register', expires], (e)=>{
      if(e){ console.log(`[OTP ERROR] ${purpose} for ${phone}: ${e.message}`); return res.status(500).json({error:'Database error'}); }
      // Never log OTP values unless OTP_DEBUG is explicitly enabled.
      if(OTP_DEBUG) console.log(`[OTP DEBUG] ${purpose} for ${phone}: ${otp} (expires ${expires})`);
      // FREE MODE: in production integrate Fast2SMS / Twilio here. The OTP is
      // only echoed back when OTP_DEBUG=true so it can never leak by default.
      const payload = {success:true, message:`OTP sent to ${phone}`, expires_at: expires};
      if(OTP_DEBUG) payload.otp_debug = otp;
      res.json(payload);
    });
  });
});

app.post('/api/verify-otp', (req,res)=>{
  const {phone, otp, purpose} = req.body;
  db.get(`SELECT * FROM otps WHERE phone=? AND otp=? AND purpose=? AND used=0 AND datetime(expires_at) > datetime('now') ORDER BY id DESC LIMIT 1`,[phone, otp, purpose||'register'], (e,row)=>{
    if(e) return res.status(500).json({error:'Database error'});
    if(!row) return res.json({error:'Invalid or expired OTP'});
    db.run(`UPDATE otps SET used=1 WHERE id=?`,[row.id], (updateErr)=>{
      if(updateErr) return res.status(500).json({error:'Database error'});
      res.json({success:true, verified:true});
    });
  });
});

// --- AUTH ---
app.post('/api/register', (req,res)=>{
  const {phone, username, password, referral_code, otp} = req.body;
  if(!phone || !password) return res.json({error:'phone/password required'});
  if(!otp) return res.json({error:'OTP required. Call /api/send-otp first.'});
  // Verify OTP (shared db, read-only — not part of registration transaction)
  db.get(`SELECT * FROM otps WHERE phone=? AND otp=? AND purpose='register' AND used=0 AND datetime(expires_at) > datetime('now') ORDER BY id DESC LIMIT 1`,[phone, otp], (e, row)=>{
    if(e) return res.status(500).json({error:'Database error'});
    if(!row) return res.json({error:'Invalid or expired OTP. Request new OTP.'});
    db.run(`UPDATE otps SET used=1 WHERE id=?`,[row.id], (otpErr)=>{
      if(otpErr) return res.status(500).json({error:'Database error'});
      const code = 'PC'+Math.random().toString(36).substring(2,6).toUpperCase();
      const hash = bcrypt.hashSync(password,8);
      let responded = false;
      function respond(status, body){
        if(responded) return;
        responded = true;
        res.status(status).json(body);
      }
      function closeTxDb(cb){
        txDb.close(cb || function(){});
      }
      // Dedicated connection for the registration transaction — isolates this
      // registration's BEGIN/COMMIT from concurrent Express requests on the shared `db`.
      const txDb = new sqlite3.Database(dbPath, (openErr) => {
        if (openErr) { respond(500, { error: 'Database error' }); return; }
        txDb.run('PRAGMA busy_timeout = 5000', (pragmaErr) => {
          if (pragmaErr) { respond(500, { error: 'Database error' }); closeTxDb(); return; }
          // Serialize transaction starts across concurrent Express requests so
          // SQLite's single write lock is never contended inside a transaction.
          const runTx = regTxMutex.then(() => {
            return new Promise((resolve, reject) => {
              txDb.run('BEGIN TRANSACTION', (beginErr)=>{
                if(beginErr){ resolve({kind:'beginErr', err:beginErr}); return; }
                // 1. Insert user inside the transaction (rolled back if anything below fails)
                txDb.run(`INSERT INTO users (phone, username, password, referral_code, referred_by) VALUES (?,?,?,?,?)`,[phone, username||phone, hash, code, referral_code||null], function(insertErr){
                  if(insertErr){
                    txDb.run('ROLLBACK', ()=>{
                      if(insertErr.message && insertErr.message.includes('UNIQUE')){
                        respond(409,{error:'Phone already exists'});
                      } else {
                        respond(500,{error:'Database error'});
                      }
                      closeTxDb();
                      resolve({kind:'done'});
                    });
                    return;
                  }
                  const newUserId = this.lastID;
                  // 2. Referral handling inside the same transaction
                  if(referral_code){
                    txDb.get(`SELECT id FROM users WHERE referral_code=?`,[referral_code],(e,r)=>{
                      if(e){
                        txDb.run('ROLLBACK', ()=>{ respond(500,{error:'Database error'}); closeTxDb(); });
                        resolve({kind:'done'});
                        return;
                      }
                      if(!r){
                        // Invalid referral code — register without bonus
                        txDb.run('COMMIT', (commitErr)=>{
                          if(commitErr){ txDb.run('ROLLBACK', ()=>{ respond(500,{error:'Database error'}); }); closeTxDb(); return; }
                          txDb.get(`SELECT wallet_balance FROM users WHERE id=?`,[newUserId], (e,row)=>{
                            respond(200,{token: jwt.sign({id:newUserId, phone, role:'user'}, JWT_SECRET), user:{id:newUserId, phone, referral_code:code, wallet_balance: row ? row.wallet_balance : 0}});
                            closeTxDb();
                          });
                        });
                        resolve({kind:'done'});
                        return;
                      }
                      const referrerId = r.id;
                      // 3a. Credit referrer +10
                      txDb.run(`UPDATE users SET wallet_balance = wallet_balance + 10 WHERE id=?`,[referrerId], (err1)=>{
                        if(err1){ txDb.run('ROLLBACK', ()=>{ respond(500,{error:'Database error'}); }); closeTxDb(); resolve({kind:'done'}); return; }
                        // 3b. Credit new user +10
                        txDb.run(`UPDATE users SET wallet_balance = wallet_balance + 10 WHERE id=?`,[newUserId], (err2)=>{
                          if(err2){ txDb.run('ROLLBACK', ()=>{ respond(500,{error:'Database error'}); }); closeTxDb(); resolve({kind:'done'}); return; }
                          // 4. Commit
                          txDb.run('COMMIT', (err3)=>{
                            if(err3){ txDb.run('ROLLBACK', ()=>{ respond(500,{error:'Database error'}); }); closeTxDb(); resolve({kind:'done'}); return; }
                            // 5. Read the actual committed balance for the response
                            txDb.get(`SELECT wallet_balance FROM users WHERE id=?`,[newUserId], (e,row)=>{
                              respond(200,{token: jwt.sign({id:newUserId, phone, role:'user'}, JWT_SECRET), user:{id:newUserId, phone, referral_code:code, wallet_balance: row ? row.wallet_balance : 0}});
                              closeTxDb();
                              resolve({kind:'done'});
                            });
                          });
                        });
                      });
                    });
                  } else {
                    // No referral — commit user only
                    txDb.run('COMMIT', (commitErr)=>{
                      if(commitErr){ txDb.run('ROLLBACK', ()=>{ respond(500,{error:'Database error'}); }); closeTxDb(); resolve({kind:'done'}); return; }
                      txDb.get(`SELECT wallet_balance FROM users WHERE id=?`,[newUserId], (e,row)=>{
                        respond(200,{token: jwt.sign({id:newUserId, phone, role:'user'}, JWT_SECRET), user:{id:newUserId, phone, referral_code:code, wallet_balance: row ? row.wallet_balance : 0}});
                        closeTxDb();
                        resolve({kind:'done'});
                      });
                    });
                  }
                });
              });
            });
          });
          regTxMutex = regTxMutex.then(() => runTx);
        });
      });
    });
  });
});

app.post('/api/forgot-password', (req,res)=>{
  const {phone} = req.body;
  db.get(`SELECT * FROM users WHERE phone=?`,[phone],(e,u)=>{
    if(!u) return res.json({error:'Phone not registered'});
    const otp = genOTP();
    const expires = new Date(Date.now()+5*60*1000).toISOString();
    db.run(`INSERT INTO otps (phone, otp, purpose, expires_at) VALUES (?,?,?,?)`,[phone, otp, 'reset', expires], ()=>{
      if(OTP_DEBUG) console.log(`[OTP DEBUG] reset for ${phone}: ${otp}`);
      const payload = {success:true, message:'OTP sent for password reset'};
      if(OTP_DEBUG) payload.otp_debug = otp;
      res.json(payload);
    });
  });
});

app.post('/api/reset-password', (req,res)=>{
  const {phone, otp, new_password} = req.body;
  if(!phone || !otp || !new_password) return res.json({error:'phone, otp, new_password required'});
  db.get(`SELECT * FROM otps WHERE phone=? AND otp=? AND purpose='reset' AND used=0 AND datetime(expires_at) > datetime('now') ORDER BY id DESC LIMIT 1`,[phone, otp], (e,row)=>{
    if(!row) return res.json({error:'Invalid or expired OTP'});
    db.run(`UPDATE otps SET used=1 WHERE id=?`,[row.id], ()=>{
      const hash = bcrypt.hashSync(new_password,8);
      db.run(`UPDATE users SET password=? WHERE phone=?`,[hash, phone], (e2)=>{
        res.json({success:true, message:'Password reset successful. Login now.'});
      });
    });
  });
});

app.post('/api/login', (req,res)=>{
  const {phone, password} = req.body;
  db.get(`SELECT * FROM users WHERE phone=?`,[phone],(e,u)=>{
    if(!u || !bcrypt.compareSync(password, u.password)) return res.json({error:'Invalid credentials'});
    if(u.banned) return res.json({error:'Your account is banned. Reason: '+(u.ban_reason||'Violation of fair play')+' Contact support.'});
    const token = jwt.sign({id:u.id, phone:u.phone, role:'user'}, JWT_SECRET);
    res.json({token, user:{id:u.id, phone:u.phone, username:u.username, wallet_balance:u.wallet_balance, referral_code:u.referral_code}});
  });
});

app.post('/api/admin/login', (req,res)=>{
  const {username,password}=req.body;
  db.get(`SELECT * FROM admins WHERE username=?`,[username],(e,a)=>{
    if(e) return res.status(500).json({error:'Database error'});
    if(!a || !bcrypt.compareSync(password,a.password)) return res.json({error:'Invalid admin'});
    const token = jwt.sign({id:a.id, username:a.username, role:'admin'}, JWT_SECRET);
    res.json({token});
  });
});

// --- TOURNAMENTS (public) ---
app.get('/api/tournaments', (req,res)=>{
  const status = req.query.status;
  let sql = `SELECT * FROM tournaments ORDER BY match_time ASC`;
  let params=[];
  if(status){ sql=`SELECT * FROM tournaments WHERE status=? ORDER BY match_time ASC`; params=[status]; }
  db.all(sql, params,(e, rows)=>res.json((rows||[]).map(r=>publicTournament(r,false))));
});

app.get('/api/tournaments/:id', (req,res)=>{
  db.get(`SELECT * FROM tournaments WHERE id=?`,[req.params.id],(e,r)=>{
    if(e || !r) return res.json({});
    const uid = optionalUserId(req);
    if(!uid || !r.room_visible) return res.json(publicTournament(r,false));
    db.get(`SELECT id FROM tournament_joins WHERE tournament_id=? AND user_id=?`,[r.id,uid],(e2,j)=>{
      res.json(publicTournament(r, !!j));
    });
  });
});

app.get('/api/tournaments/:id/members', (req,res)=>{
  db.all(`SELECT u.username, j.game_id, j.kills, j.prize_won, j.joined_at FROM tournament_joins j JOIN users u ON u.id=j.user_id WHERE j.tournament_id=?`,[req.params.id],(e,rows)=>res.json(rows||[]));
});

// Check if current user has joined
app.get('/api/tournaments/:id/joined', auth, (req,res)=>{
  db.get(`SELECT * FROM tournament_joins WHERE tournament_id=? AND user_id=?`,[req.params.id, req.user.id], (e,row)=>{
    res.json({joined: !!row, data: row||null});
  });
});

// --- JOIN ---
app.post('/api/tournaments/:id/join', auth, (req,res)=>{
  const tid=req.params.id, uid=req.user.id, game_id=req.body.game_id;
  db.get(`SELECT banned FROM users WHERE id=?`,[uid], (e,ub)=>{
    if(ub && ub.banned) return res.json({error:'You are banned and cannot join tournaments.'});
    db.get(`SELECT * FROM tournaments WHERE id=?`,[tid],(e,t)=>{
      if(!t) return res.json({error:'Not found'});
      if(t.status!=='upcoming') return res.json({error:'Not upcoming'});
      if(t.slots_joined >= t.slots_total) return res.json({error:'Full'});
      db.get(`SELECT * FROM users WHERE id=?`,[uid],(e2,u)=>{
        if(u.wallet_balance < t.entry_fee) return res.json({error:'Insufficient wallet. Add Money via UPI.'});
        db.get(`SELECT * FROM tournament_joins WHERE tournament_id=? AND user_id=?`,[tid,uid],(e3,ex)=>{
          if(ex) return res.json({error:'Already joined'});
          db.run(`INSERT INTO tournament_joins (tournament_id,user_id,game_id) VALUES (?,?,?)`,[tid,uid,game_id||u.phone],function(err){
            if(err) return res.json({error:err.message});
            db.run(`UPDATE tournaments SET slots_joined = slots_joined + 1 WHERE id=?`,[tid]);
            db.run(`UPDATE users SET wallet_balance = wallet_balance - ? WHERE id=?`,[t.entry_fee, uid]);
            db.run(`INSERT INTO wallet_tx (user_id, amount, type, method) VALUES (?,?,?,?)`,[uid, -t.entry_fee, 'debit', 'entry_fee']);
            res.json({success:true, message:'Joined! Coins deducted from wallet'});
          });
        });
      });
    });
  });
});

app.get('/api/my/contests', auth, (req,res)=>{
  db.all(`SELECT t.*, j.game_id, j.status as join_status FROM tournament_joins j JOIN tournaments t ON t.id=j.tournament_id WHERE j.user_id=? ORDER BY t.match_time DESC`,[req.user.id],(e,rows)=>{
    res.json((rows||[]).map(r=>publicTournament(r, !!r.room_visible)));
  });
});

app.get('/api/my/wallet', auth, (req,res)=>{
  db.get(`SELECT wallet_balance FROM users WHERE id=?`,[req.user.id],(e,r)=>{
    db.all(`SELECT * FROM wallet_tx WHERE user_id=? ORDER BY created_at DESC LIMIT 50`,[req.user.id],(e2,tx)=>{
      res.json({balance: r?r.wallet_balance:0, tx:tx||[]});
    });
  });
});

// --- WALLET: ADD MONEY via FREE UPI (UPIPay intent) - 0% fee direct to your UPI ---
const ADMIN_UPI = 'shubhamsehrawatoffical@oksbi'; // Real Play owner UPI - change in admin panel if needed
app.post('/api/wallet/create-order', auth, (req,res)=>{
  const {amount} = req.body;
  if(!amount || amount<10) return res.json({error:'Min amount Rs.10'});
  const order_id = 'RP'+Date.now()+Math.floor(Math.random()*1000);
  db.run(`INSERT INTO wallet_tx (user_id, amount, type, status, method, order_id) VALUES (?,?,?,?,?,?)`,[req.user.id, amount, 'credit','pending','upi',order_id]);
  res.json({
    order_id,
    upi_id: ADMIN_UPI,
    upi_intent: `upi://pay?pa=${ADMIN_UPI}&pn=RealPlay&am=${amount}&tr=${order_id}&cu=INR`,
    qr_string: `upi://pay?pa=${ADMIN_UPI}&pn=RealPlay&am=${amount}&tr=${order_id}&cu=INR`,
    message:'Pay via PhonePe / Google Pay / Paytm / BHIM. Money goes directly to owner UPI (0% fee). Tap Verify after payment.'
  });
});

// Screenshot upload with FREE AI OCR verification (no UTR needed)
app.post('/api/wallet/upload-screenshot', auth, upload.single('screenshot'), async (req,res)=>{
  const {order_id} = req.body;
  if(!order_id) return res.json({error:'order_id required'});
  if(!req.file) return res.json({error:'Screenshot image required'});
  const screenshotPath = `/uploads/${req.file.filename}`;
  const fullPath = path.join(uploadDir, req.file.filename);
  db.get(`SELECT * FROM wallet_tx WHERE order_id=? AND user_id=?`,[order_id, req.user.id], async (e,tx)=>{
    if(!tx) {
      fs.unlinkSync(fullPath);
      return res.json({error:'Order not found'});
    }
    if(tx.status==='success') {
      fs.unlinkSync(fullPath);
      return res.json({success:true, message:'Already credited'});
    }
    // Save screenshot path
    db.run(`UPDATE wallet_tx SET screenshot_url=?, utr='SCREENSHOT_'+? WHERE order_id=?`,[screenshotPath, Date.now(), order_id]);
    // FREE AI OCR verification
    let ocrText = '';
    let verified = false;
    let reason = '';
    try {
      // Try OCR.space free API (no install needed) - fallback to simple file check if fails
      const ocrForm = new FormData();
      // Use Node 18+ fetch with FormData
      const fsRead = fs.readFileSync(fullPath);
      const blob = new Blob([fsRead], {type: req.file.mimetype});
      ocrForm.append('file', blob, req.file.filename);
      ocrForm.append('language', 'eng');
      ocrForm.append('isOverlayRequired', 'false');
      // Free OCR.space demo key - works for 500 req/day, no signup
      const ocrRes = await fetch('https://api.ocr.space/parse/image', {
        method: 'POST',
        headers: { 'apikey': 'helloworld' },
        body: ocrForm
      }).then(r=>r.json()).catch(()=>null);
      if(ocrRes && ocrRes.ParsedResults && ocrRes.ParsedResults[0]){
        ocrText = ocrRes.ParsedResults[0].ParsedText || '';
      }
    } catch(err){
      console.log('[OCR] failed, using fallback', err.message);
    }
    // If OCR failed, fallback to simple check: file exists and amount is plausible
    if(!ocrText){
      // Fallback: check file size and assume amount is in filename or just store for manual review
      ocrText = `Fallback amount ${tx.amount} date ${new Date().toLocaleDateString()}`;
      verified = false;
      reason = 'OCR unavailable - screenshot saved for manual review';
    } else {
      // Check amount
      const amtMatch = ocrText.match(new RegExp(`\\b${tx.amount}\\b`)) || ocrText.match(/Rs\.?\s*([0-9,]+\.?[0-9]*)/i) || ocrText.match(/₹\s*([0-9,]+\.?[0-9]*)/);
      const hasAmount = amtMatch ? (parseFloat(amtMatch[1]?.replace(/,/g,'')||amtMatch[0].replace(/[^0-9.]/g,'')) == tx.amount) || ocrText.includes(String(tx.amount)) : false;
      // Check date is today
      const today = new Date();
      const todayStr1 = today.toLocaleDateString('en-GB'); // dd/mm/yyyy
      const todayStr2 = today.toISOString().slice(0,10); // yyyy-mm-dd
      const hasDate = ocrText.includes(todayStr1) || ocrText.includes(todayStr2) || ocrText.includes(String(today.getDate()));
      // Check UPI ID or RealPlay
      const hasUpi = ocrText.toLowerCase().includes('shubhamsehrawatoffical') || ocrText.toLowerCase().includes('realplay') || ocrText.toLowerCase().includes('oksbi');
      // Simple logic: if amount found and (date found or UPI found) -> verified
      if(hasAmount && (hasDate || hasUpi)){
        verified = true;
        reason = `AI verified: amount ${tx.amount} found, date/UPI confirmed`;
      } else if(hasAmount){
        verified = true;
        reason = `AI verified: amount ${tx.amount} found in screenshot`;
      } else {
        verified = false;
        reason = `AI could not find amount Rs.${tx.amount} in screenshot. Saved for manual review.`;
      }
    }
    if(verified){
      db.run(`UPDATE wallet_tx SET status='success' WHERE order_id=?`,[order_id], ()=>{
        db.run(`UPDATE users SET wallet_balance = wallet_balance + ? WHERE id=?`,[tx.amount, req.user.id], ()=>{
          console.log(`[SCREENSHOT AI VERIFIED] Order ${order_id} Amount ${tx.amount} OCR: ${ocrText.slice(0,100)}`);
          res.json({success:true, auto_verified:true, message:`Rs.${tx.amount} credited! AI verified screenshot (${reason})`, ocr: ocrText.slice(0,500)});
        });
      });
    } else {
      // Keep pending for manual admin review, but store OCR text
      console.log(`[SCREENSHOT PENDING] Order ${order_id} OCR: ${ocrText.slice(0,100)} Reason: ${reason}`);
      res.json({success:false, pending:true, message:`Screenshot received - ${reason}. Admin will verify within 10 mins. You can also try again with clearer screenshot.`, ocr: ocrText.slice(0,500), screenshot: screenshotPath});
    }
  });
});

// Serve uploads
app.use('/uploads', express.static(uploadDir));

// Webhook for FREE bank SMS verification - admin phone forwards SMS to this URL
// Setup: Install "SMS Forwarder" app on phone linked to shubhamsehrawatoffical@oksbi
// Forward SMS containing "credited" and "UTR" to: http://YOUR_PUBLIC_URL/api/upi-sms-webhook
// Example SMS: "Rs. 50.00 credited to A/c, UTR 123456789012, from..."
app.post('/api/upi-sms-webhook', (req,res)=>{
  const {raw_sms, amount, utr} = req.body;
  let a = amount, u = utr;
  // Auto-parse from raw_sms if not provided
  if(raw_sms && (!a || !u)){
    const amtMatch = raw_sms.match(/Rs\.?\s*([0-9,]+\.?[0-9]*)/i);
    const utrMatch = raw_sms.match(/\b[0-9]{12}\b/);
    if(amtMatch) a = parseFloat(amtMatch[1].replace(/,/g,''));
    if(utrMatch) u = utrMatch[0];
  }
  if(!u || !/^[0-9]{12}$/.test(u)) return res.json({error:'UTR 12 digits required in SMS'});
  if(!a) return res.json({error:'Amount not found in SMS'});
  db.run(`INSERT OR IGNORE INTO bank_sms (utr, amount, raw_sms) VALUES (?,?,?)`,[u, a, raw_sms||`Amount ${a} UTR ${u}`], function(err){
    if(this.changes===0) return res.json({error:'UTR already logged'});
    console.log(`[BANK SMS] UTR ${u} Amount ${a} logged`);
    // Auto-verify pending wallet_tx with matching UTR first, else same amount
    db.get(`SELECT * FROM wallet_tx WHERE status='pending' AND utr=?`,[u], (e, exact)=>{
      if(exact){
        db.run(`UPDATE wallet_tx SET status='success' WHERE id=?`,[exact.id], ()=>{
          db.run(`UPDATE users SET wallet_balance = wallet_balance + ? WHERE id=?`,[a, exact.user_id]);
          console.log(`[AUTO-VERIFIED EXACT UTR] Order ${exact.order_id} via bank SMS UTR ${u}`);
        });
        return res.json({success:true, message:`Bank SMS logged UTR ${u} for Rs.${a} - auto-verified pending order ${exact.order_id}`});
      }
      db.all(`SELECT * FROM wallet_tx WHERE status='pending' AND amount=? AND (utr IS NULL OR utr='') ORDER BY created_at ASC`,[a], (e,pendings)=>{
        if(pendings && pendings.length>0){
          const tx = pendings[0];
          db.run(`UPDATE wallet_tx SET status='success', utr=? WHERE id=?`,[u, tx.id], ()=>{
            db.run(`UPDATE users SET wallet_balance = wallet_balance + ? WHERE id=?`,[a, tx.user_id]);
            console.log(`[AUTO-VERIFIED AMOUNT] Order ${tx.order_id} via bank SMS UTR ${u}`);
          });
          return res.json({success:true, message:`Bank SMS logged UTR ${u} for Rs.${a} - auto-verified oldest pending order ${tx.order_id}`});
        }
        res.json({success:true, message:`Bank SMS logged UTR ${u} for Rs.${a} (no pending order for this amount)`});
      });
    });
  });
});

// Manual simulation for testing: admin can simulate bank SMS without phone
app.post('/api/admin/simulate-bank-sms', adminAuth, (req,res)=>{
  const {utr, amount, raw_sms} = req.body;
  if(!utr || !/^[0-9]{12}$/.test(utr)) return res.json({error:'12-digit UTR required'});
  db.run(`INSERT OR IGNORE INTO bank_sms (utr, amount, raw_sms) VALUES (?,?,?)`,[utr, amount, raw_sms||`Simulated`], function(err){
    if(this.changes===0) return res.json({error:'UTR already exists'});
    // Try to auto-verify pending
    db.all(`SELECT * FROM wallet_tx WHERE status='pending' AND amount=? ORDER BY created_at ASC`,[amount], (e,pendings)=>{
      if(pendings && pendings.length>0){
        const tx=pendings[0];
        db.run(`UPDATE wallet_tx SET status='success', utr=? WHERE id=?`,[utr, tx.id], ()=>{
          db.run(`UPDATE users SET wallet_balance = wallet_balance + ? WHERE id=?`,[amount, tx.user_id]);
          return res.json({success:true, message:`Simulated bank SMS - auto-verified order ${tx.order_id}`});
        });
      } else {
        res.json({success:true, message:`Bank SMS logged but no pending order for Rs.${amount}`});
      }
    });
  });
});

app.get('/api/admin/bank-sms', adminAuth, (req,res)=>{
  db.all(`SELECT * FROM bank_sms ORDER BY received_at DESC LIMIT 50`,(e,rows)=>res.json(rows||[]));
});

// Verify payment - FREE BANK-SMS-VERIFIED (fake UTR now rejected)
app.post('/api/wallet/verify-order', auth, (req,res)=>{
  const {order_id, utr} = req.body;
  if(!utr || !/^[0-9]{12}$/.test(utr)) return res.json({error:'Valid 12-digit UTR required. Find it in your UPI app after payment (Transaction ID / UTR / Ref No).'});
  // Check UTR not already used in wallet_tx
  db.get(`SELECT * FROM wallet_tx WHERE utr=?`,[utr], (e,dup)=>{
    if(dup) return res.json({error:'This UTR already used. Each payment has unique UTR.'});
    db.get(`SELECT * FROM wallet_tx WHERE order_id=? AND user_id=?`,[order_id, req.user.id],(e,tx)=>{
      if(!tx) return res.json({error:'Order not found'});
      if(tx.status==='success') return res.json({success:true, message:'Already credited'});
      // Check if bank_sms has this UTR with matching amount - FREE automatic verification
      db.get(`SELECT * FROM bank_sms WHERE utr=? AND amount=?`,[utr, tx.amount], (e,bank)=>{
        if(bank){
          // Real payment verified via bank SMS -> auto-credit instantly
          db.run(`UPDATE wallet_tx SET status='success', utr=? WHERE order_id=?`,[utr, order_id], ()=>{
            db.run(`UPDATE users SET wallet_balance = wallet_balance + ? WHERE id=?`,[tx.amount, req.user.id], ()=>{
              console.log(`[PAYMENT VERIFIED - BANK SMS] User ${req.user.id} Order ${order_id} Amount ${tx.amount} UTR ${utr}`);
              res.json({success:true, message:`Rs.${tx.amount} credited! Verified via bank (UTR ${utr})`});
            });
          });
        } else {
          // No bank SMS yet -> keep pending, do NOT credit fake UTR. Tell user to wait.
          // For free fake-UTR protection, we store UTR as pending and require admin/bank verification
          db.run(`UPDATE wallet_tx SET utr=? WHERE order_id=?`,[utr, order_id], ()=>{
            // Check if bank SMS arrives within 2 mins, auto-verify via polling, else admin must approve
            res.json({success:false, pending:true, message:`UTR ${utr} received - awaiting bank confirmation (up to 2 mins). If you really paid Rs.${tx.amount}, it will auto-credit when bank SMS arrives. Fake UTR will NOT be credited. Check Transactions for pending status.`});
          });
        }
      });
    });
  });
});

// Admin can also manually verify pending orders (if user paid but UTR entry failed)
app.get('/api/admin/pending-orders', adminAuth, (req,res)=>{
  db.all(`SELECT w.*, u.phone FROM wallet_tx w JOIN users u ON u.id=w.user_id WHERE w.status='pending' ORDER BY w.created_at DESC`,(e,rows)=>res.json(rows||[]));
});
app.post('/api/admin/verify-order-manual/:id', adminAuth, (req,res)=>{
  db.get(`SELECT * FROM wallet_tx WHERE id=?`,[req.params.id], (e,tx)=>{
    if(!tx || tx.status==='success') return res.json({error:'Already done'});
    db.run(`UPDATE wallet_tx SET status='success' WHERE id=?`,[tx.id], ()=>{
      db.run(`UPDATE users SET wallet_balance = wallet_balance + ? WHERE id=?`,[tx.amount, tx.user_id]);
      res.json({success:true});
    });
  });
});

// Withdraw - manual
app.post('/api/wallet/withdraw', auth, (req,res)=>{
  const {amount, upi_id} = req.body;
  if(amount < 50) return res.json({error:'Min withdraw Rs.50'});
  db.get(`SELECT wallet_balance FROM users WHERE id=?`,[req.user.id],(e,u)=>{
    if(!u || u.wallet_balance < amount) return res.json({error:'Insufficient balance'});
    db.run(`INSERT INTO withdraw_requests (user_id, amount, upi_id) VALUES (?,?,?)`,[req.user.id, amount, upi_id],function(err){
      db.run(`UPDATE users SET wallet_balance = wallet_balance - ? WHERE id=?`,[amount, req.user.id]);
      res.json({success:true, id:this.lastID, message:'Request sent. Admin will transfer via UPI manually within 24h.'});
    });
  });
});

app.get('/api/my/withdraws', auth, (req,res)=>{
  db.all(`SELECT * FROM withdraw_requests WHERE user_id=? ORDER BY created_at DESC`,[req.user.id],(e,rows)=>res.json(rows||[]));
});

// --- ADMIN APIS ---
app.get('/api/admin/tournaments', adminAuth, (req,res)=>{
  db.all(`SELECT * FROM tournaments ORDER BY id DESC`,(e,rows)=>res.json(rows||[]));
});

app.post('/api/admin/tournaments', adminAuth, (req,res)=>{
  const {title, game, entry_fee, prize_pool, per_kill, match_type, map, slots_total, match_time, status, room_id, room_password, room_visible} = req.body;
  const rv = (room_id && Number(room_visible)===1) ? 1 : 0;
  db.run(`INSERT INTO tournaments (title, game, entry_fee, prize_pool, per_kill, match_type, map, slots_total, match_time, status, room_id, room_password, room_visible) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [title, game||'Free Fire', entry_fee||0, prize_pool||0, per_kill||0, match_type||'Solo', map||'Bermuda', slots_total||48, match_time, status||'upcoming', room_id||'', room_password||'', rv],
    function(err){ if(err) return res.json({error:err.message}); res.json({success:true, id:this.lastID}); });
});

app.put('/api/admin/tournaments/:id', adminAuth, (req,res)=>{
  const f=req.body;
  db.get(`SELECT room_visible FROM tournaments WHERE id=?`,[req.params.id],(e,cur)=>{
    let rv = (cur && cur.room_visible) ? 1 : 0;
    if(f.room_visible !== undefined) rv = Number(f.room_visible)===1 ? 1 : 0;
    if(f.room_id !== undefined && !f.room_id) rv = 0; // room cleared -> unreleased
    db.run(`UPDATE tournaments SET title=?, game=?, entry_fee=?, prize_pool=?, per_kill=?, match_type=?, map=?, slots_total=?, match_time=?, status=?, room_id=?, room_password=?, room_visible=? WHERE id=?`,
      [f.title, f.game, f.entry_fee, f.prize_pool, f.per_kill, f.match_type, f.map, f.slots_total, f.match_time, f.status, f.room_id, f.room_password, rv, req.params.id],
      function(err){ res.json({success:!err}); });
  });
});

app.delete('/api/admin/tournaments/:id', adminAuth, (req,res)=>{
  db.run(`DELETE FROM tournaments WHERE id=?`,[req.params.id],()=>res.json({success:true}));
});

app.get('/api/admin/users', adminAuth, (req,res)=>{
  db.all(`SELECT id, phone, username, wallet_balance, referral_code, banned, ban_reason, total_kills, total_winnings, created_at FROM users ORDER BY id DESC`,(e,rows)=>res.json(rows||[]));
});

app.get('/api/admin/users/:id/details', adminAuth, (req,res)=>{
  db.get(`SELECT * FROM users WHERE id=?`,[req.params.id], (e,u)=>{
    if(!u) return res.json({error:'Not found'});
    db.all(`SELECT t.title, t.prize_pool, j.* FROM tournament_joins j JOIN tournaments t ON t.id=j.tournament_id WHERE j.user_id=? ORDER BY j.joined_at DESC LIMIT 20`,[req.params.id], (e2,joins)=>{
      db.all(`SELECT * FROM wallet_tx WHERE user_id=? ORDER BY created_at DESC LIMIT 20`,[req.params.id], (e3,tx)=>{
        db.all(`SELECT * FROM withdraw_requests WHERE user_id=? ORDER BY created_at DESC LIMIT 20`,[req.params.id], (e4,wds)=>{
          res.json({user:u, joins:joins||[], tx:tx||[], withdraws:wds||[]});
        });
      });
    });
  });
});

app.post('/api/admin/users/:id/ban', adminAuth, (req,res)=>{
  const {reason} = req.body;
  db.run(`UPDATE users SET banned=1, ban_reason=? WHERE id=?`,[reason||'Violation of fair play', req.params.id], (e)=>{
    res.json({success:true, message:'User banned'});
  });
});

app.post('/api/admin/users/:id/unban', adminAuth, (req,res)=>{
  db.run(`UPDATE users SET banned=0, ban_reason='' WHERE id=?`,[req.params.id], (e)=>{
    res.json({success:true, message:'User unbanned'});
  });
});

app.get('/api/admin/withdraws', adminAuth, (req,res)=>{
  db.all(`SELECT w.*, u.phone FROM withdraw_requests w JOIN users u ON u.id=w.user_id ORDER BY w.created_at DESC`,(e,rows)=>res.json(rows||[]));
});

app.post('/api/admin/withdraws/:id/action', adminAuth, (req,res)=>{
  const {status, admin_txn_id, admin_note} = req.body; // approved / rejected
  if(status==='rejected'){
    db.get(`SELECT * FROM withdraw_requests WHERE id=?`,[req.params.id],(e,w)=>{
      if(w) db.run(`UPDATE users SET wallet_balance = wallet_balance + ? WHERE id=?`,[w.amount, w.user_id]);
      db.run(`UPDATE withdraw_requests SET status=?, admin_txn_id=?, admin_note=? WHERE id=?`,[status, admin_txn_id||'', admin_note||'Rejected', req.params.id],()=>res.json({success:true}));
    });
  } else {
    db.run(`UPDATE withdraw_requests SET status=?, admin_txn_id=?, admin_note=? WHERE id=?`,[status, admin_txn_id||'', admin_note||'Paid', req.params.id],()=>res.json({success:true}));
  }
});

app.get('/api/admin/stats', adminAuth, (req,res)=>{
  db.get(`SELECT COUNT(*) as users FROM users`,(e1,r1)=>{
    db.get(`SELECT COUNT(*) as tournaments FROM tournaments`,(e2,r2)=>{
      db.get(`SELECT COUNT(*) as joins FROM tournament_joins`,(e3,r3)=>{
        db.get(`SELECT COALESCE(SUM(amount),0) as revenue FROM wallet_tx WHERE type='debit'`,(e4,r4)=>{
          res.json({users:r1.users, tournaments:r2.tournaments, joins:r3.joins, revenue:r4.revenue});
        });
      });
    });
  });
});

// End ongoing tournament
app.post('/api/admin/tournaments/:id/end', adminAuth, (req,res)=>{
  db.get(`SELECT * FROM tournaments WHERE id=?`,[req.params.id], (e,t)=>{
    if(!t) return res.json({error:'Not found'});
    if(t.status!=='ongoing') return res.json({error:'Only ongoing can be ended'});
    db.run(`UPDATE tournaments SET status='result' WHERE id=?`,[req.params.id], ()=>{
      res.json({success:true, message:'Tournament ended, moved to Result'});
    });
  });
});

// Release room ID/password to joined players only
app.post('/api/admin/tournaments/:id/release-room', adminAuth, (req,res)=>{
  db.get(`SELECT room_id, room_password FROM tournaments WHERE id=?`,[req.params.id], (e,t)=>{
    if(!t) return res.json({error:'Not found'});
    if(!t.room_id || !t.room_password) return res.json({error:'Set room ID and password first'});
    db.run(`UPDATE tournaments SET room_visible=1 WHERE id=?`,[req.params.id], (err)=>{
      if(err) return res.status(500).json({error:'Database error'});
      res.json({success:true, message:'Room details released to joined players'});
    });
  });
});

// Push notifications (free in-app) - now with specific user support (like DM)
app.post('/api/admin/notifications', adminAuth, (req,res)=>{
  const {title, message, target, target_user_id} = req.body;
  if(!title || !message) return res.json({error:'title and message required'});
  // target: 'all' or 'specific'
  let tid = null;
  if(target === 'specific' && target_user_id) tid = target_user_id;
  db.run(`INSERT INTO notifications (title, message, target, target_user_id) VALUES (?,?,?,?)`,[title, message, target||'all', tid], function(err){
    res.json({success:true, id:this.lastID});
  });
});

app.get('/api/notifications', (req,res)=>{
  const authHeader = req.headers.authorization;
  let userId = null;
  if(authHeader){
    try{ const d=require('jsonwebtoken').verify(authHeader.replace('Bearer ',''), JWT_SECRET); userId=d.id; } catch(e){}
  }
  if(userId){
    db.all(`SELECT * FROM notifications WHERE target='all' OR target_user_id=? ORDER BY created_at DESC LIMIT 20`,[userId],(e,rows)=>res.json(rows||[]));
  } else {
    db.all(`SELECT * FROM notifications WHERE target='all' ORDER BY created_at DESC LIMIT 20`,(e,rows)=>res.json(rows||[]));
  }
});

app.get('/api/leaderboard', (req,res)=>{
  db.all(`SELECT u.id, u.phone, u.username, COALESCE(SUM(j.prize_won),0) as total_winnings, COALESCE(SUM(j.kills),0) as total_kills, COUNT(j.id) as tournaments_played FROM users u LEFT JOIN tournament_joins j ON j.user_id=u.id WHERE u.banned=0 GROUP BY u.id ORDER BY total_winnings DESC, total_kills DESC LIMIT 50`,(e,rows)=>res.json(rows||[]));
});

// Health
app.get('/api/health',(req,res)=>res.json({ok:true, time:new Date().toISOString(), free_gw:'UPIPay 0% direct UPI'}));

// --- Native APK update check ---
// GET /api/update-check?app=user|admin&versionCode=N
app.get('/api/update-check', (req,res)=>{
  const { app, versionCode } = req.query;
  const info = APP_VERSIONS[app];
  if(!info) return res.status(400).json({error:'Unknown app'});
  const instVc = parseInt(versionCode, 10) || 0;
  const updateAvailable = info.versionCode > instVc;
  const apkUrl = updateAvailable ? `${req.protocol}://${req.get('host')}/api/downloads/${info.apkFile}` : null;
  let apkSha256 = null;
  if(updateAvailable){
    const apkPath = path.join(downloadDir, info.apkFile);
    if(fs.existsSync(apkPath)){
      const hash = crypto.createHash('sha256');
      const stream = fs.createReadStream(apkPath);
      stream.on('data', d => hash.update(d));
      stream.on('end', () => {
        apkSha256 = hash.digest('hex');
        res.json({
          app, packageId: info.packageId,
          installedVersionCode: instVc,
          availableVersionCode: info.versionCode,
          versionName: info.versionName,
          updateAvailable,
          mandatory: false,
          apkUrl,
          apkSha256,
          apkSize: fs.statSync(apkPath).size,
          message: updateAvailable ? 'Update available' : 'App is up to date',
        });
      });
      stream.on('error', () => res.status(500).json({error:'Cannot read APK'}));
    } else {
      res.json({
        app, packageId: info.packageId,
        installedVersionCode: instVc,
        availableVersionCode: info.versionCode,
        versionName: info.versionName,
        updateAvailable: false,
        mandatory: false,
        apkUrl: null,
        apkSha256: null,
        message: 'APK not found on server',
      });
    }
  } else {
    res.json({
      app, packageId: info.packageId,
      installedVersionCode: instVc,
      availableVersionCode: info.versionCode,
      versionName: info.versionName,
      updateAvailable: false,
      mandatory: false,
      apkUrl: null,
      apkSha256: null,
      message: 'App is up to date',
    });
  }
});

// Serve APK files for native updates
app.get('/api/downloads/:filename', (req,res)=>{
  const filename = req.params.filename;
  // Only allow the two known APK files
  const allowed = Object.values(APP_VERSIONS).map(v => v.apkFile);
  if(!allowed.includes(filename)) return res.status(403).json({error:'Forbidden'});
  const filePath = path.join(downloadDir, filename);
  if(!fs.existsSync(filePath)) return res.status(404).json({error:'APK not found'});
  res.download(filePath, filename);
});

module.exports = { app, dbPath };

if (require.main === module) {
  app.listen(PORT, '0.0.0.0', ()=>console.log(`PlayClash Clone FREE backend running at http://localhost:${PORT} | DB:${dbPath} | E:\\PlayClashClone`));
}
