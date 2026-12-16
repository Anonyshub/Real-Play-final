# Real Play QA Report

## Coverage
- User app: 38 screen renders (19 routes x 390/360px), 302 clickables swept.
- Admin app: 23 screens (16 tabs + 7 modals), 675 clickables swept.
- Backend: 115 routes enumerated; money/auth paths covered by automated suites.
- Console errors: 0. Horizontal overflow: 0 (both viewports).

## PASS / FAIL
- PASS baseline: html parse + inline handlers, all existing suites (200 tests).
- PASS backend money/auth: idempotent join/refund/payout/top-up, auth + perm gates,
  lockout, weak-password and live-key boot checks, SMS/webhook signature.
- PASS TIME (from previous task): DTOs render Asia/Kolkata; admin times parsed as IST.
- FAIL -> FIXED (1): "Adjust wallet" called closePlayerModal() first, so Android
  Back pushed the UI to Players before the form opened. Cause: modal close did
  history.back(). Fix: open form in place; player/balance preselected; Add/Deduct,
  balance-after preview, 5-char reason, below-zero block, double-tap guard,
  permissions/audit untouched. Verified by `test/final-fixes.js`.
- FAIL -> FIXED (2): Payments rows showed raw userId only; no batch user lookup.
  Fix: batch getMany per page; username/masked mobile/IGN/status/date/reference,
  "Deleted user" + stored id, search/status/date filters, pager, detail view.
  Verified by `test/final-fixes.js`.
- FAIL -> FIXED (3): times parsed as UTC on a UTC server and formatted with the
  phone timezone, so a 02:15 PM IST entry displayed wrong. Fix: explicit IST
  parsing and `timeZone: Asia/Kolkata` display in both apps; countdown uses server
  offset. No existing match data changed; one-time correction script exists but
  was NOT run (`scripts/correct-match-times.js`, dry run by default).
- FAIL -> FIXED (4, Feature A): join was one doc per user with no team/slot model.
  Cause: no teamSize field and no slot documents. Fix: teamSize 1/2/4 with
  maxPlayers multiple validation; deterministic slot docs; single transaction
  checks all slots free, reserves all, debits entry x team, writes one walletTx,
  increments joinedCount by team; unique IGN; one team per user; SLOT_TAKEN
  refreshes the grid and charges nothing. Refund frees slots and credits payer.
  Verified by `test/team-joins.js` (9) and `qa/test_duo_join.py` (10).
- FAIL -> FIXED (7): admin identity edits sent a notification but the user app
  kept the stale localStorage name/email. Cause: profile refresh on boot did not
  re-render the open screen. Fix: `refreshUserProfile()` before showing Profile
  and after boot. Every user now has an immutable `public_id` (derived from the
  account id) that never changes across username/phone/email edits. Ban now
  purges joins, wallet ledger, withdrawals, OTPs, tokens and notifications while
  keeping payment orders, which display as "Banned". Verified by
  `test/identity-notifications.js` (5) and `qa/test_identity_notifs_ui.py` (6).
- FAIL -> FIXED (8): notification taps only opened a generic list. Cause: no
  screen target on notifications and a fixed map. Fix: notifications carry a
  `screen` tag (`match:<id>`, `results:<id>`, `wallet`, `profile`, ...); push and
  in-app taps resolve to the exact match/result detail route. Verified by the
  same suites.
- FAIL -> FIXED (9): admin could not pick which joined players receive a match
  notification. Fix: game filter, match selector, joined-player list with
  Select all/Clear/manual checkboxes, and server validation of the chosen ids.
- FAIL -> FIXED (6): the Add coins screen gave no warning that credit can lag.
  Cause: only a short "choose an amount" line existed. Fix: a bold amber notice
  on both the top-up and processing screens — "Coins may take some time to appear
  after payment. Do not panic and do not press back — we add them automatically."
  Verified by `test/payment-resilience.js` and `qa/test_topup_notice.py`.
- FAIL -> FIXED (5, Feature B): coins could be credited late and resume broke the
  flow; cached wallet and webhook-only settlement. Fix: no-store on balance/
  payment endpoints; every status check asks the provider server-to-server and
  settles through the same idempotent path; pending orders reconciled lazily on
  app open and by a throttled ping sweep; admin "Recheck pending"; client persists
  one order, resumes on visibilitychange/pageshow/focus/native hook with 1.5s->5s
  backoff up to 3 minutes, "Processing payment, do not close", updates coin chip,
  never reloads the page or creates a second order. Verified by
  `test/payment-resilience.js` (5) and `qa/test_payment_resume.py` (6).

## Not fixed (deliberate, no redesign)
- Per-player kill entry inside a team: admin records one team-kills total per
  paying team (labelled "Team kills"). Winnings still go to the payer exactly once.
  Adding N individual kill inputs is a result-model redesign and was not attempted.
- No APK rebuilt: native layer already avoids onResume WebView reload, so the
  payment-resume fix is fully web/JS. Package IDs/signing untouched.

## Money code changed (reviewed)
- join fee is now `entryFee x teamSize` for slot joins; refund returns that full
  `paidAmount` to the payer; all balance changes remain in one transaction with a
  walletTx. No other wallet, credit, withdrawal or referral math was changed.
