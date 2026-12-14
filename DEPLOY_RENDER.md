> **Outdated:** this guide predates the Firestore migration. Use **DEPLOY.md** instead.

# Deploy Real Play to Render (Free 24x7, PC can be off)

This makes https://realplay.onrender.com work 24x7 even when your PC is off.

## Steps (5 mins):

1. **Create GitHub repo:**
   - Go to https://github.com/new
   - Name: `realplay`
   - Make it Public, don't initialize with README
   - Create

2. **Push E:\PlayClashClone to GitHub (run in PowerShell):**
   ```powershell
   cd E:\PlayClashClone
   git init
   git add .
   git commit -m "Real Play v1"
   git branch -M main
   git remote add origin https://github.com/YOURUSERNAME/realplay.git
   git push -u origin main
   ```
   Replace YOURUSERNAME with your GitHub username. If it asks for password, use a Personal Access Token (GitHub Settings -> Developer settings -> Personal access tokens -> Generate).

3. **Deploy to Render:**
   - Go to https://render.com -> Sign up (free, no card) -> New + -> Web Service
   - Connect your `realplay` GitHub repo
   - Settings:
     - Name: `realplay`
     - Build Command: `npm install`
     - Start Command: `node backend/server.js`
     - Plan: Free
   - Add Environment Variable: `PORT` = `10000` (Render sets this automatically, our server.js now uses process.env.PORT)
   - Click Deploy -> Wait 2 mins -> You get `https://realplay.onrender.com`

4. **Update APKs to use public URL:**
   - Edit `E:\PlayClashClone\android-user\app\src\main\java\com\realplay\user\MainActivity.java`:
     Change `HOME_URL` from `http://192.168.31.221:3000/user/` to `https://realplay.onrender.com/user/`
   - Same for `android-admin\...AdminActivity.java` to `https://realplay.onrender.com/admin/`
   - Rebuild: `E:\Android\gradle-8.4\bin\gradle.bat assembleRelease` in each folder
   - New APKs at `E:\PlayClashClone\downloads\RealPlay-User.apk` (share via website)

5. **Update website:**
   - Edit `E:\PlayClashClone\index.html` - change all `http://192.168.31.221:3000` to `https://realplay.onrender.com`
   - Push again: `git add .; git commit -m "public url"; git push`

Now `https://realplay.onrender.com`, `https://realplay.onrender.com/user/`, `https://realplay.onrender.com/admin/` work 24x7 from anywhere, and APKs loaded from there work outside WiFi with no Play Protect warning (HTTPS).

**Note:** Render free SQLite is ephemeral (resets on redeploy). For permanent DB, add Render Free PostgreSQL (90 days) or use Supabase free. For now SQLite at `/tmp/database.db` is fine for demo. To keep free service from sleeping, add https://uptimerobot.com free monitor every 5 mins to ping `https://realplay.onrender.com/api/health`.

Need help? Tell me your GitHub username and I will push for you if you give a token.
