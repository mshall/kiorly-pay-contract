#!/usr/bin/env node
/**
 * kiorly-pay-compat: @kiorly/pay-contract version drift and compatibility check (CI-ready, exits 1 on any incompatibility).
 *
 *   Consumer CI (run inside a consumer repo, after npm ci):
 *     kiorly-pay-compat --package apps/api/package.json [--require ^1.0.0]
 *     - the dependency must be pinned to ONE exact version (vendored tarball file:...kiorly-pay-contract-X.Y.Z.tgz or an exact semver), never a range;
 *     - the installed node_modules version must equal the pinned version (stale lockfile = drift);
 *     - the pinned version must satisfy --require (default: the installed package's own supported majors and minimum).
 *
 *   Workspace (run from kiorly-pay-contract, siblings checked out next to it):
 *     kiorly-pay-compat --workspace .. [--consumers compat/consumers.json] [--json]
 *     - every listed consumer must pin a version with the same major as this package and >= its minimum; a different version than the current
 *       one is reported as BEHIND (warning, exit 0) unless --strict.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2); const flag = (n) => argv.includes(`--${n}`); const opt = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const here = dirname(fileURLToPath(import.meta.url)); const self = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'));
const PKG = '@kiorly/pay-contract';
const policy = self.kiorlyPay?.compat ?? { supportedMajors: [Number(self.version.split('.')[0])], minimum: self.version };

export const parseSemver = (v) => { const m = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/.exec(v ?? ''); return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null; };
export const cmp = (a, b) => { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; };
/** Caret satisfaction only (^X.Y.Z), the only range form the policy uses. */
export const satisfiesCaret = (v, range) => { const r = parseSemver(range.replace(/^\^/, '')); const x = parseSemver(v); if (!r || !x) return false; return x[0] === r[0] && cmp(x, r) >= 0 && (r[0] !== 0 || x[1] === r[1]); };
/** The version a dependency spec pins, or why it does not pin one. */
export function pinnedVersion(spec) {
  if (typeof spec !== 'string' || !spec) return { error: 'MISSING' };
  const tgz = /kiorly-pay-contract-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.tgz$/.exec(spec); if (tgz) return { version: tgz[1], kind: 'tarball' };
  if (parseSemver(spec)) return { version: spec, kind: 'exact' };
  return { error: `NOT_PINNED (${spec}): pin one exact version or the vendored tarball` };
}
const depOf = (pj) => pj.dependencies?.[PKG] ?? pj.devDependencies?.[PKG] ?? pj.peerDependencies?.[PKG];

function judge(version) {
  const v = parseSemver(version); if (!v) return { status: 'INCOMPATIBLE', why: `unparseable version ${version}` };
  if (!policy.supportedMajors.includes(v[0])) return { status: 'INCOMPATIBLE', why: `major ${v[0]} not in supported majors ${policy.supportedMajors.join(',')} of ${self.version}` };
  if (cmp(v, parseSemver(policy.minimum)) < 0) return { status: 'INCOMPATIBLE', why: `below minimum ${policy.minimum}` };
  if (version !== self.version) return { status: 'BEHIND', why: `pins ${version}, current is ${self.version}` };
  return { status: 'OK', why: '' };
}

function workspace(root) {
  const cfg = JSON.parse(readFileSync(resolve(opt('consumers') ?? join(here, '..', 'compat', 'consumers.json')), 'utf8'));
  const rows = cfg.consumers.map((c) => {
    const p = resolve(root, c.packageJson);
    if (!existsSync(p)) return { ...c, status: c.required ? 'INCOMPATIBLE' : 'MISSING', why: 'package.json not found (checkout missing?)' };
    const pin = pinnedVersion(depOf(JSON.parse(readFileSync(p, 'utf8'))));
    if (pin.error) return { ...c, status: pin.error === 'MISSING' && !c.required ? 'MISSING' : 'INCOMPATIBLE', why: pin.error };
    return { ...c, pinned: pin.version, ...judge(pin.version) };
  });
  const bad = rows.filter((r) => r.status === 'INCOMPATIBLE' || (flag('strict') && r.status === 'BEHIND'));
  if (flag('json')) console.log(JSON.stringify({ current: self.version, policy, rows }, null, 2));
  else { console.log(`@kiorly/pay-contract ${self.version} (supported majors ${policy.supportedMajors.join(',')}, minimum ${policy.minimum})`); for (const r of rows) console.log(`${r.status.padEnd(12)} ${r.name.padEnd(24)} ${(r.pinned ?? '-').padEnd(8)} ${r.why ?? ''}`); }
  process.exit(bad.length ? 1 : 0);
}

function consumer(pkgPath) {
  const p = resolve(pkgPath); const pj = JSON.parse(readFileSync(p, 'utf8')); const pin = pinnedVersion(depOf(pj));
  const errs = [];
  if (pin.error) errs.push(pin.error);
  const installedPath = [join(dirname(p), 'node_modules', PKG, 'package.json'), join(process.cwd(), 'node_modules', PKG, 'package.json')].find(existsSync);
  const installed = installedPath ? JSON.parse(readFileSync(installedPath, 'utf8')) : null;
  if (!installed) errs.push('not installed (run npm ci first)');
  if (installed && pin.version && installed.version !== pin.version) errs.push(`installed ${installed.version} but package.json pins ${pin.version} (lockfile drift)`);
  const require = opt('require') ?? (installed ? `^${installed.kiorlyPay?.compat?.minimum ?? installed.version}` : undefined);
  if (pin.version && require && !satisfiesCaret(pin.version, require)) errs.push(`${pin.version} does not satisfy ${require}`);
  console.log(`${errs.length ? 'INCOMPATIBLE' : 'OK'} ${pj.name ?? p}: ${PKG} ${pin.version ?? '-'}${errs.length ? `\n  - ${errs.join('\n  - ')}` : ''}`);
  process.exit(errs.length ? 1 : 0);
}

if (opt('workspace')) workspace(resolve(opt('workspace')));
else if (opt('package')) consumer(opt('package'));
else if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) { console.error('usage: kiorly-pay-compat --package <package.json> [--require ^1.0.0] | --workspace <root> [--strict] [--json]'); process.exit(2); }
