# Versioning, compatibility and release (vendored tarball)

## Policy
- Semver. **Major**: an export removed or renamed, a field's meaning changed, an accepted input narrowed, a port method's signature changed incompatibly. **Minor**: additive (new export, new optional field, new port, new capability id, new event type). **Patch**: fixes with no surface change.
- `package.json#kiorlyPay.compat` declares the supported majors and the minimum version consumers may pin. It is read by `kiorly-pay-compat`.
- One version everywhere: every consumer pins ONE exact version (the vendored tarball `file:../../vendor/kiorly-pay-contract-X.Y.Z.tgz`). Ranges are refused by the drift check.
- A major release keeps the previous major's names where possible (1.0.0 kept every 0.2.0 export) and documents every behaviour change in `CHANGELOG.md` with the migration step.

## Gates (CI-ready)
| Gate | Command | Fails when |
|---|---|---|
| Types | `npm run lint` | any type error |
| Tests | `npm test` | any test (unit, contract kit, negative kit tests, scaffold, compat) |
| Breaking change | `npm run build && npm run api:check` | an export was removed without a major bump, or added without a minor bump (baseline `api/surface.json`) |
| Workspace drift | `npm run compat:workspace` (from this repo, siblings checked out) | a consumer pins a different major, below the minimum, or a range; `--strict` also fails consumers that are BEHIND |
| Consumer drift | `npx kiorly-pay-compat --package apps/api/package.json --require ^1.0.0` (in each consumer's CI after `npm ci`) | the pin is not exact, the installed version differs from the pin (stale lockfile), or the pin does not satisfy the range |

`.github/workflows/ci.yml` runs the first three gates. Each consumer adds one step after `npm ci`:
```yaml
- run: npx kiorly-pay-compat --package apps/api/package.json --require ^1.0.0
```

## Release recipe
1. Change code; add tests; `npm run verify` (lint, test, build, api:check).
2. Bump `version` in `package.json` and `src/version.ts` (test/version.test.ts keeps them equal), add the CHANGELOG entry at the top.
3. `npm run build && npm run api:update` (the new baseline is part of the release commit), `npm run verify` again.
4. `npm run pack:local` writes `dist-pack/kiorly-pay-contract-X.Y.Z.tgz` (git-ignored).
5. Commit and push this repo (`[skip ci]` per programme rules), tag `vX.Y.Z` (`git tag vX.Y.Z && git push origin vX.Y.Z`).
6. In each consumer (owned by WS2 for the platform, WS5 for products): `scripts/vendor-into.sh <consumer-root> apps/api/package.json ../../vendor` copies the tarball to `<consumer>/vendor/` and rewrites the dependency; run `npm install` there to refresh the lockfile; run its tests; commit the tarball, package.json and lockfile together.
7. `npm run compat:workspace` shows every consumer OK.

The package is never published to a registry (same model as `@kiorly/contracts`).
