// Sel_Test handling and dynamic-coverage refresh (paper §3.1 step 4 / §3.2).
//
// When a commit directly adds or modifies test scripts (spec files) — or the
// local test helpers they import within 1–2 levels — those tests form Sel_Test
// (mandatory to run at this gate) and their per-test coverage edges in M must be
// refreshed from the V_new execution (replace old edges for modified tests, add
// edges for new tests) so later commits can still attribute to them.
//
// This module is pure: IO (git show / fs) is injected by the caller.
import path from 'node:path';

export const SPEC_FILE_RE = /\.(spec|test)\.[cm]?[jt]sx?$/i;

export function isSpecFile(file) {
  return SPEC_FILE_RE.test(String(file || ''));
}

const IMPORT_PATTERNS = [
  /import\s+[^;]*?\bfrom\s*['"](\.[^'"]+)['"]/g,
  /(?:^|[\n;])\s*import\s*['"](\.[^'"]+)['"]/g,
  /export\s+[^;]*?\bfrom\s*['"](\.[^'"]+)['"]/g,
  /import\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g,
  /require\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g,
];

// Local (relative) module specifiers imported by a JS/TS file source.
export function localImports(code) {
  const out = new Set();
  const src = String(code || '');
  for (const re of IMPORT_PATTERNS) {
    re.lastIndex = 0;
    for (const m of src.matchAll(re)) out.add(m[1].split(/[?#]/)[0]);
  }
  return [...out];
}

const EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.svelte', '.vue'];

// Resolve a relative import specifier to a repo-relative file path. Handles
// extensionless imports, TS ESM `.js` -> `.ts` mapping and /index files.
export function resolveLocalImport(fromFile, spec, exists) {
  if (!spec || !spec.startsWith('.')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  const cands = [base];
  const jsExt = base.match(/\.(?:[cm]?js|jsx)$/);
  if (jsExt) {
    const stem = base.slice(0, jsExt.index);
    for (const e of ['.ts', '.tsx', '.mts', '.cts']) cands.push(stem + e);
  } else {
    for (const e of EXTS) cands.push(base + e);
  }
  for (const e of EXTS) cands.push(path.posix.join(base, 'index' + e));
  for (const c of cands) if (exists(c)) return c;
  return null;
}

// Specs affected by this commit: directly changed specs, plus specs whose local
// import closure of depth 1–2 contains a changed file (test helpers / POMs).
export function detectChangedTestSpecs(changedFiles, { specFiles = [], readFile, exists }) {
  const changed = new Set(changedFiles || []);
  const specs = (specFiles || []).filter(isSpecFile);
  const affected = new Set();
  for (const spec of specs) {
    if (changed.has(spec)) { affected.add(spec); continue; }
    const visited = new Set([spec]);
    let frontier = [spec];
    let hit = false;
    for (let depth = 0; depth < 2 && !hit; depth++) {
      const next = [];
      for (const f of frontier) {
        const code = readFile(f);
        if (!code) continue;
        for (const imp of localImports(code)) {
          const target = resolveLocalImport(f, imp, exists);
          if (!target || visited.has(target)) continue;
          visited.add(target);
          if (changed.has(target)) { hit = true; break; }
          if (depth < 1) next.push(target); // expand one more level only from level-1 helpers
        }
        if (hit) break;
      }
      frontier = next;
    }
    if (hit) affected.add(spec);
  }
  return [...affected].sort();
}

// Playwright coverage ids are "<spec basename> > <describe...> > <title>".
export function matchTestsToSpecs(testIds, specPaths) {
  const bases = new Set((specPaths || []).map((s) => path.posix.basename(s)));
  const full = new Set(specPaths || []);
  return [...new Set(testIds || [])].filter((id) => {
    const head = String(id).split(' > ')[0];
    return bases.has(head) || full.has(head);
  }).sort();
}

// Refresh M's dynamic evidence for Sel_Test tests from the V_new coverage run:
//   - modified test  -> replace its old evidence with the newly collected one
//   - new test       -> add its evidence
//   - selected test whose refreshed run produced no evidence -> drop stale edges
// Non-Sel_Test tests keep their baseline evidence untouched.
export function refreshTestEvidence(evidenceOld, evidenceNew, selTestTests) {
  const oldMap = new Map((evidenceOld || []).map((e) => [e.test, e]));
  const newMap = new Map((evidenceNew || []).map((e) => [e.test, e]));
  const sel = new Set(selTestTests || []);
  const out = [];
  for (const [test, ev] of oldMap) {
    if (!sel.has(test)) { out.push(ev); continue; }
    if (newMap.has(test)) out.push(newMap.get(test));
  }
  for (const test of sel) {
    if (!oldMap.has(test) && newMap.has(test)) out.push(newMap.get(test));
  }
  return out;
}
