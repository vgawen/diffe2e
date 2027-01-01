// B2 baseline: static relative-import dependency graph (file-level).
// For each transition, parse V_old source/test files with the TypeScript AST,
// build the relative import graph, and select every test whose spec import
// closure reaches the changed file (or a reverse-dependent importer of it).
// Conservative fallback to the full suite when a changed file is an entry/barrel
// (index/main/app) or the snapshot cannot be parsed/resolved.
//
// Usage: node experiments/rq1_selection/run_static_import_baseline.mjs [project ...]
// Output: data/runs/tierb_202701/rq1_selection/static_import_baseline.json
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const requireFromCore = createRequire(path.join(here, '..', '..', 'core', 'src', 'astEntities.mjs'));
const ts = requireFromCore('typescript');

const REPOS = {
  controlled: {
    repo: '/Users/gg/SourceCode/diffe2e-subject/work',
    dataset: path.resolve(here, '..', '..', 'data', 'runs', 'baseline', 'rq1_selection', 'rq1_dataset.jsonl'),
    key: 'controlled', tagMode: 'snapshots', specRoot: 'tests',
    mapChanged: (f) => (f.startsWith('src/') ? `app/public/${f}` : f),
    specFile: (id) => id.split(' > ')[0],
  },
  actual_desktop: {
    repo: '/Users/gg/SourceCode/diffe2e-external/real-projects/actual',
    dataset: path.resolve(here, '..', '..', 'data', 'runs', 'paper_fill_20261230', 'rq1_selection', 'real', 'actual_desktop_rq1.jsonl'),
    key: 'actual_desktop', tagMode: 'prev_sha', specRoot: 'packages/desktop-client/e2e',
    mapChanged: (f) => f,
    specFile: (id) => id.split(' > ')[0],
  },
};
const SRC_EXT = /\.(ts|tsx|js|jsx|mjs|cjs)$/;
const ENTRY_RE = /(^|\/)(index|main|app)\.(ts|tsx|js|jsx|mjs|cjs)$/i;

function git(repo, args, opts = {}) {
  return execFileSync('git', args, { cwd: repo, encoding: opts.encoding ?? 'utf8', maxBuffer: 256 * 1024 * 1024 });
}
function treeMap(repo, ref) {
  const raw = git(repo, ['ls-tree', '-r', '-z', ref], { encoding: 'buffer' });
  const out = new Map();
  for (const ent of raw.toString('utf8').split('\0')) {
    if (!ent) continue;
    const m = ent.match(/^\d+ blob ([0-9a-f]+)\t(.+)$/);
    if (!m) continue;
    const [, sha, p] = m;
    if (!SRC_EXT.test(p)) continue;
    if (/(^|\/)(node_modules|dist|build|coverage|__cov_test-results)\//.test(p)) continue;
    out.set(p, sha);
  }
  return out;
}
const blobCache = new Map();
function blobText(repo, sha) {
  if (!blobCache.has(sha)) blobCache.set(sha, git(repo, ['cat-file', 'blob', sha]));
  return blobCache.get(sha);
}
function parseSpecifiers(code, fileName) {
  const sf = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true,
    /\.tsx$/.test(fileName) ? ts.ScriptKind.TSX : /\.ts$/.test(fileName) ? ts.ScriptKind.TS : /\.jsx$/.test(fileName) ? ts.ScriptKind.JSX : ts.ScriptKind.JS);
  const specs = [];
  const push = (node) => { if (node && ts.isStringLiteralLike(node)) specs.push(node.text); };
  const visit = (n) => {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) push(n.moduleSpecifier);
    else if (ts.isCallExpression(n) && n.arguments.length) {
      if (n.expression.kind === ts.SyntaxKind.ImportKeyword) push(n.arguments[0]);
      else if (ts.isIdentifier(n.expression) && n.expression.text === 'require') push(n.arguments[0]);
    } else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) push(n.moduleReference.expression);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return specs.filter((s) => s.startsWith('./') || s.startsWith('../'));
}
function resolveRel(fromFile, spec, fileSet) {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  const cands = [base, ...['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].map((e) => base + e),
    ...['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].map((e) => base + '/index' + e)];
  return cands.find((c) => fileSet.has(c)) || null;
}
function buildGraph(repo, ref) {
  const files = treeMap(repo, ref);
  const fileSet = new Set(files.keys());
  const deps = new Map();
  const parseErrors = new Set();
  for (const [p, sha] of files) {
    let specs;
    try { specs = parseSpecifiers(blobText(repo, sha), p); }
    catch { parseErrors.add(p); continue; }
    const ds = new Set();
    for (const s of specs) {
      const r = resolveRel(p, s, fileSet);
      if (r) ds.add(r);
    }
    deps.set(p, ds);
  }
  const rev = new Map();
  for (const [p, ds] of deps) for (const d of ds) {
    if (!rev.has(d)) rev.set(d, new Set());
    rev.get(d).add(p);
  }
  return { files, fileSet, deps, rev, parseErrors };
}
function closure(start, adj) {
  const seen = new Set(); const stack = [start];
  while (stack.length) { const x = stack.pop(); if (seen.has(x)) continue; seen.add(x); for (const y of adj.get(x) || []) if (!seen.has(y)) stack.push(y); }
  return seen;
}
function outcomeMetric(sel, affected, fullCount) {
  const S = new Set(sel), A = new Set(affected || []);
  const hit = [...S].filter((x) => A.has(x)).length;
  return {
    selected: S.size,
    full: fullCount,
    Reduction: fullCount ? +(1 - S.size / fullCount).toFixed(4) : 0,
    Safety: A.size ? +(hit / A.size).toFixed(4) : 1,
    Precision: S.size ? +(hit / S.size).toFixed(4) : 1,
  };
}

const projectNames = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const names = projectNames.length ? projectNames : Object.keys(REPOS);
const allOut = { generated_at: new Date().toISOString(), projects: {} };
for (const name of names) {
  const cfg = REPOS[name]; if (!cfg) { console.error('unknown project', name); continue; }
  const rows = fs.readFileSync(cfg.dataset, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  // union of test ids -> spec file mapping (controlled 6, actual 34)
  const testIds = new Set();
  for (const r of rows) for (const t of [...(r.affected || []), ...(r.selected || [])]) testIds.add(t);
  const specToTests = new Map();
  for (const id of testIds) {
    const sf = cfg.specFile(id);
    if (!specToTests.has(sf)) specToTests.set(sf, []);
    specToTests.get(sf).push(id);
  }
  const outRows = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const prev = cfg.tagMode === 'snapshots' ? (i === 0 ? 'c00' : `c${String(parseInt(String(rows[i - 1].tag).slice(1), 10)).padStart(2, '0')}`) : r.prev;
    const changed = (r.changed_files || r.changed || []).map(cfg.mapChanged);
    const g = buildGraph(cfg.repo, prev);
    // reverse dependency closure from changed files
    const dependents = new Set();
    const stack = [...changed];
    while (stack.length) { const x = stack.pop(); if (dependents.has(x)) continue; dependents.add(x); for (const y of g.rev.get(x) || []) stack.push(y); }
    let fallback = false, reason = '';
    if (changed.some((f) => ENTRY_RE.test(f))) { fallback = true; reason = 'barrel/entry'; }
    if (changed.some((f) => g.parseErrors.has(f)) || [...dependents].some((f) => g.parseErrors.has(f))) { fallback = true; reason = 'parse_error'; }
    const allIds = [...testIds].sort();
    let selected = [];
    if (fallback) selected = allIds;
    else {
      for (const [specRel, ids] of specToTests) {
        const specPath = g.fileSet.has(path.posix.join(cfg.specRoot, specRel)) ? path.posix.join(cfg.specRoot, specRel)
          : [...g.fileSet].find((p) => p.endsWith('/' + specRel) || p === specRel);
        if (!specPath) { selected.push(...ids); fallback = true; reason = 'spec_missing'; continue; }
        const cl = closure(specPath, g.deps);
        if ([...cl].some((f) => dependents.has(f))) selected.push(...ids);
      }
    }
    const fullCount = r.vold_tests || r.full_suite || allIds.length;
    const met = outcomeMetric(selected, r.affected, fullCount);
    outRows.push({
      tag: r.tag || `${r.prev.slice(0, 7)}→${r.sha.slice(0, 7)}`,
      changed_files: changed, fallback, fallback_reason: reason,
      selected, ...met,
      affected_count: (r.affected || []).length,
    });
    console.log(`${cfg.key} ${outRows[outRows.length - 1].tag} changed=${changed.length} sel=${met.selected}/${fullCount} red=${met.Reduction} safe=${met.Safety} prec=${met.Precision}${fallback ? ' FALLBACK:' + reason : ''}`);
  }
  const mean = (xs) => xs.length ? +(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(4) : 0;
  allOut.projects[cfg.key] = {
    transitions: outRows.length,
    fallback_transitions: outRows.filter((x) => x.fallback).length,
    mean_Reduction: mean(outRows.map((x) => x.Reduction)),
    mean_Safety: mean(outRows.map((x) => x.Safety)),
    mean_Precision: mean(outRows.map((x) => x.Precision)),
    total_selected: outRows.reduce((a, x) => a + x.selected, 0),
    total_full: outRows.reduce((a, x) => a + x.full, 0),
    rows: outRows,
  };
}
const outDir = path.resolve(here, '..', '..', 'data', 'runs', 'tierb_202701', 'rq1_selection');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'static_import_baseline.json'), JSON.stringify(allOut, null, 2));
console.log('\nsummary:', JSON.stringify(Object.fromEntries(Object.entries(allOut.projects).map(([k, v]) => [k, { transitions: v.transitions, fallback: v.fallback_transitions, Reduction: v.mean_Reduction, Safety: v.mean_Safety, Precision: v.mean_Precision }])), null, 1));
