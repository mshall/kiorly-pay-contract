#!/usr/bin/env node
/**
 * Breaking-change detection on the public API surface. Reads the built declaration files (dist/<entry>.d.ts and the files it re-exports with `export *`) plus the runtime exports, and compares them with api/surface.json (committed baseline):
 *   - a removed export without a major bump -> FAIL (breaking change);
 *   - an added export without at least a minor bump -> FAIL (additive change must be versioned);
 *   - --update rewrites the baseline for the current version (do it in the release commit).
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const entries = Object.keys(pkg.exports).filter((k) => k === '.' || (!k.includes('*') && k !== './package.json')).map((k) => (k === '.' ? 'index' : k.slice(2)));
const baselinePath = join(root, 'api', 'surface.json');


// Declarations are a tree emitted by native tsc (scripts/build-dts.mjs): follow relative `export * from "./x.js"` re-exports.
function collectDts(file, names, seen) {
  if (seen.has(file)) return; seen.add(file);
  const dts = readFileSync(file, 'utf8');
  for (const m of dts.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}\s*(?:from\s+['"][^'"]+['"])?\s*;?/g)) for (const part of m[1].split(',')) { const n = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/).pop()?.trim(); if (n) names.add(n); }
  for (const m of dts.matchAll(/^export\s+(?:declare\s+)?(?:const|function|class|interface|type|enum)\s+([A-Za-z0-9_$]+)/gm)) names.add(m[1]);
  for (const m of dts.matchAll(/export\s+(?:type\s+)?\*\s+as\s+([A-Za-z0-9_$]+)\s+from/g)) names.add(m[1]);
  for (const m of dts.matchAll(/export\s+(?:type\s+)?\*\s+from\s+['"](\.{1,2}\/[^'"]+)\.js['"]/g)) collectDts(join(dirname(file), `${m[1]}.d.ts`), names, seen);
}

async function current() {
  const out = {};
  for (const e of entries) {
    const names = new Set();
    collectDts(join(root, 'dist', `${e}.d.ts`), names, new Set());
    const mod = await import(pathToFileURL(join(root, 'dist', `${e}.js`)).href);
    for (const k of Object.keys(mod)) names.add(k);
    out[e] = [...names].sort();
  }
  return out;
}
const major = (v) => Number(v.split('.')[0]); const minor = (v) => Number(v.split('.')[1]);

const surface = await current();
if (process.argv.includes('--update')) {
  mkdirSync(dirname(baselinePath), { recursive: true });
  writeFileSync(baselinePath, JSON.stringify({ version: pkg.version, entries: surface }, null, 2) + '\n');
  console.log(`api/surface.json updated for ${pkg.version} (${Object.values(surface).reduce((a, x) => a + x.length, 0)} exports)`); process.exit(0);
}
if (!existsSync(baselinePath)) { console.error('no api/surface.json baseline: run npm run api:update'); process.exit(1); }
const base = JSON.parse(readFileSync(baselinePath, 'utf8'));
const removed = []; const added = [];
for (const e of new Set([...Object.keys(base.entries), ...Object.keys(surface)])) {
  const b = new Set(base.entries[e] ?? []); const c = new Set(surface[e] ?? []);
  for (const n of b) if (!c.has(n)) removed.push(`${e}:${n}`);
  for (const n of c) if (!b.has(n)) added.push(`${e}:${n}`);
}
const errors = [];
if (removed.length && major(pkg.version) <= major(base.version)) errors.push(`BREAKING: removed ${removed.join(', ')} without a major bump (baseline ${base.version}, package ${pkg.version})`);
if (added.length && pkg.version === base.version) errors.push(`additive change without a version bump: ${added.join(', ')}`);
if (added.length && major(pkg.version) === major(base.version) && minor(pkg.version) <= minor(base.version)) errors.push(`additive change needs at least a minor bump: ${added.join(', ')}`);
if (errors.length) { console.error(errors.join('\n')); process.exit(1); }
console.log(`api surface OK (${pkg.version}; baseline ${base.version}; +${added.length} -${removed.length})`);
