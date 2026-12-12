# Adding a payment provider to Kiorly Pay

For engineers and AI agents. Mandate sections 8, 31 and 36. Adding a provider touches ONLY: the adapter, its manifest, its wire format, its tests, secret references, the deployment of the orchestration core, and control-plane configuration. No Kiorly, vertical, ledger schema, booking or order code changes (acceptance scenario A).

## 0. Before writing code
- Official, supported documentation and a sandbox (or a documented reason there is none). No unofficial APIs, scraping, reverse engineering or SMS interception. No speculative integrations.
- Record commercial, regulatory and company-registration prerequisites in the manifest `prerequisites` and in the programme tracker's founder actions. Never ask for secrets in chat.

## 1. Scaffold
```bash
npx kiorly-pay-scaffold --id acme_pay --name "Acme Pay" --out <orchestration-core>/src/pay/adapters --countries EG,SA --currencies EGP,SAR
```
Creates `manifest.ts`, `wire.ts`, `adapter.ts`, `contract.test.ts` and a checklist `README.md`. The manifest is deliberately invalid until the official docs link replaces the TODO.

## 2. Files and interfaces
| File | What goes in it | Rules |
|---|---|---|
| `wire.ts` | request bodies, response parsers, signature schemes as pure functions | from the docs only; amounts in integer minor units unless the provider documents major units (`toMajorString` / `fromMajor`); unknown statuses map to UNKNOWN, never FAILED; nothing unsigned is trusted |
| `adapter.ts` | the capability ports (`@kiorly/pay-contract` `CapabilityPorts`) | one port per capability; HTTP only through `createHttpTransport` (injected fetch, timeouts, safe retries, failure classes, redaction); forward `ctx.idempotencyKey` when the provider supports keys; never send medical data |
| `manifest.ts` | `ProviderManifest` | declare only what is implemented; every other capability in `unsupported` with a reason; credentials by NAME only; evidence labels honest (FIXTURE_TESTED until a sandbox run) |
| `contract.test.ts` | the shared kit | `defineProviderContractSuite({ describe, it }, driver)`; the driver maps scenarios (success, decline, pending, unknown, unavailable, challenge, cancel, retryable) to provider test inputs |

Ports at a glance: acceptance, hosted_checkout, embedded_checkout, authorization, capture, void, status_inquiry, refund, webhook, saved_method, token_charge, recurring, payment_link, wallet, cash_reference, bank_transfer, payout, merchant_onboarding, marketplace_split, settlement_report, reconciliation_report, dispute, terminal, qr, bnpl, health. Tax authority ports are separate (billing/tax, WS3).

Failure classes decide what the core may do: throw `PayProviderError` with the class (or return `OperationResult.failure`). A timeout after sending is UNKNOWN (no failover, inquiry required); a refused connection is PROVIDER_UNAVAILABLE (failover allowed); a decline is BUSINESS_REJECTION. Map the provider's documented error codes in the transport `classify` hook.

## 3. Configuration and secrets
- Credentials: create secret references in the environment's secret store (WS4: AWS Secrets Manager for AWS regions, Huawei CSMS for Egypt, local dev store), for example `kiorly-pay/<env>/<provider>/<provider-account>/<CREDENTIAL_NAME>`. The control plane stores only the reference. Production credentials never exist in test environments.
- Non-secret configuration (API URL, merchant code, integration ids) goes in the provider account configuration, validated against `requiredConfiguration`.

## 4. Tests
1. Unit: wire functions against documentation-derived fixtures; recompute every signature independently in the test.
2. Contract kit with a fake fetch (FIXTURE_TESTED) and, when the sandbox references resolve, with mode SANDBOX. Read the report: FAIL must be zero; UNSUPPORTED rows show the manifest reasons; every NOT_EXERCISED row is explained.
3. Webhooks through the simulator (`@kiorly/pay-contract/testkit`): valid, tampered, wrong secret, missing signature, stale, duplicate, out of order.
4. Never claim SANDBOX_VERIFIED without a real sandbox interaction; record the dated run in the manifest note and the tracker.

## 5. Single home of the wire format
When the adapter is accepted, move `wire.ts` into `kiorly-pay-contract/src/psp-vendors/<provider>.ts`, export it from `psp-vendors/index.ts`, add its manifest to `VENDOR_MANIFESTS`, bump the minor version and release (docs/VERSIONING.md). The adapter imports the wire format from `@kiorly/pay-contract/psp-vendors`.

## 6. Deploy, register, approve, activate
1. Deploy the orchestration core containing the adapter (an adapter is code: adding one needs a core deploy; enabling or disabling one never needs a product deploy).
2. Register the provider in the provider registry: REGISTERED. Registration never authorises production.
3. Configure provider accounts per legal entity, market and merchant; attach secret references; CONFIGURED.
4. Sandbox verification: SANDBOX_PENDING, then SANDBOX_VERIFIED with the contract report attached.
5. Certification and commercial approval per provider account, market and capability (maker-checker): CERTIFIED, APPROVED.
6. Activate routing for the approved scope (canary first): ACTIVE.

## 7. Rollback, disable, drain, retire
- Rollback: revert the routing policy version or disable the provider account in the control plane; products are unaffected.
- Suspend: no new payments; inquiries, webhooks and refunds continue.
- Drain: no new payments; webhooks, inquiries, eligible refunds, disputes, settlement imports and reconciliation continue on the ORIGINAL provider and account (every attempt keeps them).
- Retire: only after obligations are resolved; history is never deleted.

## 8. Certification checklist
- [ ] Official docs linked; prerequisites recorded.
- [ ] Manifest valid; ports conform; unsupported capabilities have reasons.
- [ ] Contract kit: 0 FAIL; NOT_EXERCISED explained.
- [ ] Idempotency: same key returns the same result; reuse with a different request is refused.
- [ ] Unknown outcomes classified UNKNOWN; no failover after a possible charge.
- [ ] Refunds: partial, multiple partial, cumulative never above captured.
- [ ] Webhooks: signature, timestamp or event-id replay protection, dedupe, out-of-order safe.
- [ ] Redaction: no credential, PAN, CVV or medical data in logs, errors or provider payloads.
- [ ] Tenant isolation: one provider account cannot read or refund another's payments.
- [ ] Currency precision for every declared currency (zero- and three-decimal included).
- [ ] Sandbox run recorded (or BLOCKED_EXTERNAL with the reason).

## 9. Troubleshooting
| Symptom | Likely cause |
|---|---|
| `manifest.valid` fails with `docs[0].url` | the scaffold TODO link is still there |
| `acceptance.idempotent` fails | the adapter does not forward `ctx.idempotencyKey`, or the provider has no keys (declare `NATURAL_KEY`/`NONE` and dedupe on the provider reference) |
| `webhook.stale` NOT_EXERCISED | the scheme has no timestamp: declare `replayProtection: 'EVENT_ID'`; the core dedupes on event ids |
| A decline arrives as UNKNOWN | map the provider's decline codes in the transport `classify` hook |
| Amounts off by a factor of 10 or 1000 | the currency exponent: use `currencyExponent`, never assume 2 decimals |

## The synthetic reference provider (kxref)
`@kiorly/pay-contract/reference` implements every port in memory for SIMULATED runs and acceptance scenario A. Scenario by the last two digits of the amount: 00 succeed, 01 decline, 02 pending, 03 unknown (captured behind a timeout), 04 unavailable, 05 3-D Secure challenge, 06 customer cancel, 07 retryable once, 08 payout returned. `control` drives the payer side (complete, settle, challenge, disputes, enrolment, outage). It refuses SANDBOX and LIVE modes.
