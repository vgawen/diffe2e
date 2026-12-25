// RQ1 statistics from data/runs/<run>/rq1_selection/rq1_dataset.jsonl.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { wilcoxonP, cliffsDelta, mcnemar, bootstrapCI, mean } from '../../core/src/stats.mjs';
import { assertWritableRun } from '../lib/run.mjs';

const RUN_ID = process.env.DIFFE2E_RUN || 'baseline';

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(here, '..', '..', 'data', 'runs', RUN_ID, 'rq1_selection');

function load() {
  return fs.readFileSync(path.join(OUT, 'rq1_dataset.jsonl'), 'utf8')
    .trim().split('\n').map((l) => JSON.parse(l));
}

const BASES = ['retest_all', 'random_k', 'static_heuristic'];

function main() {
  assertWritableRun(RUN_ID);
  const rows = load();
  const get = (m, k) => rows.map((r) => r.metrics[m][k]);

  const lines = [`# RQ1 Statistics (n=${rows.length} commit transitions)`, ''];

  // bootstrap CI for ours
  lines.push('## Ours: bootstrap 95% CI');
  for (const k of ['Reduction', 'Safety', 'Precision']) {
    const ci = bootstrapCI(get('ours', k), mean, 2000, 42);
    lines.push(`- ${k}: ${ci.point} (95% CI ${ci.lo}–${ci.hi})`);
  }

  // ours vs baselines
  lines.push('', '## Ours vs baselines');
  lines.push('| comparison | metric | Wilcoxon z | p | Cliff δ |', '|---|---|---|---|---|');
  for (const b of BASES) {
    for (const k of ['Reduction', 'Safety']) {
      const pairs = rows.map((r) => [r.metrics.ours[k], r.metrics[b][k]]);
      const w = wilcoxonP(pairs);
      const d = cliffsDelta(get('ours', k), get(b, k));
      lines.push(`| ours vs ${b} | ${k} | ${w.z} | ${w.p} | ${d} |`);
    }
  }

  // McNemar on "safe" (Safety==1) outcome
  lines.push('', '## McNemar on per-commit safety (漏选=0)');
  lines.push('| comparison | b (ours safe, base unsafe) | c (ours unsafe, base safe) | chi2 |', '|---|---|---|---|');
  for (const b of BASES) {
    let bb = 0, cc = 0;
    for (const r of rows) {
      const oSafe = r.metrics.ours.Safety === 1, xSafe = r.metrics[b].Safety === 1;
      if (oSafe && !xSafe) bb++; else if (!oSafe && xSafe) cc++;
    }
    lines.push(`| ours vs ${b} | ${bb} | ${cc} | ${mcnemar(bb, cc).chi2} |`);
  }

  // signal ablation: coverage-only vs uidiff-only vs dual
  lines.push('', '## Signal ablation (coverage-only / uidiff-only / dual)');
  lines.push('| variant | mean Reduction | mean Safety | mean Precision | safe commits |', '|---|---|---|---|---|');
  for (const v of ['coverage_only', 'uidiff_only', 'dual']) {
    const safe = rows.filter((r) => r.metrics[v].Safety === 1).length;
    lines.push(`| ${v} | ${mean(get(v, 'Reduction')).toFixed(3)} | ${mean(get(v, 'Safety')).toFixed(3)} | ` +
      `${mean(get(v, 'Precision')).toFixed(3)} | ${safe}/${rows.length} |`);
  }
  const uiHit = rows.filter((r) => r.ui_selected && r.ui_selected.length).length;
  lines.push('', `UI 信号在 ${uiHit}/${rows.length} 个过渡上触发选择（其余无 UI-locator 变更）。`,
    '结论：在文件粒度主体上覆盖映射已是安全主干，UI 信号精确但单用会漏选逻辑/路由变更；',
    'UI 信号的增益主要体现在覆盖粒度过粗的单组件应用（见 1.6 语义界面差分动态实测）。');

  // by change type
  lines.push('', '## By change type (ours)');
  lines.push('| type | n | mean Reduction | mean Safety | mean Precision |', '|---|---|---|---|---|');
  const byType = {};
  for (const r of rows) (byType[r.type] ||= []).push(r);
  for (const [t, rs] of Object.entries(byType)) {
    lines.push(`| ${t} | ${rs.length} | ${mean(rs.map((r) => r.metrics.ours.Reduction)).toFixed(3)} | ` +
      `${mean(rs.map((r) => r.metrics.ours.Safety)).toFixed(3)} | ${mean(rs.map((r) => r.metrics.ours.Precision)).toFixed(3)} |`);
  }

  if (process.env.WRITE_REPORTS === '1') fs.writeFileSync(path.join(OUT, 'rq1_stats.md'), lines.join('\n') + '\n');

  console.log(lines.join('\n'));
}

main();
