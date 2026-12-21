# Khonj Parvaz browser operator

## Scope
The operator opens the three approved agency supplier portals in Chromium:
Alibaba Seller, Parto CRS, and IranTicket. It is a browser workflow, not a supplier
API integration. The authenticated admin panel can start and stop sessions,
inspect a screenshot and visible page text, list visible form fields, and perform
limited manual fill/click/key actions using CSS selectors.

## Human verification and booking safety
- CAPTCHA, OTP, and other human verification are never bypassed. The operator
  pauses for an authorized human to complete verification using the visible
  page and manual controls.
- No booking, payment, ticket issuance, cancellation, or reservation changes
  are performed.
- Search automation and reliable extraction/comparison of fares are not yet
  implemented. Do not present page text or screenshots as verified live quotes.

## Security and lifecycle
- Supplier credentials are accepted only by authenticated admin endpoints.
- Credentials are not persisted, logged, or returned in status responses.
- Browser sessions are memory-only, limited to three concurrent sessions, and
  automatically expire after 20 minutes. Restarting the service ends them.
- Browser actions are restricted to the currently loaded supplier host and to
  fill, click, and a small allowlist of keyboard keys. Arbitrary JavaScript and
  navigation are not exposed.
- Only the three explicitly configured HTTPS supplier portals are allowed.

## Runtime
Build and deploy with `backend/Dockerfile` (repository root as build context),
then set `OPERATOR_BROWSER_ENABLED=true` on the staging service. The current
Node-runtime Render service does not include the Chromium runtime; use a
separate Docker-based staging service or explicitly convert staging to Docker.
Do not enable on production until staging tests and supplier permission checks
are complete.

## Next implementation stage
After the agency account page layouts and supplier terms are verified, implement
and test a separate search adapter for each portal. Each adapter must use
supplier-supported page workflows, capture route/date/passenger inputs, extract
fare and baggage/rule details, normalize Rial to Toman, and apply the agency
commission/markup rules. Human verification must remain available at every
stage. Only then can cross-supplier comparison be treated as operational.
