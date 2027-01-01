// Package-level affected selection baseline (Nx/Turborepo-style approximation).
// Given the changed files of each transition and the workspace package graph at
// the target commit, selects every test of the test package when a changed file
// belongs to the test package itself or to one of its workspace dependencies.
//
// Output: data/runs/tierb_202701/rq1_selection/package_level_baseline.json
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const OUT = path.join(ROOT, 'data', 'runs', 'tierb_202701', 'rq1_selection', 'package_level_baseline.json');
const readJsonl = (p) => fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const git = (repo, args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const show = (repo, sha, file) => { try { return git(repo, ['show', `${sha}:${file}`]); } catch { return ''; } };

function packagesAt(repo, sha) {
  const files = git(repo, ['ls-tree', '-r', '--name-only', sha]).split('\n').filter(Boolean);
  const pkgFiles = files.filter((f) => f === 'package.json' || f.endsWith('/package.json')).filter((f) => !f.includes('node_modules/'));
  const pkgs = [];
  for (const pf of pkgFiles) {
    try {
      const j = JSON.parse(show(repo, sha, pf) || '{}');
      const dir = pf === 'package.json' ? '' : pf.slice(0, -'/package.json'.length);
      if (j.name) pkgs.push({ dir, name: j.name, deps: { ...(j.dependencies || {}), ...(j.devDependencies || {}), ...(j.peerDependencies || {}) } });
    } catch {}
  }
  return pkgs;
}
function packageFor(pkgs, file) {
  let best = null;
  for (const p of pkgs) {
    if (p.dir === '' || file === p.dir || file.startsWith(p.dir + '/')) {
      if (!best || p.dir.length > best.dir.length) best = p;
    }
  }
  return best;
}
function testPackage(pkgs, adapter) {
  const runRel = adapter.runDir || adapter.runRel || '';
  return pkgs.find((p) => p.dir === runRel) || pkgs.find((p) => p.dir === '') || null;
}
function dependsOn(pkgs, fromName, targetName) {
  const byName = new Map(pkgs.map((p) => [p.name, p]));
  const seen = new Set(); const stack = [fromName];
  while (stack.length) {
    const n = stack.pop(); if (seen.has(n)) continue; seen.add(n);
    if (n === targetName) return true;
    const p = byName.get(n); if (!p) continue;
    for (const d of Object.keys(p.deps)) stack.push(d);
  }
  return false;
}

const out = { generated_at: new Date().toISOString(), definition: 'Nx/Turborepo-style package-level affected approximation: select all tests in the test package if any changed file belongs to the test package or its transitive workspace dependencies.', projects: {} };

const real = [
  { name: 'actual_desktop', adapter: 'actual_desktop.json', repo: path.resolve(ROOT, '..', 'diffe2e-external', 'real-projects', 'actual'), dataDir: path.join(ROOT, 'data', 'runs', 'paper_fill_20261230', 'rq1_selection', 'real') },
  { name: 'mermaid_live', adapter: 'mermaid_live.json', repo: path.resolve(ROOT, '..', 'diffe2e-external', 'real-projects', 'mermaid-live-editor'), dataDir: path.join(ROOT, 'data', 'runs', 'paper_fill_20261230', 'rq1_selection', 'real') },
  { name: 'tldraw_examples', adapter: 'tldraw.json', repo: path.resolve(ROOT, '..', 'diffe2e-external', 'real-projects', 'tldraw'), dataDir: path.join(ROOT, 'data', 'runs', 'paper_fill_20261230', 'rq1_selection', 'real') },
  { name: 'koenig_lexical', adapter: 'koenig_lexical.json', repo: path.resolve(ROOT, '..', 'diffe2e-external', 'real-projects', 'koenig'), dataDir: path.join(ROOT, 'data', 'runs', 'tierb_202701', 'rq1_selection', 'real') },
];
for (const spec of real) {
  const adapter = JSON.parse(fs.readFileSync(path.join(ROOT, 'experiments', 'real-adapters', 'adapters', spec.adapter), 'utf8'));
  const p = path.join(spec.dataDir, `${spec.name}_rq1.jsonl`);
  if (!fs.existsSync(p)) continue;
  const rows = readJsonl(p);
  const transitions = [];
  for (const r of rows) {
    const pkgs = packagesAt(spec.repo, r.sha);
    const testPkg = testPackage(pkgs, adapter);
    const changed = r.changed || [];
    let selects = false; const details = [];
    for (const f of changed) {
      const cp = packageFor(pkgs, f);
      const dep = !!cp && !!testPkg && (cp.name === testPkg.name || dependsOn(pkgs, testPkg.name, cp.name));
      details.push({ file: f, package: cp?.name || null, selects });
      if (dep) selects = true;
    }
    const full = rows.length && r.vold_tests ? r.vold_tests : 0;
    const affected = r.metrics?.dual?.affected_count ?? (r.affected || []).length;
    transitions.push({
      prev: r.prev, sha: r.sha,
      test_package: testPkg?.name || null,
      changed_packages: [...new Set(details.map((d) => d.package))],
      selects_full_package: selects,
      full,
      selected: selects ? full : 0,
      reduction: selects ? 0 : 1,
      affected_count: affected,
      safety_cov: selects ? 1 : (affected ? 0 : 1),
      precision_cov: selects && full ? +(affected / full).toFixed(4) : null,
    });
  }
  const n = transitions.length;
  const fullSum = transitions.reduce((s, x) => s + x.full, 0);
  const selSum = transitions.reduce((s, x) => s + x.selected, 0);
  const prec = transitions.map((x) => x.precision_cov).filter((x) => typeof x === 'number');
  out.projects[spec.name] = {
    n, total_full: fullSum, total_selected: selSum,
    reduction: fullSum ? +(1 - selSum / fullSum).toFixed(4) : 0,
    safety_cov: n ? +(transitions.reduce((s, x) => s + x.safety_cov, 0) / n).toFixed(4) : null,
    precision_cov_nonempty: prec.length ? +(prec.reduce((a, b) => a + b, 0) / prec.length).toFixed(4) : null,
    precision_n: prec.length,
    selects_full_transitions: transitions.filter((x) => x.selects_full_package).length,
    transitions,
  };
}
// Controlled subject: one root package, every source change lies in it -> all tests.
{
  const p = path.join(ROOT, 'data', 'runs', 'paper_fill_20261230', 'rq1_selection', 'rq1_dataset.jsonl');
  const rows = readJsonl(p);
  const n = rows.length;
  const fullSum = rows.reduce((s, r) => s + r.full_suite, 0);
  const affSum = rows.reduce((s, r) => s + r.affected_count, 0);
  const transitions = rows.map((r) => ({ tag: r.tag, full: r.full_suite, selected: r.full_suite, reduction: 0, affected_count: r.affected_count, safety_cov: 1, precision_cov: r.full_suite ? +(r.affected_count / r.full_suite).toFixed(4) : null }));
  out.projects.controlled = { n, total_full: fullSum, total_selected: fullSum, reduction: 0, safety_cov: 1, precision_cov_nonempty: +(affSum / fullSum).toFixed(4), precision_n: n, selects_full_transitions: n, transitions };
}
fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
for (const [k, v] of Object.entries(out.projects)) {
  console.log(k, `n=${v.n}`, `selected=${v.total_selected}/${v.total_full}`, `reduction=${v.reduction}`, `safety_cov=${v.safety_cov}`, `precision=${v.precision_cov_nonempty}`, `fullTransitions=${v.selects_full_transitions}`);
}
console.log('wrote', OUT);
