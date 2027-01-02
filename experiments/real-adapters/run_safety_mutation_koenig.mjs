// Real-project safety / recall mutation stress test for koenig_lexical.
//
// Baseline snapshot: fa3bc09 (745-747 executed E2E tests with the coverage
// fixture; 756 stable pass/fail outcomes from 3 repeated runs).
// For each planned mutant we inject one semantic edit into a covered named
// function, run the full Playwright suite, and compare the mutant outcomes
// against the 3-run stable baseline outcomes. Tests that are unstable in the
// baseline (repeat3 cache) are excluded from the oracle. The coverage arm
// SelCov is the set of baseline tests whose file coverage includes the mutated
// file; SafetyEmp = |SelCov ∩ A_obs^mut| / |A_obs^mut|.
//
// Usage:
//   node experiments/real-adapters/run_safety_mutation_koenig.mjs [--ref=fa3bc09]
//        [--baseline-cov=/tmp/koenig_mut_baseline_cov] [--list] [--only=N]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync, spawnSync } from 'node:child_process';
import { loadAdapter, checkoutSha, injectCdpCoverage, runSuiteLive } from './engine.mjs';
import { generateMutants } from '../../core/src/mutation.mjs';
import { selectByCoverage } from '../../core/src/selector.mjs';
import { safetyEmp } from '../../core/src/outcome_oracle.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const adapter = loadAdapter(path.join(here, 'adapters', 'koenig_lexical.json'));
const outDir = path.join(repoRoot, 'data', 'runs', 'tierb_202701', 'rq1_selection', 'real');
const OUT = path.join(outDir, 'koenig_lexical_safety_mutation.json');
const PREFIX = 'packages/koenig-lexical/';

const args = { ref: 'fa3bc09266db825568a2297dddb2ca81e1116fea', baselineCov: '/tmp/koenig_mut_baseline_cov', list: false, only: null };
for (const a of process.argv.slice(2)) {
  if (a === '--list') args.list = true;
  else if (a.startsWith('--ref=')) args.ref = a.slice(6);
  else if (a.startsWith('--baseline-cov=')) args.baselineCov = a.slice(15);
  else if (a.startsWith('--only=')) args.only = parseInt(a.slice(7), 10);
}
const REF = execSync(`git rev-parse ${args.ref}`, { cwd: adapter.repoAbs }).toString().trim();

// Candidate mutants: leaf path + operator + enclosing function + description prefix.
const plan = [
  { leaf: 'src/components/ui/FormatToolbar.jsx', op: 'condition_invert', fn: 'FormatToolbar', desc: 'if 条件反转: !editor.hasNodes([HeadingNode])' },
  { leaf: 'src/components/ui/FormatToolbar.jsx', op: 'condition_invert', fn: 'FormatToolbar', desc: "if 条件反转: hiddenFormats.includes('bold')" },
  { leaf: 'src/components/ui/FormatToolbar.jsx', op: 'condition_invert', fn: 'FormatToolbar', desc: "if 条件反转: blockType !== 'paragraph'" },
  { leaf: 'src/components/ui/cards/AudioCard.jsx', op: 'return_value', fn: 'PopulatedAudioCard', desc: '返回值替换: return formattedDuration' },
  { leaf: 'src/components/ui/cards/AudioCard.jsx', op: 'condition_invert', fn: 'PopulatedAudioCard', desc: '三目条件反转: seconds < 10' },
  { leaf: 'src/utils/visibility.js', op: 'condition_invert', fn: 'isToggleChecked', desc: '箭头谓词反转: t.key === key' },
  { leaf: 'src/utils/visibility.js', op: 'string_append', fn: 'getVisibilityOptions', desc: '字符串常量 "Public visitors"' },
  { leaf: 'src/utils/visibility.js', op: 'condition_invert', fn: 'serializeOptionsToVisibility', desc: "箭头谓词反转: group.key === 'web'" },
  { leaf: 'src/components/ui/ColorPicker.jsx', op: 'string_append', fn: 'ColorIndicator', desc: 'aria-label "Pick color"' },
  { leaf: 'src/components/ui/ColorPicker.jsx', op: 'condition_invert', fn: 'ColorIndicator', desc: "if 条件反转: value === 'accent'" },
  { leaf: 'src/components/ui/ColorPicker.jsx', op: 'condition_invert', fn: 'ColorSwatch', desc: '三目条件反转: accent ->' },
  { leaf: 'src/components/ui/SettingsPanel.jsx', op: 'return_value', fn: 'ToggleSetting', desc: '返回值替换: return (' },
];

function ensureConfig() {
  if (!fs.existsSync(path.join(adapter.runAbs, '__cov_playwright.config.ts'))) {
    execSync(`node ${path.join(here, 'init_koenig_cov.mjs')}`, { cwd: repoRoot, stdio: 'pipe' });
  }
}

function buildBaselineCov() {
  checkoutSha(adapter.repoAbs, REF);
  ensureConfig();
  injectCdpCoverage(adapter);
  const r = runSuiteLive(adapter, '', { reporter: 'json', jsonOutput: 'rw-report.json' });
  if (!r.ok || !fs.existsSync(r.covAbs)) throw new Error('baseline coverage run failed');
  fs.cpSync(r.covAbs, args.baselineCov, { recursive: true });
}

function parseReport(rep) {
  const out = {};
  const walk = (s, prefix) => {
    const chain = s.title ? [...prefix, s.title] : prefix;
    for (const sp of s.specs || []) {
      const file = sp.file || s.file || '';
      const parts = chain[0] === file ? chain.slice(1) : chain;
      const tests = sp.tests || [];
      const sts = [];
      for (const t of tests) for (const res of (t.results || [])) sts.push(res.status);
      const skipped = sts.length > 0 && sts.every((x) => x === 'skipped');
      out[[file, ...parts, sp.title].join(' > ')] = skipped ? 'skipped' : (sp.ok ? 'pass' : 'fail');
    }
    for (const c of s.suites || []) walk(c, chain);
  };
  for (const s of rep.suites || []) walk(s, []);
  return out;
}

function readCov(dir) {
  const files = {};
  const funcs = {};
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    let o; try { o = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    const tid = o.test; if (!tid) continue;
    files[tid] = [...new Set((o.files || []).map((x) => PREFIX + x))];
    funcs[tid] = Object.fromEntries(Object.entries(o.funcs || {}).map(([k, v]) => [PREFIX + k, v]));
  }
  return { files, funcs };
}

function readStable() {
  const c = JSON.parse(fs.readFileSync(path.join(outDir, 'koenig_outcomes_repeat_cache.json'), 'utf8'));
  const runs = c[REF].runs.map((r) => r.outcomes);
  const ids = new Set(); runs.forEach((r) => Object.keys(r).forEach((k) => ids.add(k)));
  const stable = {}; const unstable = new Set();
  for (const k of ids) {
    const vals = runs.map((r) => r[k]);
    const non = vals.filter((x) => x != null && x !== 'skipped');
    if (non.length === vals.length && new Set(non).size === 1) stable[k] = non[0];
    else if (non.length > 0) unstable.add(k);
  }
  const rep3 = JSON.parse(fs.readFileSync(path.join(outDir, 'koenig_lexical_aobs_repeat3.json'), 'utf8'));
  for (const u of rep3.unstable_tests || []) unstable.add(u.test);
  return { stable, unstable };
}

function runSuite() {
  ensureConfig();
  const rp = path.join(adapter.runAbs, 'rw-report-mut.json');
  try { fs.unlinkSync(rp); } catch {}
  const env = { ...process.env, PLAYWRIGHT_JSON_OUTPUT_NAME: 'rw-report-mut.json', NODE_ENV: 'test' };
  const p = spawnSync('node_modules/.bin/playwright',
    ['test', '-c', '__cov_playwright.config.ts', '--project=chromium', '--workers=4', '--reporter=json'],
    { cwd: adapter.runAbs, env, encoding: 'utf8', timeout: 600000 });
  if (!fs.existsSync(rp)) throw new Error('no report rc=' + p.status + ' err=' + String(p.stderr || '').slice(-300));
  return JSON.parse(fs.readFileSync(rp, 'utf8'));
}

if (!fs.existsSync(args.baselineCov)) buildBaselineCov();
checkoutSha(adapter.repoAbs, REF);
const cov = readCov(args.baselineCov);
const { stable, unstable } = readStable();
console.log(`baseline cov tests=${Object.keys(cov.files).length} stable=${Object.keys(stable).length} unstable=${unstable.size}`);

function namesForLeaf(leaf) {
  const names = new Set();
  for (const f of fs.readdirSync(args.baselineCov)) {
    if (!f.endsWith('.json')) continue;
    let o; try { o = JSON.parse(fs.readFileSync(path.join(args.baselineCov, f), 'utf8')); } catch { continue; }
    for (const n of (o.funcs || {})[leaf] || []) names.add(n);
  }
  return names;
}

const resolved = plan.map((p, i) => {
  const file = PREFIX + p.leaf;
  const abs = path.join(adapter.repoAbs, file);
  const code = fs.readFileSync(abs, 'utf8');
  const cands = generateMutants(p.leaf, code, namesForLeaf(p.leaf), ['string', 'condition', 'return'], file)
    .filter((c) => c.operator === p.op && c.function === p.fn && c.description.startsWith(p.desc));
  return { i, ...p, file, abs, code, mutant: cands[0] || null };
});
if (args.list) {
  for (const r of resolved) {
    console.log(r.mutant ? `OK [${r.i}] ${r.leaf} [${r.mutant.operator}/${r.mutant.function}] ${r.mutant.description}` : `MISS [${r.i}] ${r.leaf} ${r.desc}`);
  }
  process.exit(0);
}

const rows = [];
for (const r of resolved) {
  if (args.only != null && r.i !== args.only) continue;
  if (!r.mutant) { console.log(`NO_CAND [${r.i}] ${r.leaf} ${r.desc}`); continue; }
  const m = r.mutant;
  console.log(`\n[${r.i}] ${r.leaf} [${m.operator}/${m.function}] ${m.description.slice(0, 120)}`);
  fs.writeFileSync(r.abs, m.mutated_code);
  const t0 = Date.now();
  let outcomes; let err = null;
  try { outcomes = parseReport(runSuite()); } catch (e) { err = String(e.message || e); }
  fs.writeFileSync(r.abs, r.code);
  if (err) { console.log('  ERROR', err); rows.push({ file: r.file, function: m.function, operator: m.operator, description: m.description, error: err }); continue; }
  const mut = {}; for (const [k, v] of Object.entries(outcomes)) if (v !== 'skipped' && !unstable.has(k)) mut[k] = v;
  const base = {}; for (const [k, v] of Object.entries(stable)) if (!unstable.has(k)) base[k] = v;
  const ids = new Set([...Object.keys(base), ...Object.keys(mut)]);
  const affected = [];
  for (const k of ids) { const a = base[k] || 'absent'; const b = mut[k] || 'absent'; if (a !== b) affected.push(k); }
  const selCov = selectByCoverage(cov.files, [r.file]);
  const s = safetyEmp({ selected: selCov, affectedObs: affected });
  const row = {
    file: r.file, function: m.function, operator: m.operator, description: m.description,
    mutated_token: m.mutated_token, selcov_count: selCov.length,
    affected_obs_count: affected.length, affected_obs: affected,
    SafetyEmp: s.SafetyEmp, misses: s.misses, duration_s: Math.round((Date.now() - t0) / 1000),
  };
  rows.push(row);
  console.log(`  selCov=${selCov.length} Aobs=${affected.length} SafetyEmp=${s.SafetyEmp} misses=${s.misses.length} dur=${row.duration_s}s`);
}

if (args.only == null) {
  const evalRows = rows.filter((r) => typeof r.SafetyEmp === 'number');
  const eff = evalRows.filter((r) => r.affected_obs_count > 0);
  const out = {
    project: 'koenig_lexical', ref: REF,
    baseline: { stable_tests: Object.keys(stable).length, unstable_tests: [...unstable].sort() },
    mutants_total: evalRows.length,
    mutants_with_effect: eff.length,
    affected_obs_total: eff.reduce((a, r) => a + r.affected_obs_count, 0),
    safety_emp_mut: eff.length ? +(eff.reduce((a, r) => a + r.SafetyEmp, 0) / eff.length).toFixed(4) : 1,
    missed_total: evalRows.reduce((a, r) => a + (r.misses ? r.misses.length : 0), 0),
    rows,
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log('\n=== DONE ===', JSON.stringify({ mutants_total: out.mutants_total, mutants_with_effect: out.mutants_with_effect, affected_obs_total: out.affected_obs_total, safety_emp_mut: out.safety_emp_mut, missed_total: out.missed_total }));
}
