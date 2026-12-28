# Khonj Parvaz browser operator

## Scope
The operator opens the three approved agency supplier portals in Chromium:
Alibaba Seller, Parto CRS, and IranTicket. It is a browser workflow, not a supplier
API integration. The authenticated admin panel can start and stop sessions,
inspect a screenshot and visible page text, list visible form fields, and perform
limited manual fill/click/key actions. The admin can explicitly enable direct clicks
on the displayed screenshot; the server maps the image coordinates to the browser
viewport and permits the click only when the target is a visible, allowlisted
login/search/human-verification control. Transaction actions and external navigation
remain blocked.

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
- Browser sessions are memory-only, limited to one concurrent session by default (up to three by explicit configuration), and
  remain in process memory until explicitly stopped, the browser disconnects, the page closes, or Alibaba invalidates the session. A Render process restart ends them; there is no durable browser-session storage.
- Browser actions stay on the exact HTTPS hostname configured for the selected
  supplier. Clicks are allowlisted for login, search, or human verification;
  transaction-labelled actions and Enter are blocked. Arbitrary JavaScript and
  navigation are not exposed. CAPTCHA and OTP detection is repeated after
  manual actions so the panel can flag human attention.
- Only the three explicitly configured HTTPS supplier portals are allowed.

## Alibaba autocomplete diagnostics

The city selector records separate outcomes for a missing linked popup, an empty
popup, visible non-matching options, and a popup-read error. It refreshes the
input's popup references while waiting and records bounded, non-sensitive
metadata about visible unlinked overlays. It does not treat typed text as a
committed city and does not click the input again after filling it, because a
second click may close a supplier autocomplete overlay.

These diagnostics are still based on the visible browser DOM. They do not prove
that Alibaba's live suggestion list is attached to the linked popup. A real
authenticated staging session is required to validate the popup structure and
confirm an actual route selection. Do not claim live flight search works based
only on fixture tests.

## Runtime
Build and deploy with `backend/Dockerfile` (repository root as build context).
`render.staging.yaml` selects Docker, the feature branch, a single browser
session, and `OPERATOR_BROWSER_ENABLED=true`; it keeps `ADMIN_PASSWORD_HASH`
and `ADMIN_SETUP_TOKEN` unsynced so their values stay in Render's environment
settings. The active Render service must be deliberately updated to this
configuration and deployed before Chromium is available there. Do not enable
on production.

`/api/flights/search` still uses demo data. Prices in the search core are
normalized to whole toman. Domestic agency profit is at least 500,000 toman;
international profit defaults to 1,500,000 toman and accepts 1,000,000 to
2,000,000. Supplier commission counts toward that target, and only the shortfall
is added to the fare. A gateway-fee calculation is kept as a separate line item;
its defaults are zero until a payment provider and its fees are configured.

## Next implementation stage
After the agency account page layouts and supplier terms are verified, implement
and test a separate search adapter for each portal. This requires authorized
agency account access and inspection of the real search pages; until then there
is no site-specific search, live fare extraction, or operational comparison.
Adapters must capture route/date/passenger inputs, extract fare and
baggage/rule details, normalize Rial to Toman, and apply the agency
commission/markup rules. Human verification must remain available at every
stage. Booking, payment, ticket issuance, refund, and cancellation stay outside
this operator until a separately approved transaction workflow is designed.
