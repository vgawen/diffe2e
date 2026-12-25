// Cross-project real RQ1 statistics.
// Merges every data/runs/<run>/rq1_selection/real/*_rq1.jsonl, computes mean +
// bootstrap 95% CI for Reduction/Safety/Precision per method
// (coverage_only/uidiff_only/dual), and a Wilcoxon test of dual vs coverage_only.
// Writes data/runs/<run>/rq1_selection/real/real_rq1_stats.md. Gracefully reports
// if no real data exists yet.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootstrapCI, mean, wilcoxonP } from '../../core/src/stats.mjs';
import { assertWritableRun } from '../lib/run.mjs';

const RUN_ID = process.env.DIFFE2E_RUN || 'baseline';

const here = path.dirname(fileURLToPath(import.meta.url));
const REAL = path.join(here, '..', '..', 'data', 'runs', RUN_ID, 'rq1_selection', 'real');
const METHODS = ['coverage_only', 'uidiff_only', 'dual'];
const KS = ['Reduction', 'Safety', 'Precision'];

function loadRows() {
  if (!fs.existsSync(REAL)) return [];
  const rows = [];
  for (const f of fs.readdirSync(REAL)) {
    if (!f.endsWith('_rq1.jsonl')) continue;
    const proj = f.replace('_rq1.jsonl', '');
    for (const line of fs.readFileSync(path.join(REAL, f), 'utf8').trim().split('\n').filter(Boolean)) {
      try { rows.push({ proj, ...JSON.parse(line) }); } catch { /* skip */ }
    }
  }
  return rows;
}

function main() {
  assertWritableRun(RUN_ID);
  const rows = loadRows();
  const L = [`# 真实项目 RQ1 跨项目统计`, ''];
  if (!rows.length) {
    L.push('STATUS: 无真实数据。');
    L.push('');
    L.push('运行 `node experiments/real-adapters/run_rq1_real.mjs <adapter.json> [N]` 产出 `data/runs/<run>/rq1_selection/real/<proj>_rq1.jsonl` 后再执行本脚本。');
    if (process.env.WRITE_REPORTS === '1') fs.writeFileSync(path.join(REAL, 'real_rq1_stats.md'), L.join('\n') + '\n');
    console.log('analyze_real: no real RQ1 data yet (run run_rq1_real.mjs first).');
    return;
  }

  const projs = [...new Set(rows.map((r) => r.proj))];
  L.push(`项目：${projs.join('、')}；总过渡数 n=${rows.length}。`, '');
  const get = (m, k) => rows.map((r) => r.metrics[m][k]);

  L.push('## 各方法均值 + bootstrap 95% CI');
  L.push('| method | metric | mean | 95% CI |', '|---|---|---|---|');
  for (const m of METHODS) {
    for (const k of KS) {
      const ci = bootstrapCI(get(m, k), mean, 2000, 42);
      L.push(`| ${m} | ${k} | ${ci.point} | ${ci.lo}–${ci.hi} |`);
    }
  }

  L.push('', '## dual vs coverage_only（Wilcoxon signed-rank）');
  L.push('| metric | z | p |', '|---|---|---|');
  for (const k of KS) {
    const pairs = rows.map((r) => [r.metrics.dual[k], r.metrics.coverage_only[k]]);
    const w = wilcoxonP(pairs);
    L.push(`| ${k} | ${w.z} | ${w.p} |`);
  }

  L.push('', '## 按项目');
  L.push('| project | n | dual Reduction | dual Safety | dual Precision |', '|---|---|---|---|---|');
  for (const p of projs) {
    const rs = rows.filter((r) => r.proj === p);
    const md = (k) => mean(rs.map((r) => r.metrics.dual[k])).toFixed(4);
    L.push(`| ${p} | ${rs.length} | ${md('Reduction')} | ${md('Safety')} | ${md('Precision')} |`);
  }

  if (process.env.WRITE_REPORTS === '1') fs.writeFileSync(path.join(REAL, 'real_rq1_stats.md'), L.join('\n') + '\n');
  console.log(L.join('\n'));
}

main();
