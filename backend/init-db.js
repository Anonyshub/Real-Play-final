const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const dbPath = path.join(__dirname, 'database.db');
const db = new sqlite3.Database(dbPath);

db.serialize(() => {
  // Users
  db.run(`CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    phone TEXT UNIQUE NOT NULL,
    username TEXT,
    password TEXT,
    wallet_balance REAL DEFAULT 0,
    referral_code TEXT UNIQUE,
    referred_by TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  // Admins
  db.run(`CREATE TABLE IF NOT EXISTS admins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL
  )`);

  // Tournaments
  db.run(`CREATE TABLE IF NOT EXISTS tournaments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    game TEXT DEFAULT 'Free Fire',
    entry_fee REAL DEFAULT 0,
    prize_pool REAL DEFAULT 0,
    per_kill REAL DEFAULT 0,
    match_type TEXT DEFAULT 'Solo',
    map TEXT DEFAULT 'Bermuda',
    slots_total INTEGER DEFAULT 100,
    slots_joined INTEGER DEFAULT 0,
    match_time DATETIME,
    room_id TEXT,
    room_password TEXT,
    room_visible INTEGER DEFAULT 0,
    status TEXT DEFAULT 'upcoming',
    image_url TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  // Joined members
  db.run(`CREATE TABLE IF NOT EXISTS tournament_joins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tournament_id INTEGER,
    user_id INTEGER,
    game_id TEXT,
    position TEXT,
    kills INTEGER DEFAULT 0,
    prize_won REAL DEFAULT 0,
    status TEXT DEFAULT 'joined',
    joined_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(tournament_id) REFERENCES tournaments(id),
    FOREIGN KEY(user_id) REFERENCES users(id),
    UNIQUE(tournament_id, user_id)
  )`);

  // Wallet transactions
  db.run(`CREATE TABLE IF NOT EXISTS wallet_tx (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    amount REAL,
    type TEXT,
    status TEXT DEFAULT 'success',
    method TEXT,
    order_id TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(user_id) REFERENCES users(id)
  )`);

  // Withdraw requests - manual
  db.run(`CREATE TABLE IF NOT EXISTS withdraw_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    amount REAL,
    upi_id TEXT,
    status TEXT DEFAULT 'pending',
    admin_txn_id TEXT,
    admin_note TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(user_id) REFERENCES users(id)
  )`);

  // OTPs for free verification
  db.run(`CREATE TABLE IF NOT EXISTS otps (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    phone TEXT NOT NULL,
    otp TEXT NOT NULL,
    purpose TEXT DEFAULT 'register',
    expires_at DATETIME,
    used INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  // Add UTR column to wallet_tx if not exists
  db.run(`ALTER TABLE wallet_tx ADD COLUMN utr TEXT`, (e)=>{});
  db.run(`ALTER TABLE wallet_tx ADD COLUMN screenshot_url TEXT`, (e)=>{});
  db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_utr ON wallet_tx(utr) WHERE utr IS NOT NULL AND utr != ''`);

  // Room release flag: credentials are only exposed to joined players when 1
  db.run(`ALTER TABLE tournaments ADD COLUMN room_visible INTEGER DEFAULT 0`, (e)=>{});

  // Bank SMS log for FREE automatic verification (phone forwards bank SMS to webhook)
  db.run(`CREATE TABLE IF NOT EXISTS bank_sms (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    utr TEXT UNIQUE,
    amount REAL,
    raw_sms TEXT,
    received_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  // Ban system
  db.run(`ALTER TABLE users ADD COLUMN banned INTEGER DEFAULT 0`, (e)=>{});  db.run(`ALTER TABLE users ADD COLUMN ban_reason TEXT`, (e)=>{});
  db.run(`ALTER TABLE users ADD COLUMN total_kills INTEGER DEFAULT 0`, (e)=>{});
  db.run(`ALTER TABLE users ADD COLUMN total_winnings REAL DEFAULT 0`, (e)=>{});

  // Push notifications (free in-app) - now with specific user target
  db.run(`CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    target TEXT DEFAULT 'all',
    target_user_id INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
  db.run(`ALTER TABLE notifications ADD COLUMN target_user_id INTEGER`, (e)=>{});

  // Seed admin from env only; never a hardcoded default password.
  const bcrypt = require('bcryptjs');
  const adminUser = process.env.ADMIN_USERNAME;
  const adminPwd = process.env.ADMIN_PASSWORD;
  if (adminPwd === 'admin123' && process.env.NODE_ENV === 'production') {
    throw new Error('Refusing to seed admin with the default "admin123" password in production.');
  }
  if (adminUser && adminPwd) {
    const adminPass = bcrypt.hashSync(adminPwd, 10);
    db.run(`INSERT OR IGNORE INTO admins (username, password) VALUES (?, ?)`, [adminUser, adminPass], () => {
      console.log(`Admin seeded from env: ${adminUser}`);
    });
  } else {
    console.log('Admin seed skipped: set ADMIN_USERNAME and ADMIN_PASSWORD, then re-run npm run init-db.');
  }

  // Seed sample tournaments
  db.get("SELECT COUNT(*) as c FROM tournaments", (e,row)=>{
    if(row && row.c===0){
      const stmt = db.prepare(`INSERT INTO tournaments (title, game, entry_fee, prize_pool, per_kill, match_type, map, slots_total, match_time, status) VALUES (?,?,?,?,?,?,?,?,?,?)`);
      const now = new Date();
      const addHours = (h)=> new Date(now.getTime()+h*3600000).toISOString().slice(0,19).replace('T',' ');
      stmt.run('Free Fire Solo #1','Free Fire',30,2500,20,'Solo','Bermuda',48,addHours(2),'upcoming');
      stmt.run('Free Fire Duo Battle','Free Fire',50,4000,15,'Duo','Purgatory',50,addHours(5),'upcoming');
      stmt.run('Free Fire Squad Clash','Free Fire',100,8000,25,'Squad','Kalahari',48,addHours(-2),'ongoing');
      stmt.run('Free Fire Daily Result','Free Fire',20,1500,10,'Solo','Bermuda',100,addHours(-24),'result');
      stmt.finalize(()=>console.log('Sample tournaments seeded'));
    }
  });
});

setTimeout(()=>{ db.close(); console.log('DB init done at', dbPath); }, 1000);
