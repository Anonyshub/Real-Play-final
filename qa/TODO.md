# TODO

## Phase 1 - Payment inside the app, full size, no refresh
Status: BLOCKED (incomplete)
Notes: Investigated Tranz UPI integration (backend/payments.js + app-firestore.js). Create-order returns hosted payment_url (no QR/upi:// in response), status endpoint via TRANZUPI_STATUS_PATH, webhook HMAC verified. Attempted in-app iframe full-screen layer but broke app.js during patching and restored to HEAD. No regression test passing. Needs clean re-implementation.

## Phase 2 - Admin header layout and refresh
Status: NOT STARTED
Notes:
