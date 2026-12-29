# Recovery and holds (`/recovery`, `/holds`)

Pure functions, no I/O, integer money. The engine decides; the ledger (U2), the policy store (U3) and the API apply.

## Fail closed, for the dependent operation only
Every legal parameter (refund windows, caps, reserves, hold periods, notification wording, order requirements) is read through `PayPolicyPort.lookup(country, key, { now })`.
Any answer other than `ok` makes ONLY the operations that need that value inactive (`INACTIVE_UNVALIDATED` with a typed `reasons` map). No default, no invented value, no other country.
Lawful release, customer refund, reconciliation and protective hold placement never read a gated value and stay available.

| Reason | Meaning |
|---|---|
| `MISSING`, `NO_OVERLAY` | no version carries the value / no overlay for the country |
| `UNVALIDATED` | present but not VALIDATED with validator and evidence |
| `NO_CLOCK` | no readable decision instant |
| `NOT_ACTIVE`, `NOT_YET_EFFECTIVE`, `EXPIRED`, `SUSPENDED`, `SUPERSEDED` | lifecycle / effective window |
| `CONFLICT` | two in-effect versions supply the value: ambiguous, never guessed |

Lifecycle: `DRAFT, PENDING_VALIDATION, VALIDATED, APPROVED, SCHEDULED, ACTIVE, SUSPENDED, EXPIRED, SUPERSEDED` (`POLICY_MACHINE`). Usable only when ACTIVE and `effectiveFrom <= now < effectiveTo`.

## Reproducibility
Every gate and refund decision carries `policyVersionIds`. `historicalPolicyPort(versions, ids)` re-reads exactly those versions (lifecycle and clock ignored) to reproduce a past decision.

## Holds never forfeit
Effects are `PAYOUT_HOLD -> PAYABLE | PROVIDER_RECEIVABLE | LEGAL_DISPOSITION` only (`HOLD_EFFECT_DESTINATIONS`). A legal disposition needs an ORDER_PENDING hold, an active `HONOUR_ORDER` gate, a legal basis with the validated order fields, a non-platform beneficiary and two distinct LEGAL approvers.

## Tests and mutation
`npm test` covers every legal and illegal transition pair. `node scripts/mutation/run.mjs --group <name> --seed <n>` mutates the compiled `dist` (run `npm run build` first) and reruns the suite with `PAYC_DIST`.
