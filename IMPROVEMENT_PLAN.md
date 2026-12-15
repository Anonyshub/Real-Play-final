# Real Play Improvement Program — Implementation Plan

## 1. Constraints and compatibility

- Preserve existing accounts, usernames, phone numbers, emails, bcrypt hashes, `tokenVersion`,
  wallet balances, wallet ledger documents, joins, tournaments, settings, audit logs, and FCM tokens.
- Preserve Android `applicationId`s (`com.realplay.user`, `com.realplay.admin`), package names,
  signing key (`realplay.jks` / `keystore.properties`), SharedPreferences keys, and update mechanism.
- Keep the legacy SQLite app runnable as the regression-tested fallback and keep `DATA_BACKEND`
  selection intact. Production uses Firestore through the shared repository.
- Use integer coin arithmetic everywhere. Existing stored balances that are whole numbers remain
  unchanged; invalid fractional input is rejected for new financial operations.
- Backfill only derived/compatible fields lazily: legacy joins without an entry-fee receipt use the
  match's current entry fee as the original amount, while every new join stores the exact charged
  amount and debit transaction ID.

## 2. Backend data model and migrations

### 2.1 Ledger
- Enhance wallet transaction documents written by every wallet path with:
  `transactionId` (same as document ID), `previousBalance`, `newBalance`, `initiator`
  (`user:<id>`, `admin:<username>`, `system:<job>`), `idempotencyKey`, `status`, `createdAt`.
- Use deterministic IDs for idempotent operations:
  entry debit `entry_<tournamentId>_<userId>`, refund `refund_<joinId>`, match payout
  `payout_<tournamentId>_<userId>`, admin adjustment `adj_<requestId>`.
- Add `walletTxDto` fields for audit display (`transaction_id`, balances, initiator,
  idempotency key, refund ID).
- Introduce integer helpers (`toCoins`, `assertNonNegativeInt`, `assertPositiveInt`) and use them
  for result rewards, entry fees, prize configuration, and payouts.

### 2.2 Result publication, payout, and corrections
- Tournament lifecycle fields:
  `payoutStatus` (`NOT_PUBLISHED`, `PUBLISHED`, `PAYOUT_PENDING`, `PROCESSING`, `PAID`, `FAILED`),
  `resultPublishedAt`, `resultPublishedBy`, `resultVersion`, `resultSummary`,
  `payoutStartedAt`, `payoutCompletedAt`, `payoutInitiatedBy`, `payoutFailureReason`,
  `publishedResults` (validated rows with userId/username/inGameName/kills/position/
  killReward/positionReward/totalReward), and `resultCorrections` or a `resultCorrections`
  collection for audited corrections.
- `computeResult` accepts configurable position prizes (array or map), never uses the hardcoded
  `RANK_PRIZE_SHARE`; unconfigured positions pay zero. Per-kill and position rewards are integers.
- Match creation/update stores `positionPrizes` (array of `{position, amount}` validated against
  positions with no duplicates/negatives) and `minPlayers` (configurable per match, default derived
  from configured game/type requirement, never a hardcoded global count). Keep `minPlayers`
  optional with a documented fallback to slots for legacy records, overridable by settings
  `minPlayersByType` / `minPlayersByGame`.
- `publishResult(tournamentId, results, admin)` validates the complete payload server-side:
  - tournament exists and is in a publishable state (`ongoing` or `result`, not cancelled/published),
  - every user exists and is a joined player of this match,
  - no duplicate user or position (ties only if `allowTies` explicitly true and then no position
    reward for tied positions unless configured),
  - non-negative integer kills, positive integer positions where supplied,
  - reward math matches server-computed kill/position rewards,
  - rejects duplicate publication / overwrite with a conflict error.
  It writes results, joins, summary, and `PAYOUT_STATUS=PUBLISHED` in a transaction; **no balance
  changes and no payout wallet entries**.
- `processPayout(tournamentId, admin, { requestId })` is a separate explicit action:
  - requires `PUBLISHED`/`FAILED`/retryable state; uses a deterministic payout transaction ID per
    player (`payout_<tid>_<uid>`) and deterministic status field; transactional and
    idempotent under simultaneous requests;
  - credits each player once with a ledger entry, updates stats (`totalKills`, `totalEarning`,
    `matchesPlayed`) once, marks join `paid`, records admin/time, transitions to `PAID`;
  - uses chunked transactions or per-player transactions with resumable state (`PROCESSING` then
    `PAID`) so partial failure can be retried safely; a retry skips already-paid players and
    resumes remaining ones; `FAILED` stores the last error.
  - `payoutStatus` is returned by admin/user APIs; `resultDeclared` remains true for backward
    compatibility once published.
- Audited correction workflow: admin endpoint allows correcting published results before payout
  (or recording an adjustment after payout) with a required reason and audit record; after payout
  it creates a separate correction/refund ledger entry only through an explicit correction action,
  never via silent overwrite. The primary result rows are revalidated before any change.
- Legacy result declaration migration: the old `/result` confirm endpoint becomes publish-only;
  existing already-resulted matches from prior production remain compatible (`PAYOUT_STATUS=PAID`
  derived when `resultDeclared && joins paid` or stored lazily on read; old `declareResult` code
  retained only as an internal migration fallback if needed).

### 2.3 Refunds and automatic insufficient-player cancellation
- New `refunds` collection with permanent records:
  `refundId`, `userId`, `username`, `tournamentId`, `matchName`, `amount`, `type`
  (`automatic` | `manual`), `reason`, `status` (`pending`/`processing`/`completed`/`failed`),
  `initiatedBy`, `createdAt`, `completedAt`, `originalTransactionId`, `originalAmount`,
  `refundTransactionId`, `failureReason`, `auditLog`.
- Join records store `paidAmount`/`entryFee`, `entryTransactionId`, `refundId`,
  `refundedAt`, `refunded`, `status`.
- Deterministic refund ID `refund_<tournamentId>_<userId>` prevents duplicate refunds; refund
  wallet ledger ID matches refund ID / explicit key. Only joined, paid, not-already-refunded
  players are refunded the exact original deducted amount (never current match fee if edited).
  Non-joined and already-refunded players are skipped. No refund when entry fee is zero except a
  permanent zero-record only if appropriate; never credit non-joined users.
- `cancelTournament(id, { type, reason, initiatedBy })` refactors cancellation to use the same
  refund engine with a cancellation status, writes/updates refund records, updates tournament
  status to `cancelled` / `refunded` / `unable_to_start` compatible field (`cancelReason`,
  `refundedAt`, `cancelledBy`), bumps upcoming count only once, and safely resumes partial work.
- Scheduler: `backend/refund-scheduler.js` runs an interval job from `server.js` (and exports a
  testable `runRefundSweep(repo, now)` function). It evaluates stored `upcoming`/`ongoing` matches
  whose configured registration deadline (`registrationDeadline` / `registrationCloseAt`) or
  start time has passed and whose joined count is below the match's configured minimum-player
  requirement, cancels them as insufficient players, and triggers idempotent refunds using the
  repository. The scheduler runs server-side so it works with users offline and admin app closed.
  `effectiveStatus`/`_reconcileTournament` must not auto-move an under-filled match to ongoing
  before the sweep can cancel/refund it; reconciliation checks the configured minimum/refund state.
- Admin refund APIs: list with filters (`type`, `status`, search by username/match ID/refund ID),
  detail view, and manual refund endpoint (owner/authorized permission) with confirmation support,
  request/idempotency ID, duplicate prevention, audit logging, and no ordinary delete/update
  endpoint that removes completed records.

### 2.4 Update metadata and download protection
- Centralize app release metadata in a new backend module (`backend/app-release.js` or equivalent
  `APP_VERSIONS` enhancement) with latest `versionCode`, `versionName`, APK filename, package ID,
  release notes, `mandatory`/optional, size, SHA-256, and release date. Values come from the
  backend release configuration/env and actual APK file metadata, never hardcoded in the website.
- `/api/update-check`:
  - validates `app` and installed `versionCode` robustly (positive integer; invalid metadata
    fails safely rather than reporting a false update);
  - compares installed `versionCode` primarily, returns exact statuses for equal/lower/greater
    (greater = no downgrade, current = latest, lower = update prompt);
  - returns notes, mandatory flag, APK URL, SHA-256, size, version name;
  - public for user app; admin metadata requires admin auth (or otherwise remains protected so no
    public admin functionality/APK exposure); admin APK download requires an authenticated admin
    request or short-lived signed token issued only to an authenticated admin update check.
  - missing/unreadable APK metadata fails safely (no false "update available").
- Public endpoint `/api/app-download` (or `/api/website/download-info`) returning user APK metadata
  for the landing page; excludes admin APK entirely.
- `/api/downloads/:filename`: only user APK is publicly allowed; admin APK requires authorized
  admin token/signature. Remove public static `/downloads` exposure.

### 2.5 Live lobby and admin permissions
- Public/authenticated lobby endpoint `GET /api/tournaments/:id/lobby` (also included in
  tournament detail where appropriate) returning: joined players (privacy-safe usernames/game IDs),
  slots total, slots joined, remaining/available slots, match status, start time, entry fee,
  prize pool, per-kill reward, game mode/type, match ID/match number, rules/instructions, and
  optional registration deadline/min players. Keep result fields separate from pre-match lobby
  data. Validate match id and handle missing matches with 404.
- Scheduler stats endpoint or health detail for last refund sweep (optional, non-sensitive).
- Permissions: add explicit `managePayouts`, `manageRefunds`, `viewRefunds` (and ensure
  `declareResults` covers publish/correction) in `permissions.js`; gate previously ungated
  withdrawal/deposit/admin financial routes (`manageWithdrawals`, `walletAdjust`, etc.);
  owner-only manual refunds/wallet adjustments/payout controls as appropriate. Keep normal admin
  result entry permission per existing role, but all financial mutations audited and validated.
- Preserve all existing admin/user auth semantics; never expose secrets in APK/website; ensure
  CORS/static routes do not leak admin assets or downloads to public browsers.

## 3. Admin app (`admin/index.html`, `admin/admin.css`)

- Branding: `REAL PLAY` in login/sidebar/title where applicable, preserve existing dark premium
  control-room design.
- Match creation/edit: add configurable minimum players and position prizes inputs
  (per-position rows/amounts), stored on tournament; show current values when editing.
- Result modal redesign:
  - match info header from existing record: title, game, type/format, match ID/no, date/time,
    entry fee, prize pool, per-kill reward, joined count, status.
  - debounced username autocomplete (`/api/admin/users?search=...` or dedicated search endpoint)
    returning exact/partial matches with username + user ID/short ID + in-game name for joined
    players; selecting stores underlying user ID; duplicate-player prevention; add/remove/replace
    rows before publish.
  - editable rows with position, kills, auto-calculated kill reward, position reward, total
    reward; client preview mirrors server validation; non-negative integer kills/positive position.
  - validation messages and publish confirmation; button `PUBLISH RESULTS` calls publish-only
    endpoint, saves/associates results, does not credit. Show published state read-only with
    explicit correction workflow needing reason/revalidation.
  - separate `PROCESS PAYOUT` button/modal with confirmation listing player, position, kills,
    total winning amount, total payout amount; backend-only idempotent call; after success show
    `PAID` and payout date/time replacing the button, summary success and totals. Handle
    `PROCESSING`/`FAILED` with retry-safe messaging.
- Add `REFUNDS` tab in sidebar/nav/tabs array: filters automatic/manual/completed/failed/pending,
  search username/match ID/refund ID, table columns Refund ID, player, match ID, match name,
  amount, type, reason, status, date, initiated by; detail modal/panel with original entry
  transaction/amount, refunded amount, reason, type, status, transaction ID, timestamps, admin
  details; authorized manual refund action with confirmation and request id/duplicate prevention;
  never offer delete completed record. Debounced search, pagination/loading/error/empty states.
- Update UI fixes: use real installed admin version from native bridge/UA fallback (not hardcoded
  code 1), authenticated update check, show latest/update/network error states, mandatory flag,
  direct protected download/install for admin APK; check updates non-blockingly after successful
  admin login.
- Keep existing flows working (players, wallet, withdrawals, deposits, leaderboard, notifications,
  settings, admins, audit) and clean broken labels where touched.

## 4. User app (`user-app/*`)

- Branding updates to `REAL PLAY` visible copy while preserving storage keys, API usage, auth,
  registration, email flows, wallet, match flows.
- Route fix: `view-joined-match` and match actions navigate to a dedicated lobby route
  (`lobby/<matchId>`), not `game/<matchId>` after joining; add route and view.
- Pre-match live lobby screen:
  - dark navy background, white panels, blue headers, gold titles, strong contrast, polished
    mobile layout using dedicated lobby CSS;
  - fetch lobby data immediately + poll efficiently (~5–10s) while visible, pause/stop on
    route leave; update joined players, empty/available slots, remaining/total slots, status,
    start time, entry fee, prize pool, per-kill, game mode, match ID, instructions;
  - network failure handling: show explicit "Unable to refresh" / offline state and timestamp,
    do not present stale data as current; clear/replace stale values or prominently mark stale;
    retry button; handle match start/cancel/result transitions and keep pre-match lobby separate
    from post-match results (completed route/history);
  - dynamic slot counts/modes (1v1, 2v2, squads, any configured slots), no hardcoded 1v1.
- Update system:
  - obtain installed `versionCode` from native JS bridge (expose via Android) or custom user-agent
    fallback; never rely on versionName;
  - after every successful login (and app boot with session), non-blocking fetch update-check;
    network failure is graceful/silent/non-blocking; mandatory update cannot be dismissed/ignored
    (blocks use until update action) while optional can be dismissed;
  - dialog exact title `Update Available`, exact message `A new version of REAL PLAY is available.
    Please update the application to continue enjoying the latest improvements.`, buttons
    `UPDATE NOW` and optional-only `LATER`;
  - `UPDATE NOW` opens official website download section (or native update flow where applicable)
    and retains mandatory behavior;
  - add Menu row/button `Check Updates` with correct states: latest => `You're using the latest
    version.`, update available => dialog/prompt, network error => clear non-crashing message.
- Preserve `#home`, `#game/<id>`, `#matches/<tab>`, `#earn`, `#leaderboard`, `#menu`,
  `#page/<name>` routes and all existing data/localStorage keys.
- Update website/public shell source copy where needed but keep app routes functional for WebView.

## 5. Public APK-download-only website (`index.html`, `privacy.html`, static gating)

- Convert `index.html` to a polished responsive single-page APK-download-only landing page:
  - nav: REAL PLAY logo, Home, About, Download (anchor links only, no login/register/admin links);
  - hero: exact headline `YOUR GAME. YOUR COMPETITION. YOUR REWARDS.`, supporting copy,
    primary CTA `DOWNLOAD REAL PLAY`;
  - real feature list grounded in actual app capabilities (tournaments, wallet/UPI payouts,
    live lobby, results/payout transparency), no fake stats/invented claims/placeholder buttons;
  - download section: only `REAL PLAY`, latest version from backend metadata endpoint, user APK
    button, file size/date if available; no APK URL hardcoded; installation guidance concise and
    accurate; handle metadata fetch failure with clear retry/message, never broken button;
  - footer: REAL PLAY branding, copyright, privacy link, support link grounded in existing
    settings/contact or website without invented details.
  - palette: `#0B101B`, `#111827`, `#526BFF`, white, `#A7B0C0`; responsive, fast, accessible,
    no external fake testimonials/countdowns.
- Rewrite `privacy.html` to match REAL PLAY branding/palette and avoid invented claims; only
  link home/public policy info, no auth/admin links.
- Backend static serving:
  - serve `index.html` at `/` and `privacy.html` at `/privacy.html` (or `/privacy`);
  - remove public `/admin` and `/user` static exposure to ordinary browsers while preserving
    Android WebView compatibility. Add custom User-Agent/header marker in both Android apps
    (`RealPlayAndroid/... UserApp` / `AdminApp`) and allow WebView access via that marker (also
    support legacy WebView `; wv)` marker if needed for installed old builds so in-place update
    doesn't break); return 404/403 for public browser visits to `/admin/`, `/user/`, `/downloads/`.
  - Keep `/assets` and `/uploads` accessible as needed by the app/website; do not expose admin APK
    or admin assets publicly.
- `/admin/` and `/user/` routes return no login pages to website browsers; underlying Android
  WebView assets remain served only to recognized app clients.

## 6. Android apps

- User app (`android-user`):
  - change visible app label/launcher label/strings/loading text/description from `Real-Play` to
    `REAL PLAY`; keep package `com.realplay.user`, applicationId, signing config, SharedPreferences
    keys, FCM setup untouched; bump versionCode/versionName for update delivery (prior live 6/1.4).
  - set custom WebView User-Agent marker preserving default UA + `RealPlayAndroid/<versionName>
    UserApp` so server recognizes app WebView;
  - expose installed versionCode/versionName via a safe JS bridge (e.g. `RPAndroid.getVersionCode()`)
    and/or inject metadata into WebView; ensure refresh download path etc. remain.
  - rebuild signed release APK into `downloads/RealPlay-User.apk`; verify package id/version/signing
    cert SHA-256.
- Admin app (`android-admin`):
  - same custom WebView UA marker `AdminApp`; expose installed version via bridge so admin UI
    stops hardcoding code 1; update loading text/branding to `REAL PLAY` while preserving
    `com.realplay.admin`, signing config, package, and any admin label requirements (`REAL PLAY
    Admin` acceptable for admin launcher, user app must be `REAL PLAY`); bump versionCode/name.
  - ensure protected admin download works with native/JS flow (signed token URL) and rebuild
    signed release APK into `downloads/RealPlay-Admin.apk`; verify package/version/signing cert.
- Avoid committing secrets; keystore properties remain untracked/excluded as before.

## 7. Tests and verification

Add a comprehensive test suite (e.g. `test/improvements.js` plus updates to existing phase1/regression
where old expectations conflict with the new separated publish/payout semantics) covering:
- Website: no login/register/admin links, required headline/nav/download/footer, metadata endpoint,
  no public admin APK/update/admin static access, responsive static checks.
- Update system: equal/current/greater/lower versionCode, versionName ignored, metadata validation,
  fail-safe missing APK, admin protection, user-agent/version exposure checks.
- Result/payout 15 cases: validation (bad user, duplicate user/position, negative kills, invalid
  position, non-joined, cancelled state, reward math/configurable/zero positions, tie rule), publish
  does not credit, duplicate publish blocked, payout explicit/idempotent/simultaneous-safe/partial
  failure resume, status transitions, correction workflow, user visibility, admin audit/perms.
- Refund scenarios 1–7: manual cancel exact original fee, automatic insufficient-player sweep at
  deadline/start, configured min-player per type, offline/admin-closed scheduler semantics,
  already-refunded no double credit, non-joined skipped, partial failure/resume/idempotency, zero/
  edited fee integrity, manual admin refund authorization/dedup, refunds tab API filters/search/
  details, no deletion.
- Ledger integrity: every wallet mutation has transaction id, before/new balance, initiator,
  idempotency key, match association, integer amounts; unauthorized admin/user endpoint tests.
- Lobby: empty/joined/available slots/remaining, dynamic slots/modes, status/start/result
  separation, missing match, network failure handling source checks.
- Android artifacts: package id, versionCode/name, label, signing cert SHA-256 matches prior cert,
  APK hashes reported.
- Run `npm test` and all new tests; update legacy SQLite expectations only where requirement
  changed; keep live smoke plan documented (do not send real emails).

## 8. Rollout / deployment notes

- No destructive migration: Firestore documents are additive; old matches/joins derive compatible
  defaults on read and are upgraded lazily on next admin action. SQLite legacy tables remain
  untouched unless SQLite fallback tests require additive columns.
- Deploy backend first, then website/admin/user app assets, then build and publish signed APKs.
- Update release metadata only after APK files are placed in `downloads/` and hashes/sizes computed.
- Final report will include changed/created files, migrations, API endpoints, UI changes, financial
  safeguards, update and refund scheduler behavior, test results, limitations, build status, and
  exact APK paths/version/applicationId/SHA-256/signing confirmation.
