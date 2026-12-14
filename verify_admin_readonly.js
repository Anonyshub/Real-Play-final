const sqlite3 = require('sqlite3').verbose();
const db = new sqlite3.Database('E:\\Real-Play-main\\backend\\database.db');
db.serialize(() => {
  db.all("SELECT name FROM sqlite_master WHERE type='table'", [], (e, rows) => {
    if (e) { console.log('TABLES ERROR:', e.message); db.close(); return; }
    console.log('Tables:', JSON.stringify(rows.map(r => r.name)));
  });
  db.all("SELECT username FROM admins WHERE username='admin'", [], (e, rows) => {
    if (e) { console.log('ADMINS ERROR:', e.message); db.close(); return; }
    console.log('Admin accounts found:', JSON.stringify(rows.map(r => r.username)));
    db.close();
  });
});
