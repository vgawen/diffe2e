// Aggregate RQ1-RQ4 + cost into data/runs/<run>/common/aggregate.json (reads the run's result JSONs).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { wilcoxonP, cliffsDelta, mcnemar, bootstrapCI, mean } from '../core/src/stats.mjs';
import { assertWritableRun } from './lib/run.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const RUN_ID = process.env.DIFFE2E_RUN || 'baseline';
const DATA = path.join(here, '..', 'data');
const RUN_ROOT = path.join(DATA, 'runs', RUN_ID);
const RQ1 = path.join(RUN_ROOT, 'rq1_selection');
const RQ2 = path.join(RUN_ROOT, 'rq2_generation');
const RQ3 = path.join(RUN_ROOT, 'rq3_repair');
const RQ4 = path.join(RUN_ROOT, 'rq4_cost');
const COMMON = path.join(RUN_ROOT, 'common');
const ANNOT = path.join(COMMON, 'annotation');
const REPRO = path.join(RQ3, 'reprobreak');
const DIFFE2E = path.join(here, '..');
const readJ = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

function main() {
  assertWritableRun(RUN_ID);
  const dataset = fs.readFileSync(path.join(RQ1, 'rq1_dataset.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const rq1 = readJ(path.join(RQ1, 'rq1_summary.json'));
  const rq2 = readJ(path.join(RQ2, 'rq2_results.json'));
  const rq3 = readJ(path.join(RQ3, 'rq3_results.json'));
  const gate = readJ(path.join(REPRO, 'gate.json'));
  // test-code graph results (main method): table 5-1 + graph diagnosis
  let rq1Graph = null;
  try { rq1Graph = readJ(path.join(RQ1, 'rq1_graph.json')); } catch { /* run run_graph_selection.mjs first */ }

  // RQ4 cost / efficiency
  const totalFull = dataset.reduce((s, r) => s + r.full_suite, 0);
  const totalSel = dataset.reduce((s, r) => s + r.selected_count, 0);
  const execSaving = +(1 - totalSel / totalFull).toFixed(4);

  // RQ1 significance highlights
  const get = (m, k) => dataset.map((r) => r.metrics[m][k]);
  const sig = {};
  for (const b of ['retest_all', 'random_k', 'static_heuristic']) {
    const red = wilcoxonP(dataset.map((r) => [r.metrics.ours.Reduction, r.metrics[b].Reduction]));
    const saf = wilcoxonP(dataset.map((r) => [r.metrics.ours.Safety, r.metrics[b].Safety]));
    let bb = 0, cc = 0;
    for (const r of dataset) { const o = r.metrics.ours.Safety === 1, x = r.metrics[b].Safety === 1; if (o && !x) bb++; else if (!o && x) cc++; }
    sig[b] = {
      red_p: red.p, red_delta: cliffsDelta(get('ours', 'Reduction'), get(b, 'Reduction')),
      saf_p: saf.p, saf_delta: cliffsDelta(get('ours', 'Safety'), get(b, 'Safety')),
      mcnemar: mcnemar(bb, cc),
    };
  }
  const ci = {
    Reduction: bootstrapCI(get('ours', 'Reduction'), mean, 2000, 42),
    Safety: bootstrapCI(get('ours', 'Safety'), mean, 2000, 42),
    Precision: bootstrapCI(get('ours', 'Precision'), mean, 2000, 42),
  };

  const agg = { rq1: rq1.summary, rq1_n: rq1.n, sig, ci, rq2, rq3: { n: rq3.n, repaired: rq3.repaired },
    rq4: { totalFull, totalSel, execSaving }, gate };
  const realDir = path.join(RQ4, 'real');
  const rq1RealDir = path.join(RQ1, 'real');
  const rq4Files = fs.existsSync(realDir)
    ? fs.readdirSync(realDir).filter((f) => f.endsWith('_rq4.json')).sort() : [];
  const rq4Real = rq4Files.map((f) => readJ(path.join(realDir, f)));
  agg.rq4.real = rq4Real;
  const rq4BatchFiles = fs.existsSync(realDir)
    ? fs.readdirSync(realDir).filter((f) => f.endsWith('_rq4_batch.json')).sort() : [];
  const rq4Batch = rq4BatchFiles.map((f) => readJ(path.join(realDir, f)));
  agg.rq4.batch = rq4Batch;
  const llmCostPath = path.join(RQ4, 'llm_cost.json');
  const llmCost = fs.existsSync(llmCostPath) ? readJ(llmCostPath) : null;
  if (llmCost) agg.llm_cost = llmCost;
  if (rq1Graph) {
    agg.rq1_graph = rq1Graph.summary;
    agg.rq1_graph_note = 'four-layer attribution over test-code graph (main method, table 5-1); file-level dual is the ablation in table 5-1a';
  }

  // ---- 补齐其余结果块的摘要（只放摘要 + source，不放逐条明细） ----
  const readOpt = (f) => (fs.existsSync(f) ? readJ(f) : null);
  const pick = (o, keys) => (o ? Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]])) : null);

  // RQ1 真实项目（actual_desktop 9 / mermaid_live 5 为表 5-4；tldraw_examples 12 为独立批）
  if (fs.existsSync(rq1RealDir)) {
    const rq1Real = fs.readdirSync(rq1RealDir).filter((f) => f.endsWith('_rq1.json')).sort().map((f) => {
      const file = path.join(rq1RealDir, f);
      const j = readJ(file);
      return { project: j.project, n: j.n, summary: j.summary, source: path.relative(DIFFE2E, file) };
    });
    agg.rq1_real = rq1Real;
    agg.rq1_real_note = 'actual_desktop(9)+mermaid_live(5) 为表 5-4；tldraw_examples(12) 为独立批，仅用于 50 过渡逐例等价';
  }

  // RQ2 三种口径并列（主 n=3、扩样一 n=8、扩样二 n=10）
  const new5Path = path.join(RQ2, 'batches', 'new5_v2_20261108', 'rq2_new5_v2_results.json');
  const new10Path = path.join(RQ2, 'batches', 'new10_20261108', 'rq2_new10_combined.json');
  const new5 = readOpt(new5Path);
  const new10 = readOpt(new10Path);
  agg.rq2_scopes = {
    note: '三种口径并列不合并：main n=3（主 24 过渡历史）；expansion1 n=8（主 3 + x01–x05，v2 算子，复用主实验用例）；expansion2 n=10（x01–x05 + y01–y05，不含主 3 缺口，summary 为 v2 五类算子）',
    main: {
      n: rq2.summary?.diff?.n ?? rq2.rows?.length ?? null,
      provider: rq2.provider,
      summary: rq2.summary,
      source: path.relative(DIFFE2E, path.join(RQ2, 'rq2_results.json')),
    },
    expansion1: new5 ? {
      n: new5.summary?.v2?.diff?.n ?? null,
      operator_version: 'v2',
      environment: new5.environment || null,
      summary: new5.summary?.v2 || null,
      source: path.relative(DIFFE2E, new5Path),
    } : null,
    expansion2: new10 ? {
      n: new10.summary?.diff?.n ?? null,
      sample: new10.sample || null,
      operator_set: new10.operator_set || null,
      environment: new10.environment || null,
      summary: new10.summary,
      source: path.relative(DIFFE2E, new10Path),
    } : null,
  };

  // RQ3 ReproBreak：离线刻画 / 端到端主批 / v2 改进 / pro90 模型对照
  const pOffline = path.join(REPRO, 'reprobreak.json');
  const pE2e = path.join(REPRO, 'reprobreak_e2e.json');
  const pV2 = path.join(REPRO, 'reprobreak_e2e_v2.json');
  const pPro = path.join(REPRO, 'reprobreak_e2e_pro90.json');
  const pCmp = path.join(REPRO, 'reprobreak_pro90_compare.json');
  const rbOffline = readOpt(pOffline);
  const rbE2e = readOpt(pE2e);
  const rbV2 = readOpt(pV2);
  const rbPro = readOpt(pPro);
  const rbCmp = readOpt(pCmp);
  if (rbOffline || rbE2e || rbV2 || rbPro || rbCmp) {
    agg.rq3_reprobreak = {
      offline: rbOffline ? {
        ...pick(rbOffline, ['n', 'framework', 'locator_type', 'category', 'addressable', 'repair_rewriter']),
        source: path.relative(DIFFE2E, pOffline),
      } : null,
      e2e_main: rbE2e ? {
        ...pick(rbE2e, ['provider', 'n', 'skipped', 'leakage_free', 'partial', 'rule_rate', 'llm_rate', 'app_signal_subset', 'llm_errors']),
        source: path.relative(DIFFE2E, pE2e),
      } : null,
      e2e_v2: rbV2 ? {
        ...pick(rbV2, ['provider', 'n', 'skipped', 'leakage_free', 'partial', 'rule_rate', 'llm_rate', 'rule_rate_sem', 'llm_rate_sem', 'sem_subset_n', 'app_signal_subset', 'llm_errors']),
        source: path.relative(DIFFE2E, pV2),
      } : null,
      e2e_pro90: rbPro ? {
        ...pick(rbPro, ['provider', 'model', 'subset', 'n', 'rule_rate', 'llm_rate', 'rule_rate_sem', 'llm_rate_sem', 'sem_subset_n', 'llm_errors']),
        source: path.relative(DIFFE2E, pPro),
      } : null,
      pro90_compare: rbCmp ? {
        ...pick(rbCmp, ['flash', 'pro', 'intersection_n', 'flash_on_intersection', 'pro_on_intersection', 'mcnemar', 'only_flash', 'only_pro']),
        source: path.relative(DIFFE2E, pCmp),
      } : null,
    };
  }

  // 人工一致性校准：RQ2 真实 30 条、RQ3 主批 40 条、RQ3 独立扩展批 40 条
  const pAnnRq2 = path.join(ANNOT, 'rq2_real_to_annotate_annotation.json');
  const pAnnRq3 = path.join(ANNOT, 'rq3_staleness_annotation.json');
  const pExpMetrics = path.join(COMMON, 'batches', 'expansion_20261108', 'rq3', 'rq3_expansion_metrics.json');
  const pExpTriage = path.join(COMMON, 'batches', 'expansion_20261108', 'rq3', 'rq3_expansion_triage.json');
  const pExpAnn = path.join(COMMON, 'batches', 'expansion_20261108', 'rq3', 'rq3_expansion_staleness_annotation.json');
  const annRq2 = readOpt(pAnnRq2);
  const annRq3 = readOpt(pAnnRq3);
  const expMetrics = readOpt(pExpMetrics);
  const expTriage = readOpt(pExpTriage);
  const expAnn = readOpt(pExpAnn);
  if (annRq2 || annRq3 || expMetrics || expAnn) {
    agg.annotation = {
      rq2_real: annRq2 ? {
        ...pick(annRq2, ['n', 'po', 'pe', 'kappa', 'confusion', 'first_distribution', 'second_distribution', 'semantic_validity', 'first_source', 'first_source_note', 'missing_first', 'by_arm']),
        source: path.relative(DIFFE2E, pAnnRq2),
      } : null,
      rq3_main: annRq3 ? {
        ...pick(annRq3, ['n', 'po', 'confusion', 'disagreements', 'first_distribution', 'second_distribution', 'kappa', 'kappa_reported', 'kappa_reason', 'first_source', 'first_source_note', 'missing_first']),
        source: path.relative(DIFFE2E, pAnnRq3),
      } : null,
      rq3_expansion: (expMetrics || expAnn) ? {
        n: expAnn?.n ?? expMetrics?.n ?? null,
        main_n: expMetrics?.main_n ?? null,
        expansion_triage_distribution: expMetrics?.expansion_triage_distribution || null,
        expansion_triage_by_repo: expMetrics?.expansion_triage_by_repo || null,
        overlap_with_main: expMetrics?.overlap_with_main ?? null,
        triage_distribution: expTriage?.distribution || null,
        po: expAnn?.po ?? null,
        pe: expAnn?.pe ?? null,
        kappa: expAnn?.kappa ?? null,
        ac1: expAnn?.ac1 ?? null,
        confusion: expAnn?.confusion || null,
        disagreements: expAnn?.disagreements || null,
        first_distribution: expAnn?.first_distribution || null,
        second_distribution: expAnn?.second_distribution || null,
        final_distribution: expAnn?.final_distribution || null,
        final_agreement: expAnn?.final_agreement || null,
        first_source: expAnn?.first_source || null,
        first_source_note: expAnn?.first_source_note || null,
        second_source_file: expAnn?.second_source_file || null,
        note: '独立扩展批仅做分布稳定性复核；第一列为管线分诊，第二列为人工盲评，3 条分歧经第三人先盲后明仲裁；不并入主批表 5-8、不拼 n=80、不合并 κ/p',
        source: expAnn ? path.relative(DIFFE2E, pExpAnn) : path.relative(DIFFE2E, pExpMetrics),
        metrics_source: expMetrics ? path.relative(DIFFE2E, pExpMetrics) : null,
      } : null,
    };
  }

  fs.mkdirSync(COMMON, { recursive: true });
  fs.writeFileSync(path.join(COMMON, 'aggregate.json'), JSON.stringify(agg, null, 2));
  console.log(`wrote ${path.relative(DIFFE2E, path.join(COMMON, 'aggregate.json'))}`);
  const rq2Exec = rq2.summary && rq2.summary.diff ? rq2.summary.diff.execRate : rq2.execRate;
  console.log(`RQ1 ours Red=${rq1.summary.ours.Reduction} Safe=${rq1.summary.ours.Safety} | RQ2 diff exec=${rq2Exec} | RQ3 fix=${rq3.repaired}/${rq3.n} | RQ4 saving=${(execSaving * 100).toFixed(1)}%`);
}

main();
