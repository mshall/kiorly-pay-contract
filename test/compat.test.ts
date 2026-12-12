import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script without types
import { parseSemver, pinnedVersion, satisfiesCaret } from '../scripts/compat-check.mjs';

import { readFileSync } from 'node:fs';
const CUR: string = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const ws = mkdtempSync(join(process.cwd(), 'test', '.compat-'));
afterAll(() => rmSync(ws, { recursive: true, force: true }));
const pkgAt = (rel: string, spec?: string) => { mkdirSync(join(ws, rel), { recursive: true }); writeFileSync(join(ws, rel, 'package.json'), JSON.stringify({ name: rel, dependencies: spec ? { '@kiorly/pay-contract': spec } : {} })); };
const run = (args: string[]) => { try { return { code: 0, out: execFileSync('node', ['scripts/compat-check.mjs', ...args], { encoding: 'utf8' }) }; } catch (e) { const x = e as { status: number; stdout: string }; return { code: x.status, out: x.stdout }; } };

describe('version policy and drift check', () => {
  it('parses pins: vendored tarball and exact versions pin; ranges and missing do not', () => {
    expect(pinnedVersion('file:../../vendor/kiorly-pay-contract-1.0.0.tgz')).toEqual({ version: '1.0.0', kind: 'tarball' });
    expect(pinnedVersion('1.2.3')).toEqual({ version: '1.2.3', kind: 'exact' });
    expect(pinnedVersion('^1.0.0').error).toMatch(/NOT_PINNED/); expect(pinnedVersion(undefined).error).toBe('MISSING');
    expect(satisfiesCaret('1.4.0', '^1.0.0')).toBe(true); expect(satisfiesCaret('2.0.0', '^1.0.0')).toBe(false); expect(satisfiesCaret('0.9.0', '^1.0.0')).toBe(false); expect(satisfiesCaret('0.2.1', '^0.2.0')).toBe(true); expect(satisfiesCaret('0.3.0', '^0.2.0')).toBe(false);
    expect(parseSemver('1.0.0-rc.1')).toEqual([1, 0, 0]);
  });
  it('workspace mode fails on an incompatible pin and a range, warns on BEHIND and MISSING-but-optional, passes otherwise', () => {
    pkgAt('a', `file:../vendor/kiorly-pay-contract-${CUR}.tgz`); pkgAt('b', 'file:../vendor/kiorly-pay-contract-0.2.0.tgz'); pkgAt('f', 'file:../vendor/kiorly-pay-contract-1.0.0.tgz'); pkgAt('c', '^1.0.0'); pkgAt('d');
    const cfg = (cs: object[]) => { const p = join(ws, `consumers-${Math.random()}.json`); writeFileSync(p, JSON.stringify({ consumers: cs })); return p; };
    const bad = run(['--workspace', ws, '--consumers', cfg([{ name: 'a', packageJson: 'a/package.json', required: true }, { name: 'b', packageJson: 'b/package.json', required: true }, { name: 'c', packageJson: 'c/package.json', required: true }, { name: 'd', packageJson: 'd/package.json', required: false }, { name: 'f', packageJson: 'f/package.json', required: true }])]);
    expect(bad.code).toBe(1); expect(bad.out).toMatch(/OK +a/); expect(bad.out).toMatch(/INCOMPATIBLE +b .*major 0/); expect(bad.out).toMatch(/INCOMPATIBLE +c .*NOT_PINNED/); expect(bad.out).toMatch(/MISSING +d/); if (CUR !== '1.0.0') expect(bad.out).toMatch(/BEHIND +f/);
    const good = run(['--workspace', ws, '--consumers', cfg([{ name: 'a', packageJson: 'a/package.json', required: true }, { name: 'd', packageJson: 'd/package.json', required: false }])]);
    expect(good.code).toBe(0);
  });
  it('consumer mode detects a stale install (lockfile drift)', () => {
    pkgAt('e', 'file:../vendor/kiorly-pay-contract-1.0.0.tgz');
    mkdirSync(join(ws, 'e', 'node_modules', '@kiorly', 'pay-contract'), { recursive: true });
    writeFileSync(join(ws, 'e', 'node_modules', '@kiorly', 'pay-contract', 'package.json'), JSON.stringify({ name: '@kiorly/pay-contract', version: '0.2.0' }));
    const r = run(['--package', join(ws, 'e', 'package.json'), '--require', '^1.0.0']); expect(r.code).toBe(1); expect(r.out).toMatch(/lockfile drift/);
    writeFileSync(join(ws, 'e', 'node_modules', '@kiorly', 'pay-contract', 'package.json'), JSON.stringify({ name: '@kiorly/pay-contract', version: '1.0.0', kiorlyPay: { compat: { minimum: '1.0.0' } } }));
    expect(run(['--package', join(ws, 'e', 'package.json')]).code).toBe(0);
  });
});
