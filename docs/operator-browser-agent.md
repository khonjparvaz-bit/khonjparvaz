# Khonj Parvaz browser operator

## Scope
The operator uses a real Chromium browser to open the agency's approved supplier
portals. It does not use supplier APIs. The first implementation is a controlled
browser-session foundation; supplier-specific search workflows still require
verification against the actual agency accounts and page layouts.

## Security
- Supplier credentials are accepted only by the authenticated admin endpoint.
- Credentials are not persisted, logged, or included in status responses.
- Browser sessions are in-memory and are destroyed when stopped or when the
  service restarts. Do not treat this as durable credential storage.
- Only the three explicitly configured HTTPS supplier portals are allowed.
- CAPTCHA, OTP, and other human verification are not bypassed.
- The operator must not book, pay, issue, cancel, or change a reservation.
  Those actions require a separate explicit confirmation workflow.

## Runtime
Deploy the backend using `backend/Dockerfile`, then set
`OPERATOR_BROWSER_ENABLED=true` in the staging service environment.
Do not enable on production until staging tests are complete.

## Current limitation
The initial browser step uses generic login-field detection. Supplier pages may
use custom controls or additional verification. Search-result extraction and
price comparison are not yet implemented and must be added and tested
separately for each supplier before results can be represented as live prices.
