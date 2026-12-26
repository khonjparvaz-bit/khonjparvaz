# Codex task: implement live Alibaba flight search in staging

## Goal
Implement a working, admin-only live flight search that reads results from the already authenticated Alibaba supplier browser session. Do not present demo data as live. Work only on branch `feature/operator-browser-agent`. Do not modify `main`, production configuration, or deploy production.

## Existing project facts
- Repository: khonjparvaz-bit/khonjparvaz
- Current working branch: feature/operator-browser-agent
- Admin UI: `admin/index.html`
- HTTP server/routes: `backend/src/server.js`
- Existing Playwright supplier browser/session logic: `backend/src/operator-agent.js`
- Current normalized flight pricing/search logic: `backend/src/search.js`, `backend/src/pricing.js`, `backend/src/currency.js`
- Demo adapter: `backend/src/adapters/demo.js`
- Current `POST /api/flights/search` is demo-only and calls only `demoAdapter`. Do not silently change this public customer route to return demo data as live.
- Operator session inspection currently returns safe status, visible page text, input metadata, viewport and screenshot. `performOperatorAction` permits limited safe click/fill/press and blocks transaction actions.
- Supplier session can disappear on Render process restart or when Alibaba expires it. Reuse the current active session; do not launch/reset a new browser session automatically.
- Alibaba account is already logged in by the agency operator. Never ask for, log, persist, or expose credentials, cookies, tokens, OTP or CAPTCHA answers.

## Required implementation

### 1. Admin search UI
In `admin/index.html`, add a dedicated section titled «جست‌وجوی زنده پرواز علی‌بابا» within the authenticated admin dashboard.
Inputs:
- Domestic / international
- Origin
- Destination
- Departure date
- Return date and one-way/round-trip
- Passenger count
- Search button
- Results/status region

The section must be admin-only and use the existing authenticated `operatorRequest` helper/session. It must show a clear state when no active Alibaba session exists, when login/verification is needed, when the supplier page is not the expected Alibaba origin, and when no results are parsed. Never fall back to demo offers and label them live.

### 2. Search the already-open supplier session
Add a narrowly scoped function in `backend/src/operator-agent.js` to:
- Locate the current active Alibaba session only; verify supplier origin using the existing `assertSupplierOrigin` protection.
- Confirm the page is in a logged-in state and does not require CAPTCHA/OTP/human verification. If human verification is required, return a safe needs-human state; do not attempt to bypass it.
- Inspect visible form controls and their associated labels/placeholders/roles. Map origin, destination, dates, passenger count, trip type and domestic/international controls using resilient semantic matching. Avoid brittle assumptions based on generated CSS class names.
- Fill the search fields and submit only a clearly identified «جستجو / Search» action on the same Alibaba origin. Do not click booking, reserve, payment, issue, cancellation, refund or any transactional action.
- Wait for navigation or results update using bounded timeouts. Do not close or replace the active browser session.
- Extract visible result data from rendered DOM (not hidden application state or undocumented private APIs): flight identifier/number, airline, origin/destination, departure/arrival date-time, duration, stops, cabin/fare type, baggage, seat availability when displayed, supplier selling fare, commission when displayed, fare breakdown and refund/change rules when displayed.
- Preserve exact source strings and timestamps; do not infer missing data. If a field is not present, return null/«نامشخص».
- Return structured offers plus a short source-page excerpt for debugging. Do not return credentials, cookies, hidden input values, personal account details, or raw page HTML.
- Use explicit source labels and timestamp for the scrape. If page structure cannot be mapped confidently, fail safely with a descriptive admin-only message instead of guessing.

Important: do not fetch or reverse-engineer Alibaba private endpoints, bypass access controls, or scrape hidden/internal application state. Use the already authenticated visible browser page and its rendered DOM only. The supplier website source code is not available merely because the user has an account; inspect the rendered page, not private source.

### 3. Admin API
Add an authenticated route such as `POST /api/admin/alibaba/flights/search` in `backend/src/server.js`.
- Validate all inputs strictly (date format/calendar validity, passenger range, nonempty distinct origin/destination, trip type, route type).
- Require an existing active Alibaba session. Do not launch a new session.
- Call the new operator-agent search function.
- Return dataMode `supplier` only when results were actually extracted from the live visible Alibaba page. Otherwise return a clear error/status and no offers.
- Keep this route admin-only via existing `currentAdmin(req)` guard.
- Add request timeout and safe error handling; never log sensitive data.

### 4. Pricing and data separation
Use existing `normalizeOffer` / pricing utilities where their input contract fits, or add a carefully tested supplier normalizer.
- Convert Rial to Toman only when the source explicitly identifies Rial; preserve Toman when explicitly identified. Do not guess the unit.
- Keep supplier base fare, commission and agency top-up in the admin response only.
- Existing margin rules: domestic target profit 500,000 Toman; international target default 1,500,000 Toman (within the 1–2 million target band). Supplier commission counts toward the target; add only the shortfall. Do not add the target on top of commission.
- Customer price = supplier selling price plus only the required top-up, with gateway fee treated separately per existing pricing code.
- Never send net fare, supplier commission, supplier purchase cost, or agency margin to public customer endpoints/UI.
- Do not change customer-facing search to live until the admin flow is verified and a separate customer-safe response shape is implemented.

### 5. Display in admin
For each result, show:
- Supplier (Alibaba), airline/flight, departure and arrival date-time, route, duration/stops, fare type/cabin, baggage, availability if shown, refund/change rules if shown.
- Supplier fare / agency net purchase cost (only if the supplier screen explicitly provides it), commission, top-up, total agency profit and final customer price in Toman.
- Clearly identify missing fields and whether the offer is live or stale. Do not reuse stale results as current.
- Do not display commission to customer.

### 6. Tests
Add automated tests for:
- Input validation and admin authentication.
- No active session, wrong supplier origin, CAPTCHA/OTP required, timeout, empty results and changed/unknown page structure.
- Extraction of visible flight cards with representative DOM fixtures.
- Correct commission shortfall calculations for domestic and international examples.
- Currency conversion only when unit is explicit.
- Ensure public customer response never contains supplier commission, net fare or agency margin.
- Ensure no booking/payment/ticket issuance action is triggered.

Run all existing backend tests plus new tests. Fix regressions. Add a concise implementation note describing limitations and manual staging test steps.

## Acceptance criteria
1. Admin can submit a search from the new admin panel using the existing Alibaba session.
2. Actual offers visible on the Alibaba page are extracted into structured admin results.
3. Admin sees supplier fare/net, commission and calculated top-up/profit, without exposing those fields publicly.
4. No demo data is ever labeled live.
5. Existing active session is reused and not reset.
6. No transaction is performed.
7. All tests pass.
8. Only feature branch is changed; do not merge or deploy production.

## Staging manual verification
After code and tests pass, deploy only the existing staging Render service (auto-deploy is off) and verify:
- Existing admin session still works.
- Existing Alibaba browser session remains in place if Render has not restarted.
- Run one real low-risk search and compare the extracted fields against the visible Alibaba results.
- Do not select/book/pay/issue a ticket.
- If the live DOM does not expose a field, report it as unavailable instead of inventing it.
