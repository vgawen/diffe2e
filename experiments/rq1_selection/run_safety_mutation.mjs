// Safety / recall stress test via controlled mutation (§4.1).
//
// Natural diffs may yield a small observed-affected set, giving weak statistical
// power for the recall claim. Here we ACTIVELY inject small, controlled
// semantic mutations into a single app-source file F (the known Δ = {F}), then
// verify the coverage arm SelCov still contains EVERY test whose observed
// outcome changed because of the mutation:  A_obs^mut ⊆ SelCov(Δ={F}).
//
// This is non-circular: A_obs^mut is measured from real pass/fail/outcome diff
// before vs after the mutation, NOT from coverage.
//
// Expanded operator set (supplements the original visible-text-only mutation):
//   - string_append   : append " MUT" to a visible text / string literal
//   - condition_invert: negate an if/ternary condition or a concise arrow predicate
//   - return_value    : replace a covered function's return expression with 'MUT'
//
// Only mutations whose enclosing NAMED function is executed in the baseline
// coverage are generated (uncovered functions cannot produce observable flips).
//
// Procedure per mutant in file F:
//   1. checkout a stable controlled-app revision (default c00; all 6 tests pass)
//   2. baseline: full suite -> covBase, failedBase, covered named functions
//   3. write mutated F, syntax-check, full suite -> covMut, failedMut
//   4. A_obs^mut = outcome diff(base, mut)
//   5. SelCov = tests whose baseline coverage touched F
//   6. SafetyEmp(SelCov, A_obs^mut) must be 1.0; misses are recorded
//   7. restore F (exact original bytes) and finally restore the original checkout
//
// Usage:
//   DIFFE2E_RUN=<run-id> node experiments/rq1_selection/run_safety_mutation.mjs [maxFiles] [--ref=c00]
//                         [--operators=string,condition,return]
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { WORK, OUT, runSuite, loadCov, parseFailed, git, ensureOut, checkout } from '../lib/replay.mjs';
import { assertWritableRun } from '../lib/run.mjs';
import { selectByCoverage } from '../../core/src/selector.mjs';
import { buildAffectedByOutcome, safetyEmp } from '../../core/src/outcome_oracle.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const requireFromCore = createRequire(path.join(here, '..', '..', 'core', 'src', 'astEntities.mjs'));
const ts = requireFromCore('typescript');

const RUN_ID = process.env.DIFFE2E_RUN || 'baseline';
assertWritableRun(RUN_ID);

const SRC_DIR = path.join(WORK, 'app', 'public', 'src');
const COV_NS = (basename) => `src/${basename}`; // coverage namespace for a src file
const norm = (p) => String(p || '').replace(/^\/+/, '');

function parseArgs(argv) {
  let maxFiles = 0; // 0 = all files
  let ref = 'c00';
  let operators = ['string', 'condition', 'return'];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--ref') ref = argv[++i];
    else if (a.startsWith('--ref=')) ref = a.slice('--ref='.length);
    else if (a === '--operators') operators = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a.startsWith('--operators=')) operators = a.slice('--operators='.length).split(',').map((s) => s.trim()).filter(Boolean);
    else if (/^\d+$/.test(a)) maxFiles = parseInt(a, 10);
  }
  return { maxFiles, ref, operators };
}

function outcomeMap(cov, failedSet) {
  const m = {};
  for (const id of Object.keys(cov)) m[id] = failedSet.has(id) ? 'fail' : 'pass';
  return m;
}

// Read per-test coverage JSON written by tests/fixtures.ts:
//   { test, files:["/src/x.js"], funcs:{"/src/x.js":["render", ...]} }
// Aggregate the union of covered NAMED functions per source file.
function loadCoveredFunctionSets(covDir) {
  const byFile = new Map();
  if (!fs.existsSync(covDir)) return byFile;
  for (const f of fs.readdirSync(covDir)) {
    if (!f.endsWith('.json')) continue;
    let o;
    try { o = JSON.parse(fs.readFileSync(path.join(covDir, f), 'utf8')); } catch { continue; }
    if (!o || !o.funcs) continue;
    for (const [file, names] of Object.entries(o.funcs)) {
      const ns = norm(file);
      if (!byFile.has(ns)) byFile.set(ns, new Set());
      for (const name of names || []) byFile.get(ns).add(name);
    }
  }
  return byFile;
}

// Top-level named function declarations / arrow-or-function-bound consts.
function namedFunctions(sf) {
  const out = [];
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name && st.body) {
      out.push({ name: st.name.text, start: st.getStart(sf), end: st.getEnd() });
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        const init = d.initializer;
        if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) && ts.isIdentifier(d.name)) {
          out.push({ name: d.name.text, start: init.getStart(sf), end: init.getEnd() });
        }
      }
    }
  }
  return out;
}

function enclosingFunction(funcs, pos) {
  return funcs
    .filter((f) => pos >= f.start && pos < f.end)
    .sort((a, b) => (a.end - a.start) - (b.end - b.start))[0] || null;
}

function isPredicateLike(expr) {
  return ts.isCallExpression(expr) || ts.isBinaryExpression(expr) ||
    ts.isPrefixUnaryExpression(expr) || ts.isPropertyAccessExpression(expr);
}

// Generate candidate single-edit mutations inside covered named functions.
function generateMutants(ns, code, coveredNames, operators) {
  const sf = ts.createSourceFile(ns, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const funcs = namedFunctions(sf);
  const candidates = [];
  const seen = new Set();

  const add = ({ start, end, replacement, operator, description, token = null }) => {
    if (!coveredNames || coveredNames.size === 0) return;
    const fn = enclosingFunction(funcs, start);
    if (!fn || !coveredNames.has(fn.name)) return;
    const mutated = code.slice(0, start) + replacement + code.slice(end);
    if (mutated === code) return;
    const key = `${start}:${end}:${replacement}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({
      file: ns, function: fn.name, operator, description,
      mutated_token: token,
      start, end, replacement, mutated_code: mutated,
    });
  };

  if (operators.includes('string')) {
    // 1) visible tag text: >Some Visible Text<
    for (const m of code.matchAll(/>([A-Za-z][A-Za-z .!?]{2,40})</g)) {
      const token = m[1];
      const start = m.index + 1;
      add({
        start, end: start + token.length, replacement: `${token} MUT`,
        operator: 'string_append', description: `可见文本 "${token}" -> "${token} MUT"`, token,
      });
    }
    // 2) quoted UI/text string literals (skip HTML attributes such as placeholder="..."
    //    and lowercase code identifiers such as 'click' / 'app')
    for (const m of code.matchAll(/(['"`])([A-Za-z][A-Za-z .!?]{2,40})\1/g)) {
      const token = m[2];
      const before = code.slice(Math.max(0, m.index - 1), m.index);
      if (before === '=') continue; // attribute value inside template HTML
      if (!token.includes(' ') && !/^[A-Z]/.test(token)) continue; // not user-visible / UI text
      const start = m.index + 1;
      add({
        start, end: start + token.length, replacement: `${token} MUT`,
        operator: 'string_append', description: `字符串常量 "${token}" -> "${token} MUT"`, token,
      });
    }
  }

  const visit = (node) => {
    if (operators.includes('condition')) {
      if (ts.isConditionalExpression(node)) {
        const cond = node.condition;
        const text = cond.getText(sf);
        add({
          start: cond.getStart(sf), end: cond.getEnd(), replacement: `!(${text})`,
          operator: 'condition_invert', description: `三目条件反转: ${text} -> !(${text})`, token: text,
        });
      }
      if (ts.isIfStatement(node)) {
        const cond = node.expression;
        const text = cond.getText(sf);
        add({
          start: cond.getStart(sf), end: cond.getEnd(), replacement: `!(${text})`,
          operator: 'condition_invert', description: `if 条件反转: ${text} -> !(${text})`, token: text,
        });
      }
      if (ts.isArrowFunction(node) && !ts.isBlock(node.body) && isPredicateLike(node.body)) {
        const body = node.body;
        const text = body.getText(sf);
        add({
          start: body.getStart(sf), end: body.getEnd(), replacement: `!(${text})`,
          operator: 'condition_invert', description: `箭头谓词反转: ${text} -> !(${text})`, token: text,
        });
      }
    }
    if (operators.includes('return') && ts.isReturnStatement(node) && node.expression) {
      const expr = node.expression;
      const text = expr.getText(sf);
      add({
        start: expr.getStart(sf), end: expr.getEnd(), replacement: "'MUT'",
        operator: 'return_value', description: `返回值替换: return ${text} -> return 'MUT'`, token: "'MUT'",
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return candidates;
}

function main() {
  ensureOut();
  const { maxFiles, ref, operators } = parseArgs(process.argv.slice(2));
  const origRef = (() => {
    try { return git('symbolic-ref --short HEAD').trim(); } catch { return git('rev-parse HEAD').trim(); }
  })();

  try {
    checkout(ref);
    const allFiles = fs.readdirSync(SRC_DIR).filter((f) => f.endsWith('.js'));
    const files = maxFiles > 0 ? allFiles.slice(0, maxFiles) : allFiles;

    // Baseline once (shared across mutants since each mutation is restored).
    const base = runSuite('cov/mut/base');
    const covBase = loadCov(base.covDir);
    const failedBase = parseFailed(base.report);
    const coveredByFile = loadCoveredFunctionSets(base.covDir);
    if (failedBase.size) console.warn(`[warn] baseline has ${failedBase.size} failing test(s): ${[...failedBase].join('; ')}`);

    const rows = [];
    const misses = [];
    const skipped = [];
    const mutantsByFile = new Map();
    for (const f of files) {
      const ns = COV_NS(f);
      const abs = path.join(SRC_DIR, f);
      const code = fs.readFileSync(abs, 'utf8');
      const covered = coveredByFile.get(ns) || new Set();
      if (!covered.size) {
        skipped.push({ file: ns, reason: 'no covered named functions in baseline coverage' });
        continue;
      }
      const mutants = generateMutants(ns, code, covered, operators);
      if (!mutants.length) {
        skipped.push({ file: ns, reason: 'no candidate mutation inside covered named functions' });
        continue;
      }
      mutantsByFile.set(ns, { candidates: mutants.length, covered_functions: [...covered].sort() });
      for (const m of mutants) {
        fs.writeFileSync(abs, m.mutated_code);
        try {
          try {
            execSync(`node --check ${JSON.stringify(abs)}`, { cwd: WORK, stdio: 'pipe' });
          } catch {
            skipped.push({ file: ns, function: m.function, operator: m.operator, description: m.description, reason: 'syntax check failed' });
            continue;
          }
          const after = runSuite('cov/mut/after');
          const covMut = loadCov(after.covDir);
          const failedMut = parseFailed(after.report);

          const delta = [ns];
          const selCov = selectByCoverage(covBase, delta);
          const affectedObs = buildAffectedByOutcome({
            resVold: outcomeMap(covBase, failedBase),
            resVnew: outcomeMap(covMut, failedMut),
          });
          const s = safetyEmp({ selected: selCov, affectedObs });
          if (s.misses.length) {
            misses.push({ file: ns, function: m.function, operator: m.operator, description: m.description, missed: s.misses, affected_obs: affectedObs, selcov: selCov });
          }
          const row = {
            file: ns,
            function: m.function,
            operator: m.operator,
            description: m.description,
            mutated_token: m.mutated_token,
            selcov_count: selCov.length,
            affected_obs_count: affectedObs.length,
            affected_obs: affectedObs,
            SafetyEmp: s.SafetyEmp,
          };
          rows.push(row);
          console.log(`${ns} [${m.operator}/${m.function}] ${m.description} | SelCov=${selCov.length} A_obs^mut=${affectedObs.length} SafetyEmp=${s.SafetyEmp}`);
        } finally {
          fs.writeFileSync(abs, code);
        }
      }
    }

    const evaluated = rows.filter((r) => typeof r.SafetyEmp === 'number');
    const withEffect = evaluated.filter((r) => r.affected_obs_count > 0);
    const meanSafety = evaluated.length ? +(evaluated.reduce((a, r) => a + r.SafetyEmp, 0) / evaluated.length).toFixed(4) : 1;
    const meanSafetyWithEffect = withEffect.length ? +(withEffect.reduce((a, r) => a + r.SafetyEmp, 0) / withEffect.length).toFixed(4) : 1;

    const byFile = [...new Set(evaluated.map((r) => r.file))].map((file) => {
      const rs = evaluated.filter((r) => r.file === file);
      const eff = rs.filter((r) => r.affected_obs_count > 0);
      return {
        file,
        mutants: rs.length,
        mutants_with_observable_effect: eff.length,
        affected_obs_total: eff.reduce((n, r) => n + r.affected_obs_count, 0),
        covered_functions: mutantsByFile.get(file)?.covered_functions || [],
      };
    });

    const out = {
      ref,
      operators,
      total_source_files: files.length,
      files_evaluated: byFile.length,
      files_with_observable_effect: byFile.filter((b) => b.mutants_with_observable_effect > 0).length,
      mutants_evaluated: evaluated.length,
      mutants_with_observable_effect: withEffect.length,
      affected_obs_total: withEffect.reduce((n, r) => n + r.affected_obs_count, 0),
      mean_SafetyEmp: meanSafety,
      mean_SafetyEmp_with_effect: meanSafetyWithEffect,
      all_safe: misses.length === 0,
      total_misses: misses.reduce((a, m) => a + m.missed.length, 0),
      baseline_failed: [...failedBase],
      by_file: byFile,
      rows,
      skipped,
    };
    fs.writeFileSync(path.join(OUT, 'safety_mutation.json'), JSON.stringify(out, null, 2));
    fs.writeFileSync(path.join(OUT, 'safety_mutation_misses.json'), JSON.stringify(misses, null, 2));
    console.log(`\n=== Mutation recall stress (ref=${ref}) ===\nfiles=${out.files_evaluated} (with effect=${out.files_with_observable_effect}) mutants=${out.mutants_evaluated} (with effect=${out.mutants_with_observable_effect}) affected_obs_total=${out.affected_obs_total} mean SafetyEmp=${meanSafety} (with effect=${meanSafetyWithEffect}) all_safe=${out.all_safe} misses=${out.total_misses}`);
  } finally {
    try { checkout(origRef); } catch { /* best effort */ }
  }
}
main();
