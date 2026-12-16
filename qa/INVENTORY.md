# Real Play QA Inventory (discovered from code + Playwright)

Baseline tag: `pre-qa-baseline` @ `90b2888`. Generated during this QA session.

## User app screens (19 routes x 2 viewports 390/360 = 38 renders)
home, game/:id, matches/upcoming, matches/ongoing, matches/completed, earn,
leaderboard, menu, page/wallet, page/profile, page/stats, page/notifications,
page/contact, page/faq, page/about, page/privacy, page/terms,
page/change-password, page/add-email.
Additional overlays: join sheet (now with slot grid), match detail, results,
lobby, notifications, joinings, payment pending, withdraw, update, offline/waking.

Auto-generated clickable elements: **302** (0 console errors, 0 horizontal overflow).
Full list: `qa/buttons-user.json`.

## Admin app screens (16 tabs + 7 modals)
dash, tournaments, games, banners, announcement, socials, push, users,
withdraws, refunds, payments, deposits, leaderboard, settings, admins, audit.
Modals: result, player, wallet, game, banner, tournament, finance.

Auto-generated clickable elements: **675** (0 console errors, 0 horizontal overflow).
Full list: `qa/buttons-admin.json`.

## Backend routes: 115
Public: /api/games, /api/banners, /api/games/:id/tournaments, /api/tournaments,
/api/tournaments/:id, /api/tournaments/:id/lobby, /api/tournaments/:id/members,
/api/tournaments/:id/slots, /api/notifications, /api/leaderboard, /api/settings,
/api/server-time, /api/ping, /api/health, /api/payments/config,
/api/payments/webhook, /api/app-download, /api/downloads/:filename.
Auth (user): /api/send-otp, /api/verify-otp, /api/register, /api/login,
/api/forgot-password, /api/verify-reset-otp, /api/reset-password,
/api/my/profile, /api/my/wallet, /api/my/contests, /api/my/withdraws,
/api/my/change-password, /api/my/email/*, /api/tournaments/:id/join,
/api/tournaments/:id/joined, /api/payments/create-order, /api/payments/:id/check,
/api/payments/:id/cancel, /api/wallet/*, /api/push/*.
Admin (perm-gated): /api/admin/* (admins, audit, tournaments + result/save/correct/
payout/cancel/end/release-room/joins/players/duplicate, users + details/history/
ban/unban/reset-password/identity/lock/unlock/wallet-adjust, payments + :id/
reconcile/recheck-pending, refunds, finance, withdraws, stats, games, banners,
upload, notifications, settings, bank-sms, pending-orders, push).
Gates: `auth`, `adminAuth`, `requirePerm` (manageAdmins, viewAudit, manageMatches,
declareResults, managePayouts, viewPlayers, blockPlayers, resetUserPassword,
lockAccount, walletAdjust, manageWithdrawals, viewRefunds, manageRefunds,
manageGames, manageBanners, sendNotifications, viewDashboard).

## Flags / env vars
PAYMENTS_ENABLED, PAYMENTS_LIVE, TRANZUPI_API_KEY, TRANZUPI_SANDBOX_BASE_URL,
TRANZUPI_SANDBOX_API_KEY, TRANZUPI_LIVE_BASE_URL, TRANZUPI_CREATE_PATH,
TRANZUPI_STATUS_PATH, TRANZUPI_WEBHOOK_SECRET, WEBHOOK_SECRET,
DATA_BACKEND, NODE_ENV, PORT, JWT_SECRET, USER_TOKEN_TTL, ADMIN_TOKEN_TTL,
MANUAL_DEPOSITS, ALLOW_EMAIL_SKIP, OTP_RESEND_SECONDS, OTP_TTL_MINUTES,
OTP_MAX_ATTEMPTS, OTP_HOURLY_LIMIT, OTP_PEPPER, OTP_DEBUG, EMAIL_TRANSPORT,
BREVO_API_KEY, BREVO_SENDER_EMAIL, BREVO_SENDER_NAME, PUSH_ENABLED,
FIREBASE_SERVICE_ACCOUNT, GOOGLE_APPLICATION_CREDENTIALS, CLOUDINARY_CLOUD_NAME,
CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET, ADMIN_USERNAME, ADMIN_PASSWORD,
ADMIN_UPI, DATABASE_PATH, REFUND_SWEEP_MS.
Live gate: PAYMENTS_LIVE=true only; no live keys used in QA.

## Native
android-user MainActivity (WebView, openInApp, openExternal, RPAndroid bridge,
RPBack, RPOpenPush, RPPaymentResume hook) and android-admin AdminActivity.
No onResume WebView reload found -> no APK rebuild required.
