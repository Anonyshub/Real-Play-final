# Perf Baseline (4x CPU throttle + Slow 4G, Playwright mobile 390x844)

Measured locally (memory backend) on 2026-12-19. Baseline before/around this perf pass; measurements vary by run.

## Measured screens
- user-login: FCP ~1036ms, LCP ~1036ms, tap-to-content ~1939ms, long-tasks>50ms 1 (worst 88ms, total 88ms), CLS ~0.0008, transfer~219KB, resources 4
- user-home: FCP ~956ms, LCP ~956ms, tap-to-content ~1924ms, long-tasks>50ms 1 (worst 76ms, total 76ms), CLS ~0.0014, transfer~223KB, resources 11
- user-matches: FCP ~1024ms, LCP ~1024ms, tap-to-content ~1682ms, long-tasks>50ms 1 (worst 115ms, total 115ms), CLS ~0.0000, transfer~222KB, resources 8
- user-wallet: FCP ~952ms, LCP ~952ms, tap-to-content ~1946ms, long-tasks>50ms 1 (worst 68ms, total 68ms), CLS ~0.0010, transfer~224KB, resources 8
- admin-login: FCP ~728ms, LCP ~728ms, tap-to-content ~1760ms, long-tasks>50ms 1 (worst 97ms, total 97ms), CLS ~0.0000, transfer~26KB, resources 3

## Worst 10 issues (impact-ranked)
1. **Lobby polling every 6s** (`user-app/app.js` lobbyTimer) — constant network/CPU while lobby open; no visibility pause. Fixed to 60s.
2. **User cold load blocks on CSS + fonts + 173KB JS** (`user-app/index.html`) — blocking font CSS/CSS/JS; tap-to-content ~1.7-2.1s on Slow 4G/4x CPU.
3. **Admin cold load: 207KB HTML with ~2.8k lines inline JS** (`admin/index.html`) — parse/compile cost on every load.
4. **Static assets not compressed by app middleware** (`backend/app-firestore.js`) — express.static bypassed send/json wrapper; JS/CSS transfer avoidable.
5. **No SWR/localStorage cache for games/banners/matches/settings/wallet** — cold start refetches; added memory+localStorage SWR (background refresh). No business logic change.
6. **Full innerHTML list/screen rebuilds** (`user-app/app.js`, `admin/index.html`) — DOM churn/layout cost; only small safe mitigations (prefetch/cache) in this pass.
7. **Image URLs not size-optimized** (Cloudinary full-size) — added `f_auto,q_auto,w_*` helper in this pass.
8. **Admin WebView cache disabled** (`android-admin/.../AdminActivity.java` `LOAD_NO_CACHE` + timestamp URL) — cold network load every launch (no APK rebuild this pass).
9. **Backdrop blur / animated filter+shadow** (`admin/admin.css` sticky topbar blur, btn filter transition, input shadow transition) — paint/compositing cost.
10. **Missing prefetch on game touch / limited warmup** — added contest prefetch on game-card pointerdown; independent API calls already partly parallel.

## Fixes applied in this pass
- Server: gzip/br middleware for JSON/text responses; static headers split (HTML no-store, versioned assets long-cache immutable + ETag/lastModified).
- User app: SWR memory+localStorage cache for settings/games/banners/contests/wallet (background refresh); Cloudinary `f_auto,q_auto,w_*`; game-card contest prefetch; lobby poll 60s; touch-action/press-feedback CSS; lazy/async decode images.
- Not changed: business logic, wallet/payment logic, Tranz/UPI flow, package IDs/signing.

## Targets (post-deploy verification needed)
- Cached screens paint <100ms, scroll 60fps @4x throttle, no long task >100ms, tap feedback <100ms.
