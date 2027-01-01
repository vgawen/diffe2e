// Real-project safety / recall mutation stress test (Tier-B T4).
//
// Injects controlled semantic mutation into a source file F of a real project
// (default actual-budget @ 19cea1a), runs the full Playwright suite before/after,
// and checks the coverage arm SelCov(Δ={F}) contains every test whose observable
// outcome changed: A_obs^mut ⊆ SelCov.
//
// Usage:
//   DIFFE2E_RUN=<run-id> node experiments/real-adapters/run_safety_mutation_real.mjs \
//     [--ref=19cea1a] [--files=a.tsx,b.tsx] [--operators=string,condition,return]
//     [--max-per-file=8] [--list] [--dry-run] [--rebuild-baseline]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import { loadAdapter, checkoutSha, installLive, injectCdpCoverage, runSuiteLive } from './engine.mjs';
import { generateMutants, syntaxOk } from '../../core/src/mutation.mjs';
import { mapLeafRelToRepoRel } from '../../core/src/covinject.mjs';
import { selectByCoverage } from '../../core/src/selector.mjs';
import { buildAffectedByOutcome, safetyEmp } from '../../core/src/outcome_oracle.mjs';
import { assertWritableRun } from '../lib/run.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const RUN_ID = process.env.DIFFE2E_RUN || 'baseline';
assertWritableRun(RUN_ID);

function parseArgs(argv) {
  const o = { adapter: 'experiments/real-adapters/adapters/actual_desktop.json', ref: '19cea1a',
    files: [], operators: ['string', 'condition', 'return'], maxPerFile: 8,
    list: false, dryRun: false, rebuildBaseline: false, grep: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--list') o.list = true;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--rebuild-baseline') o.rebuildBaseline = true;
    else if (a.startsWith('--ref=')) o.ref = a.slice(6);
    else if (a === '--ref') o.ref = argv[++i];
    else if (a.startsWith('--adapter=')) o.adapter = a.slice(10);
    else if (a.startsWith('--files=')) o.files = a.slice(8).split(',').map((s) => s.trim()).filter(Boolean);
    else if (a.startsWith('--operators=')) o.operators = a.slice(12).split(',').map((s) => s.trim()).filter(Boolean);
    else if (a.startsWith('--max-per-file=')) o.maxPerFile = parseInt(a.slice(15), 10) || 8;
    else if (a.startsWith('--grep=')) o.grep = a.slice(7);
  }
  return o;
}

const args = parseArgs(process.argv.slice(2));
const adapter = loadAdapter(args.adapter);
const outDir = path.resolve(here, '..', '..', 'data', 'runs', RUN_ID, 'rq1_selection', 'real');
fs.mkdirSync(outDir, { recursive: true });
const norm = (p) => String(p || '').replace(/^\/+/, '');

function loadOutcomes(reportPath) {
  const out = {};
  if (!fs.existsSync(reportPath)) return out;
  let rep; try { rep = JSON.parse(fs.readFileSync(reportPath, 'utf8')); } catch { return out; }
  const walk = (suite, prefix) => {
    const chain = suite.title ? [...prefix, suite.title] : prefix;
    for (const spec of suite.specs || []) {
      const file = path.basename(spec.file || suite.file || '');
      const parts = chain[0] === file ? chain.slice(1) : chain;
      out[[file, ...parts, spec.title].join(' > ')] = spec.ok ? 'pass' : 'fail';
    }
    for (const s of suite.suites || []) walk(s, chain);
  };
  for (const s of rep.suites || []) walk(s, []);
  return out;
}

function readCov(covAbs) {
  const map = {};
  if (!fs.existsSync(covAbs)) return map;
  for (const f of fs.readdirSync(covAbs)) {
    if (!f.endsWith('.json') || f.startsWith('_')) continue;
    let o; try { o = JSON.parse(fs.readFileSync(path.join(covAbs, f), 'utf8')); } catch { continue; }
    if (!o.test) continue;
    map[o.test] = { files: o.files || [], funcs: o.funcs || {} };
  }
  return map;
}

function repoRelOfLeaf(p) {
  const n = norm(p);
  if (n.startsWith(adapter.srcGlob.replace(/\/+$/, '') + '/')) return n;
  return mapLeafRelToRepoRel(n, adapter.srcGlob);
}

function toRepoCov(cov) {
  const out = {};
  for (const [id, v] of Object.entries(cov)) {
    const files = (v.files || []).map(repoRelOfLeaf);
    const funcs = {};
    for (const [k, names] of Object.entries(v.funcs || {})) funcs[repoRelOfLeaf(k)] = names || [];
    out[id] = { files, funcs };
  }
  return out;
}

function coveredFunctions(cov) {
  const byFile = new Map();
  for (const v of Object.values(cov)) {
    for (const [file, names] of Object.entries(v.funcs || {})) {
      if (!byFile.has(file)) byFile.set(file, new Set());
      for (const n of names) byFile.get(file).add(n);
    }
  }
  return byFile;
}

function main() {
  const origHead = execSync('git rev-parse HEAD', { cwd: adapter.repoAbs }).toString().trim();
  let restored = false;
  const restore = () => {
    if (restored) return; restored = true;
    try { checkoutSha(adapter.repoAbs, origHead); } catch {}
  };

  const cacheFile = `/tmp/${adapter.name}_mutation_baseline_${args.ref}.json`;
  let baseline;
  try {
    if (!args.rebuildBaseline && fs.existsSync(cacheFile)) {
      baseline = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      console.log(`loaded baseline cache ${cacheFile}`);
    } else {
      checkoutSha(adapter.repoAbs, args.ref);
      if (!installLive(adapter)) throw new Error('install failed at ' + args.ref);
      injectCdpCoverage(adapter);
      const reportOpts = { reporter: 'json', jsonOutput: 'rw-report.json' };
      const r = runSuiteLive(adapter, '', reportOpts);
      if (!r.ok) console.warn('[warn] baseline suite exit nonzero');
      const cov = toRepoCov(readCov(r.covAbs));
      const outcomes = loadOutcomes(path.join(adapter.runAbs, 'rw-report.json'));
      if (!Object.keys(cov).length) throw new Error('baseline coverage empty');
      baseline = { ref: args.ref, cov, outcomes };
      fs.writeFileSync(cacheFile, JSON.stringify(baseline));
      console.log(`baseline: cov tests=${Object.keys(cov).length} outcomes=${Object.keys(outcomes).length}`);
    }
  } catch (e) {
    console.error('baseline error:', e.message); restore(); process.exit(1);
  }
  // Always ensure the worktree is at the target snapshot before reading/mutating sources.
  checkoutSha(adapter.repoAbs, args.ref);
  const covBase = baseline.cov;
  const covBaseFiles = Object.fromEntries(Object.entries(covBase).map(([k, v]) => [k, v.files || []]));
  const outcomesBase = baseline.outcomes;
  const byFile = coveredFunctions(covBase);
  const failedBase = Object.entries(outcomesBase).filter(([, v]) => v === 'fail').map(([k]) => k);
  if (failedBase.length) console.warn(`[warn] baseline has ${failedBase.length} failing test(s)`);

  // Determine target files.
  let targetFiles = args.files.map(repoRelOfLeaf);
  if (!targetFiles.length) {
    // Auto: top files by candidate mutation count within covered named functions.
    const ranked = [];
    for (const [file, names] of byFile.entries()) {
      if (!/\.(tsx?|jsx?)$/i.test(file) || /\.test\.|\.spec\.|\.d\.ts$|node_modules/.test(file)) continue;
      if (!fs.existsSync(path.join(adapter.repoAbs, file))) continue;
      const code = fs.readFileSync(path.join(adapter.repoAbs, file), 'utf8');
      const cands = generateMutants(file, code, names, args.operators, file);
      if (cands.length) ranked.push({ file, covered_functions: [...names].length, candidates: cands.length, sample: cands.slice(0, 3) });
    }
    ranked.sort((a, b) => b.candidates - a.candidates);
    if (args.list) {
      for (const r of ranked.slice(0, 25)) console.log(`${String(r.candidates).padStart(4)}  covFns=${String(r.covered_functions).padStart(3)}  ${r.file}`);
      restore(); return;
    }
    targetFiles = ranked.slice(0, 3).map((r) => r.file);
  }

  const rows = [], misses = [], skipped = [];
  const mutantsByFile = {};
  for (const file of targetFiles) {
    const names = byFile.get(file);
    if (!names || !names.size) { skipped.push({ file, reason: 'no covered named functions' }); continue; }
    const abs = path.join(adapter.repoAbs, file);
    if (!fs.existsSync(abs)) { skipped.push({ file, reason: 'source file missing at ref' }); continue; }
    const code = fs.readFileSync(abs, 'utf8');
    let cands = generateMutants(file, code, names, args.operators, file);
    // Stable priority: condition/return first, then string.
    const prio = { condition_invert: 0, return_value: 1, string_append: 2 };
    cands.sort((a, b) => (prio[a.operator] ?? 9) - (prio[b.operator] ?? 9));
    if (args.grep) {
      const re = new RegExp(args.grep, 'i');
      cands = cands.filter((c) => re.test(`${c.operator}/${c.function} ${c.description}`));
    }
    cands = cands.slice(0, args.maxPerFile);
    mutantsByFile[file] = { candidates: cands.length, covered_functions: [...names].sort(),
      candidate_list: cands.map((c) => ({ operator: c.operator, function: c.function, description: c.description })) };
    console.log(`\n${file}: coveredFns=${names.size} candidates=${cands.length}`);
    if (args.dryRun || args.list) {
      for (const c of cands) console.log(`  [${c.operator}/${c.function}] ${c.description}`);
      continue;
    }
    for (const m of cands) {
      if (!syntaxOk(m.mutated_code, abs)) {
        skipped.push({ file, function: m.function, operator: m.operator, description: m.description, reason: 'syntax check failed' });
        console.log(`  SKIP syntax [${m.operator}/${m.function}] ${m.description}`);
        continue;
      }
      fs.writeFileSync(abs, m.mutated_code);
      try {
        const r = runSuiteLive(adapter, '', { reporter: 'json', jsonOutput: 'rw-report.json' });
        if (!r.ok) console.warn(`  [warn] suite exit nonzero for ${m.operator}/${m.function}`);
        const covMut = toRepoCov(readCov(r.covAbs));
        const outcomesMut = loadOutcomes(path.join(adapter.runAbs, 'rw-report.json'));
        const selCov = selectByCoverage(covBaseFiles, [file]);
        const affectedObs = buildAffectedByOutcome({ resVold: outcomesBase, resVnew: outcomesMut });
        const s = safetyEmp({ selected: selCov, affectedObs });
        if (s.misses.length) misses.push({ file, function: m.function, operator: m.operator, description: m.description, missed: s.misses, affected_obs: affectedObs, selcov: selCov });
        const row = {
          file, function: m.function, operator: m.operator, description: m.description,
          mutated_token: m.mutated_token, selcov_count: selCov.length,
          affected_obs_count: affectedObs.length, affected_obs: affectedObs,
          SafetyEmp: s.SafetyEmp,
        };
        rows.push(row);
        console.log(`  ${file} [${m.operator}/${m.function}] ${m.description} | SelCov=${selCov.length} A_obs^mut=${affectedObs.length} SafetyEmp=${s.SafetyEmp}`);
      } finally {
        fs.writeFileSync(abs, code);
      }
    }
  }

  if (args.dryRun || args.list) { restore(); return; }

  const evaluated = rows.filter((r) => typeof r.SafetyEmp === 'number');
  const withEffect = evaluated.filter((r) => r.affected_obs_count > 0);
  const meanSafety = evaluated.length ? +(evaluated.reduce((a, r) => a + r.SafetyEmp, 0) / evaluated.length).toFixed(4) : 1;
  const meanSafetyEff = withEffect.length ? +(withEffect.reduce((a, r) => a + r.SafetyEmp, 0) / withEffect.length).toFixed(4) : 1;
  const byFileOut = targetFiles.map((file) => {
    const rs = evaluated.filter((r) => r.file === file);
    const eff = rs.filter((r) => r.affected_obs_count > 0);
    return {
      file,
      mutants: rs.length,
      mutants_with_observable_effect: eff.length,
      affected_obs_total: eff.reduce((n, r) => n + r.affected_obs_count, 0),
      covered_functions: mutantsByFile[file]?.covered_functions || [],
    };
  });
  const out = {
    project: adapter.name, ref: args.ref, operators: args.operators,
    files: targetFiles, mutants_total: evaluated.length,
    mutants_with_effect: withEffect.length,
    affected_obs_total: withEffect.reduce((n, r) => n + r.affected_obs_count, 0),
    safety_emp_mut: meanSafetyEff,
    mean_safety_emp_all: meanSafety,
    misses,
    missed_total: misses.reduce((a, m) => a + m.missed.length, 0),
    baseline_failed: failedBase,
    rows, skipped, by_file: byFileOut,
  };
  fs.writeFileSync(path.join(outDir, `${adapter.name}_safety_mutation.json`), JSON.stringify(out, null, 2));
  fs.writeFileSync(path.join(outDir, `${adapter.name}_safety_mutation_misses.json`), JSON.stringify(misses, null, 2));
  console.log(`\n=== real mutation (${adapter.name} @ ${args.ref}) ===\nmutants=${out.mutants_total} withEffect=${out.mutants_with_effect} A_obs_total=${out.affected_obs_total} safetyEmp=${out.safety_emp_mut} misses=${out.missed_total}`);
  restore();
}

main();
