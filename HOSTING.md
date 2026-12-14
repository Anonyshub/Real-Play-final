> **Outdated:** this guide predates the Firestore migration. Use **DEPLOY.md** instead.

# Real Play - Public Hosting Guide (Fix Outside WiFi Issue)

Your backend currently runs at `http://192.168.31.221:3000` - only works on same WiFi.
To make it work for **anyone on internet**, you need to host it publicly. Free options:

## Option 1: Instant Free Tunnel (30 seconds, no signup) - Test Outside WiFi
Uses `localtunnel` to expose your local PC to a public URL like `https://realplay31.loca.lt`

1. Keep backend running:
   ```
   cd E:\PlayClashClone
   node backend/server.js
   ```

2. In new terminal:
   ```
   npx --yes localtunnel --port 3000 --subdomain realplay31
   ```
   You will get: `your url is: https://realplay31.loca.lt`  <-- share this

3. Now anyone can open: `https://realplay31.loca.lt/user/` and `https://realplay31.loca.lt/admin/`

4. For APK to work outside WiFi, update:
   - `E:\PlayClashClone\android-user\app\src\main\java\com\realplay\user\MainActivity.java` HOME_URL to `https://realplay31.loca.lt/user/`
   - `E:\PlayClashClone\android-admin\app\src\main\java\com\realplay\admin\AdminActivity.java` to `https://realplay31.loca.lt/admin/`
   - Rebuild APKs: `E:\Android\gradle-8.4\bin\gradle.bat assembleDebug` in each folder

**Note:** localtunnel URL dies when you close PC. Good for testing.

## Option 2: Permanent Free Hosting (Recommended for Production)
Deploy to Render (free, no card, 750 hrs/mo - enough for 24/7):

1. Create GitHub repo, push `E:\PlayClashClone`:
   ```
   cd E:\PlayClashClone
   git init
   git add .
   git commit -m "Real Play"
   git remote add origin https://github.com/YOURUSERNAME/realplay.git
   git push -u origin main
   ```

2. Go to https://render.com -> Sign up (free) -> New -> Web Service -> Connect your GitHub repo

3. Settings:
   - Build Command: `npm install`
   - Start Command: `node backend/server.js`
   - Environment: `PORT=3000` (Render sets PORT env, our server uses 3000 - it will auto use process.env.PORT if you update server.js to use it)
   - Plan: Free

4. Deploy -> you get `https://realplay.onrender.com`

5. Update APKs HOME_URL to `https://realplay.onrender.com/user/` and rebuild.

6. Download website `E:\PlayClashClone\index.html` update all links from `http://localhost:3000` to `https://realplay.onrender.com`

## Update server.js to use Render PORT
Change line 9 in backend/server.js:
```js
const PORT = process.env.PORT || 3000;
```

## Quick Test Outside WiFi
Turn off WiFi on phone, use mobile data, open your public URL. If it loads, hosting works.

Need help? Tell me which option you want and I will configure it.
