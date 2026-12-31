#!/usr/bin/env node
// Measure full-suite wall-clock timings for Table 4-1 (论文表 4-1“全量耗时”):
//   1. controlled subject at c00 (6 tests, workers=1)
//   2. mermaid-live-editor at 7f08e5b (23 tests, workers=2)
//   3. tldraw-examples at 2d72105 (11 tests, workers=2)
//
// Each project is run `repeats` times (default 3); the summary records every
// run plus median / IQR, and writes:
//   data/runs/<RUN>/rq4_cost/real/table41_full_timing_summary.json
//   data/runs/<RUN>/rq4_cost/real/mermaid_live_rq4.json       (via run_rq4_cost.mjs)
//   data/runs/<RUN>/rq4_cost/real/tldraw_examples_rq4.json    (via run_rq4_cost.mjs)
//
// Usage (from diffe2e repo root):
//   DIFFE2E_RUN=... node experiments/rq4_cost/measure_table41_full_timing.mjs
//       [--repeats=3] [--projects=controlled,mermaid_live,tldraw_examples]
//
// 说明：
//   - 运行时会临时 checkout 三个仓库到表 4-1 对应的端点提交，结束后恢复原 HEAD；
//   - 不要与其他 Playwright/yarn/pnpm 任务并发运行；
//   - mermaid/tldraw 使用 adapter.testAllCmd 的同一命令模板（与表 4-1 口径一致）；
//   - tldraw 运行前自动调用 init_tldraw_cov.mjs 生成覆盖配置（与回放口径一致）。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { loadAdapter, checkoutSha, gitIn } from '../real-adapters/engine.mjs';
import { subj } from '../lib/paths.mjs';
import { assertWritableRun } from '../lib/run.mjs';

const RUN_ID = process.env.DIFFE2E_RUN || 'baseline';
if (!process.argv.includes('--help')) assertWritableRun(RUN_ID);

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const OUT = path.join(ROOT, 'data', 'runs', RUN_ID, 'rq4_cost', 'real');
const WORK = subj('work');

const argv = process.argv.slice(2);
const arg = (name, dflt = null) => {
  const hit = argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return dflt;
  if (hit.includes('=')) return hit.slice(hit.indexOf('=') + 1);
  return true;
};
if (arg('help')) {
  console.log('usage: node experiments/rq4_cost/measure_table41_full_timing.mjs [--repeats=3] [--projects=controlled,mermaid_live,tldraw_examples]');
  process.exit(0);
}
const repeats = parseInt(arg('repeats', '3'), 10);
const projectsArg = String(arg('projects', 'controlled,mermaid_live,tldraw_examples'));
const wanted = new Set(projectsArg.split(',').map((s) => s.trim()).filter(Boolean));
const valid = ['controlled', 'mermaid_live', 'tldraw_examples'];
for (const p of wanted) {
  if (!valid.includes(p)) {
    console.error(`未知项目：${p}（可选：${valid.join(', ')}）`);
    process.exit(1);
  }
}

const adaptersDir = path.join(ROOT, 'experiments', 'real-adapters', 'adapters');
const mermaidAdapterPath = path.join(adaptersDir, 'mermaid_live.json');
const tldrawAdapterPath = path.join(adaptersDir, 'tldraw.json');
const runCostScript = path.join(ROOT, 'experiments', 'rq4_cost', 'run_rq4_cost.mjs');
const initTldrawScript = path.join(ROOT, 'experiments', 'real-adapters', 'init_tldraw_cov.mjs');

const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const quantile = (a, q) => {
  const s = [...a].sort((x, y) => x - y);
  if (!s.length) return 0;
  const i = (s.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
  return s[lo] + (s[hi] - s[lo]) * (i - lo);
};
const stat = (a) => ({ median_ms: Math.round(median(a)), iqr_ms: [Math.round(quantile(a, 0.25)), Math.round(quantile(a, 0.75))], runs_ms: a });

function headOf(repo) {
  try { return gitIn(repo, 'rev-parse HEAD').trim(); } catch { return null; }
}
function restoreHead(repo, sha) {
  if (!sha) return;
  try { gitIn(repo, `checkout -f -q ${sha}`); } catch (e) {
    console.warn(`[WARN] 恢复 ${repo} 到 ${sha} 失败：${e.message}`);
  }
}
function timeCmd(cmd, cwd) {
  const t = performance.now();
  try { execFileSync(cmd[0], cmd.slice(1), { cwd, stdio: 'pipe', timeout: 900000 }); }
  catch { /* 测试退出码非零也仍然记录墙钟 */ }
  return Math.round(performance.now() - t);
}

function measureControlled() {
  console.log(`\n[controlled] c00, workers=1, repeats=${repeats} ...`);
  const orig = headOf(WORK);
  try {
    checkoutSha(WORK, 'c00');
    const runs = [];
    for (let i = 0; i < repeats; i++) {
      const ms = timeCmd(['npx', 'playwright', 'test', '--workers=1'], WORK);
      runs.push(ms);
      console.log(`  run ${i + 1}/${repeats}: ${ms} ms`);
    }
    return { project: 'controlled', commit: 'c00', workers: 1, repeats, ...stat(runs) };
  } finally {
    restoreHead(WORK, orig);
  }
}

function measureAdapter(project, adapterPath, commit, fullCount, workers, initScript) {
  console.log(`\n[${project}] ${commit}, workers=${workers}, repeats=${repeats} ...`);
  const adapter = loadAdapter(adapterPath);
  const orig = headOf(adapter.repoAbs);
  try {
    checkoutSha(adapter.repoAbs, commit);
    if (initScript) execFileSync(process.execPath, [initScript], { cwd: ROOT, stdio: 'pipe' });
    execFileSync(process.execPath, [runCostScript, adapterPath, '', String(workers), String(repeats), String(fullCount)], {
      cwd: ROOT,
      env: process.env,
      stdio: 'inherit',
    });
    const f = path.join(OUT, `${adapter.name}_rq4.json`);
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    return {
      project: project,
      commit,
      workers,
      repeats,
      runs_ms: d.T_full_ms.runs,
      median_ms: d.T_full_ms.median,
      iqr_ms: d.T_full_ms.iqr,
      source_file: path.basename(f),
    };
  } finally {
    restoreHead(adapter.repoAbs, orig);
  }
}

fs.mkdirSync(OUT, { recursive: true });
const projects = [];
try {
  if (wanted.has('controlled')) projects.push(measureControlled());
  if (wanted.has('mermaid_live')) projects.push(measureAdapter('mermaid_live', mermaidAdapterPath, '7f08e5b', 23, 2, null));
  if (wanted.has('tldraw_examples')) projects.push(measureAdapter('tldraw_examples', tldrawAdapterPath, '2d72105', 11, 2, initTldrawScript));
} catch (e) {
  console.error(e.stack || e.message);
  process.exit(1);
}

const summary = {
  purpose: 'table 4-1 full-suite wall-clock timings',
  measured_at: new Date().toISOString(),
  projects,
};
const outFile = path.join(OUT, 'table41_full_timing_summary.json');
fs.writeFileSync(outFile, JSON.stringify(summary, null, 2) + '\n');
console.log('\n=== 表 4-1 全量耗时实测汇总 ===');
for (const p of projects) console.log(`${p.project.padEnd(18)} ${String(p.median_ms).padStart(6)} ms  (runs: ${p.runs_ms.join(', ')})`);
console.log(`written: ${outFile}`);
