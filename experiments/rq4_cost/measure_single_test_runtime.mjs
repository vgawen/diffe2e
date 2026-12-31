#!/usr/bin/env node
// Measure the wall-clock runtime of a single Playwright test on a pinned commit
// of a real project, for the "single-point hit" row of the Table 4-10 cost model.
//
// Defaults reproduce the actual-budget 34-test basis reported in web.md:
//   ref     = 19cea1a  (2026-06 early-batch snapshot, 1,523 source files)
//   spec    = command-bar.test.ts
//   grep    = "Check the command bar visuals"
//   workers = 2 (inherited from the adapter's testAllCmd)
//
// The script checks out the target commit, times N runs of the single-test
// Playwright command, restores the original checkout in a finally block, and
// writes data/runs/<RUN>/rq4_cost/real/<adapter>_single_test_runtime.json.
//
// Usage (from diffe2e repo root):
//   export DIFFE2E_RUN=paper_fill_20261230
//   node experiments/rq4_cost/measure_single_test_runtime.mjs \
//     [--adapter=experiments/real-adapters/adapters/actual_desktop.json] \
//     [--ref=19cea1a] [--spec=command-bar.test.ts] \
//     [--grep="Check the command bar visuals"] [--workers=2] [--repeats=3] \
//     [--install] [--timeout-ms=900000]
//
// Notes:
//   - Do not run concurrently with other Playwright/yarn jobs on the same repo.
//   - --install runs adapter.installCmd after checkout (off by default; the
//     prepared repo already has dependencies for the pinned snapshot).
//   - Single-test timing is the same non-instrumented command template used by
//     run_rq4_cost.mjs / measure_three_strategy_cost.mjs, with one spec + --grep.
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { loadAdapter, gitIn, checkoutSha } from '../real-adapters/engine.mjs';
import { assertWritableRun } from '../lib/run.mjs';

const RUN_ID = process.env.DIFFE2E_RUN || 'baseline';
if (!process.argv.includes('--help')) assertWritableRun(RUN_ID);

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ADAPTER = path.join(here, '..', 'real-adapters', 'adapters', 'actual_desktop.json');

const argv = process.argv.slice(2);
const arg = (name, dflt = null) => {
  const hit = argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return dflt;
  if (hit.includes('=')) return hit.slice(hit.indexOf('=') + 1);
  return true;
};
if (arg('help')) {
  console.log('usage: node experiments/rq4_cost/measure_single_test_runtime.mjs [--adapter=...] [--ref=19cea1a] [--spec=command-bar.test.ts] [--grep="Check the command bar visuals"] [--workers=2] [--repeats=3] [--install] [--timeout-ms=900000]');
  process.exit(0);
}

const adapterPath = arg('adapter') || DEFAULT_ADAPTER;
const ref = arg('ref', '19cea1a');
const spec = arg('spec', 'command-bar.test.ts');
const grep = arg('grep', 'Check the command bar visuals');
const repeats = parseInt(arg('repeats', '3'), 10);
const timeoutMs = parseInt(arg('timeout-ms', '900000'), 10);
const doInstall = !!arg('install');
const adapter = loadAdapter(adapterPath);

const defaultWorkers = parseInt((adapter.testAllCmd.match(/--workers=(\d+)/) || [])[1] || '2', 10);
const workers = parseInt(arg('workers', String(defaultWorkers)), 10);

const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : 0; };
const quantile = (a, q) => {
  const s = [...a].sort((x, y) => x - y);
  if (!s.length) return 0;
  const i = (s.length - 1) * q; const lo = Math.floor(i); const hi = Math.ceil(i);
  return s[lo] + (s[hi] - s[lo]) * (i - lo);
};
const round2 = (x) => Math.round(x * 100) / 100;
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

function buildSingleTestCmd() {
  // Keep the same env/flags as testAllCmd, but replace its spec list with a
  // single spec + --grep. Flags are tokens starting with "-" (e.g. --browser=chromium).
  const cmd = adapter.testAllCmd.replace(/\s--workers=\S+/, ` --workers=${workers}`);
  const marker = 'playwright test';
  const idx = cmd.indexOf(marker);
  if (idx === -1) throw new Error(`adapter.testAllCmd 不含 "${marker}"：${adapter.testAllCmd}`);
  const before = cmd.slice(0, idx + marker.length);
  const flags = cmd.slice(idx + marker.length).trim().split(/\s+/).filter((t) => t.startsWith('-'));
  return `${before} ${flags.join(' ')} ${shq(spec)} --grep ${shq(grep)}`.trim();
}

function currentRef(repo) {
  try { return gitIn(repo, 'symbolic-ref --short -q HEAD').trim(); }
  catch { return gitIn(repo, 'rev-parse HEAD').trim(); }
}

function runOnce(cmd) {
  const binDir = path.join(adapter.repoAbs, 'node_modules', '.bin');
  const env = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}` };
  const t0 = performance.now();
  let ok = true; let err = '';
  try { execSync(cmd, { cwd: adapter.runAbs, env, stdio: 'pipe', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }); }
  catch (e) { ok = false; err = String(e.stderr || e.message || '').trim().slice(-400); }
  return { ms: performance.now() - t0, ok, err };
}

function main() {
  if (!fs.existsSync(adapter.repoAbs)) {
    console.error(`找不到真实项目仓库：${adapter.repoAbs}，请先运行 node prepare.mjs`);
    process.exit(1);
  }
  const cmd = buildSingleTestCmd();
  const origRef = currentRef(adapter.repoAbs);
  console.log(`项目：${adapter.name} | 原始 checkout：${origRef} | 目标 ref：${ref}`);
  console.log(`单测命令：${cmd}`);
  console.log(`重复次数：${repeats} | workers=${workers}`);

  const runs = [];
  let checkoutError = null;
  try {
    checkoutSha(adapter.repoAbs, ref);
    if (doInstall) {
      console.log('  安装依赖 ...');
      execSync(adapter.installCmd, { cwd: adapter.runAbs, stdio: 'pipe', timeout: 3600000 });
    }
    for (let i = 0; i < repeats; i++) {
      const r = runOnce(cmd);
      runs.push({ run: i + 1, ms: round2(r.ms), ok: r.ok, ...(r.err ? { error: r.err } : {}) });
      console.log(`  run ${i + 1}/${repeats}: ${round2(r.ms)} ms${r.ok ? '' : ' (FAILED)'}`);
    }
  } catch (e) {
    checkoutError = String(e.message || e).slice(0, 400);
  } finally {
    try { checkoutSha(adapter.repoAbs, origRef); }
    catch (e) { console.error(`恢复 checkout ${origRef} 失败：${e.message}`); }
  }

  if (checkoutError) {
    console.error(`checkout/measure 失败：${checkoutError}`);
    process.exit(1);
  }

  const times = runs.map((r) => r.ms);
  const med = median(times);
  const result = {
    project: adapter.name,
    ref,
    spec,
    grep,
    workers,
    repeats,
    command: cmd,
    runs_ms: times,
    all_ok: runs.every((r) => r.ok),
    median_ms: round2(med),
    iqr_ms: [round2(quantile(times, 0.25)), round2(quantile(times, 0.75))],
    mean_ms: round2(times.reduce((s, x) => s + x, 0) / times.length),
    min_ms: round2(Math.min(...times)),
    max_ms: round2(Math.max(...times)),
    T_run_one_s: +(med / 1000).toFixed(3),
    note: 'Single-test wall-clock runtime under the same non-instrumented Playwright template as T_full/T_run; used as T_run(1) in Table 4-10.',
  };

  const outDir = path.join(here, '..', '..', 'data', 'runs', RUN_ID, 'rq4_cost', 'real');
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, `${adapter.name}_single_test_runtime.json`);
  fs.writeFileSync(outFile, JSON.stringify(result, null, 2));

  console.log('\n=== 单测耗时汇总 ===');
  console.log(`原始耗时(ms)：${times.join(' / ')}`);
  console.log(`中位数：${result.median_ms} ms (${(result.median_ms / 1000).toFixed(3)} s) | IQR：${result.iqr_ms[0]}–${result.iqr_ms[1]} ms | all_ok=${result.all_ok}`);
  console.log(`已写入：${outFile}`);
}

main();
