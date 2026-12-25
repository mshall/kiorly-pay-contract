#!/usr/bin/env node
// Dev-only mutation runner for the recovery and holds engine. Mutates the COMPILED output (dist/*.js, including shared chunks), never src.
// Usage: npm run build && node scripts/mutation/run.mjs [--group <name>|all] [--seeds 1,2,3] [--per-seed 20] [--jobs 4]
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';

const root = resolve(new URL('../..', import.meta.url).pathname);
const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith('--') ? [...a, [x.slice(2), all[i + 1]]] : a), []));
const SEEDS = (args.seeds ?? '1,2,3').split(',').map(Number);
const PER_SEED = Number(args['per-seed'] ?? 20);
const JOBS = Number(args.jobs ?? 1);

export const GROUPS = {
  'policy-gate': ['evaluateGate', 'isParameterValidated', 'policyVersionBlock', 'lookupInVersion', 'multiVersionPolicyPort', 'historicalPolicyPort', 'readParameter', 'validatedValue', 'approvalTiersOf', 'versionPolicyPort', 'toPolicyPort', 'isGateActive'],
  'policy-validate': ['validatePolicyVersion', 'validateParameterValue', 'getParameter'],
  'transition': ['applyTransition', 'transitionKey', 'machineEdges', 'isTotalMachine'],
  'refund': ['attributeLiability', 'evaluateRefundAfterPayout'],
  'plan': ['planRecovery', 'capAmount', 'evaluateCollections', 'evaluateWriteOffProposal', 'planTerminationApplication', 'providerNetPosition'],
  'dedupe': ['admitRecoveryChild', 'activeRecoveryTotal', 'childStateAfterDisputeOutcome'],
  'reserve': ['reserveRequirement', 'reserveReleasable'],
  'approval-keys': ['evaluateApproval', 'requiredApproverCount', 'recoveryPostingKey', 'holdPostingKey', 'offsetPostingKey', 'reservePostingKey', 'recoveryRootKey', 'recoverySourceKey'],
  'hold-eval': ['holdRemainder', 'evaluateHoldProposal', 'evaluateHoldClock', 'holdProviderView'],
  'hold-exclusion-race': ['computePayoutExclusion', 'computeReleasable', 'decideSuspensionPayoutRace'],
  'hold-actions': ['evaluateHoldAction'],
};

// ---- locate a top-level function or const in compiled text ----
function skipLiteral(s, i) {
  const q = s[i];
  if (q !== '"' && q !== "'" && q !== '`') return i;
  let j = i + 1;
  while (j < s.length) { if (s[j] === '\\') j += 2; else if (s[j] === q) return j + 1; else j++; }
  return j;
}
function spanOf(src, name) {
  const re = new RegExp(`(^|\\n)(export )?(?:function ${name}\\b|(?:const|var|let) ${name}\\b)`);
  const m = re.exec(src); if (!m) return null;
  const start = m.index + m[1].length; const isFn = src.startsWith('function', start + (m[2] ? 7 : 0));
  let i = start; let depth = 0; let sawBody = false;
  while (i < src.length) {
    const c = src[i];
    if (c === '"' || c === "'" || c === '`') { i = skipLiteral(src, i); continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i) + 2; continue; }
    if ('([{'.includes(c)) { depth++; if (c === '{' && isFn && depth === 1) sawBody = true; }
    else if (')]}'.includes(c)) { depth--; if (isFn && sawBody && depth === 0) return [start, i + 1]; }
    else if (c === ';' && depth === 0 && !isFn) return [start, i + 1];
    i++;
  }
  return null;
}

// ---- mutation sites inside a span (outside strings and comments) ----
const SWAPS = [['===', '!=='], ['!==', '==='], ['<=', '<'], ['>=', '>'], ['&&', '||'], ['||', '&&'], ['??', '||'], ['Math.min', 'Math.max'], ['Math.max', 'Math.min'], ['true', 'false'], ['false', 'true']];
function sites(src, [a, b]) {
  const out = []; let i = a;
  while (i < b) {
    const c = src[i];
    if (c === '"' || c === "'" || c === '`') { i = skipLiteral(src, i); continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < b && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i) + 2; continue; }
    let hit = false;
    for (const [from, to] of SWAPS) {
      if (src.startsWith(from, i) && !/[\w$.]/.test(src[i - 1] ?? '') === !/\w/.test(from[0]) ) {
        if (/\w/.test(from.at(-1)) && /[\w$]/.test(src[i + from.length] ?? '')) continue;
        if ((from === '<=' || from === '>=') && false) continue;
        out.push({ at: i, len: from.length, to, kind: `${from}->${to}` }); i += from.length; hit = true; break;
      }
    }
    if (hit) continue;
    if ((c === '<' || c === '>') && src[i + 1] !== '=' && src[i + 1] !== c && src[i - 1] !== '=' && src[i - 1] !== '<' && src[i - 1] !== '>' && src[i - 1] !== '-') out.push({ at: i, len: 1, to: `${c}=`, kind: `${c}->${c}=` });
    if ((c === '+' || c === '-') && src[i + 1] !== c && src[i - 1] !== c && src[i + 1] !== '=' && /[\w)\]\s]/.test(src[i - 1] ?? '') && src[i + 1] === ' ') out.push({ at: i, len: 1, to: c === '+' ? '-' : '+', kind: `${c}->${c === '+' ? '-' : '+'}` });
    if (c === '!' && src[i + 1] !== '=' && /[\w(]/.test(src[i + 1] ?? '')) out.push({ at: i, len: 1, to: '', kind: 'drop !' });
    if (/\d/.test(c) && !/[\w$.]/.test(src[i - 1] ?? '')) { let j = i; while (/\d/.test(src[j])) j++; if (src[j] !== '.' && !/[\w$]/.test(src[j])) { const lit = src.slice(i, j); out.push({ at: i, len: lit.length, to: lit === '0' ? '1' : String(Number(lit) + 1), kind: `${lit}->${lit === '0' ? 1 : Number(lit) + 1}` }); i = j; continue; } }
    i++;
  }
  return out;
}
function rng(seed) { let s = seed >>> 0 || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 2 ** 32; }; }

const dist = join(root, 'dist');
const files = readdirSync(dist).filter((f) => f.endsWith('.js'));
const texts = Object.fromEntries(files.map((f) => [f, readFileSync(join(dist, f), 'utf8')]));
function allSites(group) {
  const found = []; const missing = [];
  for (const name of GROUPS[group]) {
    let loc = null;
    for (const f of ['recovery.js', 'holds.js', ...files]) { const sp = texts[f] && spanOf(texts[f], name); if (sp) { loc = { f, sp }; break; } }
    if (!loc) { missing.push(name); continue; }
    for (const s of sites(texts[loc.f], loc.sp)) found.push({ ...s, file: loc.f, fn: name });
  }
  return { found, missing };
}

function runTests(dir) {
  return new Promise((res) => {
    const p = spawn(process.execPath, [join(root, 'node_modules/vitest/vitest.mjs'), 'run', '--bail', '1', '--maxWorkers=2', '--reporter', 'dot'], { cwd: root, env: { ...process.env, PAYC_DIST: dir, FORCE_COLOR: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d));
    const t = setTimeout(() => p.kill('SIGKILL'), 120000);
    p.on('close', (code) => { clearTimeout(t); res({ code, out }); });
  });
}

const groups = !args.group || args.group === 'all' ? Object.keys(GROUPS) : [args.group];
const base = mkdtempSync(join(tmpdir(), 'payc-mut-'));
const workers = Array.from({ length: JOBS }, (_, i) => { const d = join(base, `w${i}`); cpSync(dist, d, { recursive: true }); return { dir: d, busy: false }; });
const baseline = await runTests(workers[0].dir);
if (baseline.code !== 0) { console.error('baseline fails on compiled output; abort\n' + baseline.out.slice(-2000)); rmSync(base, { recursive: true, force: true }); process.exit(2); }

const report = []; let totalKilled = 0; let totalSurvived = 0;
for (const group of groups) {
  const { found, missing } = allSites(group);
  if (missing.length) console.log(`  [${group}] not found in dist (skipped): ${missing.join(', ')}`);
  for (const seed of SEEDS) {
    const r = rng(seed * 7919 + group.length); const pool = [...found]; const picks = [];
    while (picks.length < PER_SEED && pool.length) picks.push(pool.splice(Math.floor(r() * pool.length), 1)[0]);
    const survivors = []; let killed = 0; let idx = 0;
    await Promise.all(workers.map(async (w) => {
      while (idx < picks.length) {
        const m = picks[idx++]; const path = join(w.dir, m.file);
        const orig = texts[m.file]; writeFileSync(path, orig.slice(0, m.at) + m.to + orig.slice(m.at + m.len));
        const { code } = await runTests(w.dir); writeFileSync(path, orig);
        if (code === 0) survivors.push(m); else killed++;
      }
    }));
    totalKilled += killed; totalSurvived += survivors.length;
    report.push({ group, seed, mutants: picks.length, killed, survived: survivors.map((s) => ({ fn: s.fn, kind: s.kind, file: s.file, at: s.at, context: texts[s.file].slice(Math.max(0, s.at - 50), s.at + s.len + 50).replace(/\s+/g, ' ') })) });
    console.log(`${group} seed ${seed}: ${picks.length} mutants, ${killed} killed, ${survivors.length} survived (sites available: ${found.length})`);
    for (const s of survivors) console.log(`    SURVIVED ${s.fn} ${s.kind}: ...${texts[s.file].slice(Math.max(0, s.at - 50), s.at + s.len + 50).replace(/\s+/g, ' ')}...`);
  }
}
rmSync(base, { recursive: true, force: true });
console.log(`TOTAL mutants ${totalKilled + totalSurvived}, killed ${totalKilled}, survived ${totalSurvived}`);
if (args.json) writeFileSync(args.json, JSON.stringify(report, null, 2));
process.exit(totalSurvived ? 1 : 0);
