# REAL PLAY Improvement Program — Delivery Report

## 1. Summary

Implemented the full improvement program on the existing codebase (no rebuild):

- Result **publishing** and wallet **payout** are now separate, audited, idempotent operations. Publishing stores and displays results but never credits coins.
- Automatic insufficient-player refunds run server-side via an interval sweep plus lazy reconciliation on reads, using each match's configured minimum players and the exact original entry debit.
- A dedicated admin **Refunds** tab lists automatic and manual refunds with filters, search, detail, and authorized manual refunds. Completed records have no ordinary delete/update path.
- The public website is now an APK-download-only landing page; auth pages, dashboards, admin/user web shells, static APK directory exposure, and admin APK downloads are blocked from ordinary browsers.
- Update checking now compares `versionCode`, uses centralized backend release metadata, has exact latest/update/network states, and cannot produce repeated false update prompts.
- User app has a live pre-match lobby with polling and explicit offline/stale handling, and an update dialog with mandatory support.
- Android apps renamed visibly to REAL PLAY / REAL PLAY Admin, bumped to versionCode 7 / versionName 1.5, expose version info and a custom WebView marker, while preserving package IDs and signing identity.
- Full test suite is green: **150 passed, 0 failed** (126 existing + 24 new).

## 2. Files changed or created

### Backend
- Modified: `backend/db/repo.js` — integer coin helpers, configurable position prizes, min-player resolution, enhanced ledger fields, publish/payout/correction, refund engine, manual refunds, refund queries, lobby data, player autocomplete data, transaction-safe reads-before-writes.
- Modified: `backend/app-firestore.js` — public website routes, WebView-only app shell gating, protected downloads, `/api/app-download`, fixed `/api/update-check`, publish/payout/correction routes, refund routes, lobby and player-search routes, financial permission gates.
- Modified: `backend/permissions.js` — `managePayouts`, `manageRefunds`, `viewRefunds`.
- Modified: `backend/server.js` — starts the independent refund scheduler for Firestore/memory backends.
- New: `backend/app-release.js` — single source of truth for release metadata, APK size/hash, signed admin download token.
- New: `backend/refund-scheduler.js` — `runRefundSweep()` and `startRefundScheduler()`.

### Admin app
- Modified: `admin/index.html`, `admin/admin.css` — REAL PLAY branding; min-player and position-prize fields; result entry with debounced autocomplete, add/remove/replace, live reward calculation, publish confirmation, separate payout confirmation/summary and PAID state; audited correction; Refunds tab with filters/search/detail/manual refund; real installed build detection for update checks.
- Kept existing dark control-room design and all existing workflows (players, withdrawals, deposits, games, banners, notifications, settings, admins, audit).

### User app
- Modified: `user-app/app.js`, `user-app/index.html`, `user-app/styles.css` — REAL PLAY branding; `#lobby/<id>` route with live polling (6s), dynamic slots/modes, joined-player cards, instructions, status transitions and explicit offline state; joined matches open the lobby; `Check Updates` menu row, non-blocking check after login/boot, exact dialog copy, mandatory handling, website download action.

### Website
- Rewritten: `index.html`, `privacy.html` — required hero, nav, feature list, download section, exact palette, backend-driven metadata and retry/error handling; no auth/admin links, fake stats, or hardcoded APK URL.

### Android
- Modified: `android-user/.../MainActivity.java`, `AndroidManifest.xml`, `strings.xml`, `build.gradle`, `PushService.java`.
- Modified: `android-admin/.../AdminActivity.java`, `AndroidManifest.xml`, `build.gradle`, `PushService.java`.
- Rebuilt signed APKs: `downloads/RealPlay-User.apk`, `downloads/RealPlay-Admin.apk`.

### Tests / docs
- Modified: `test/phase1.js` (old credit-on-declare expectations replaced with publish/payout expectations), `package.json`.
- New: `test/improvements.js` (24 checks).
- New: `IMPROVEMENT_PLAN.md`, `DELIVERY_REPORT.md`.

## 3. Data model / migrations

All Firestore changes are additive; no destructive migration and no existing balances, users, auth fields, tournament identities or ledger documents were overwritten.

- New collections: `refunds`, `resultCorrections`.
- New tournament fields: `payoutStatus`, `resultPublishedAt/By`, `resultVersion`, `publishedResults`, `resultSummary`, `payoutStartedAt/CompletedAt/InitiatedBy/FailureReason/Summary`, `resultCorrections`, `positionPrizes`, `minPlayers`, `registrationDeadline`, `allowTies`, `cancelReason`, `cancelledAt/By`, `refundedAt`, `cancellationType`.
- New join fields: `paidAmount`, `entryFee`, `entryTransactionId`, `entryPaid`, `refunded`, `refundId`, `refundedAt/Amount/By`, financial result fields and `payoutStatus`.
- Ledger entries now carry `transactionId`, `previousBalance`, `newBalance`, `initiator`, `idempotencyKey`, `status`, timestamps and match association when applicable.
- Legacy result-declaration records derive `PAYOUT_STATUS=PAID` on read (no re-credit); legacy joins derive the original fee from the match only when no per-join receipt exists.

## 4. API endpoints

### Added
- `GET /api/app-download` — public user APK metadata only.
- `GET /api/tournaments/:id/lobby` — live pre-match lobby (no room credentials, results or phone numbers).
- `GET /api/admin/tournaments/:id/players?search=` — joined-player autocomplete.
- `POST /api/admin/tournaments/:id/result/correct` — audited correction of published-but-unpaid results.
- `POST /api/admin/tournaments/:id/payout` — explicit idempotent payout (owner/`managePayouts`).
- `GET /api/admin/refunds` — filters `type`, `status`, `search`, pagination, counts.
- `GET /api/admin/refunds/:id` — full detail including original/refund transactions.
- `POST /api/admin/refunds/manual` — authorized manual refund with reason and idempotency.

### Changed
- `POST /api/admin/tournaments/:id/result` — preview/publish only; no wallet credit.
- `POST /api/admin/tournaments/:id/cancel` — writes permanent refund records via the shared refund engine.
- `GET /api/update-check` — validates installed `versionCode`, compares codes only, returns notes/mandatory/hash/size and safe failure states; admin metadata requires admin auth.
- `GET /api/downloads/:filename` — user APK public; admin APK requires admin token or short-lived signed link. Static `/downloads` removed.
- `/`, `/privacy.html` now serve the public website; `/admin` and `/user` are WebView-only.
- Financial admin routes (withdrawals, bank SMS, pending orders, manual verification, simulation) now require `manageWithdrawals`.

## 5. Financial safeguards

- Every new wallet change writes a deterministic-ID ledger document with before/after balances, initiator and idempotency key inside the same transaction.
- Payout uses `payout_<match>_<user>` ledger IDs and per-join `paid` markers; simultaneous and replayed calls cannot double-credit. Partial failures mark `FAILED` and resume by skipping already-paid players.
- Refunds use `refund_<match>_<user>` IDs and per-join `refunded` markers; they refund only the exact original entry amount to joined, paid, not-yet-refunded players.
- Publish validation rejects duplicate players, duplicate positions (unless `allowTies`), invalid kills/positions, non-joined users, wrong match state and manipulated reward amounts. Rewards are recalculated server-side from `positionPrizes` and `perKill`; unconfigured positions pay zero.
- Post-payout result mutation is locked; financial corrections after payout go through audited wallet adjustments instead.
- Admin-only mutations are permission-gated and audited; users can only query their own wallet/history. No secrets exist in website or APK source.

## 6. Update and refund scheduler behavior

- Release metadata is in `backend/app-release.js`; the website and apps read it through backend endpoints. Equal code → exact “You're using the latest version.”; higher installed code → no downgrade; lower → update prompt with notes, mandatory flag, size and checksum; invalid input/metadata → safe failure with no APK URL.
- Admin app stops hardcoding `versionCode=1`; installed code/name come from the native bridge or WebView marker.
- `runRefundSweep()` cancels under-filled matches at the configured registration deadline or start time, using per-match `minPlayers` or settings maps. `startRefundScheduler()` runs every 60s in the server process (non-blocking, unref'd), so it works with players offline and the admin app closed. Reconciliation on reads checks the minimum before flipping a match to `ongoing`.

## 7. Tests executed

`npm test` — **150 passed, 0 failed**:

| Suite | Result |
|---|---|
| `html-syntax` | 6 passed |
| `regression` (legacy SQLite fallback) | 24 passed |
| `register_integration` | 10 passed |
| `deposit-flag` | 9 passed |
| `phase1` | 28 passed |
| `phase2` | 33 passed |
| `email` | 16 passed |
| `improvements` (new) | 24 passed |

New coverage includes: website APK-only layout and gating; public/admin update checks and fail-safe states; 15 result/payout cases (validation, configurable prizes, duplicate/simultaneous payout, partial-failure resume, correction, visibility, permissions); automatic refunds at deadline/start with configured minimums and original amounts; manual refund authorization, search/filter/detail/idempotency; lobby states and source checks; ledger-field integrity; Android manifest/label/version/UA source checks.

## 8. Build and APK artifacts

Both Gradle `assembleRelease` builds completed successfully (only Java source-target deprecation warnings).

| Artifact | Version | Application ID | SHA-256 |
|---|---|---|---|
| `downloads/RealPlay-User.apk` | 1.5 (code 7) | `com.realplay.user` | `8FBA2B98E8534452B3B9F5EAB37AB08766C84FE58E8225036BAF8020BF9BB2CB` |
| `downloads/RealPlay-Admin.apk` | 1.5 (code 7) | `com.realplay.admin` | `28985442972B2DEB3259D6BF42970485E7B4DED449FAFEC15886C2CEBBC5E4BB` |

`aapt dump badging` confirms user label `REAL PLAY` and admin label `REAL PLAY Admin`; package IDs and version codes above. `apksigner verify --print-certs` reports signer certificate SHA-256 `35D08975931E4D359E83CF13CE9647A43704EFD8D407D16F1A4E094B164C43A8` for both APKs — identical to the previous release, so the signing identity is preserved. Package IDs, SharedPreferences keys and local storage keys were not changed.

## 9. Limitations / rollout notes

- No live Firestore/Render deployment or live email was performed in this build session; production behavior was verified through the real Express routes on the memory driver that implements the Firestore transaction primitives.
- The legacy SQLite fallback retains its old update metadata (2/1.1) for regression compatibility; it is not the shipped app backend. Production uses `DATA_BACKEND=firestore`.
- With Render free-tier cold starts, the refund sweep only runs while the server process is alive; read-time reconciliation also catches under-filled matches when they are next observed.
- Post-payout result changes are intentionally locked. Financial corrections after payout must use the existing audited wallet adjustment flow (duplicate-proof by request ID).
- New joins store original fee and entry transaction IDs; older joins fall back to the match's current entry fee only when no receipt exists. Editing a match fee after joins never changes a new refund amount.
- Deployment order: backend first (new collections/routes), then website/admin/user assets, then publish the APKs above and confirm `backend/app-release.js` metadata hashes.
