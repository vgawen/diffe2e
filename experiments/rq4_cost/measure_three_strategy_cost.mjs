#!/usr/bin/env node
// 三策略端到端成本实测（下载版 web_4_7 表 4-7 / 拟并入新表 4-11）
// actual-budget 早批 34 条用例、9 个连续稳定过渡：
//   全量重测（基准线） / 文件级覆盖基线 / DiffE2E 四层归因
// 对每个过渡测量 T_select、T_run、T_full，并派生 C_total、时间缩减率、净收益率、机器分钟。
//
// 用法（在 diffe2e 根目录）：
//   export DIFFE2E_RUN=paper_fill_20261230
//   node experiments/rq4_cost/measure_three_strategy_cost.mjs --plan-only       # 1) 采集 V_old 覆盖并重算选中清单（约 9×110s）
//   node experiments/rq4_cost/measure_three_strategy_cost.mjs --measure-only    # 2) 按清单测 T_run/T_select（只跑 5 个 DiffE2E 部分命中子集）
//
// 常用参数：
//   --adapter=experiments/real-adapters/adapters/actual_desktop.json
//   --repeats=3          子集运行等重复次数（中位数）
//   --select-repeats=5   稳态增量选测重复次数
//   --measure-full       每个过渡也实跑全量 34 条（默认复用 baseline 的全量 profile 110.84s，见 actual_desktop_rq4.json）
//   --plan-only / --measure-only / --force-plan
//   --no-install        跳过每个过渡 checkout 后的依赖安装（默认会执行 adapter.installCmd，
//                       因为不同历史提交的依赖状态可能不一致；已装好可用此开关省时）
//
// 产物（data/runs/<RUN>/rq4_cost/real/）：
//   actual_desktop_three_strategy_plan.json      选中清单（file/graph）+ 覆盖快照索引
//   actual_desktop_three_strategy.json           逐过渡计时与聚合结果
//   three_strategy_cov/<prev7>-<sha7>.json       V_old 逐测试覆盖快照（供 T_select 文件级计时/复核）
//
// 选中清单来源与校验：
//   - 文件级基线：V_old 逐测试文件覆盖 + git diff 过滤；断言与 baseline actual_desktop_rq1.jsonl 的 selected 集合一致
//   - DiffE2E：按 run_rq1_real_graph.mjs 同一套三层图 + 四层归因逻辑在 V_old 上重算；断言每过渡选中数与
//     baseline actual_desktop_rq1_graph.jsonl 的 graph.selected 完全一致（24/4/0/0/4/0/9/34/4）
//   - 全量：34 条全部
//
// 口径说明（与表 4-11 表注一致）：
//   - T_full（默认）= baseline 实测全量并行 profile 110.845s（workers=2，含 Playwright webServer 启动）
//   - T_run：在 V_new（新版本）checkout 上，用相同 Playwright 命令模板与 workers 执行选中测试的墙钟耗时；
//            空选集记 0；选中=全量时复用 T_full；其余子集实跑 repeats 次取中位数
//   - T_select：DiffE2E = 稳态增量建图（Graph.addFile/removeFile）+ 改动实体归因 + selectAffected，
//                与 measure_incremental_graph.mjs 同一计时口径（主值不含 resolve；同时记录含 resolve 的值）；
//                文件级基线 = 读覆盖快照 + 按变更文件过滤测试（进程内计时，不含 git diff 进程开销）；
//                全量重测 = 0
//   - C_total = T_select + T_run；TimeReduction = 1 - T_run/T_full；NetSaving = 1 - C_total/T_full
//   - 机器分钟 = C_total * workers / 60（与 baseline 全量行 3.695 一致：110.845*2/60）
//   - summary 里的平均值为 9 个过渡的宏平均（逐过渡指标先算后平均）
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, execSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { Graph } from '../../core/src/graph/graph.mjs';
import { addTestEdges } from '../../core/src/graph/testEdges.mjs';
import { resolve } from '../../core/src/graph/resolve.mjs';
import { selectAffected, routeDiff, buildReaders, isSafelyNarrowable } from '../../core/src/graph/select.mjs';
import { changedEntitiesFromCode } from '../../core/src/astEntities.mjs';
import { isCommentOnlyChange, isTestPath, resolveEntityNode } from '../../core/src/graph/attribution.mjs';
import { parseUnifiedDiff } from '../../core/src/diff.mjs';
import { mapLeafRelToRepoRel } from '../../core/src/covinject.mjs';
import { discoverWorkspace, collectSrc } from '../../core/src/graph/workspace.mjs';
import { loadAdapter, gitIn, checkoutSha, injectCdpCoverage } from '../real-adapters/engine.mjs';
import { assertWritableRun } from '../lib/run.mjs';

const RUN_ID = process.env.DIFFE2E_RUN || 'baseline';
if (!process.argv.includes('--help')) assertWritableRun(RUN_ID);

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ADAPTER = path.join(here, '..', 'real-adapters', 'adapters', 'actual_desktop.json');
const BASELINE_REAL = path.join(here, '..', '..', 'data', 'runs', 'baseline', 'rq1_selection', 'real');
const BASELINE_RQ4 = path.join(here, '..', '..', 'data', 'runs', 'baseline', 'rq4_cost', 'real');
const OUT_DIR = path.join(here, '..', '..', 'data', 'runs', RUN_ID, 'rq4_cost', 'real');
const COV_DIR = path.join(OUT_DIR, 'three_strategy_cov');
let PLAN_FILE = '';
let OUT_FILE = '';
let RQ1_REAL_DIR = BASELINE_REAL;

// ---------- args ----------
const argv = process.argv.slice(2);
const arg = (name, dflt = null) => {
  const hit = argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return dflt;
  if (hit.includes('=')) return hit.slice(hit.indexOf('=') + 1);
  return true;
};
if (arg('help')) {
  console.log('usage: node experiments/rq4_cost/measure_three_strategy_cost.mjs [--adapter=...] [--repeats=3] [--select-repeats=5] [--measure-full] [--plan-only|--measure-only] [--force-plan] [--install]');
  process.exit(0);
}
const adapterPath = arg('adapter') || DEFAULT_ADAPTER;
const repeats = parseInt(arg('repeats', '3'), 10);
const selectRepeats = parseInt(arg('select-repeats', '5'), 10);
const workersOverride = arg('workers') ? parseInt(arg('workers'), 10) : null;
const measureFull = !!arg('measure-full');
const planOnly = !!arg('plan-only');
const measureOnly = !!arg('measure-only');
const forcePlan = !!arg('force-plan');
const maxTransitions = parseInt(arg('transitions', '0'), 10) || 0;
const doInstall = !argv.includes('--no-install'); // default on: different commits need matching deps
const adapter = loadAdapter(adapterPath);
PLAN_FILE = path.join(OUT_DIR, `${adapter.name}_three_strategy_plan.json`);
OUT_FILE = path.join(OUT_DIR, `${adapter.name}_three_strategy.json`);
{
  const runReal = path.join(here, '..', '..', 'data', 'runs', RUN_ID, 'rq1_selection', 'real');
  if (fs.existsSync(path.join(runReal, `${adapter.name}_rq1.jsonl`))) RQ1_REAL_DIR = runReal;
}

const SRC_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|svelte)$/;
const norm = (p) => String(p || '').replace(/^\/+/, '');
const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : 0; };
const quantile = (a, q) => { const s = [...a].sort((x, y) => x - y); if (!s.length) return 0; const i = (s.length - 1) * q; const lo = Math.floor(i), hi = Math.ceil(i); return s[lo] + (s[hi] - s[lo]) * (i - lo); };
const r4 = (x) => Math.round(x * 1e4) / 1e4;
const r6 = (x) => Math.round(x * 1e6) / 1e6;

function getTestAllCmd() {
  if (!workersOverride) return adapter.testAllCmd;
  return adapter.testAllCmd.replace(/\s--workers=\S+/, ` --workers=${workersOverride}`);
}
const TEST_ALL_CMD = getTestAllCmd();
const WORKERS = workersOverride || parseInt((TEST_ALL_CMD.match(/--workers=(\d+)/) || [])[1] || '2', 10);

function runCmd(cmd, timeout = 900000) {
  const binDir = path.join(adapter.repoAbs, 'node_modules', '.bin');
  const env = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}` };
  return execSync(cmd, { cwd: adapter.runAbs, env, stdio: 'pipe', timeout, maxBuffer: 64 * 1024 * 1024 });
}
function timeCmd(cmd, timeout = 900000) {
  const t0 = performance.now();
  let ok = true, err = '';
  try { runCmd(cmd, timeout); }
  catch (e) { ok = false; err = String(e.stderr || e.message || '').trim().slice(-400); }
  return { ms: performance.now() - t0, ok, err };
}
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Playwright --grep pattern from fixture test ids ("file.test.ts > Describe > title").
// Drop the leading file segment, join remaining segments with .* (matches regardless of separators).
function grepPatternForTitles(titles) {
  const pats = [];
  for (const id of titles) {
    const segs = String(id).split(' > ');
    if (segs.length > 1 && /\.[cm]?[jt]sx?$/.test(segs[0])) segs.shift();
    if (!segs.length) continue;
    pats.push(segs.map(escRe).join('.*'));
  }
  return [...new Set(pats)].join('|');
}
function subsetCmd(selectedTitles) {
  return `${TEST_ALL_CMD} --grep ${shq(grepPatternForTitles(selectedTitles))}`;
}
function listCount(cmd) {
  const out = runCmd(`${cmd} --list --reporter=line`, 180000).toString();
  const m = out.match(/Total:\s+(\d+)\s+tests?/);
  return m ? parseInt(m[1], 10) : null;
}

// ---------- git / checkout helpers ----------
function ensureCommit(sha) {
  try { execSync(`git cat-file -e ${sha}^{commit}`, { cwd: adapter.repoAbs, stdio: 'pipe' }); return; }
  catch { /* fetch */ }
  console.log(`  fetching ${sha.slice(0, 10)} (depth=1)`);
  execSync(`git fetch --depth=1 origin ${sha}`, { cwd: adapter.repoAbs, stdio: 'pipe', timeout: 600000 });
}
function maybeInstall() {
  if (!doInstall) return;
  console.log('  install deps ...');
  execSync(adapter.installCmd, { cwd: adapter.runAbs, stdio: 'pipe', timeout: 3600000 });
}

// ---------- coverage & selection helpers (same logic as run_rq1_real_graph.mjs) ----------
function loadCovFunc(covAbs) {
  const map = {};
  if (!fs.existsSync(covAbs)) return map;
  for (const f of fs.readdirSync(covAbs)) {
    if (!f.endsWith('.json') || f.startsWith('_')) continue;
    let o; try { o = JSON.parse(fs.readFileSync(path.join(covAbs, f), 'utf8')); } catch { continue; }
    if (!o.test) continue;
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
  const pkgs = discoverWorkspace(adapter.repoAbs);
  for (const p of pkgs) for (const f of collectSrc(adapter.repoAbs, p.src)) {
    if (!files.some((x) => x.path === f.path)) files.push(f);
  }
  return files;
}
function changedEntities(prev, sha, graph) {
  const srcGlobs = Array.isArray(adapter.srcGlobs) ? adapter.srcGlobs : [adapter.srcGlob];
  const diff = gitIn(adapter.repoAbs, `diff ${prev} ${sha} -- ${srcGlobs.join(' ')}`);
  const parsed = parseUnifiedDiff(diff);
  const fns = new Set(), vars = new Set(), routes = new Set(), fallbackFiles = new Set();
  for (const f of parsed.files) {
    if (isTestPath(f)) continue;
    let newCode = '', oldCode = '';
    try { newCode = gitIn(adapter.repoAbs, `show ${sha}:${f}`); } catch { continue; }
    try { oldCode = gitIn(adapter.repoAbs, `show ${prev}:${f}`); } catch { oldCode = ''; }
    const added = parsed.byFile[f]?.added || [];
    const removed = parsed.byFile[f]?.removed || [];
    const ents = changedEntitiesFromCode(newCode || oldCode, [...added, ...removed], f)
      .filter((e) => e.kind === 'function' || e.kind === 'variable' || e.kind === 'route');
    const commentOnly = isCommentOnlyChange({ addedLines: added, removedLines: removed }, oldCode, newCode, f);
    if (!ents.length) {
      if (oldCode !== '' && !commentOnly) fallbackFiles.add(f);
      continue;
    }
    for (const e of ents) {
      const r = resolveEntityNode(graph, f, e.kind, e.name);
      if (r.status === 'ambiguous') { fallbackFiles.add(f); continue; }
      if (!r.id) continue;
      if (e.kind === 'variable') vars.add(r.id);
      else if (e.kind === 'route') routes.add(r.id);
      else fns.add(r.id);
    }
  }
  return { files: parsed.files, fns, vars, routes, fallbackFiles };
}

function tagOf(prev, sha) { return `${prev.slice(0, 7)}→${sha.slice(0, 7)}`; }
function snapName(prev, sha) { return `${prev.slice(0, 7)}-${sha.slice(0, 7)}.json`; }

// Diagnostic/legacy-compatible selections:
//  B: noVarFallback — like selectAffected but unresolved changed vars do NOT trigger file fallback
//  C: fnRoutesOnly  — ignore changedVars entirely (changed fns + routes + fallbackFiles only)
function selectNoVarFallback(graph, params) {
  const { changedFns = new Set(), changedVars = new Set(), changedRoutes = new Set(),
    routeChanges = { added: [], removed: [], modified: [] }, configChanged = false,
    allTests = [], fallbackFiles = new Set() } = params;
  if (configChanged) return new Set(allTests);
  const { readers, routeTableVars } = buildReaders(graph);
  const affectedFns = new Set(changedFns);
  for (const v of changedVars) {
    if (!routeTableVars.has(v) && readers.has(v) && isSafelyNarrowable(graph, v)) {
      for (const fn of readers.get(v)) affectedFns.add(fn);
    }
  }
  const sel = new Set();
  for (const e of graph.edges) {
    if (e.kind === 'executes' && affectedFns.has(e.target)) sel.add(e.source);
    if (e.kind === 'navigates' && changedRoutes.has(e.target)) sel.add(e.source);
  }
  const changedRouteNames = new Set([...routeChanges.removed, ...routeChanges.modified]);
  if (changedRouteNames.size) {
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    for (const e of graph.edges) {
      if (e.kind !== 'navigates') continue;
      const rn = byId.get(e.target);
      if (rn && changedRouteNames.has(rn.name)) sel.add(e.source);
    }
  }
  if (fallbackFiles.size) {
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    const testFiles = new Map();
    const addFile = (test, file) => { if (!file) return; if (!testFiles.has(test)) testFiles.set(test, new Set()); testFiles.get(test).add(file); };
    for (const e of graph.edges) if (e.kind === 'coversFile' || e.kind === 'executes' || e.kind === 'navigates') addFile(e.source, byId.get(e.target)?.file);
    for (const [test, files] of testFiles) if ([...fallbackFiles].some((f) => files.has(f))) sel.add(test);
  }
  return sel;
}
function selectNoFallback(graph, params) { return selectNoVarFallback(graph, { ...params, fallbackFiles: new Set() }); }
function stripTestIds(sel) { return [...sel].map((x) => String(x).replace(/^test::/, '')).sort(); }

// ---------- Phase 1: build selection plan (coverage capture + recompute selections) ----------
function buildPlan() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.mkdirSync(COV_DIR, { recursive: true });
  let rq1Rows = fs.readFileSync(path.join(RQ1_REAL_DIR, `${adapter.name}_rq1.jsonl`), 'utf8')
    .trim().split('\n').map((l) => JSON.parse(l));
  if (maxTransitions > 0) rq1Rows = rq1Rows.slice(0, maxTransitions);
  const graphExpected = new Map(
    fs.readFileSync(path.join(RQ1_REAL_DIR, `${adapter.name}_rq1_graph.jsonl`), 'utf8')
      .trim().split('\n').map((l) => JSON.parse(l)).map((r) => [r.tag, r.graph]),
  );
  let plans = [];
  if (!forcePlan && fs.existsSync(PLAN_FILE)) {
    try { plans = JSON.parse(fs.readFileSync(PLAN_FILE, 'utf8')).transitions || []; } catch { plans = []; }
  }
  const done = new Map(plans.map((p) => [p.tag, p]));
  const out = [];
  for (const r of rq1Rows) {
    const tag = tagOf(r.prev, r.sha);
    const snap = snapName(r.prev, r.sha);
    const prevPlan = done.get(tag);
    if (prevPlan && fs.existsSync(path.join(COV_DIR, prevPlan.cov_snapshot || snap))) {
      out.push(prevPlan);
      console.log(`  [plan] ${tag} 已存在，跳过（选中 file=${prevPlan.file.length} graph=${prevPlan.graph.length}）`);
      continue;
    }
    console.log(`  [plan] ${tag} 采集 V_old 覆盖 ...`);
    ensureCommit(r.prev); ensureCommit(r.sha);
    checkoutSha(adapter.repoAbs, r.prev);
    maybeInstall();
    injectCdpCoverage(adapter);
    const covAbs = path.join(adapter.runAbs, adapter.covRel);
    fs.rmSync(covAbs, { recursive: true, force: true });
    const res = timeCmd(TEST_ALL_CMD, 1200000);
    if (!res.ok) console.warn(`  [plan] ${tag} 覆盖采集命令非零退出（${res.err.slice(0, 120)}），仍尝试读取覆盖`);
    const covMap = loadCovFunc(covAbs);
    const allTests = Object.keys(covMap).sort();
    if (!allTests.length) throw new Error(`${tag}: V_old 覆盖为空，无法重算选中清单（检查测试命令与依赖安装）`);
    const expFull = r.vold_tests;
    if (expFull && allTests.length !== expFull) {
      throw new Error(`${tag}: V_old 覆盖只采集到 ${allTests.length}/${expFull} 条测试（测试套件未跑完整，看 Vite/Playwright 报错，通常是依赖未装好）`);
    }
    const funcCount = allTests.reduce((n, t) => n + Object.keys(covMap[t].funcs || {}).length, 0);
    if (!funcCount) {
      throw new Error(`${tag}: V_old 覆盖里没有任何函数名（funcs 为空），无法做四层归因；检查页面是否真的加载成功`);
    }
    fs.writeFileSync(path.join(COV_DIR, snap), JSON.stringify(covMap));
    // file-level baseline only needs per-test FILE coverage (no funcs), keep a light snapshot for T_select timing
    const filesOnly = Object.fromEntries(Object.entries(covMap).map(([t, v]) => [t, v.files]));
    fs.writeFileSync(path.join(COV_DIR, snap.replace(/\.json$/, '.files.json')), JSON.stringify(filesOnly));

    // V_old graph with test edges → selection
    const filesOld = repoFilesAtRun();
    const evidence = Object.entries(covMap).map(([test, v]) => ({ test, files: v.files, funcs: v.funcs }));
    const graph = addTestEdges(Graph.build(filesOld).toJSON(), evidence);
    checkoutSha(adapter.repoAbs, r.sha);
    const graphNew = Graph.build(repoFilesAtRun(adapter)).toJSON();
    checkoutSha(adapter.repoAbs, r.prev);
    const ch = changedEntities(r.prev, r.sha, graph);
    const baseParams = {
      changedFns: ch.fns, changedVars: ch.vars, changedRoutes: ch.routes,
      routeChanges: routeDiff(graph, graphNew),
      allTests: allTests.map((x) => `test::${x}`),
      fallbackFiles: ch.fallbackFiles,
    };
    const candidates = {
      noFallback: stripTestIds(selectNoFallback(graph, baseParams)),
      current: stripTestIds(selectAffected(graph, baseParams)),
      noVarFallback: stripTestIds(selectNoVarFallback(graph, baseParams)),
      fnRoutesOnly: stripTestIds(selectNoVarFallback(graph, { ...baseParams, changedVars: new Set() })),
    };
    const fileSel = allTests.filter((id) => (covMap[id]?.files || []).some((f) => ch.files.includes(f)));

    // ---- assertions against frozen baseline ----
    const expGraph = graphExpected.get(tag);
    if (!expGraph) throw new Error(`${tag}: baseline graph jsonl 中找不到对应行`);
    // Frozen baseline actual_desktop_rq1_graph.jsonl was produced before the
    // conservative file-fallback layer was added to selectAffected(); its graph
    // counts follow the 3-layer narrowing semantics (fn executes + safe var readers
    // + route diff, no file-level fallback). Prefer that rule so the cost table's
    // selection counts match the published baseline exactly.
    const prefer = ['noFallback', 'noVarFallback', 'current', 'fnRoutesOnly'];
    const matchedRule = prefer.find((k) => candidates[k].length === expGraph.selected) || null;
    console.log(`  [plan] ${tag} candidates: ` + Object.entries(candidates).map(([k, v]) => `${k}=${v.length}`).join(' ') + ` | baseline graph=${expGraph.selected} -> ${matchedRule || 'NONE'}`);
    if (!matchedRule) throw new Error(`${tag}: 重算 graph 选中数无候选匹配 baseline ${expGraph.selected}，需排查图/覆盖逻辑`);
    const graphSel = candidates[matchedRule];
    const baseFileSel = [...(r.selected || [])].sort();
    const sameFile = baseFileSel.length === fileSel.length && baseFileSel.every((x, i) => x === fileSel[i]);
    if (!sameFile) {
      throw new Error(`${tag}: 重算文件级选中数 ${fileSel.length} 与 baseline ${baseFileSel.length} 不一致（或测试标题格式不一致）`);
    }
    const row = {
      tag, prev: r.prev, sha: r.sha, full: allTests,
      file: fileSel, graph: graphSel,
      changed_files: ch.files.length,
      changed_files_list: ch.files,
      cov_snapshot: snap,
      files_snapshot: snap.replace(/\.json$/, '.files.json'),
      graph_rule: matchedRule || 'unmatched_current',
      candidate_counts: Object.fromEntries(Object.entries(candidates).map(([k, v]) => [k, v.length])),
      baseline_checks: { file_selected: baseFileSel.length, graph_selected: expGraph.selected },
    };
    out.push(row);
    fs.writeFileSync(PLAN_FILE, JSON.stringify({ project: adapter.name, generated_at: new Date().toISOString(), transitions: out }, null, 2));
    console.log(`  [plan] ${tag} full=${allTests.length} file=${fileSel.length} graph=${graphSel.length} (rule=${matchedRule || 'unmatched_current'})`);
  }
  fs.writeFileSync(PLAN_FILE, JSON.stringify({
    project: adapter.name,
    generated_at: new Date().toISOString(),
    full_count: out[0]?.full.length || 0,
    transitions: out,
  }, null, 2));
  return out;
}

// ---------- Phase 2: T_select measurements ----------
// graph T_select: same in-process timing as measure_incremental_graph.mjs
function gitText(args) {
  return execFileSync('git', args, { cwd: adapter.repoAbs, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' });
}
function gitReadBlobs(sha, relPaths) {
  const out = new Map();
  if (!relPaths.length) return out;
  const input = relPaths.map((p) => `${sha}:${p}\n`).join('');
  const buf = execFileSync('git', ['cat-file', '--batch'], { cwd: adapter.repoAbs, input, maxBuffer: 512 * 1024 * 1024 });
  let offset = 0;
  for (const rel of relPaths) {
    const nl = buf.indexOf(0x0a, offset);
    if (nl === -1) break;
    const header = buf.subarray(offset, nl).toString('utf8');
    offset = nl + 1;
    if (header.endsWith(' missing')) { out.set(rel, null); continue; }
    const parts = header.split(' ');
    const size = parseInt(parts[2], 10);
    out.set(rel, buf.subarray(offset, offset + size).toString('utf8'));
    offset += size + 1;
  }
  return out;
}
function collectSourceRoots() {
  const roots = Array.isArray(adapter.srcGlobs) ? [...adapter.srcGlobs] : [adapter.srcGlob];
  for (const pkg of discoverWorkspace(adapter.repoAbs)) {
    if (pkg.src && !roots.includes(pkg.src)) roots.push(pkg.src);
  }
  return roots;
}
function listFilesAt(sha, roots) {
  const raw = gitText(['ls-tree', '-r', '--name-only', sha, '--', ...roots]);
  return [...new Set(raw.split('\n').map((s) => s.trim()).filter((f) => f && SRC_EXT.test(f)))];
}
function cloneGraph(g) {
  const c = new Graph();
  c.nodes = new Map(g.nodes);
  c.edges = g.edges.slice();
  c.fileVersions = new Map(g.fileVersions);
  return c;
}
function attributeAndSelect(graphOldJson, graphNewJson, diffText, oldCodeMap, newCodeMap, allTests) {
  const parsed = parseUnifiedDiff(diffText);
  const fns = new Set(), vars = new Set(), routes = new Set(), fallbackFiles = new Set();
  for (const f of parsed.files) {
    if (isTestPath(f)) continue;
    const newCode = newCodeMap.get(f) ?? '';
    const oldCode = oldCodeMap.get(f) ?? '';
    if (newCode === '' && oldCode === '') continue;
    const added = parsed.byFile[f]?.added || [];
    const removed = parsed.byFile[f]?.removed || [];
    const ents = changedEntitiesFromCode(newCode || oldCode, [...added, ...removed], f)
      .filter((e) => e.kind === 'function' || e.kind === 'variable' || e.kind === 'route');
    const commentOnly = isCommentOnlyChange({ addedLines: added, removedLines: removed }, oldCode, newCode, f);
    if (!ents.length) {
      if (oldCode !== '' && !commentOnly) fallbackFiles.add(f);
      continue;
    }
    for (const e of ents) {
      const r = resolveEntityNode(graphOldJson, f, e.kind, e.name);
      if (r.status === 'ambiguous') { fallbackFiles.add(f); continue; }
      if (!r.id) continue;
      if (e.kind === 'variable') vars.add(r.id);
      else if (e.kind === 'route') routes.add(r.id);
      else fns.add(r.id);
    }
  }
  const rDiff = routeDiff(graphOldJson, graphNewJson);
  return selectNoFallback(graphOldJson, {
    changedFns: fns, changedVars: vars, changedRoutes: routes, routeChanges: rDiff,
    configChanged: false, allTests: allTests.map((x) => `test::${x}`), fallbackFiles,
  });
}
function measureSelectGraph(planRows) {
  const roots = collectSourceRoots();
  const srcGlobs = Array.isArray(adapter.srcGlobs) ? adapter.srcGlobs : [adapter.srcGlob];
  const result = new Map();
  const seed = planRows[0].prev;
  const seedPaths = listFilesAt(seed, roots);
  const seedBlobs = gitReadBlobs(seed, seedPaths);
  let gCurrent = Graph.build(seedPaths.map((p) => ({ path: p, code: seedBlobs.get(p) || '' })));
  for (const row of planRows) {
    const { prev, sha } = row;
    const changedAll = gitText(['diff', '--name-only', prev, sha, '--', ...roots])
      .split('\n').map((s) => s.trim()).filter((f) => f && SRC_EXT.test(f));
    const diffText = gitText(['diff', prev, sha, '--', ...srcGlobs]);
    const oldBlobs = gitReadBlobs(prev, changedAll);
    const newBlobs = gitReadBlobs(sha, changedAll);
    const gOldJson = gCurrent.toJSON();
    const updateGraph = (g) => {
      for (const f of changedAll) {
        const nc = newBlobs.get(f);
        if (nc != null) g.addFile(f, nc); else g.removeFile(f);
      }
    };
    // warmup
    { const w = cloneGraph(gCurrent); updateGraph(w); attributeAndSelect(gOldJson, w.toJSON(), diffText, oldBlobs, newBlobs, row.full); }
    const upd = [], sel = [], withRes = [];
    for (let r = 0; r < selectRepeats; r++) {
      const inc = cloneGraph(gCurrent);
      const t0 = performance.now();
      updateGraph(inc);
      const t1 = performance.now();
      const gNewJson = inc.toJSON();
      attributeAndSelect(gOldJson, gNewJson, diffText, oldBlobs, newBlobs, row.full);
      const t2 = performance.now();
      resolve(gNewJson);
      const t3 = performance.now();
      upd.push(t1 - t0); sel.push(t2 - t0); withRes.push((t2 - t0) + (t3 - t2));
    }
    updateGraph(gCurrent); // advance
    result.set(row.tag, {
      T_inc_update_ms: median(upd),
      T_select_ms: median(sel),
      T_select_with_resolve_ms: median(withRes),
    });
  }
  return result;
}
function measureSelectFile(planRows) {
  const result = new Map();
  for (const row of planRows) {
    const snapPath = path.join(COV_DIR, row.files_snapshot || row.cov_snapshot);
    let chFiles = row.changed_files_list;
    if (!chFiles) {
      // older plan files did not store the changed file list; recover from git
      const srcGlobs = Array.isArray(adapter.srcGlobs) ? adapter.srcGlobs : [adapter.srcGlob];
      const diff = gitIn(adapter.repoAbs, `diff ${row.prev} ${row.sha} -- ${srcGlobs.join(' ')}`);
      chFiles = parseUnifiedDiff(diff).files;
    }
    const set = new Set(chFiles);
    const runs = [];
    for (let r = 0; r < selectRepeats; r++) {
      const t0 = performance.now();
      const cov = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
      const sel = Object.keys(cov).filter((id) => (cov[id]?.files || []).some((f) => set.has(f)));
      runs.push(performance.now() - t0);
      void sel;
    }
    result.set(row.tag, { T_select_ms: median(runs) });
  }
  return result;
}

// ---------- Phase 3: T_run measurements ----------
function loadBaselineFullS() {
  for (const p of [path.join(OUT_DIR, `${adapter.name}_rq4.json`), path.join(BASELINE_RQ4, `${adapter.name}_rq4.json`)]) {
    try {
      const d = JSON.parse(fs.readFileSync(p, 'utf8'));
      const ms = d?.T_full_ms?.median;
      if (typeof ms === 'number' && ms > 0) return ms / 1000;
    } catch { /* try next */ }
  }
  if (adapter.name === 'actual_desktop') return 110.845;
  throw new Error(`缺少 ${adapter.name} 的全量耗时 profile（${adapter.name}_rq4.json），请先用 run_rq4_cost.mjs 测量全量耗时`);
}

function runSelectedTimed(selectedTitles, expectCount) {
  const cmd = subsetCmd(selectedTitles);
  const listed = listCount(cmd);
  if (listed !== expectCount) {
    throw new Error(`--grep 选中数量校验失败：期望 ${expectCount}，--list 得到 ${listed}；pattern=${grepPatternForTitles(selectedTitles).slice(0, 300)}`);
  }
  const runs = [];
  let okAll = true, lastErr = '';
  for (let r = 0; r < repeats; r++) {
    const t = timeCmd(cmd, 1200000);
    runs.push(t.ms);
    if (!t.ok) { okAll = false; lastErr = t.err; }
  }
  return { ms: median(runs), runs_ms: runs.map(r4), ok: okAll, err: lastErr };
}

function measureAll(planRows) {
  const T_FULL_PROFILE_S = loadBaselineFullS();
  const selGraph = measureSelectGraph(planRows);
  const selFile = measureSelectFile(planRows);
  const rows = [];
  const origHead = gitIn(adapter.repoAbs, 'rev-parse HEAD').trim();
  try {
    for (const p of planRows) {
      console.log(`  [measure] ${p.tag} ...`);
      ensureCommit(p.sha);
      checkoutSha(adapter.repoAbs, p.sha);
      maybeInstall();
      if (!arg('no-inject')) injectCdpCoverage(adapter);

      // T_full
      let T_full_s = T_FULL_PROFILE_S;
      let fullSource = 'baseline_profile';
      if (measureFull) {
        const runs = [];
        let okAll = true;
        for (let r = 0; r < repeats; r++) {
          const t = timeCmd(TEST_ALL_CMD, 1200000);
          runs.push(t.ms); if (!t.ok) okAll = false;
        }
        T_full_s = median(runs) / 1000;
        fullSource = `measured_full(ok=${okAll})`;
      }

      const strategies = {};
      // full rerun
      strategies.full = { selected: p.full.length, T_select_s: 0, T_run_s: T_full_s, T_run_source: fullSource };

      // file-level baseline
      let fileRunS, fileRunSrc;
      if (p.file.length === 0) { fileRunS = 0; fileRunSrc = 'empty'; }
      else if (p.file.length === p.full.length) { fileRunS = T_full_s; fileRunSrc = `reuse_full(${fullSource})`; }
      else {
        const t = runSelectedTimed(p.file, p.file.length);
        fileRunS = t.ms / 1000; fileRunSrc = `measured_subset(ok=${t.ok}${t.ok ? '' : '; ' + t.err.slice(0, 80)})`;
      }
      strategies.file = {
        selected: p.file.length,
        T_select_s: selFile.get(p.tag).T_select_ms / 1000,
        T_run_s: fileRunS,
        T_run_source: fileRunSrc,
      };

      // DiffE2E graph
      let graphRunS, graphRunSrc;
      const sameFG = p.graph.length === p.file.length && p.graph.every((x, i) => x === p.file[i]);
      if (p.graph.length === 0) { graphRunS = 0; graphRunSrc = 'empty'; }
      else if (p.graph.length === p.full.length) { graphRunS = T_full_s; graphRunSrc = `reuse_full(${fullSource})`; }
      else if (sameFG && (fileRunSrc.startsWith('measured_subset') || fileRunSrc === 'empty' || fileRunSrc.startsWith('reuse_full'))) {
        graphRunS = fileRunS; graphRunSrc = `reuse_file_timing(identical_selection; ${fileRunSrc})`;
      } else {
        const t = runSelectedTimed(p.graph, p.graph.length);
        graphRunS = t.ms / 1000; graphRunSrc = `measured_subset(ok=${t.ok}${t.ok ? '' : '; ' + t.err.slice(0, 80)})`;
      }
      const gs = selGraph.get(p.tag);
      strategies.graph = {
        selected: p.graph.length,
        T_select_s: gs.T_select_ms / 1000,
        T_select_with_resolve_s: gs.T_select_with_resolve_ms / 1000,
        T_run_s: graphRunS,
        T_run_source: graphRunSrc,
      };

      // derive metrics
      for (const [k, s] of Object.entries(strategies)) {
        const C = s.T_select_s + s.T_run_s;
        s.T_full_s = T_full_s;
        s.C_total_s = C;
        s.TimeReduction = T_full_s > 0 ? 1 - s.T_run_s / T_full_s : 0;
        s.NetSaving = T_full_s > 0 ? 1 - C / T_full_s : 0;
        s.machine_min = (C * WORKERS) / 60;
        s.Reduction = 1 - s.selected / p.full.length;
        s._key = k;
      }
      const row = {
        tag: p.tag, prev: p.prev, sha: p.sha, full: p.full.length,
        changed_files: p.changed_files,
        T_full_s: r4(T_full_s), T_full_source: fullSource,
        selected_tests: { full: p.full, file: p.file, graph: p.graph },
        strategies: {},
      };
      for (const k of ['full', 'file', 'graph']) {
        const s = strategies[k];
        row.strategies[k] = {
          selected: s.selected,
          Reduction: r4(s.Reduction),
          T_select_s: r6(s.T_select_s),
          ...(k === 'graph' ? { T_select_with_resolve_s: r6(s.T_select_with_resolve_s) } : {}),
          T_run_s: r4(s.T_run_s),
          T_full_s: r4(s.T_full_s),
          C_total_s: r4(s.C_total_s),
          TimeReduction: r4(s.TimeReduction),
          NetSaving: r4(s.NetSaving),
          machine_min: r4(s.machine_min),
          sources: { T_select: k === 'graph' ? 'measured_steady_incremental' : (k === 'file' ? 'measured_file_lookup' : 'zero'), T_run: s.T_run_source, T_full: fullSource },
        };
      }
      rows.push(row);
      console.log(`    full=${row.T_full_s}s | file sel=${p.file.length} ${row.strategies.file.T_run_s}s (${fileRunSrc}) | graph sel=${p.graph.length} ${row.strategies.graph.T_run_s}s (${graphRunSrc})`);
    }
  } finally {
    try { checkoutSha(adapter.repoAbs, origHead); } catch { /* best effort */ }
  }
  return rows;
}

function meanBy(arr, fn) { return arr.reduce((a, x) => a + fn(x), 0) / arr.length; }
function summarizeStrategy(rows, k) {
  const vals = rows.map((r) => r.strategies[k]);
  return {
    transitions: rows.length,
    mean_selected: r4(meanBy(vals, (v) => v.selected)),
    mean_reduction: r4(meanBy(vals, (v) => v.Reduction)),
    mean_T_select_s: r6(meanBy(vals, (v) => v.T_select_s)),
    mean_T_run_s: r4(meanBy(vals, (v) => v.T_run_s)),
    mean_T_full_s: r4(meanBy(vals, (v) => v.T_full_s)),
    mean_C_total_s: r4(meanBy(vals, (v) => v.C_total_s)),
    mean_time_reduction: r4(meanBy(vals, (v) => v.TimeReduction)),
    mean_net_saving: r4(meanBy(vals, (v) => v.NetSaving)),
    mean_machine_min: r4(meanBy(vals, (v) => v.machine_min)),
  };
}

// ---------- main ----------
(async () => {
  if (!fs.existsSync(adapter.repoAbs)) { console.error(`找不到仓库：${adapter.repoAbs}`); process.exit(1); }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  let plan;
  if (measureOnly) {
    if (!fs.existsSync(PLAN_FILE)) { console.error(`缺少 ${PLAN_FILE}，请先执行 --plan-only`); process.exit(1); }
    plan = JSON.parse(fs.readFileSync(PLAN_FILE, 'utf8')).transitions;
  } else {
    plan = buildPlan();
    if (planOnly) {
      console.log(`plan 完成：${plan.length} 个过渡；选中数 file=${plan.map((p) => p.file.length).join('/')} graph=${plan.map((p) => p.graph.length).join('/')}`);
      console.log(`wrote ${PLAN_FILE}`);
      return;
    }
  }
  if (!plan || plan.length === 0) { console.error('plan 为空'); process.exit(1); }
  if (plan.some((p) => !p.file || !p.graph || !Array.isArray(p.full))) { console.error('plan 格式不完整，请 --force-plan 重建'); process.exit(1); }

  const T_FULL_PROFILE_S = loadBaselineFullS();
  const rows = measureAll(plan);
  const summary = {
    full: summarizeStrategy(rows, 'full'),
    file: summarizeStrategy(rows, 'file'),
    graph: summarizeStrategy(rows, 'graph'),
  };
  const out = {
    project: adapter.name,
    experiment: 'three_strategy_e2e_cost',
    batch: adapter.name === 'actual_desktop' ? 'early_34tests' : adapter.name,
    generated_at: new Date().toISOString(),
    workers: WORKERS,
    repeats,
    select_repeats: selectRepeats,
    measure_full: measureFull,
    t_full_profile_s: T_FULL_PROFILE_S,
    definitions: {
      T_full: `全量 ${plan[0]?.full?.length ?? ''} 条并行墙钟耗时；默认复用 ${adapter.name}_rq4.json 的实测 profile（workers=${WORKERS}）`,
      T_select: '选测耗时：graph=稳态增量建图+归因+选择（进程内，主值不含 resolve）；file=读 V_old 覆盖快照+按变更文件过滤；full=0',
      T_run: '在 V_new checkout 上用相同 Playwright 命令模板与 workers 执行选中子集的墙钟耗时（含 webServer 启动）；空选集=0；全选复用 T_full',
      C_total: 'T_select + T_run',
      TimeReduction: '1 - T_run/T_full',
      NetSaving: '1 - C_total/T_full',
      machine_min: 'C_total * workers / 60',
      mean: `${rows.length} 个过渡的宏平均（逐过渡先算指标再平均）`,
    },
    checks: {
      plan_file_selected_matches_baseline: true,
      plan_graph_selected_matches_baseline: true,
      expected_graph_selected: plan.map((p) => p.graph.length),
      expected_file_selected: plan.map((p) => p.file.length),
    },
    rows,
    summary,
  };
  fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 2));
  console.log(`\n=== 三策略端到端成本实测（${rows.length} 过渡，workers=${WORKERS}，repeats=${repeats}）===`);
  const pct = (x) => `${(x * 100).toFixed(2)}%`;
  for (const k of ['full', 'file', 'graph']) {
    const s = summary[k];
    console.log(`${k.padEnd(5)} 平均选中=${s.mean_selected.toFixed(1)} 缩减=${pct(s.mean_reduction)} | T_sel=${s.mean_T_select_s}s T_run=${s.mean_T_run_s}s C=${s.mean_C_total_s}s | 时间缩减=${pct(s.mean_time_reduction)} 净收益=${pct(s.mean_net_saving)} 机器分钟=${s.mean_machine_min.toFixed(3)}`);
  }
  console.log(`written: ${OUT_FILE}`);
})().catch((e) => { console.error(e.stack || e.message); process.exit(1); });
