# Changelog

Semver. Breaking = major (removed or renamed export, changed meaning of a field, narrower accepted input). Additive = minor. Fix = patch.
`npm run api:check` enforces it against `api/surface.json`. Release recipe: `docs/VERSIONING.md`.

## 2.3.0 (additive: central recovery and holds engine, U1 of the Kiorly Pay recovery programme)

- New entries `@kiorly/pay-contract/recovery` and `@kiorly/pay-contract/holds`: pure TypeScript, zero runtime dependencies, no Nest or Prisma, integer money only (reuses the package `Money`). Nothing existing changed or was removed.
- Two total state machines (`RECOVERY_MACHINE`, `HOLD_MACHINE`, plus `POLICY_MACHINE`) with `applyTransition` (idempotent transition keys, replay, stale and out-of-order handling, illegal rejection).
- Policy schema with EG, SA and AE overlays where EVERY legal parameter is optional and empty means UNVALIDATED; policy lifecycle `DRAFT, PENDING_VALIDATION, VALIDATED, APPROVED, SCHEDULED, ACTIVE, SUSPENDED, EXPIRED, SUPERSEDED` (a value is usable only when ACTIVE and in effect at the decision instant).
- Narrow policy port `PayPolicyPort` (`lookup(country, key, { now })` -> value or a typed reason `MISSING, UNVALIDATED, NO_OVERLAY, NO_CLOCK, NOT_ACTIVE, NOT_YET_EFFECTIVE, EXPIRED, SUSPENDED, SUPERSEDED, CONFLICT`) that the country policy library and the policy store satisfy later; adapters `versionPolicyPort`, `multiVersionPolicyPort`, `historicalPolicyPort`. Legal gate `evaluateGate` fails closed per operation only (never a global lock, never another country, never a default); every decision carries `policyVersionIds`.
- Evaluators: refund eligibility and liability attribution, recovery plan (available balance, offsets, caps, schedule, PROVIDER_RECEIVABLE never a negative payable), deduplication across refund, dispute and chargeback, reserve, collections, write-off proposal, termination treatment, hold proposal, hold clock, payout exclusion, partial release, provider view, hold actions (release, convert, legal disposition: never a forfeiture to Kiorly), maker-checker, suspension-versus-payout race decision.
- `./testkit` gains `testOnlyValidatedPolicy` (throws outside a test run).
- Drift note: `main` was already 2.2.0 (package.json, `src/version.ts`, API surface and the marketplace pin); the README header said 1.4.0 and is corrected here.

## 2.2.0 (additive: payer binding, replay and error classification for payment links, AH-C1)

- `CreatePaymentLinkRequest` gains optional `payer: { sub }` and `exclusive`; `PaymentLinkView` gains optional `intentId`, `payer`, `replayed`. A 2.1.0 caller keeps working: nothing is required and nothing changed meaning.
- New `PAY_ERROR_CODES` (the codes the owner answers: `LINK_PAYER_CONFLICT`, `LINK_SUBJECT_BUSY`, `IDEMPOTENCY_KEY_REUSED`, `PAY_OWNER_UNAVAILABLE`, `PAYMENT_STATE_UNKNOWN`, `PAY_CLAIM_NOT_FOUND`, `PAY_CLAIM_CONFLICT`, `PAY_CLAIM_BAD_INPUT`, `FEATURE_DISABLED`, `LINK_NOT_FOUND`, `PAYMENT_NOT_FOUND`, `NOT_AUTHORIZED`) and `classifyPayError(status, code)` -> `FAIL_CLOSED | RETRY_SAME_KEY | CONFLICT | STOP`, so no product re-implements status handling (a 404 is never silently treated as "fine", a 409 is never swallowed, an unknown outcome retries the SAME key and never mints a new one).
- Owner semantics (kiorly-backend-components, AH-C1 PR-1): see `docs/` of that repo; the payer lock on opening a payer-bound link needs a stored payer and is not part of this version.

## 2.1.0 (additive: payment-level failover guard)

- New `decideNextAttempt`, `attemptProvablyDidNothing`, `retryKeyFor`, types `AttemptView`, `AttemptVerdict`: one in-flight attempt per payment; an UNKNOWN or may-have-charged attempt anywhere in the history means RECONCILE and never another provider; AUTHORIZED/CAPTURED means no new attempt; failover only after provably-not-submitted failures; a same-provider retry reuses the failed attempt's idempotency key. Pure, no storage. Mock-validated only (FIXTURE_TESTED).
- Approved failover policy (data): `ApprovedFailoverPolicy`, `FailoverPair`, `NO_FAILOVER_POLICY` (the default: no failover), `validateFailoverPolicy`, `approvedTargets`. A pair scopes country and method and lists the classes it approves (default DEFINITIVE, PROVIDER_UNAVAILABLE; RETRYABLE only when listed; UNKNOWN, PENDING and every may-have-charged class can never be approved). `decideNextAttempt(history, wanted, { policy, scope, maxSameProviderRetries })` enforces it: a move to another provider needs an approved pair, never to an account already tried, never from UNKNOWN; same-key retries are bounded (default 2).
- Decision recorded (W65, 23 Dec 2026): RETRYABLE = same provider, same key, no failover by default.

## 2.0.0 (BREAKING: legacy-name aliases removed, Kiorly names only)

Founder rule: Kiorly names only, nothing old is read or written, no alias window. Every 1.4.0 dual-name bridge is removed. Producers and consumers upgrade together.

| Old (1.4.0, accepted or written alongside the new name) | New (2.0.0, only form) |
|---|---|
| `kiorexPatientRef` on `CustomerRef` / `SavedMethodOwnerQuery` (accepted, and sent next to `kiorlyPatientRef`) | `kiorlyPatientRef` only; the client no longer adds or reads the old field or query parameter |
| `MatchTargetKind` value `KIOREX_LEDGER` | `KIORLY_LEDGER` |
| Stripe metadata `kiorex_payment_id` (written and read) | `kiorly_payment_id` only (a payment object that carries only the old key falls back to `client_reference_id`, otherwise is unmatched) |
| Stripe refund metadata `kiorex_refund_id` (written) | `kiorly_refund_id` only |
| Test/doc header spelling `X-Kiorex-Product-Key` (the signer is injected by the consumer, so no runtime code changed) | `X-Kiorly-Product-Key` |

- `PAY_CONTRACT_VERSION` 2.0.0, `PAY_CONTRACT_MAJOR` 2, `kiorlyPay.compat` supports major 2 only (minimum 2.0.0). `api/surface.json` baseline updated for the major (type-only removals; no runtime export removed).
- Operational note: Stripe payments created before this release keep only the old metadata key on their PaymentIntent; reconcile or drain them before the consumers switch, because webhooks for those intents will no longer match by metadata.

## 1.4.0 (12 Dec 2026, brand rename)

The package is now `@kiorly/pay-contract` (tarball `kiorly-pay-contract-<version>.tgz`; GitHub `mshall/kiorly-pay-contract`). Exports, subpaths and behaviour are unchanged; consumers change the dependency name and the vendored tarball path together.

### Added (additive, nothing removed)
- `./client`: `kiorlyPatientRef` on `CustomerRef` and `SavedMethodOwnerQuery`. The client reads either name and sends both on the wire, so servers that only know the legacy name keep working. The legacy name is deprecated.
- `./psp-vendors` Stripe: `kiorly_payment_id` / `kiorly_refund_id` metadata is written next to the legacy keys and read first, falling back to the legacy key (payments created before the rename still reconcile).
- `MatchTargetKind`: `KIORLY_LEDGER` added; the legacy value stays, deprecated.

### Changed
- Display strings sent to vendors (Paymob item and billing name, Fawry item) say Kiorly; provider manifest schema `$id` is on kiorly.com. Docs, templates, scaffold output, compat tool and vendoring script use the new package and tarball names (the drift check accepts the new tarball name only).

## 1.3.0 (4 Dec 2026, Kiorly Pay WS1)

`./client` follows the API kiorly-marketplace serves at 518c0ed3 (matches @kiorly/contracts 1.52.0). Nothing outside `./client` changed.

### Added (`./client`)
- Payment links: `createPaymentLink({merchantRef, subject, amount, method?, expiresInSec?})`, `getPaymentLink(id, orgId)`, `cancelPaymentLink(id, {orgId})`. `PaymentLinkView` = `{id, url, qr, expiresAt, status (ACTIVE, USED, EXPIRED, CANCELLED), amount, subject, paymentId}`.
- Saved methods: `listSavedMethods(orgId, {kiorexPatientRef} | {payerOrgRef})` returns `{savedMethods}`; `chargeSavedMethod(id, {orgId, customer?, amount, initiator, subject})` returns the intent; `revokeSavedMethod(id, {orgId, customer?})`. `CustomerRef` is `{kiorexPatientRef}` or `{orgRef}`.
- Error codes: SAVED_METHOD_NOT_FOUND, LINK_NOT_FOUND, SAVED_METHOD_NOT_ACTIVE, MIT_CONSENT_MISSING, CAPABILITY_NOT_AVAILABLE, LINK_NOT_CANCELLABLE, LINK_USED, MERCHANT_AMBIGUOUS, 503 PAY_ENVIRONMENT_REFUSED.

### Changed (these were marked planned and never served)
- `CreatePaymentLinkRequest`, `PaymentLinkView` and `SavedMethodView` take the served shapes; `listSavedMethods` takes an owner object instead of a `customerRef` string.
- `deleteSavedMethod` is deprecated and now calls the served revoke route.

### Fixed (tooling)
- `npm run api:check` now also tracks type-only exports (`export type { ... }`); before 1.3.0 only values and `export { ... }` names were tracked. The baseline `api/surface.json` is regenerated with 481 exports.

## 1.2.0 (3 Dec 2026, Kiorly Pay WS1)

`./client` create body as confirmed by WS2 (matches @kiorly/contracts 1.48.0). Nothing outside `./client` changed.

### Changed (`./client`)
- `CreatePaymentIntentRequest`: `merchantRef.product` and `returnUrl` optional; `country` and `channel` added; `context`, `customerRef` and `expiresAt` documented as planned (the server strips them today).
- `Channel` is `web | ios | android | pos` (`front_desk` was never served; front-desk payments use `pos` or `web`).
- New `PAY_API_ID_PATTERN` (`^[A-Za-z0-9_.:-]{1,120}$`) and `SUBJECT_TYPE_PATTERN` (`^[A-Za-z_]{2,40}$`), the server's validation.

## 1.1.0 (3 Dec 2026, Kiorly Pay WS1)

`./client` aligned with the product API kiorly-marketplace (WS2) actually serves, and with @kiorly/contracts 1.47.0 (`openapi/kiorly-pay.v1.openapi.json`). The 1.0.0 client shipped hours earlier, before the server existed; no caller could have worked against the served API with it, so these corrections ship as a minor. Nothing outside `./client` changed (ports, manifest, money, psp-vendors, testkit, reference are identical).

### Changed (`./client`)
- `method` is sent as the plain family string. `MethodInput` still accepts the 1.0.0 `{ family }` object and the client converts it.
- `orgId` is required: `getIntent(id, orgId)`, `getRefund(id, orgId)`, and in the bodies of confirm `{orgId, method, channel?, country?}`, capture `{orgId, amountMinor?}`, cancel `{orgId}` (new `CancelRequest`) and refunds `{orgId, amountMinor?, reason}`.
- `listMethods({orgId, country, currency, amountMinor, merchantId?})` returns `{methods: [{method, brandingRequired: string[]}]}`.
- `PaymentIntentView`: `capturedMinor`, `merchantRef` and `updatedAt` are optional; `method` is the family string; `attempts` is added. `RefundView` is `{id, paymentId, amountMinor, status, ...}`.
- `PAY_API_ERROR_CODES` lists the served codes; new `PAY_API_ERROR_CODES_BY_STATUS` and `IDEMPOTENCY_KEY_PATTERN` (8-120 chars of `[A-Za-z0-9_.:-]`, checked before sending).
- `listSavedMethods`, `deleteSavedMethod` and `createPaymentLink` take `orgId` and are marked planned (the server answers 404 until WS2 serves them).

## 1.0.0 (3 Dec 2026, Kiorly Pay WS1)

The Provider Adapter SDK release: pay-contract becomes the single shared contract of Kiorly Pay (mandate sections 7, 8, 9, 11, 21, 24, 31, 36).

### Added
- Capability ports (`ports.ts`): one small interface per capability (acceptance, hosted and embedded checkout, authorisation, capture, void, status inquiry, refund, webhook, saved method, token charge with CIT/MIT, recurring mandates, payment links, wallets, cash reference, bank transfer, payout, merchant onboarding, marketplace split, settlement and reconciliation reports, disputes, terminal, QR, BNPL, health). `ProviderAdapter = { manifest, ports }`.
- Provider capability manifest (`manifest.ts`): type, validator (every capability supported or declared unsupported with a reason, ISO codes, no credential values, evidence labels, SANDBOX_VERIFIED needs a dated run, official docs link required), adapter conformance check, JSON Schema at `schemas/provider-manifest.v1.schema.json`.
- Capability eligibility model (`capabilities.ts`): implemented, documented, country-available, merchant-enabled, contract-approved, sandbox-verified, production-approved, operational; required layers per mode (SIMULATED, SANDBOX, LIVE).
- Canonical domain (`domain.ts`): PaymentIntent, PaymentAttemptRecord (provider, provider account, adapter version, merchant account, config version, routing decision), RefundRecord, DisputeRecord, PayoutRecord, SettlementLine, ReconciliationLine, RoutingDecision; explicit state machines for intent, attempt, refund, payout and dispute.
- Failure classes (`failure.ts`): DEFINITIVE, RETRYABLE, UNKNOWN, PENDING, CUSTOMER_CANCEL, AUTH_REQUIRED, PROVIDER_UNAVAILABLE, BUSINESS_REJECTION with a policy table (may have charged, retry same provider, failover allowed, inquiry required); `classifyFailure`, `PayProviderError`.
- ISO 4217 money (`iso4217.ts`, `money.ts`): exponents for zero-, two-, three- and four-decimal currencies, unknown codes refused, `parseMajor`/`formatMajor`, BigInt percentages with explicit rounding, largest-remainder allocation, fee schedules (min, cap, tax), fee allocation across lines.
- Saved methods (`recurring.ts`): token references (never PAN or CVV), consent, mandates, `canChargeToken` (portability, expiry, MIT consent, mandate limits), `reEnrolmentPlan`.
- Payment method catalogue and the standard checkout actions (`methods.ts`) with `validateCheckoutAction`.
- `./sdk`: HTTP transport (injected fetch, timeouts, safe retries only, idempotency and correlation headers, rate limiting, observability hook with redaction), auth helpers and secret references, signature verification with secret rotation, timestamp tolerance and replay guard, token-bucket rate limiter, redaction (PAN masking with Luhn, secret keys, CVV dropped), correlation and operation idempotency keys.
- `./psp-vendors`: Stripe wire format; Paymob capture, void, inquiry, auth events and card facts; Fawry token charge, status parser and exact major-unit amounts; card fingerprint; `PspEvent`/`PspStatus`; vendor manifests (`PAYMOB_MANIFEST`, `FAWRY_MANIFEST`, `STRIPE_MANIFEST`, all FIXTURE_TESTED).
- `./reference`: the synthetic reference provider `kxref` implementing every port (SIMULATED only; refuses SANDBOX and LIVE).
- `./testkit`: provider contract test kit (33 checks; PASS, FAIL, UNSUPPORTED, NOT_EXERCISED), webhook simulator (kxref, Paymob, Fawry, Stripe; tamper, duplicate, out of order), deterministic fixtures, the reference contract driver.
- `./client`: product payment API types, `createPayClient` (signed with the injected `signControlPlaneRequest` from @kiorly/contracts; base `/api/v1/kiorly-pay/v1`; Idempotency-Key on every POST), checkout action planning and the fulfilment decision.
- `kiorly-pay-scaffold` (adapter generator) and `kiorly-pay-compat` (version drift check) binaries; `npm run api:check` (breaking-change detection).
- `PayEvent`: `payment.canceled`, `payment_method.saved`, `token`, `failureClass`, `providerCode`.

### Changed (breaking)
- `./psp-vendors` now carries kiorly-marketplace's newer Paymob and Fawry implementations (the platform copy was the most complete). Behaviour changes for 0.2.0 users (Pharmacy, Lab):
  - `parsePaymobCallback` no longer sets `paymentId` from `order.merchant_order_id`: that field is NOT covered by Paymob's HMAC, so trusting it lets a forged-but-signed callback credit another payment. Find the payment by the signed order id (`pspRef` / `orderRef`), stored when the intention was created. It also emits `payment.authorized`, `payment.voided` and `refund.failed`, and adds `orderRef`, `currency` and `card`.
  - `parseFawryCallback` parses amounts exactly (a non-exact amount returns null instead of being rounded), takes the partial `refundAmount` when it is not above the signed `paymentAmount`, includes the refund amount in refund event ids, and adds `orderRef` and `currency`.
  - `paymobTransactionIdFromInquiry` returns the ORIGINAL transaction id when the inquiry points at a refund or void (parent transaction).
- `fawryRefundBody` and `fawryCheckoutUrl` build amounts with exact integer arithmetic (same output for valid inputs).

### Unchanged
All 0.2.0 exports remain with the same names (`api/surface.json`). The 0.x modules (bank IPN, wallet, matching, links, routing, fraud, rollups, labels) behave as before.

## 0.2.0
`./psp-vendors` (Paymob Accept and FawryPay wire formats), moved from the byte-identical Lab and Pharmacy copies (ADR-096 G-01).

## 0.1.0
Shared Kiorly Pay adapter contract (neutral types, bank IPN, wallet skeleton, matching, links and QR, routing, shadow fraud scorer, rollups, labels).
