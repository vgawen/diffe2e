// Stratified evaluation of change-characteristic layers (supplement P0).
// Reads existing RQ1 / layer outputs (no re-running tests) and joins each
// transition with AST-derived change features from the target commit:
//   - changed files, number of defined functions per changed file
//   - change-type labels (controlled dataset) / heuristic labels (real projects)
// Outputs:
//   data/runs/tierb_202701/rq1_selection/stratified_eval.json
//   data/runs/tierb_202701/rq1_selection/stratified_eval.md
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { functionNamesFromSource } from '../../core/src/covinject.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const PAPER_RUN = path.join(ROOT, 'data', 'runs', 'paper_fill_20261230', 'rq1_selection');
const TIERB_RUN = path.join(ROOT, 'data', 'runs', 'tierb_202701', 'rq1_selection');
const SUBJECT = path.resolve(ROOT, '..', 'diffe2e-subject', 'work');
const EXT = path.resolve(ROOT, '..', 'diffe2e-external', 'real-projects');
const OUT = path.join(TIERB_RUN, 'stratified_eval.json');
const OUT_MD = path.join(TIERB_RUN, 'stratified_eval.md');

const readJsonl = (p) => fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const show = (repo, ref, file) => {
  try { return execFileSync('git', ['show', `${ref}:${file}`], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch { return ''; }
};
const countFns = (code, file) => {
  if (!code) return 0;
  if (/\.(svelte|vue)$/.test(file)) {
    const m = code.match(/\b(?:function\s+\w+|const\s+\w+\s*=\s*(?:async\s*)?\(|let\s+\w+\s*=\s*(?:async\s*)?\()/g) || [];
    return m.length;
  }
  try { return functionNamesFromSource(code, file).length; } catch { return 0; }
};
const diffStats = (repo, prev, sha, file) => {
  try {
    const out = execFileSync('git', ['diff', '--numstat', prev, sha, '--', file], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (!out) return { added: 0, deleted: 0 };
    const [a, d] = out.split('\t');
    return { added: Number(a) || 0, deleted: Number(d) || 0 };
  } catch { return { added: 0, deleted: 0 }; }
};

const featureFor = (repo, prev, sha, files) => {
  const perFile = files.map((f) => {
    const code = show(repo, sha, f);
    const fns = countFns(code, f);
    const ds = diffStats(repo, prev, sha, f);
    return { file: f, functions: fns, added: ds.added, deleted: ds.deleted };
  });
  const maxFns = perFile.reduce((m, x) => Math.max(m, x.functions), 0);
  const sumFns = perFile.reduce((s, x) => s + x.functions, 0);
  let stratum = 'unknown';
  if (perFile.length === 0) stratum = 'no_src_file';
  else if (maxFns <= 1) stratum = 'leaf_single_function';
  else if (maxFns <= 4) stratum = 'small_multi_function';
  else stratum = 'multi_function_shared';
  return { changed_files: files, per_file: perFile, max_functions_per_file: maxFns, sum_functions: sumFns, stratum };
};

const rows = [];

// ---- controlled c00..c24 ----
{
  const ds = readJsonl(path.join(PAPER_RUN, 'rq1_dataset.jsonl'));
  const abl = JSON.parse(fs.readFileSync(path.join(PAPER_RUN, 'ablation_layers.json'), 'utf8'));
  const byTag = (k) => Object.fromEntries((abl.perVariant?.[k] || []).map((r) => [r.tag, r]));
  const L0 = byTag('L0_file'), L1 = byTag('L1_fn_only'), L4 = byTag('L4_full');
  for (const r of ds) {
    const idx = Number(String(r.tag).slice(1));
    const prev = `c${String(idx - 1).padStart(2, '0')}`;
    const feat = featureFor(SUBJECT, prev, r.tag, r.changed_files || []);
    const l0 = L0[r.tag], l1 = L1[r.tag], l4 = L4[r.tag];
    rows.push({
      project: 'controlled', id: r.tag, prev, sha: r.tag,
      changed_files: r.changed_files || [],
      controlled_type: r.type,
      ...feat,
      full: r.full_suite,
      file_selected: l0?.selected ?? null, file_reduction: l0?.reduction ?? null,
      fn_only_selected: l1?.selected ?? null, fn_only_reduction: l1?.reduction ?? null,
      file_tests: l0?.selected ?? null, fn_tests: l1?.selected ?? null,
      graph_selected: l4?.selected ?? null, graph_reduction: l4?.reduction ?? null,
      graph_safety_cov: l4?.safety_cov ?? null,
      affected: r.affected_count,
      fallback: l4?.fallback_triggered ?? false,
    });
  }
}

// ---- real projects ----
const realSpecs = [
  { name: 'actual_desktop', repo: path.join(EXT, 'actual'), rq1Dir: path.join(PAPER_RUN, 'real'), graphDir: path.join(PAPER_RUN, 'real'), layersDir: path.join(PAPER_RUN, 'real') },
  { name: 'koenig_lexical', repo: path.join(EXT, 'koenig'), rq1Dir: path.join(TIERB_RUN, 'real'), graphDir: path.join(TIERB_RUN, 'real'), layersDir: path.join(TIERB_RUN, 'real') },
  { name: 'mermaid_live', repo: path.join(EXT, 'mermaid-live-editor'), rq1Dir: path.join(PAPER_RUN, 'real'), graphDir: path.join(PAPER_RUN, 'real'), layersDir: null },
  { name: 'tldraw_examples', repo: path.join(EXT, 'tldraw'), rq1Dir: path.join(PAPER_RUN, 'real'), graphDir: path.join(PAPER_RUN, 'real'), layersDir: null },
];
for (const spec of realSpecs) {
  const rq1Path = path.join(spec.rq1Dir, `${spec.name}_rq1.jsonl`);
  if (!fs.existsSync(rq1Path)) { console.error('missing', rq1Path); continue; }
  const rq1 = readJsonl(rq1Path);
  const graphPath = path.join(spec.graphDir, `${spec.name}_rq1_graph.jsonl`);
  const graph = fs.existsSync(graphPath) ? readJsonl(graphPath) : [];
  const layersPath = spec.layersDir ? path.join(spec.layersDir, `${spec.name}_rq1_layers.jsonl`) : null;
  const layers = layersPath && fs.existsSync(layersPath) ? readJsonl(layersPath) : [];
  for (let i = 0; i < rq1.length; i++) {
    const r = rq1[i];
    const g = graph[i] || null;
    const ly = layers[i] || null;
    const files = r.changed || [];
    const feat = featureFor(spec.repo, r.prev, r.sha, files);
    const l0 = ly?.variants?.L0_file, l4 = ly?.variants?.L4_full, l1 = ly?.variants?.L1_fn_only;
    rows.push({
      project: spec.name, id: `${String(r.prev).slice(0, 7)}→${String(r.sha).slice(0, 7)}`,
      prev: r.prev, sha: r.sha,
      changed_files: files,
      ...feat,
      full: r.vold_tests,
      // coverage baseline is the original coverage_only selection; graph is graph row
      // (actual/koenig layers L0/L4 available; mermaid/tldraw use graph jsonl)
      file_selected: l0?.selected ?? g?.cov_only?.selected ?? null,
      file_reduction: l0?.Reduction ?? g?.cov_only?.Reduction ?? null,
      fn_only_selected: l1?.selected ?? null,
      fn_only_reduction: l1?.Reduction ?? null,
      file_tests: l0?.selected ?? null,
      fn_tests: l1?.selected ?? null,
      graph_selected: l4?.selected ?? g?.graph?.selected ?? null,
      graph_reduction: l4?.Reduction ?? g?.graph?.Reduction ?? null,
      graph_safety_cov: l4?.Safety_cov ?? g?.graph?.Safety ?? null,
      affected: r.metrics?.dual?.affected_count ?? (r.affected || []).length,
      fallback: l4?.fallbackTriggered ?? false,
    });
  }
}

// ---- T_file / T_fn and mechanism group (only for projects with layer rows) ----
for (const r of rows) {
  if (typeof r.file_tests === 'number' && typeof r.fn_tests === 'number') {
    r.t_file = r.file_tests;
    r.t_fn = r.fn_tests;
    r.t_gap = r.t_file - r.t_fn;
    r.t_ratio = r.t_file ? +(r.t_fn / r.t_file).toFixed(4) : null;
    r.mechanism_group = r.t_gap > 0 ? 'spread_positive' : (r.t_gap === 0 ? 'overlap_equal' : 'fn_gt_file');
  } else {
    r.t_file = null; r.t_fn = null; r.t_gap = null; r.t_ratio = null; r.mechanism_group = 'unavailable';
  }
}

// ---- aggregate ----
const stratumOrder = ['leaf_single_function', 'small_multi_function', 'multi_function_shared', 'unknown', 'no_src_file'];
const agg = (list) => {
  const n = list.length;
  if (!n) return null;
  const avg = (k) => {
    const v = list.map((x) => x[k]).filter((x) => typeof x === 'number');
    return v.length ? +(v.reduce((a, b) => a + b, 0) / v.length).toFixed(4) : null;
  };
  const sum = (k) => list.reduce((s, x) => s + (typeof x[k] === 'number' ? x[k] : 0), 0);
  const totalFull = list.reduce((s, x) => s + (typeof x.full === 'number' ? x.full : 0), 0);
  return {
    n,
    total_full: totalFull,
    avg_full: avg('full'),
    avg_file_reduction: avg('file_reduction'),
    avg_graph_reduction: avg('graph_reduction'),
    avg_gain_graph_vs_file: (() => {
      const v = list.filter((x) => typeof x.file_reduction === 'number' && typeof x.graph_reduction === 'number')
        .map((x) => x.graph_reduction - x.file_reduction);
      return v.length ? +(v.reduce((a, b) => a + b, 0) / v.length).toFixed(4) : null;
    })(),
    avg_safety_cov: avg('graph_safety_cov'),
    avg_t_file: avg('t_file'),
    avg_t_fn: avg('t_fn'),
    avg_t_gap: avg('t_gap'),
    avg_t_ratio: avg('t_ratio'),
    fallback_transitions: list.filter((x) => x.fallback).length,
  };
};
const projects = [...new Set(rows.map((r) => r.project))];
const byProject = {};
for (const p of projects) {
  const pr = rows.filter((r) => r.project === p);
  const strata = {};
  for (const s of stratumOrder) {
    const list = pr.filter((r) => r.stratum === s);
    if (list.length) strata[s] = agg(list);
  }
  const byMechanism = {};
  for (const g of ['spread_positive', 'overlap_equal', 'fn_gt_file']) {
    const list = pr.filter((r) => r.mechanism_group === g);
    if (list.length) byMechanism[g] = agg(list);
  }
  byProject[p] = { n: pr.length, strata, by_mechanism_group: byMechanism, transitions: pr };
  if (p === 'controlled') {
    const byType = {};
    for (const t of [...new Set(pr.map((r) => r.controlled_type).filter(Boolean))]) {
      byType[t] = agg(pr.filter((r) => r.controlled_type === t));
    }
    byProject[p].by_controlled_type = byType;
  }
}
const out = {
  generated_at: new Date().toISOString(),
  definition: {
    strata: {
      leaf_single_function: 'changed file defines <=1 named function (max over changed files)',
      small_multi_function: '2..4 named functions',
      multi_function_shared: '>=5 named functions',
    },
    note: 'function counts are AST-defined functions in the target commit; controlled rows use known dataset types; real rows are classified by changed-file function counts.',
  },
  by_project: byProject,
};
fs.writeFileSync(OUT, JSON.stringify(out, null, 2));

const lines = ['# Stratified change-characteristic evaluation', '', `generated: ${out.generated_at}`, ''];
for (const p of projects) {
  lines.push(`## ${p}`, '', '| stratum | n | avg full | file reduction | graph reduction | gain (graph-file) | Safety_cov | fallback |', '|---|---:|---:|---:|---:|---:|---:|---:|');
  for (const [s, a] of Object.entries(byProject[p].strata)) {
    lines.push(`| ${s} | ${a.n} | ${a.avg_full} | ${a.avg_file_reduction} | ${a.avg_graph_reduction} | ${a.avg_gain_graph_vs_file} | ${a.avg_safety_cov} | ${a.fallback_transitions} |`);
  }
  if (Object.keys(byProject[p].by_mechanism_group).length) {
    lines.push('', '| T_file/T_fn group | n | avg T_file | avg T_fn | file reduction | graph reduction | gain | Safety_cov |', '|---|---:|---:|---:|---:|---:|---:|---:|');
    for (const [g, a] of Object.entries(byProject[p].by_mechanism_group)) {
      lines.push(`| ${g} | ${a.n} | ${a.avg_t_file} | ${a.avg_t_fn} | ${a.avg_file_reduction} | ${a.avg_graph_reduction} | ${a.avg_gain_graph_vs_file} | ${a.avg_safety_cov} |`);
    }
  }
  if (p === 'controlled') {
    lines.push('', '| controlled type | n | avg full | file reduction | graph reduction | gain |', '|---|---:|---:|---:|---:|---:|');
    for (const [t, a] of Object.entries(byProject[p].by_controlled_type)) {
      lines.push(`| ${t} | ${a.n} | ${a.avg_full} | ${a.avg_file_reduction} | ${a.avg_graph_reduction} | ${a.avg_gain_graph_vs_file} |`);
    }
  }
  lines.push('');
}
fs.writeFileSync(OUT_MD, lines.join('\n'));
console.log(lines.join('\n'));
console.log('\nwrote', OUT, OUT_MD);
