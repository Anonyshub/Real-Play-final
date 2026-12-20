# TODO

## Phase 1 - Edit match says "Select a game. Add one under Games if the list is empty"
Status: DONE
Notes: Root cause = admin save handler required game_id for both create and edit (admin/index.html) and edit form did not preserve missing/legacy game selection. Fix: require game_id only for create; edit keeps current game when missing/hidden/legacy; toast safe-area. Tests: test/edit-match.js (3 passed).

## Phase 2 - Windows admin app (.exe)
Status: DONE
Notes: Created desktop-admin/ Electron shell (loads https://realplay-5cui.onrender.com/admin/), security hardened (contextIsolation/nodeIntegration off/sandbox/allowlist/no release DevTools/single instance). Built NSIS installer. Smoke test: desktop-admin/smoke-test.js PASS.

## Phase 3 - Remove SHA code from website
Status: DONE
Notes: Removed SHA-256 row from index.html and sha256 wiring from site/site.js. Added site test assertions (no SHA/checksum/64-char hex). Download link still works.
