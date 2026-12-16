# Real Play - Premium Tournament Platform
**Package:** `com.realplay.user` (User) + `com.realplay.admin` (Admin)  
**Location:** `E:\Real-Play-main`  
**Gateway:** UPI direct payments (UPI ID is an env var, `ADMIN_UPI`)  
**Theme:** Premium Navy #0B1426 + Champagne Gold #C9A86A (not AI look)

## Structure
```
E:\Real-Play-main\
  backend\server.js       - entry point (SQLite fallback by default)
  backend\app-firestore.js- Firestore-backed Express app (DATA_BACKEND=firestore)
  backend\db\             - data layer (routes never touch Firestore directly)
  backend\legacy\         - untouched SQLite app, used as fallback
  backend\database.db     - legacy SQLite DB (gitignored)
  backend\init-db.js      - SQLite initializer (fallback only)
  admin\index.html        - Admin Web Panel - /admin/
  user-app\index.html     - User App PWA - /user/
  android-user\           - Android WebView wrapper (com.realplay.user)
  android-admin\          - Android WebView wrapper (com.realplay.admin)
  firestore.rules / firestore.indexes.json
  render.yaml             - Render Blueprint
  DEPLOY.md               - step-by-step hosting guide
```

## Run Backend locally
```powershell
cd E:\Real-Play-main
npm install
copy .env.example .env    # then fill in values; .env is gitignored
npm start                 # SQLite fallback at http://localhost:3000
```

Firestore mode (needs `secrets/firebase-service-account.json`):
```powershell
npm run start:firestore
```

Open:
- User App: http://localhost:3000/user/
- Admin Panel: http://localhost:3000/admin/ (credentials come from `ADMIN_USERNAME` / `ADMIN_PASSWORD`)
- Health: http://localhost:3000/api/health

There are no default credentials. The admin is seeded once from env, bcrypt
hashed, only when no admin exists. Production refuses the `admin123` password.

For hosting, follow **DEPLOY.md**.

## How Admin Controls User App (Integrated via same DB)
1. Admin creates tournament (Title, Entry, Prize, Per Kill, Time) -> instantly appears in User App Upcoming tab
2. User joins -> coins deducted, slot count increments (live)
3. Before match: Admin sets Room ID/Pass + changes status to `ongoing` -> User sees Room ID in detail sheet
4. After match: Admin sets to `result`, sets winners -> User sees in Result tab
5. Add Money: User taps Add Money -> backend creates `upi://pay?pa=shubhamsehrawatoffical@oksbi&pn=RealPlay&am=100&tr=RP...` -> opens PhonePe/GPay directly -> Verify -> credited
6. Withdraw: User requests -> Admin panel sees request -> Admin pays manually via GPay to user's UPI -> clicks Approve with Txn ID -> user sees approved

All via free 0% UPI - no Cashfree/Razorpay fee.

## Build APKs
1. Install Android Studio
2. Open `E:\Real-Play-main\android-user` -> `HOME_URL` in MainActivity.java must point at the deployed HTTPS URL (`https://YOUR-URL/user/`)
3. Build -> Generate Signed APK (package com.realplay.user)
4. Same for `android-admin` (com.realplay.admin) - HOME_URL = `https://YOUR-URL/admin/`
5. Signing credentials live in the gitignored `keystore.properties`
   (copy `keystore.properties.example` on a new machine). Same `realplay.jks`,
   same package IDs; never regenerate them.

To distribute without Play Store (as researched):
- Host APK on your site `https://yourdomain.com/RealPlay.apk` + direct download link
- Share via Telegram / WhatsApp Channel
- Optional: publish to APKPure / Aptoide / F-Droid (free)

## Removed for Free Tier (as per research)
- Lottery, Shop, Crypto (TRON/BEP20), Ludo real-time, auto-payout (replaced manual), Gift Cards, Cards - all require paid services. Can be re-added when you earn.

## Premium Design Notes
- Logo: RP monogram gold gradient on navy (SVG, not AI generated)
- Font: Manrope for headings + Inter for body (clean premium, not cheap rounded AI fonts)
- Colors: Deep navy #0B1426, muted champagne gold #C9A86A, not neon/bright
- Cards: 16px radius, subtle border #1E3358, no heavy shadows

## Next Steps You Need To Provide When Hosting
- Follow DEPLOY.md: GitHub repo -> Render Blueprint -> Firebase service account -> env vars
- Domain (optional; Render gives a free HTTPS URL)
- Logo file if you have custom (currently text RP - replace in admin/user HTML)
- Any color tweak?

Legacy data lives at `E:\Real-Play-main\backend\database.db` (empty of users/matches).

## Tranz UPI top-ups (sandbox-first, hard-gated)
Set these env var NAMES in Render (never commit values):
- `TRANZUPI_API_KEY` — the credential already configured in Render; treated as LIVE unless the provider confirms a sandbox key.
- `PAYMENTS_LIVE=true` — required before any live credential may be used.
- `TRANZUPI_SANDBOX_BASE_URL`, `TRANZUPI_SANDBOX_API_KEY` — sandbox-only base URL and test key.
- `TRANZUPI_LIVE_BASE_URL` — live base URL, used only when the gate is open.
- `TRANZUPI_CREATE_PATH` — optional, defaults to `/api/create-order`.
- `TRANZUPI_STATUS_PATH` — server-to-server order-status path (must be supplied by the provider).
- `TRANZUPI_WEBHOOK_SECRET` — optional; TranzUPI signs with the API key, so this can be left unset.
- `PAYMENTS_ENABLED` — default false; when false the app shows "Add money is coming soon".

Webhook URL to register: `https://realplay-5cui.onrender.com/api/payments/webhook`.
Webhook is `application/x-www-form-urlencoded`; fields are k-sorted and HMAC-SHA256 signed with the API key, sent as `X-TranzUPI-Signature`. On webhook we re-confirm via Order status before crediting. `TRANZUPI_STATUS_PATH` still needs the provider's Order status reference. `MANUAL_DEPOSITS` remains false; screenshot/UTR/bank-SMS deposits stay off.
