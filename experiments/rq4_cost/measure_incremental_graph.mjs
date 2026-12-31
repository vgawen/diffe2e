// Measure cold-start full static graph build vs steady-state incremental update +
// diff attribution + four-layer selection on a real repository (default: actual_desktop).
// Non-destructive: reads git objects via `git cat-file --batch` without git checkout.
//
// Usage:
//   export DIFFE2E_RUN=ablation_run
//   node experiments/rq4_cost/measure_incremental_graph.mjs [adapterJson] [numCommits=10] [incRepeats=5] [coldRepeats=3]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { Graph } from '../../core/src/graph/graph.mjs';
import { resolve } from '../../core/src/graph/resolve.mjs';
import { selectAffected, routeDiff } from '../../core/src/graph/select.mjs';
import { changedEntitiesFromCode } from '../../core/src/astEntities.mjs';
import { isCommentOnlyChange, isTestPath, resolveEntityNode } from '../../core/src/graph/attribution.mjs';
import { parseUnifiedDiff } from '../../core/src/diff.mjs';
import { discoverWorkspace } from '../../core/src/graph/workspace.mjs';
import { loadAdapter } from '../real-adapters/engine.mjs';
import { assertWritableRun } from '../lib/run.mjs';

const RUN_ID = process.env.DIFFE2E_RUN || 'baseline';
assertWritableRun(RUN_ID);

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ADAPTER = path.join(here, '..', 'real-adapters', 'adapters', 'actual_desktop.json');
const adapterPath = process.argv[2] || DEFAULT_ADAPTER;
const numCommits = parseInt(process.argv[3] || '10', 10);
const incRepeats = parseInt(process.argv[4] || '5', 10);
const coldRepeats = parseInt(process.argv[5] || '3', 10);

const adapter = loadAdapter(adapterPath);
const repoAbs = adapter.repoAbs;
const SRC_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|svelte)$/;

if (!fs.existsSync(repoAbs)) {
  console.error(`找不到真实项目仓库：${repoAbs}，请先运行 node prepare.mjs`);
  process.exit(1);
}

function gitText(args) {
  return execFileSync('git', args, { cwd: repoAbs, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' });
}

// Batch-read git blobs via `git cat-file --batch` (100x faster than spawning git show per file).
function gitReadBlobs(sha, relPaths) {
  const out = new Map();
  if (!relPaths.length) return out;
  const input = relPaths.map((p) => `${sha}:${p}\n`).join('');
  const buf = execFileSync('git', ['cat-file', '--batch'], {
    cwd: repoAbs,
    input,
    maxBuffer: 512 * 1024 * 1024,
  });
  let offset = 0;
  for (const rel of relPaths) {
    const nl = buf.indexOf(0x0a, offset);
    if (nl === -1) break;
    const header = buf.subarray(offset, nl).toString('utf8');
    offset = nl + 1;
    if (header.endsWith(' missing')) {
      out.set(rel, null);
      continue;
    }
    const parts = header.split(' ');
    const size = parseInt(parts[2], 10);
    out.set(rel, buf.subarray(offset, offset + size).toString('utf8'));
    offset += size + 1; // skip trailing LF
  }
  return out;
}

function collectSourceRoots() {
  const roots = Array.isArray(adapter.srcGlobs) ? [...adapter.srcGlobs] : [adapter.srcGlob];
  for (const pkg of discoverWorkspace(repoAbs)) {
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

function quantile(sorted, q) {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function summarize(arr) {
  const s = [...arr].sort((a, b) => a - b);
  return {
    median: +quantile(s, 0.5).toFixed(2),
    iqr: [+quantile(s, 0.25).toFixed(2), +quantile(s, 0.75).toFixed(2)],
    mean: +(s.reduce((a, b) => a + b, 0) / s.length).toFixed(2),
    min: +s[0].toFixed(2),
    max: +s[s.length - 1].toFixed(2),
  };
}

function attributeAndSelect(graphOldJson, graphNewJson, diffText, oldCodeMap, newCodeMap) {
  const parsed = parseUnifiedDiff(diffText);
  const fns = new Set();
  const vars = new Set();
  const routes = new Set();
  const fallbackFiles = new Set();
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
  const sel = selectAffected(graphOldJson, {
    changedFns: fns,
    changedVars: vars,
    changedRoutes: routes,
    routeChanges: rDiff,
    configChanged: false,
    allTests: [],
    fallbackFiles,
  });
  return { sel, fns: fns.size, vars: vars.size, routes: routes.size, fallbackFiles: fallbackFiles.size };
}

const roots = collectSourceRoots();
const srcGlobs = Array.isArray(adapter.srcGlobs) ? adapter.srcGlobs : [adapter.srcGlob];
const commits = gitText(['log', `-n`, String(numCommits + 1), '--format=%H', '--', ...srcGlobs])
  .split('\n').map((s) => s.trim()).filter(Boolean);

if (commits.length < 2) {
  console.error('错误：仓库中触及源码的提交少于 2 个，无法构造过渡。');
  process.exit(1);
}

// pairs in chronological order: oldest -> newest
const pairs = [];
for (let i = commits.length - 1; i >= 1; i--) {
  pairs.push({ prev: commits[i], sha: commits[i - 1] });
}

console.log(`项目：${adapter.name} | 源目录：${roots.join(', ')} | 过渡数：${pairs.length}`);

// 1. Cold-start full static build timing on the first commit snapshot (outside git I/O)
const seedSha = pairs[0].prev;
const seedPaths = listFilesAt(seedSha, roots);
const seedBlobs = gitReadBlobs(seedSha, seedPaths);
const seedFiles = seedPaths.map((p) => ({ path: p, code: seedBlobs.get(p) || '' }));

// Warmup once
let gCurrent = Graph.build(seedFiles);

const coldBuildRuns = [];
const coldResolveRuns = [];
for (let r = 0; r < coldRepeats; r++) {
  const t0 = performance.now();
  const g = Graph.build(seedFiles);
  const t1 = performance.now();
  resolve(g.toJSON());
  const t2 = performance.now();
  coldBuildRuns.push(t1 - t0);
  coldResolveRuns.push(t2 - t1);
}
const coldBuildStats = summarize(coldBuildRuns);
const coldResolveStats = summarize(coldResolveRuns);
console.log(`冷启动全量静态建图（${seedFiles.length} 文件，${coldRepeats} 次中位数）：build=${coldBuildStats.median} ms, resolve=${coldResolveStats.median} ms`);

// 2. Steady-state incremental update + diff attribution + selection across real commits
const transitionRows = [];
let eqAllPass = true;

for (let idx = 0; idx < pairs.length; idx++) {
  const { prev, sha } = pairs[idx];
  const tag = `${prev.slice(0, 7)}→${sha.slice(0, 7)}`;
  const changedAll = gitText(['diff', '--name-only', prev, sha, '--', ...roots])
    .split('\n').map((s) => s.trim()).filter((f) => f && SRC_EXT.test(f));
  const diffText = gitText(['diff', prev, sha, '--', ...srcGlobs]);

  const oldBlobs = gitReadBlobs(prev, changedAll);
  const newBlobs = gitReadBlobs(sha, changedAll);
  const gOldJson = gCurrent.toJSON();

  // Verify incremental == full rebuild on the first transition
  let eqCheck = null;
  if (idx === 0) {
    const checkInc = cloneGraph(gCurrent);
    for (const f of changedAll) {
      const nc = newBlobs.get(f);
      if (nc != null) checkInc.addFile(f, nc);
      else checkInc.removeFile(f);
    }
    const fullPaths = listFilesAt(sha, roots);
    const fullBlobs = gitReadBlobs(sha, fullPaths);
    const gFull = Graph.build(fullPaths.map((p) => ({ path: p, code: fullBlobs.get(p) || '' })));
    eqCheck = checkInc.equals(gFull);
    if (!eqCheck) eqAllPass = false;
  }

  // Warmup once
  {
    const w = cloneGraph(gCurrent);
    for (const f of changedAll) {
      const nc = newBlobs.get(f);
      if (nc != null) w.addFile(f, nc);
      else w.removeFile(f);
    }
    attributeAndSelect(gOldJson, w.toJSON(), diffText, oldBlobs, newBlobs);
  }

  const incUpdateRuns = [];
  const diffRankRuns = [];
  const totalIncRuns = [];
  const incResolveRuns = [];

  for (let r = 0; r < incRepeats; r++) {
    const inc = cloneGraph(gCurrent);
    const t0 = performance.now();
    for (const f of changedAll) {
      const nc = newBlobs.get(f);
      if (nc != null) inc.addFile(f, nc);
      else inc.removeFile(f);
    }
    const t1 = performance.now();
    const gNewJson = inc.toJSON();
    attributeAndSelect(gOldJson, gNewJson, diffText, oldBlobs, newBlobs);
    const t2 = performance.now();
    resolve(gNewJson);
    const t3 = performance.now();

    incUpdateRuns.push(t1 - t0);
    diffRankRuns.push(t2 - t1);
    totalIncRuns.push(t2 - t0);
    incResolveRuns.push(t3 - t2);
  }

  // Advance gCurrent to sha for next commit
  for (const f of changedAll) {
    const nc = newBlobs.get(f);
    if (nc != null) gCurrent.addFile(f, nc);
    else gCurrent.removeFile(f);
  }

  const row = {
    tag,
    changed_src_files: changedAll.length,
    eq_full_check: eqCheck,
    T_inc_update_ms: summarize(incUpdateRuns),
    T_diff_rank_ms: summarize(diffRankRuns),
    T_select_inc_ms: summarize(totalIncRuns),
    T_resolve_ms: summarize(incResolveRuns),
    T_select_inc_with_resolve_ms: summarize(totalIncRuns.map((x, k) => x + incResolveRuns[k])),
  };
  transitionRows.push(row);
  console.log(`  ${tag} (改 ${changedAll.length} 文件): inc_parse=${row.T_inc_update_ms.median}ms, diff+sel=${row.T_diff_rank_ms.median}ms, total=${row.T_select_inc_ms.median}ms (含resolve=${row.T_select_inc_with_resolve_ms.median}ms)`);
}

// Aggregate across transitions (using per-transition medians)
const overallIncParse = summarize(transitionRows.map((r) => r.T_inc_update_ms.median));
const overallDiffRank = summarize(transitionRows.map((r) => r.T_diff_rank_ms.median));
const overallSelectInc = summarize(transitionRows.map((r) => r.T_select_inc_ms.median));
const overallSelectIncRes = summarize(transitionRows.map((r) => r.T_select_inc_with_resolve_ms.median));

// Plug into the unified actual-budget 34-test boundary cost model:
//   T_full = 110.845s (actual_desktop_rq4.json, median of 3 runs at 19cea1a)
//   T_run  = [0, 13.712, 110.845] (single test: command-bar visuals, 3 runs median at 19cea1a)
//   cold-start T_select = measured coldBuildStats.median (same 1,523-file snapshot)
const T_FULL = 110.845;
const T_RUN_ONE = 13.712;
const T_COLD_BASELINE_S = coldBuildStats.median / 1000;
const T_INC_S = overallSelectInc.median / 1000;
const T_INC_RES_S = overallSelectIncRes.median / 1000;
const netSaving = (tSel, tRun) => +((1 - (tSel + tRun) / T_FULL) * 100).toFixed(2);

const modelTable = [
  { change: '新增路由（34 选 0）', t_run_s: 0.0, cold_pct: netSaving(T_COLD_BASELINE_S, 0), inc_raw_pct: netSaving(T_INC_S, 0), inc_with_resolve_pct: netSaving(T_INC_RES_S, 0) },
  { change: '修改内部共享常量（34 选 1）', t_run_s: T_RUN_ONE, cold_pct: netSaving(T_COLD_BASELINE_S, T_RUN_ONE), inc_raw_pct: netSaving(T_INC_S, T_RUN_ONE), inc_with_resolve_pct: netSaving(T_INC_RES_S, T_RUN_ONE) },
  { change: '修改导出共享文件（34 选 34 回退）', t_run_s: T_FULL, cold_pct: netSaving(T_COLD_BASELINE_S, T_FULL), inc_raw_pct: netSaving(T_INC_S, T_FULL), inc_with_resolve_pct: netSaving(T_INC_RES_S, T_FULL) },
];

const outDir = path.join(here, '..', '..', 'data', 'runs', RUN_ID, 'rq4_cost', 'real');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, `${adapter.name}_incremental_timing.json`);
fs.writeFileSync(outFile, JSON.stringify({
  project: adapter.name,
  total_source_files: seedFiles.length,
  transitions_measured: transitionRows.length,
  incremental_equals_full_checked: eqAllPass,
  cold_start_build_ms: coldBuildStats,
  cold_start_resolve_ms: coldResolveStats,
  steady_state_inc_parse_ms: overallIncParse,
  steady_state_diff_rank_ms: overallDiffRank,
  steady_state_T_select_ms: overallSelectInc,
  steady_state_T_select_with_resolve_ms: overallSelectIncRes,
  speedup_vs_cold_build: +(coldBuildStats.median / Math.max(0.01, overallSelectInc.median)).toFixed(2),
  model_34tests_net_saving_pct: modelTable,
  rows: transitionRows,
}, null, 2));

console.log('\n=== 稳态增量静态建图与选测汇总 ===');
console.log(`全量文件数：${seedFiles.length} | 增量==全量校验：${eqAllPass ? 'PASS' : 'FAIL'}`);
console.log(`本机冷启动全量静态建图：${(coldBuildStats.median / 1000).toFixed(2)} s (IQR ${(coldBuildStats.iqr[0] / 1000).toFixed(2)}–${(coldBuildStats.iqr[1] / 1000).toFixed(2)} s)`);
console.log(`稳态单提交增量选测（无 resolve，对齐 run_rq1_real_graph）：${T_INC_S.toFixed(3)} s（${overallSelectInc.median} ms，IQR ${overallSelectInc.iqr[0]}–${overallSelectInc.iqr[1]} ms）`);
console.log(`稳态单提交增量选测（含跨文件 resolve）：${T_INC_RES_S.toFixed(3)} s（${overallSelectIncRes.median} ms）`);

console.log('\n=== 表 4-10（34 用例边界模型）稳态增量列可直接填入值 ===\n');
console.log(`| 改动类型 | 冷启动建图中位 ${T_COLD_BASELINE_S.toFixed(2)}s 净收益 | 稳态增量（无 resolve） | 稳态增量（含 resolve） |`);
console.log('|---|---:|---:|---:|');
for (const m of modelTable) {
  console.log(`| ${m.change} | ${m.cold_pct.toFixed(1)}% | ${m.inc_raw_pct.toFixed(1)}% | ${m.inc_with_resolve_pct.toFixed(1)}% |`);
}
console.log(`\n已写入：${outFile}`);