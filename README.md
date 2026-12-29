# @kiorly/pay-contract 2.3.0

The Kiorly Pay contract and Provider Adapter SDK. Pure TypeScript, no network on its own, no credentials, no runtime dependencies. Consumed through a **vendored tarball** by kiorly-marketplace (orchestration core), the Clinic, Pharmacy and Lab (and Radiology/Dental when they adopt it). Never published to a registry.

Principle: Kiorly provides software (orchestration, routing, matching, reporting); licensed payment partners process and settle funds; Kiorly never holds funds. Funds-flow, licensing and fee questions are NEEDS_HUMAN and are decided nowhere in this package.

| Entry | Contents |
|---|---|
| `@kiorly/pay-contract` | capability ports, provider manifest (type, validator, JSON Schema), capability eligibility, canonical domain and state machines, failure classes, ISO 4217 money, saved methods and mandates, method catalogue and checkout actions; plus the 0.x modules (bank IPN, wallet, matching, links and QR, routing, fraud, rollups, labels) |
| `/sdk` | HTTP transport, auth helpers and secret references, signature verification, rate limiting, redaction, correlation, failure classification |
| `/psp-vendors` | the only home of vendor wire formats: Paymob, Fawry, Stripe (+ manifests) |
| `/reference` | `kxref`, the synthetic reference provider implementing every port (SIMULATED only) |
| `/recovery` | refund-after-payout eligibility and liability, recovery plans, deduplication, reserve, collections, policy port and fail-closed legal gate (see `docs/RECOVERY_AND_HOLDS.md`) |
| `/holds` | payout-hold machine, hold evaluation, partial release, legal disposition (never a forfeiture), suspension-versus-payout race decision |
| `/testkit` | provider contract test kit, webhook simulator, deterministic fixtures |
| `/client` | product payment API types, signed HTTP client, checkout action handling (no provider credentials) |
| `schemas/` | `provider-manifest.v1.schema.json` |
| bins | `kiorly-pay-scaffold` (new adapter), `kiorly-pay-compat` (version drift check) |

Docs: `docs/PROVIDER_ONBOARDING.md` (add a provider), `docs/VERSIONING.md` (policy, gates, release recipe), `CHANGELOG.md` (1.0.0 breaking changes for 0.2.0 users).

Run: `npm run verify` (lint, test, build, API surface check). Evidence: everything here is FIXTURE_TESTED or SIMULATED; no vendor has been called from any environment.

---

## History (before 1.0.0)

The shared Kiorly Pay adapter contract. Pure TypeScript, no network, no runtime dependencies. Consumed by `kiorly-marketplace` (Pay) and the Clinic (`billing-platform/payment-gateways`, `TenantPaymentChannel`, front-desk collections) through a **vendored tarball**, exactly like `@kiorly/contracts` (see `kiorly-marketplace/Docs/CONTRACTS_DISTRIBUTION.md`). It is never published to a registry.

Principle: Kiorly provides software (orchestration, routing, matching, reporting); licensed payment partners process and settle funds; Kiorly never holds funds. Funds-flow, licensing and fee questions are NEEDS_HUMAN (counsel, CBE rules) and are decided nowhere in this package.

Contents: neutral adapter and event types (`types`), bank / IPN file and webhook adapter (`bank-ipn`), config-only wallet skeleton on gateway wallet methods (`wallet`), invoice matching with confidence and review decisions (`matching`), signed single-use amount-locked links and QR plans (`links`), provider ordering with organisation preference and success rate (`routing`), shadow-mode fraud scorer with safety bounds (`fraud`), rollups with CSV / PDF (`rollup`), one AR/EN label set (`labels`).

Release: `npm run pack:local`, then in each consumer run `scripts/vendor-pay-contract.sh`.


---

## Status and documentation (1 Dec 2026)

Shared Kiorly Pay adapter contract.

| Area | Status |
|---|---|
| Version | 2.3.0 (see the top of this file); 0.2.0 added `./psp-vendors` |
| Live PSPs | **UNVERIFIED**; adapters are contract-tested against recorded shapes and local mocks |

Run and test: `npm test`.

Labels: **BUILT** (code and tests pushed), **FIXTURE_TESTED** (local mocks or fixtures only), **SIMULATED** (built-in simulator), **OFF** (flag or mode keeps it disabled), **UNVERIFIED** (needs a human, vendor, regulator or counsel). Nothing is deployed from this programme. Diagram atlas (system, eRx, Lab, Radiology, provider config, identity, environments): `_docs/handbook/02_Architecture_and_Diagrams.md`. Handoff and remaining work: `_docs/LLM_HANDOFF.md` (section 12 and later). Go-live checklist: `_docs/LAUNCH_PREPARATION_GUIDE.md`.
