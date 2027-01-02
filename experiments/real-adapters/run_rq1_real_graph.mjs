// Real-project RQ1 with the test-code graph: per transition, capture FUNCTION-LEVEL
// coverage on V_old / V_new, attribute the diff (functions / variables / routes),
// and compare graph-selection against the file-level coverage baseline.
//
// Usage: node experiments/real-adapters/run_rq1_real_graph.mjs <adapter.json> [maxTransitions] [--layers]
//   --layers: also compute the 5 controlled-style layer ablation variants on each
//             transition and write <name>_rq1_layers.jsonl + <name>_rq1_layers_summary.json
//             (meaningful for adapters whose coverage fixture records funcs, e.g. actual_desktop).
//
// Requires: repo cloned at adapter.repoDir, deps installed (installLive), Playwright
// browsers available. Writes data/runs/<run>/rq1_selection/real/<name>_rq1_graph.jsonl.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import { loadAdapter, gitIn, checkoutSha, installLive, injectCdpCoverage, runSuiteLive } from './engine.mjs';
import { Graph } from '../../core/src/graph/graph.mjs';
import { addTestEdges } from '../../core/src/graph/testEdges.mjs';
import { selectAffected, routeDiff, buildReaders, isSafelyNarrowable } from '../../core/src/graph/select.mjs';
import { isSpecFile, detectChangedTestSpecs, matchTestsToSpecs, refreshTestEvidence } from '../../core/src/graph/selTest.mjs';
import { bootstrapCI, wilcoxonP, cliffsDelta, mean as statMean } from '../../core/src/stats.mjs';
import assert from 'node:assert';
import { changedEntitiesFromCode } from '../../core/src/astEntities.mjs';
import { isCommentOnlyChange, isTestPath, resolveEntityNode } from '../../core/src/graph/attribution.mjs';
import { parseUnifiedDiff } from '../../core/src/diff.mjs';
import { srcLeaf, mapLeafRelToRepoRel } from '../../core/src/covinject.mjs';
import { discoverWorkspace, collectSrc } from '../../core/src/graph/workspace.mjs';
import { assertWritableRun } from '../lib/run.mjs';

const RUN_ID = process.env.DIFFE2E_RUN || 'baseline';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(here, '..', '..', 'data', 'runs', RUN_ID, 'rq1_selection', 'real');
const norm = (p) => String(p || '').replace(/^\/+/, '');

const LAYERS = process.argv.includes('--layers');
const SKIP_INSTALL = process.env.DIFFE2E_SKIP_INSTALL === '1';
const SKIP_BROWSER = process.env.DIFFE2E_SKIP_BROWSER === '1';
const positional = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const adapterFile = positional[0];
const maxN = parseInt(positional[1] || '9', 10);
if (!adapterFile) { console.error('usage: run_rq1_real_graph.mjs <adapter.json> [maxN] [--layers]'); process.exit(1); }
const adapter = loadAdapter(adapterFile);

// read transitions from the existing file-level RQ1 dataset (prev/sha/changed)
const transitions = fs.readFileSync(path.join(outDir, `${adapter.name}_rq1.jsonl`), 'utf8')
  .trim().split('\n').map((l) => JSON.parse(l)).slice(0, maxN);

// function-level coverage: { test: { files:[], funcs:{file:[names]} } }
function loadCovFunc(covAbs) {
  const map = {};
  if (!fs.existsSync(covAbs)) return map;
  for (const f of fs.readdirSync(covAbs)) {
    if (!f.endsWith('.json') || f.startsWith('_')) continue;
    let o; try { o = JSON.parse(fs.readFileSync(path.join(covAbs, f), 'utf8')); } catch { continue; }
    if (!o.test) continue;
    // coverage keys are usually LEAF-relative (src/…), but multi-root adapters
    // (tldraw: injectUrlRoot + fsRoots) already emit REPO-relative paths
    // (apps/examples/src/…, packages/tldraw/src/…). Map leaf-relative paths into
    // the repo namespace, but keep paths that already start with a source root.
    const srcRoots = (Array.isArray(adapter.srcGlobs) ? adapter.srcGlobs : [adapter.srcGlob])
      .map((g) => String(g).replace(/\/+$/, '') + '/');
    const toRepo = (p) => {
      const n = norm(p);
      return srcRoots.some((g) => n.startsWith(g)) ? n : mapLeafRelToRepoRel(n, adapter.srcGlob);
    };
    const funcs = {};
    for (const [k, names] of Object.entries(o.funcs || {})) funcs[toRepo(k)] = names;
    map[o.test] = { files: (o.files || []).map(toRepo), funcs };
  }
  return map;
}

function repoFilesAtRun() {
  const srcGlobs = Array.isArray(adapter.srcGlobs) ? adapter.srcGlobs : [adapter.srcGlob];
  const files = [];
  for (const g of srcGlobs) for (const f of collectSrc(adapter.repoAbs, g)) files.push(f);
  // include workspace packages so cross-package calls resolve
  const pkgs = discoverWorkspace(adapter.repoAbs);
  for (const p of pkgs) for (const f of collectSrc(adapter.repoAbs, p.src)) {
    if (!files.some((x) => x.path === f.path)) files.push(f);
  }
  return files;
}

// Fetch a single commit snapshot on demand (depth 1). Required when the local
// clone is partial/shallow: without this, `checkout <sha>` fails on missing blobs.
function ensureCommit(sha) {
  try { gitIn(adapter.repoAbs, `cat-file -e ${sha}^{commit}`); } catch { /* missing */ }
  try {
    gitIn(adapter.repoAbs, `cat-file -e ${sha}^{commit}`);
    return; // already present
  } catch { /* need to fetch */ }
  console.log(`  fetching ${sha.slice(0, 10)} (depth=1)`);
  gitIn(adapter.repoAbs, `fetch --depth=1 origin ${sha}`);
}

// Playwright pins a browser build per version; an old commit needs its own
// Pin the Chromium revision to avoid browser-version drift; install it after deps.
function ensureBrowser() {
  const cmd = adapter.testOneCmd.replace(/ --?workers?=\d+/, '').replace(/\bplaywright test\b.*$/, 'playwright install chromium');
  const env = { ...process.env, PATH: `${path.join(adapter.repoAbs, 'node_modules', '.bin')}${path.delimiter}${process.env.PATH || ''}` };
  try { execSync(cmd, { cwd: adapter.runAbs, env, stdio: 'pipe', timeout: 600000 }); } catch { /* best effort */ }
}

// Parse a Playwright JSON report into { "<file> > <title>": 'pass'|'fail' } so the
// non-circular outcome oracle (A_obs) can be computed across V_old/V_new.
function loadOutcomes(reportPath) {
  const out = {};
  if (!fs.existsSync(reportPath)) return out;
  let rep; try { rep = JSON.parse(fs.readFileSync(reportPath, 'utf8')); } catch { return out; }
  // test id must match the coverage fixture's id = testInfo.titlePath.join(' > '),
  // i.e. "<file> > <describe...> > <test title>" — accumulate suite titles.
  const walk = (suite, prefix) => {
    const chain = suite.title ? [...prefix, suite.title] : prefix;
    for (const spec of suite.specs || []) {
      const file = spec.file || suite.file || '';
      const parts = chain[0] === file ? chain.slice(1) : chain;
      const tests = spec.tests || [];
      const sts = tests.flatMap((t) => (t.results || []).map((r) => r.status));
      const skipped = sts.length > 0 && sts.every((x) => x === 'skipped');
      out[[file, ...parts, spec.title].join(' > ')] = skipped ? 'skipped' : (spec.ok ? 'pass' : 'fail');
    }
    for (const s of suite.suites || []) walk(s, chain);
  };
  for (const s of rep.suites || []) walk(s, []);
  return out;
}

function changedEntities(prev, sha, graph) {
  const srcGlobs = Array.isArray(adapter.srcGlobs) ? adapter.srcGlobs : [adapter.srcGlob];
  const diff = gitIn(adapter.repoAbs, `diff ${prev} ${sha} -- ${srcGlobs.join(' ')}`);
  const parsed = parseUnifiedDiff(diff);
  const fns = new Set(), vars = new Set(), routes = new Set(), fallbackFiles = new Set();
  for (const f of parsed.files) {
    if (isTestPath(f)) continue; // spec/test changes are not application changes
    let newCode = '', oldCode = '';
    try { newCode = gitIn(adapter.repoAbs, `show ${sha}:${f}`); } catch { continue; }
    try { oldCode = gitIn(adapter.repoAbs, `show ${prev}:${f}`); } catch { oldCode = ''; }
    const added = parsed.byFile[f]?.added || [];
    const removed = parsed.byFile[f]?.removed || [];
    const ents = changedEntitiesFromCode(newCode || oldCode, [...added, ...removed], f)
      .filter((e) => e.kind === 'function' || e.kind === 'variable' || e.kind === 'route');
    const commentOnly = isCommentOnlyChange({ addedLines: added, removedLines: removed }, oldCode, newCode, f);
    if (!ents.length) {
      if (oldCode !== '' && !commentOnly) fallbackFiles.add(f); // unattributed semantic change
      continue;
    }
    for (const e of ents) {
      const r = resolveEntityNode(graph, f, e.kind, e.name);
      if (r.status === 'ambiguous') { fallbackFiles.add(f); continue; }
      if (!r.id) continue; // new declaration in the old graph -> no OLD test executes it
      if (e.kind === 'variable') vars.add(r.id);
      else if (e.kind === 'route') routes.add(r.id);
      else fns.add(r.id);
    }
  }
  return { files: parsed.files, fns, vars, routes, fallbackFiles };
}

// Control which of the four attribution layers (+ fallback/config) are active.
// Mirrors experiments/rq1_selection/run_ablation_layers.mjs so the real-project
// --layers ablation uses exactly the same variant definitions as the controlled table.
function selectWithLayers(graph, params, opts) {
  const {
    changedFns = new Set(), changedVars = new Set(), changedRoutes = new Set(),
    routeChanges = { added: [], removed: [], modified: [] },
    configChanged = false, allTests = [], fallbackFiles = new Set(),
  } = params;
  const { useFn = true, useVar = true, useRoute = true, useFallback = true, useConfig = true } = opts;

  if (useConfig && configChanged) {
    return { sel: new Set(allTests), fallbackTriggered: true };
  }

  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const { readers, routeTableVars } = buildReaders(graph);
  const affectedFns = useFn ? new Set(changedFns) : new Set();
  const fbFiles = useFallback ? new Set(fallbackFiles) : new Set();

  if (!useFn && useFallback) {
    for (const fnId of changedFns) {
      const f = byId.get(fnId)?.file;
      if (f) fbFiles.add(f);
    }
  }

  for (const v of changedVars) {
    if (routeTableVars.has(v)) {
      if (!useRoute && useFallback) {
        const f = byId.get(v)?.file;
        if (f) fbFiles.add(f);
      }
      continue;
    }
    if (useVar && readers.has(v) && isSafelyNarrowable(graph, v)) {
      for (const fn of readers.get(v)) affectedFns.add(fn);
    } else if (useFallback) {
      const f = byId.get(v)?.file;
      if (f) fbFiles.add(f);
    }
  }

  const sel = new Set();
  for (const e of graph.edges) {
    if (e.kind === 'executes' && affectedFns.has(e.target)) sel.add(e.source);
    if (useRoute && e.kind === 'navigates' && changedRoutes.has(e.target)) sel.add(e.source);
  }

  if (useRoute) {
    const changedRouteNames = new Set([...routeChanges.removed, ...routeChanges.modified]);
    if (changedRouteNames.size) {
      for (const e of graph.edges) {
        if (e.kind !== 'navigates') continue;
        const rn = byId.get(e.target);
        if (rn && changedRouteNames.has(rn.name)) sel.add(e.source);
      }
    }
  } else if (useFallback) {
    for (const rId of changedRoutes) {
      const f = byId.get(rId)?.file;
      if (f) fbFiles.add(f);
    }
  }

  if (useFallback && fbFiles.size) {
    const testFiles = new Map();
    const addFile = (test, file) => {
      if (!file) return;
      if (!testFiles.has(test)) testFiles.set(test, new Set());
      testFiles.get(test).add(file);
    };
    for (const e of graph.edges) {
      if (e.kind === 'coversFile' || e.kind === 'executes' || e.kind === 'navigates') {
        addFile(e.source, byId.get(e.target)?.file);
      }
    }
    for (const [test, files] of testFiles) {
      if ([...fbFiles].some((f) => files.has(f))) sel.add(test);
    }
  }

  return { sel, fallbackTriggered: fbFiles.size > 0 };
}

const LAYER_VARIANTS = [
  { key: 'L0_file', label: '文件级覆盖基线（粗粒度对照）', rawFileBaseline: true },
  { key: 'L1_fn_only', label: '仅第 1 层（函数执行边，关闭回退）', opts: { useFn: true, useVar: false, useRoute: false, useFallback: false, useConfig: false } },
  { key: 'L1_fn_fb', label: '第 1 层函数级 + 保守回退（关变量/路由）', opts: { useFn: true, useVar: false, useRoute: false, useFallback: true, useConfig: true } },
  { key: 'L2_fn_var_fb', label: '第 1+2 层（函数 + 变量引用 + 保守回退）', opts: { useFn: true, useVar: true, useRoute: false, useFallback: true, useConfig: true } },
  { key: 'L4_full', label: '完整四层归因（函数+变量+路由+回退）', opts: { useFn: true, useVar: true, useRoute: true, useFallback: true, useConfig: true } },
];

async function main() {
  assertWritableRun(RUN_ID);
  fs.mkdirSync(outDir, { recursive: true });
  const out = [];
  const layerRows = [];
  for (const t of transitions) {
    const tag = `${t.prev.slice(0, 7)}→${t.sha.slice(0, 7)}`;
    try {
      // V_old: function-level coverage
      ensureCommit(t.prev);
      ensureCommit(t.sha);
      checkoutSha(adapter.repoAbs, t.prev);
      if (!SKIP_INSTALL && !installLive(adapter)) { out.push({ tag, skipped: 'install_vold' }); console.log(`${tag} SKIP install_vold`); continue; }
      if (!SKIP_BROWSER) ensureBrowser();
      injectCdpCoverage(adapter);
      // Playwright JSON reporter is needed for the outcome oracle (A_obs). The
      // actual-budget config only declares html/list reporters, so ask for json
      // explicitly and write it to rw-report.json when this adapter is replayed.
      const reportOpts = (adapter.name === 'actual_desktop' || adapter.name === 'koenig_lexical') ? { reporter: 'json', jsonOutput: 'rw-report.json' } : {};
      const rOld = runSuiteLive(adapter, '', reportOpts);
      const covOld = loadCovFunc(rOld.covAbs);
      const outOld = loadOutcomes(path.join(adapter.runAbs, 'rw-report.json'));
      if (!Object.keys(covOld).length) { out.push({ tag, skipped: 'no_cov_vold' }); console.log(`${tag} SKIP no_cov_vold`); continue; }

      // V_new: file-level coverage for the affected oracle + pass/fail
      checkoutSha(adapter.repoAbs, t.sha);
      if (!SKIP_INSTALL && !installLive(adapter)) { out.push({ tag, skipped: 'install_vnew' }); console.log(`${tag} SKIP install_vnew`); continue; }
      if (!SKIP_BROWSER) ensureBrowser();
      injectCdpCoverage(adapter);
      const rNew = runSuiteLive(adapter, '', reportOpts);
      const covNew = loadCovFunc(rNew.covAbs);
      const outNew = loadOutcomes(path.join(adapter.runAbs, 'rw-report.json'));

      // Sel_Test (§3.1 step 4): E2E specs directly changed in this commit or whose
      // local test helpers (1–2 import levels) changed. Their coverage edges are
      // refreshed from the V_new per-test coverage (the instrumented Sel_Test
      // run); other tests keep their V_old evidence.
      const changedRepoFiles = gitIn(adapter.repoAbs, `diff --name-only ${t.prev} ${t.sha}`).split('\n').map((x) => x.trim()).filter(Boolean);
      const treeFiles = gitIn(adapter.repoAbs, `ls-tree -r --name-only ${t.sha}`).split('\n').map((x) => x.trim()).filter(Boolean);
      const treeSet = new Set(treeFiles);
      const specFilesNew = treeFiles.filter(isSpecFile);
      const readFileNew = (f) => { try { return gitIn(adapter.repoAbs, `show ${t.sha}:${f}`); } catch { return ''; } };
      const selSpecs = detectChangedTestSpecs(changedRepoFiles, { specFiles: specFilesNew, readFile: readFileNew, exists: (f) => treeSet.has(f) });
      const selTests = matchTestsToSpecs(Object.keys(covNew), selSpecs);
      const evidenceOld = Object.entries(covOld).map(([test, v]) => ({ test, files: v.files, funcs: v.funcs }));
      const evidenceNew = Object.entries(covNew).map(([test, v]) => ({ test, files: v.files, funcs: v.funcs }));
      const evidence = refreshTestEvidence(evidenceOld, evidenceNew, selTests);

      // graph on V_old source + (refreshed) evidence
      checkoutSha(adapter.repoAbs, t.prev);
      const files = repoFilesAtRun();
      const graph = addTestEdges(Graph.build(files).toJSON(), evidence);
      // routes at V_new (for ADD/REMOVE/MODIFY), then return to V_old for graph building
      checkoutSha(adapter.repoAbs, t.sha);
      const filesNew = repoFilesAtRun();
      const graphNew = addTestEdges(Graph.build(filesNew).toJSON(), []);
      checkoutSha(adapter.repoAbs, t.prev);

      const ch = changedEntities(t.prev, t.sha, graph);
      const allTests = [...new Set([...Object.keys(covOld), ...Object.keys(covNew)])];
      // affected oracle (coverage-based, V_new only) — same definition as the file-level run
      const affected = allTests.filter((id) => (covNew[id]?.files || []).some((f) => ch.files.includes(f)));
      const routeChanges = routeDiff(graph, graphNew);
      const selGraph = selectAffected(graph, {
        changedFns: ch.fns, changedVars: ch.vars, changedRoutes: ch.routes,
        routeChanges, allTests: allTests.map((x) => `test::${x}`),
        fallbackFiles: ch.fallbackFiles,
      });
      for (const id of selTests) selGraph.add(`test::${id}`); // Sel_Test: mandatory gate tests
      const selFile = allTests.filter((id) => (covOld[id]?.files || []).some((f) => ch.files.includes(f)));
      for (const id of selTests) if (!selFile.includes(id)) selFile.push(id);

      const S = allTests.length;
      const m = (sel) => {
        const s = new Set([...sel].map((x) => String(x).replace(/^test::/, '')));
        const hit = affected.filter((t) => s.has(t)).length;
        return { selected: s.size, Reduction: S ? +(1 - s.size / S).toFixed(4) : 0, Safety: affected.length ? +(hit / affected.length).toFixed(4) : 1, Precision: s.size ? +(hit / s.size).toFixed(4) : 1 };
      };
      // non-circular outcome oracle: tests whose verdict changed between V_old and V_new
      const aObs = Object.keys(outOld).filter((t) => outNew[t] && outOld[t] !== 'skipped' && outNew[t] !== 'skipped' && outOld[t] !== outNew[t]);
      const selGraphIds = new Set([...selGraph].map((x) => String(x).replace(/^test::/, '')));
      const selFileIds = new Set(selFile);
      const hitG = aObs.filter((t) => selGraphIds.has(t)).length;
      const hitF = aObs.filter((t) => selFileIds.has(t)).length;
      const safetyEmp = (hit, sel) => aObs.length === 0 ? null : hit;

      // Optional (--layers): same 5 layer-ablation variants as the controlled table.
      let layers = null;
      if (LAYERS) {
        const params = {
          changedFns: ch.fns, changedVars: ch.vars, changedRoutes: ch.routes,
          routeChanges, configChanged: false,
          allTests: allTests.map((x) => `test::${x}`), fallbackFiles: ch.fallbackFiles,
        };
        const evalSel = (sel, fallbackTriggered) => {
          const s = new Set([...sel].map((x) => String(x).replace(/^test::/, '')));
          const hit = affected.filter((t) => s.has(t)).length;
          const hitEmp = aObs.filter((t) => s.has(t)).length;
          return {
            selected: s.size,
            Reduction: S ? +(1 - s.size / S).toFixed(4) : 0,
            Safety_cov: affected.length ? +(hit / affected.length).toFixed(4) : 1,
            Precision_cov: s.size ? +(hit / s.size).toFixed(4) : null,
            a_obs: aObs.length,
            Safety_emp: aObs.length ? +(hitEmp / aObs.length).toFixed(4) : null,
            fallbackTriggered: !!fallbackTriggered,
          };
        };
        const official = [...selGraph].map((x) => String(x).replace(/^test::/, ''));
        layers = { L0_file: evalSel(selFile, false) };
        for (const v of LAYER_VARIANTS) {
          if (v.rawFileBaseline) continue;
          const res = selectWithLayers(graph, params, v.opts);
          const selIds = [...new Set([...res.sel].map((x) => String(x).replace(/^test::/, '')).concat(selTests))];
          if (v.key === 'L4_full') {
            assert.deepStrictEqual(selIds.slice().sort(), official.slice().sort(),
              `L4_full mismatch at ${t.prev}->${t.sha}`);
          }
          layers[v.key] = evalSel(selIds, res.fallbackTriggered);
        }
        layerRows.push({ tag, full: S, changed_files: ch.files.length, a_obs: aObs.length, variants: layers });
      }
      out.push({ tag, full: S, changed_files: ch.files.length, cov_only: m(selFile), graph: m(selGraph),
        sel_test_specs: selSpecs.length, sel_test: selTests.length, a_obs: aObs.length,
        safety_emp_graph: aObs.length ? +(hitG / aObs.length).toFixed(4) : null,
        safety_emp_cov: aObs.length ? +(hitF / aObs.length).toFixed(4) : null });
      console.log(`${tag} full=${S} files=${ch.files.length} | cov R=${m(selFile).Reduction} S=${m(selFile).Safety} | graph R=${m(selGraph).Reduction} S=${m(selGraph).Safety}`);
    } catch (e) {
      out.push({ tag, error: e.message });
      console.log(`${tag} ERROR ${e.message}`);
    }
  }
  const outFile = path.join(outDir, `${adapter.name}_rq1_graph.jsonl`);
  fs.writeFileSync(outFile, out.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const ok = out.filter((r) => r.graph);
  if (ok.length) {
    const mean = (a) => +(a.reduce((s, x) => s + x, 0) / a.length).toFixed(4);
    console.log(`\n=== ${adapter.name} graph-selection (n=${ok.length}) ===`);
    console.log(`coverage_only: Reduction=${mean(ok.map((r) => r.cov_only.Reduction))} Safety=${mean(ok.map((r) => r.cov_only.Safety))}`);
    console.log(`graph        : Reduction=${mean(ok.map((r) => r.graph.Reduction))} Safety=${mean(ok.map((r) => r.graph.Safety))}`);
    const obs = ok.filter((r) => (r.a_obs || 0) > 0);
    if (obs.length) {
      console.log(`SafetyEmp (非循环, n=${obs.length} 过渡): graph=${mean(obs.map((r) => r.safety_emp_graph))} cov=${mean(obs.map((r) => r.safety_emp_cov))}`);
    } else {
      console.log('SafetyEmp: 无过渡产生结果差异（A_obs 全空）');
    }
  }
  console.log(`written: ${outFile}`);

  if (LAYERS) {
    const layersFile = path.join(outDir, `${adapter.name}_rq1_layers.jsonl`);
    fs.writeFileSync(layersFile, layerRows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const baseReds = layerRows.map((r) => r.variants.L0_file.Reduction);
    const summary = LAYER_VARIANTS.map((v) => {
      const rows = layerRows.map((r) => r.variants[v.key]).filter(Boolean);
      const reds = rows.map((r) => r.Reduction);
      const ci = rows.length ? bootstrapCI(reds) : null;
      const nePrec = rows.filter((r) => r.Precision_cov !== null);
      const obsRows = rows.filter((r) => r.a_obs > 0);
      const empRows = obsRows.filter((r) => r.Safety_emp !== null);
      const wp = v.key === 'L0_file' || !rows.length ? null : wilcoxonP(reds.map((x, i) => [x, baseReds[i]]));
      const cd = v.key === 'L0_file' || !rows.length ? null : cliffsDelta(reds, baseReds);
      return {
        key: v.key,
        label: v.label,
        transitions: rows.length,
        total_selected: rows.reduce((s, r) => s + r.selected, 0),
        total_full: rows.reduce((s, r) => s + r.full, 0),
        Reduction: rows.length ? +statMean(reds).toFixed(4) : null,
        Reduction_CI95: ci ? [ci.lo, ci.hi] : null,
        Safety_cov: rows.length ? +statMean(rows.map((r) => r.Safety_cov)).toFixed(4) : null,
        Precision_cov_nonempty: nePrec.length ? +statMean(nePrec.map((r) => r.Precision_cov)).toFixed(4) : null,
        Precision_cov_n: nePrec.length,
        SafetyEmp_obs: empRows.length ? +statMean(empRows.map((r) => r.Safety_emp)).toFixed(4) : null,
        obs_transitions: obsRows.length,
        fallback_transitions: rows.filter((r) => r.fallbackTriggered).length,
        wilcoxon_p_vs_file: wp ? wp.p : null,
        cliffs_delta_vs_file: cd,
      };
    });
    const summaryFile = path.join(outDir, `${adapter.name}_rq1_layers_summary.json`);
    fs.writeFileSync(summaryFile, JSON.stringify({ project: adapter.name, transitions: layerRows.length, summary }, null, 2));
    console.log(`
=== ${adapter.name} 逐层消融（--layers, n=${layerRows.length} 过渡）===`);
    console.log('| 变体 | 缩减率（95% CI） | Safety_cov | Precision_cov | SafetyEmp | 回退过渡数 |');
    console.log('|---|---:|---:|---:|---:|---:|');
    for (const s of summary) {
      if (s.transitions === 0) continue;
      const prec = s.Precision_cov_nonempty === null ? '—' : `${s.Precision_cov_nonempty.toFixed(3)}（n=${s.Precision_cov_n}）`;
      const emp = s.SafetyEmp_obs === null ? '—' : s.SafetyEmp_obs.toFixed(3);
      console.log(`| ${s.key} | ${s.Reduction.toFixed(3)} (${s.Reduction_CI95[0].toFixed(3)}–${s.Reduction_CI95[1].toFixed(3)}) | ${s.Safety_cov.toFixed(3)} | ${prec} | ${emp} | ${s.fallback_transitions} |`);
    }
    console.log(`written layers: ${layersFile}`);
    console.log(`written layers summary: ${summaryFile}`);
  }
}

main();
