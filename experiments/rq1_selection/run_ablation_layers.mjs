// Four-layer attribution ablation study on the controlled subject (24 transitions).
// Outputs: data/runs/<run>/rq1_selection/ablation_layers.json + Markdown table.
// Does NOT modify core/src default behavior.
//
// Usage:
//   node experiments/init_run.mjs ablation_run
//   export DIFFE2E_RUN=ablation_run
//   node experiments/rq1_selection/run_ablation_layers.mjs
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildTestCodeGraph } from '../../core/src/graph/index.mjs';
import { changedEntitiesFromCode } from '../../core/src/astEntities.mjs';
import { isCommentOnlyChange, isTestPath, resolveEntityNode } from '../../core/src/graph/attribution.mjs';
import { parseUnifiedDiff } from '../../core/src/diff.mjs';
import { selectAffected, routeDiff, buildReaders, isSafelyNarrowable } from '../../core/src/graph/select.mjs';
import { bootstrapCI, wilcoxonP, cliffsDelta } from '../../core/src/stats.mjs';
import { subj } from '../lib/paths.mjs';
import { assertWritableRun } from '../lib/run.mjs';

const RUN_ID = process.env.DIFFE2E_RUN || 'baseline';
assertWritableRun(RUN_ID);

const here = path.dirname(fileURLToPath(import.meta.url));
const WORK = subj('work');
const OUT = path.join(here, '..', '..', 'data', 'runs', RUN_ID, 'rq1_selection');
const BASELINE_DS = path.join(here, '..', '..', 'data', 'runs', 'baseline', 'rq1_selection', 'rq1_dataset.jsonl');
const RUN_DS = path.join(OUT, 'rq1_dataset.jsonl');
const DS_PATH = fs.existsSync(RUN_DS) ? RUN_DS : BASELINE_DS;

if (!fs.existsSync(DS_PATH)) {
  console.error(`找不到数据集文件：${DS_PATH}，请先运行 run_rq1.mjs 或确认 baseline 存在。`);
  process.exit(1);
}

const git = (args) => {
  try { return execSync(`git ${args}`, { cwd: WORK, stdio: 'pipe' }).toString(); } catch { return ''; }
};

const manifest = JSON.parse(fs.readFileSync(subj('history', 'manifest.json'), 'utf8'));
const frozen = {};
for (const line of fs.readFileSync(DS_PATH, 'utf8').trim().split('\n')) {
  const r = JSON.parse(line);
  frozen[r.tag] = {
    type: r.type,
    desc: r.desc,
    affected_obs: r.affected_obs || [],
    affected: r.affected || [],
    full: r.full_suite,
    covSelected: r.selected || [],
  };
}

function filesAt(tag) {
  return git(`ls-tree -r --name-only ${tag} app/public/src`)
    .split('\n').map((s) => s.trim()).filter(Boolean)
    .map((f) => ({ path: f.replace('app/public/', ''), code: git(`show ${tag}:${f}`) }));
}

function loadEvidence(tag) {
  const dir = path.join(WORK, 'cov', 'func_cov', 'vold', tag);
  const ev = [];
  if (!fs.existsSync(dir)) return ev;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    const o = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    const funcs = {};
    for (const [k, names] of Object.entries(o.funcs || {})) funcs[k.replace(/^\/+/, '')] = names;
    const files = (o.files || []).map((x) => String(x).replace(/^\/+/, ''));
    ev.push({ test: o.test, files, funcs });
  }
  return ev;
}

function changedEntities(oldT, newT, graph) {
  const parsed = parseUnifiedDiff(git(`diff ${oldT} ${newT} -- app/public/src`));
  const fns = new Set();
  const vars = new Set();
  const routes = new Set();
  const fallbackFiles = new Set();
  for (const repoF of parsed.files) {
    const f = repoF.replace('app/public/', '');
    if (isTestPath(f)) continue;
    const newCode = git(`show ${newT}:${repoF}`);
    const oldCode = git(`show ${oldT}:${repoF}`);
    const added = parsed.byFile[repoF]?.added || [];
    const removed = parsed.byFile[repoF]?.removed || [];
    const ents = changedEntitiesFromCode(newCode, [...added, ...removed], f)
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
  return { fns, vars, routes, fallbackFiles };
}

function changedConfigFiles(oldT, newT) {
  return git(`diff --name-only ${oldT} ${newT}`)
    .split('\n').map((s) => s.trim()).filter(Boolean)
    .filter((f) => !f.startsWith('app/public/src/') && !f.startsWith('tests/'));
}

// Local layer-controlled wrapper mirroring core/src/graph/select.mjs without modifying core/src.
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
      // When Layer 3 (route diff) is disabled, route-table variable changes fall back to file-level if fallback is on.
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

const VARIANTS = [
  { key: 'L0_file', label: '文件级覆盖基线（粗粒度对照）', rawFileBaseline: true },
  { key: 'L1_fn_only', label: '仅第 1 层（函数执行边，关闭回退）', opts: { useFn: true, useVar: false, useRoute: false, useFallback: false, useConfig: false } },
  { key: 'L1_fn_fb', label: '第 1 层函数级 + 保守回退（关变量/路由）', opts: { useFn: true, useVar: false, useRoute: false, useFallback: true, useConfig: true } },
  { key: 'L2_fn_var_fb', label: '第 1+2 层（函数 + 变量引用 + 保守回退）', opts: { useFn: true, useVar: true, useRoute: false, useFallback: true, useConfig: true } },
  { key: 'L3_fn_var_route_nofb', label: '第 1+2+3 层（函数 + 变量 + 路由，关闭回退）', opts: { useFn: true, useVar: true, useRoute: true, useFallback: false, useConfig: false } },
  { key: 'L4_full', label: '完整四层归因（函数+变量+路由+回退）', opts: { useFn: true, useVar: true, useRoute: true, useFallback: true, useConfig: true } },
];

const perVariant = Object.fromEntries(VARIANTS.map((v) => [v.key, []]));
let evidenceFound = 0;

for (let i = 1; i < manifest.length; i++) {
  const o = manifest[i - 1].tag;
  const n = manifest[i].tag;
  const ev = loadEvidence(n);
  if (ev.length) evidenceFound++;

  const graph = buildTestCodeGraph(filesAt(o), ev);
  const staticNew = buildTestCodeGraph(filesAt(n), []);
  const changed = changedEntities(o, n, graph);
  const config = changedConfigFiles(o, n);
  const allTests = graph.nodes.filter((x) => x.kind === 'test').map((x) => x.id);
  const params = {
    changedFns: changed.fns,
    changedVars: changed.vars,
    changedRoutes: changed.routes,
    routeChanges: routeDiff(graph, staticNew),
    configChanged: config.length > 0,
    allTests,
    fallbackFiles: changed.fallbackFiles,
  };

  const officialSel = selectAffected(graph, params);
  const fr = frozen[n];
  const affectedSet = new Set(fr.affected);
  const aobs = fr.affected_obs || [];

  for (const v of VARIANTS) {
    let selIds;
    let fallbackTriggered = false;
    if (v.rawFileBaseline) {
      selIds = [...new Set(fr.covSelected)];
    } else {
      const res = selectWithLayers(graph, params, v.opts);
      if (v.key === 'L4_full') {
        assert.deepStrictEqual([...res.sel].sort(), [...officialSel].sort(), `L4_full mismatch at ${n}`);
      }
      selIds = [...res.sel].map((x) => x.replace(/^test::/, ''));
      fallbackTriggered = res.fallbackTriggered;
    }

    const selSet = new Set(selIds);
    const hitCov = [...affectedSet].filter((t) => selSet.has(t)).length;
    const hitEmp = aobs.filter((t) => selSet.has(t)).length;
    const reduction = 1 - selSet.size / fr.full;
    const safetyCov = fr.affected.length ? hitCov / fr.affected.length : 1;
    const precCov = selSet.size ? hitCov / selSet.size : null;
    const safetyEmp = aobs.length ? hitEmp / aobs.length : null;
    const precEmp = aobs.length && selSet.size ? hitEmp / selSet.size : null;

    perVariant[v.key].push({
      tag: n,
      type: fr.type,
      full: fr.full,
      selected: selSet.size,
      reduction: +reduction.toFixed(4),
      safety_cov: +safetyCov.toFixed(4),
      precision_cov: precCov === null ? null : +precCov.toFixed(4),
      a_obs: aobs.length,
      safety_emp: safetyEmp === null ? null : +safetyEmp.toFixed(4),
      precision_emp: precEmp === null ? null : +precEmp.toFixed(4),
      fallback_triggered: fallbackTriggered,
    });
  }
}

if (evidenceFound === 0) {
  console.error(`错误：在 ${path.join(WORK, 'cov', 'func_cov', 'vold')} 未找到函数级覆盖文件。`);
  console.error('请先执行：node experiments/rq1_selection/run_func_cov.mjs');
  process.exit(1);
}

const mean = (arr) => arr.reduce((s, x) => s + x, 0) / arr.length;
const baseReds = perVariant.L0_file.map((r) => r.reduction);

const summary = VARIANTS.map((v) => {
  const rows = perVariant[v.key];
  const reds = rows.map((r) => r.reduction);
  const ci = bootstrapCI(reds);
  const nePrecCov = rows.filter((r) => r.precision_cov !== null);
  const obsRows = rows.filter((r) => r.a_obs > 0);
  const obsNonEmpty = obsRows.filter((r) => r.precision_emp !== null);
  const wp = v.key === 'L0_file' ? null : wilcoxonP(reds.map((x, idx) => [x, baseReds[idx]]));
  const cd = v.key === 'L0_file' ? null : cliffsDelta(reds, baseReds);
  return {
    key: v.key,
    label: v.label,
    transitions: rows.length,
    total_selected: rows.reduce((s, r) => s + r.selected, 0),
    total_full: rows.reduce((s, r) => s + r.full, 0),
    Reduction: +mean(reds).toFixed(4),
    Reduction_CI95: [ci.lo, ci.hi],
    Safety_cov: +mean(rows.map((r) => r.safety_cov)).toFixed(4),
    Precision_cov_nonempty: nePrecCov.length ? +mean(nePrecCov.map((r) => r.precision_cov)).toFixed(4) : null,
    Precision_cov_n: nePrecCov.length,
    SafetyEmp_obs: obsRows.length ? +mean(obsRows.map((r) => r.safety_emp)).toFixed(4) : null,
    PrecisionEmp_obs: obsNonEmpty.length ? +mean(obsNonEmpty.map((r) => r.precision_emp)).toFixed(4) : null,
    obs_transitions: obsRows.length,
    fallback_transitions: rows.filter((r) => r.fallback_triggered).length,
    wilcoxon_p_vs_file: wp ? wp.p : null,
    cliffs_delta_vs_file: cd,
  };
});

fs.mkdirSync(OUT, { recursive: true });
const outFile = path.join(OUT, 'ablation_layers.json');
fs.writeFileSync(outFile, JSON.stringify({ summary, perVariant }, null, 2));

console.log('\n=== 表 4-7 四层归因逐层消融结果（受控 24 过渡） ===\n');
console.log('| 消融变体 | 总选中数/144 | 缩减率（95% 置信区间） | 覆盖召回率 | 覆盖精确率（非空） | 经验召回率（4 过渡） | 触发回退过渡数 | vs 文件级 Wilcoxon p / Cliff δ |');
console.log('|---|---:|---:|---:|---:|---:|---:|---:|');
for (const s of summary) {
  const precStr = s.Precision_cov_nonempty === null ? '—' : `${s.Precision_cov_nonempty.toFixed(3)}（n=${s.Precision_cov_n}）`;
  const statStr = s.wilcoxon_p_vs_file === null ? '—（基线）' : `${s.wilcoxon_p_vs_file.toFixed(4)} / ${s.cliffs_delta_vs_file.toFixed(4)}`;
  console.log(`| ${s.label} | ${s.total_selected} | ${s.Reduction.toFixed(3)} (${s.Reduction_CI95[0].toFixed(3)}–${s.Reduction_CI95[1].toFixed(3)}) | ${s.Safety_cov.toFixed(3)} | ${precStr} | ${s.SafetyEmp_obs.toFixed(3)} | ${s.fallback_transitions} | ${statStr} |`);
}
console.log(`\n已写入：${outFile}`);