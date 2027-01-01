// Generic CDP (V8) per-test coverage injection for ANY Playwright project.
//
// Real projects rarely ship istanbul per-test coverage. But Playwright's
// page.coverage (Chrome DevTools Protocol V8 coverage) records, per page,
// which served JS executed -- with NO build instrumentation. We "inject" a
// thin fixture that wraps page.coverage and writes, per test, the set of
// executed source files (the `json:files` layout that loadCovLive reads),
// then codemod the project's spec imports to use that fixture instead of
// '@playwright/test'. Business code is never modified.
//
// This module holds the PURE, unit-tested pieces; engine.mjs drives the IO.
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ts = require('typescript');

// Names of functions/components/methods DEFINED in an original source file.
// Used to reject V8/CDP coverage entries that come from generated runtime
// helpers (Vite React Refresh $RefreshReg$/$RefreshSig$, esbuild __name/__async,
// Babel _extends, ...) which are executed when a dev-server module loads.
export function functionNamesFromSource(code, fileName = 'x.tsx') {
  const sf = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const names = new Set();
  const add = (n) => { if (n) names.add(String(n)); };
  const isFnLike = (n) => n && (ts.isArrowFunction(n) || ts.isFunctionExpression(n));
  function visit(node) {
    if (ts.isFunctionDeclaration(node)) {
      if (node.name) add(node.name.getText(sf));
    } else if (ts.isFunctionExpression(node)) {
      if (node.name) add(node.name.getText(sf));
    } else if (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
      if (node.name) add(node.name.getText(sf).replace(/^['"]|['"]$/g, ''));
    } else if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      if (node.name) add(node.name.getText(sf));
    } else if (ts.isVariableDeclaration(node)) {
      if (ts.isIdentifier(node.name) && node.initializer &&
          (isFnLike(node.initializer) || ts.isClassExpression(node.initializer) || ts.isCallExpression(node.initializer))) {
        add(node.name.text);
      }
    } else if (ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node)) {
      if (node.initializer && (isFnLike(node.initializer) || ts.isClassExpression(node.initializer))) {
        if (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) add(node.name.text);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return [...names];
}

const SRC_EXT = '(?:jsx?|tsx?|mjs|cjs|svelte|vue)';
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// last path segment of a (possibly nested) srcGlob, e.g. 'apps/x/src' -> 'src'.
export function srcLeaf(srcGlob = 'src') {
  const parts = String(srcGlob).split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : 'src';
}

// Map a served JS URL to a LEAF-relative source path, or null. Anchored at the
// dev-server ORIGIN root so cross-package /@fs/.../src, /node_modules and
// /.vite/deps are excluded (they are not served at the app's own /<leaf>/ root).
// 'http://localhost:5173/src/a.tsx?t=1' --(leaf=src)--> 'src/a.tsx'
export function cdpUrlToLeafRel(url, leaf = 'src') {
  const p = String(url || '').split(/[?#]/)[0];
  if (!p) return null;
  const auth = p.match(/^[a-zA-Z][\w+.-]*:\/\/[^/]+(\/.*)$/);
  const pathPart = auth ? auth[1] : (p.startsWith('/') ? p : '/' + p);
  const m = pathPart.match(new RegExp(`^/(${escapeRe(leaf)}/[^?#]*\\.${SRC_EXT})$`));
  return m ? m[1] : null;
}

// The leaf regex used inside the injected fixture (origin-root anchored).
const fixtureLeafRe = (leaf) => `/^https?:\\/\\/[^/]+\\/(${escapeRe(leaf)}\\/[^?#]*\\.${SRC_EXT})(?:[?#]|$)/`;

// Re-attach the srcGlob prefix the leaf-relative path dropped, so coverage
// shares the same namespace as `git diff` paths (repo-root relative).
// srcGlob='src' -> 'src/a.tsx'; srcGlob='apps/x/src' -> 'apps/x/src/a.tsx'.
export function mapLeafRelToRepoRel(leafRel, srcGlob = 'src') {
  const leaf = srcLeaf(srcGlob);
  const prefix = String(srcGlob).slice(0, String(srcGlob).length - leaf.length);
  return prefix + leafRel;
}

// Rewrite `from '@playwright/test'` import specifiers to a local fixture path.
export function rewriteSpecImport(code, importSpec) {
  return rewriteImportFrom(code, ['@playwright/test'], importSpec);
}

// Generic: redirect `from '<one of fromSpecs>'` import sources to newSpec.
export function rewriteImportFrom(code, fromSpecs, newSpec) {
  let out = String(code);
  for (const from of fromSpecs) {
    const re = new RegExp(`(from\\s*['"])${escapeRe(from)}(['"])`, 'g');
    out = out.replace(re, `$1${newSpec}$2`);
  }
  return { code: out, changed: out !== code };
}

// POSIX relative import (no extension) from a spec file to the fixture file.
export function relImportPath(specAbs, fixtureAbs) {
  const toPosix = (s) => s.split(path.sep).join('/');
  let rel = path.posix.relative(path.posix.dirname(toPosix(specAbs)), toPosix(fixtureAbs));
  rel = rel.replace(/\.[mc]?[jt]sx?$/, '');
  return rel.startsWith('.') ? rel : './' + rel;
}

// The injected fixture source (TS). Re-exports everything from the import
// source (`@playwright/test` by default, or a project's custom fixtures module)
// and overrides the `page` fixture with a coverage-collecting variant. Works
// for specs that import { test, expect } from that source and use `page`.
export function covFixtureSource(leaf = 'src', appImport = '@playwright/test', defaultExport = false) {
  if (defaultExport) {
    // 项目自有 fixtures 用默认导出（export default test），无命名 test 导出。
    return `// AUTO-GENERATED by covinject — CDP per-test coverage (default export). Do not edit.
import appDefault from '${appImport}';
import fs from 'node:fs';
import path from 'node:path';
export * from '@playwright/test';
export * from '${appImport}';

const OUT = process.env.COV_OUT || 'cov_pertest';
const RE = ${fixtureLeafRe(leaf)};

export const test = appDefault.extend({
  page: async ({ page }, use, testInfo) => {
    try { await page.coverage.startJSCoverage({ resetOnNavigation: false }); } catch {}
    await use(page);
    let entries: any[] = [];
    try { entries = await page.coverage.stopJSCoverage(); } catch {}
    const files = new Set<string>();
    for (const e of entries) {
      const m = String(e.url || '').match(RE);
      if (!m) continue;
      const hit = (e.functions || []).some((fn: any) => (fn.ranges || []).some((r: any) => r.count > 0));
      if (hit) files.add(m[1]);
    }
    fs.mkdirSync(OUT, { recursive: true });
    const id = testInfo.titlePath.join(' > ');
    fs.writeFileSync(path.join(OUT, id.replace(/[^\\w.-]+/g, '_') + '.json'),
      JSON.stringify({ test: id, files: [...files].sort() }));
  },
});

export default test;
`;
  }
  return `// AUTO-GENERATED by covinject — CDP per-test coverage. Do not edit.
import { test as base } from '${appImport}';
import fs from 'node:fs';
import path from 'node:path';
export * from '${appImport}';

const OUT = process.env.COV_OUT || 'cov_pertest';
const RE = ${fixtureLeafRe(leaf)};

export const test = base.extend({
  page: async ({ page }, use, testInfo) => {
    try { await page.coverage.startJSCoverage({ resetOnNavigation: false }); } catch {}
    await use(page);
    let entries: any[] = [];
    try { entries = await page.coverage.stopJSCoverage(); } catch {}
    const files = new Set<string>();
    for (const e of entries) {
      const m = String(e.url || '').match(RE);
      if (!m) continue;
      const hit = (e.functions || []).some((fn: any) => (fn.ranges || []).some((r: any) => r.count > 0));
      if (hit) files.add(m[1]);
    }
    fs.mkdirSync(OUT, { recursive: true });
    const id = testInfo.titlePath.join(' > ');
    fs.writeFileSync(path.join(OUT, id.replace(/[^\\w.-]+/g, '_') + '.json'),
      JSON.stringify({ test: id, files: [...files].sort() }));
  },
});
`;
}

// 变体：dev server 以 src 为根（URL 无 /src 前缀）时，用 urlRoot 把 URL 路径
// 直接映射到仓库相对路径。例：urlRoot='apps/examples/src'，
// '/misc/EndToEndApi.ts' -> 'apps/examples/src/misc/EndToEndApi.ts'。
export function covFixtureSourceUrlRoot(urlRoot, appImport = '@playwright/test', defaultExport = false) {
  const root = String(urlRoot).replace(/\/+$/, '');
  const re = `/^https?:\\/\\/[^/]+\\/(?!node_modules\\/|@fs\\/|@vite\\/|@id\\/|e2e\\/)([^?#]*\\.${SRC_EXT})(?:[?#]|$)/`;
  const imp = defaultExport
    ? `import appDefault from '${appImport}';\nexport * from '@playwright/test';\nexport * from '${appImport}';\nconst base = appDefault;`
    : `import { test as base } from '${appImport}';\nexport * from '${appImport}';`;
  return `// AUTO-GENERATED by covinject — CDP per-test coverage (url-root ${root}). Do not edit.
${imp}
import fs from 'node:fs';
import path from 'node:path';

const OUT = process.env.COV_OUT || 'cov_pertest';
const RE = ${re};

export const test = base.extend({
  page: async ({ page }, use, testInfo) => {
    try { await page.coverage.startJSCoverage({ resetOnNavigation: false }); } catch {}
    await use(page);
    let entries: any[] = [];
    try { entries = await page.coverage.stopJSCoverage(); } catch {}
    const files = new Set<string>();
    for (const e of entries) {
      const m = String(e.url || '').match(RE);
      if (!m) continue;
      const hit = (e.functions || []).some((fn: any) => (fn.ranges || []).some((r: any) => r.count > 0));
      if (hit) files.add('${root}/' + m[1]);
    }
    fs.mkdirSync(OUT, { recursive: true });
    const id = testInfo.titlePath.join(' > ');
    fs.writeFileSync(path.join(OUT, id.replace(/[^\\w.-]+/g, '_') + '.json'),
      JSON.stringify({ test: id, files: [...files].sort() }));
  },
});

${defaultExport ? 'export default test;\n' : ''}`;
}

// 变体：多源根。既归因 dev-server URL 根（urlRoot，如 apps/examples/src），
// 也归因通过 Vite `/@fs/<repoAbs>/...` 加载的 workspace 源码（fsRoots，
// 如 packages/tldraw/src）。两侧都写成**仓库相对路径**，与 git diff 同域。
export function covFixtureSourceMulti({ urlRoot, fsRoots = [], repoAbs, appImport = '@playwright/test', defaultExport = false }) {
  const root = String(urlRoot).replace(/\/+$/, '');
  const repoNoLead = String(repoAbs).replace(/^\/+|\/+$/g, '');
  const reRoot = `/^https?:\\/\\/[^/]+\\/(?!node_modules\\/|@fs\\/|@vite\\/|@id\\/|e2e\\/)([^?#]*\\.${SRC_EXT})(?:[?#]|$)/`;
  // Vite emits /@fs/<abs>; a Unix absolute path can surface as /@fs/<abs> or
  // /@fs//<abs>, so the fixture collapses repeated slashes in the URL before
  // prefix matching. String prefixes avoid escaping an absolute path into a
  // regex literal (raw '/' in a repo path would terminate it).
  const fsPrefixes = fsRoots.map((r) => {
    const rr = String(r).replace(/^\/+|\/+$/g, '');
    return `  ['${rr}', '/@fs/${repoNoLead}/${rr}/']`;
  }).join(',\n');
  const imp = defaultExport
    ? `import appDefault from '${appImport}';\nexport * from '@playwright/test';\nexport * from '${appImport}';\nconst base = appDefault;`
    : `import { test as base } from '${appImport}';\nexport * from '@playwright/test';\nexport * from '${appImport}';`;
  return `// AUTO-GENERATED by covinject — CDP per-test coverage (multi-root). Do not edit.
${imp}
import fs from 'node:fs';
import path from 'node:path';

const OUT = process.env.COV_OUT || 'cov_pertest';
const RE_ROOT = ${reRoot};
const SRC_RE = /\\.(?:jsx?|tsx?|mjs|cjs|svelte|vue)$/;
const FS: Array<[string, string]> = [
${fsPrefixes}
];

export const test = base.extend({
  page: async ({ page }, use, testInfo) => {
    try { await page.coverage.startJSCoverage({ resetOnNavigation: false }); } catch {}
    await use(page);
    let entries: any[] = [];
    try { entries = await page.coverage.stopJSCoverage(); } catch {}
    const files = new Set<string>();
    const funcsByFile: Record<string, Set<string>> = {};
    for (const e of entries) {
      const url = String(e.url || '');
      let rel: string | null = null;
      const m = url.match(RE_ROOT);
      if (m) rel = '${root}/' + m[1];
      if (!rel) {
        const norm = url.split(/[?#]/)[0].replace(/\\/{2,}/g, '/');
        for (const [r, prefix] of FS) {
          const i = norm.indexOf(prefix);
          if (i < 0) continue;
          const rest = norm.slice(i + prefix.length);
          if (!rest || !SRC_RE.test(rest)) continue;
          rel = r + '/' + rest;
          break;
        }
      }
      if (!rel) continue;
      const funcs = e.functions || [];
      const hit = funcs.some((fn: any) => (fn.ranges || []).some((r: any) => r.count > 0));
      if (hit) files.add(rel);
      for (const fn of funcs) {
        if (!fn.functionName) continue;
        for (const r of (fn.ranges || [])) {
          if (r.count > 0) {
            (funcsByFile[rel] ||= new Set<string>()).add(fn.functionName);
            break;
          }
        }
      }
    }
    const funcs: Record<string, string[]> = {};
    for (const [f, names] of Object.entries(funcsByFile)) funcs[f] = [...names];
    fs.mkdirSync(OUT, { recursive: true });
    const id = testInfo.titlePath.join(' > ');
    fs.writeFileSync(path.join(OUT, id.replace(/[^\\w.-]+/g, '_') + '.json'),
      JSON.stringify({ test: id, files: [...files].sort(), funcs }));
  },
});

${defaultExport ? 'export default test;\n' : ''}`;
}


// Variant for projects whose specs create one shared page in `beforeAll` via
// `browser.newPage()`. A worker-scoped auto fixture patches newPage before
// beforeAll runs and starts coverage; a test-scoped auto fixture resets and
// collects coverage around each test.
export function covWrapSharedFixtureSource(leaf = 'src', appImport = '@playwright/test', whitelist = {}) {
  const WL = JSON.stringify(whitelist);
  return `// AUTO-GENERATED by covinject — CDP per-test coverage (shared beforeAll page). Do not edit.
import { test as appTest, expect } from '${appImport}';
import fs from 'node:fs';
import path from 'node:path';
export { expect };

const OUT = process.env.COV_OUT || 'cov_pertest';
const RE = ${fixtureLeafRe(leaf)};
const WHITELIST_RAW: Record<string, string[]> = ${WL};
const WHITELIST: Record<string, Set<string>> = {};
for (const [k, v] of Object.entries(WHITELIST_RAW)) WHITELIST[k] = new Set(v);
const pages = new Set<any>();
const settle = async (p: any) => {
  try {
    await p.evaluate(() => new Promise((r) => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => r(null))), 50)));
  } catch {}
};

export const test = appTest.extend<{ _cov: void }, { _covWorker: void }>({
  _covWorker: [async ({ browser }, use) => {
    const orig = browser.newPage.bind(browser);
    (browser as any).newPage = async (o: any) => {
      const p = await orig(o);
      try { p.on('close', () => { pages.delete(p); }); } catch {}
      try { await p.coverage.startJSCoverage({ resetOnNavigation: false }); } catch {}
      pages.add(p);
      return p;
    };
    await use();
    (browser as any).newPage = orig;
    pages.clear();
  }, { scope: 'worker', auto: true }],
  _cov: [async ({}, use, testInfo) => {
    for (const p of [...pages]) {
      try { await p.coverage.stopJSCoverage(); } catch {}
    }
    // Let async rendering left over from the previous test settle while
    // coverage is stopped, so it cannot leak into this test's window.
    for (const p of [...pages]) await settle(p);
    for (const p of [...pages]) {
      try { await p.coverage.startJSCoverage({ resetOnNavigation: false }); } catch {}
    }
    await use();
    // Flush async work triggered by this test before collecting.
    for (const p of [...pages]) await settle(p);
    const files = new Set<string>();
    const funcsByFile: Record<string, Set<string>> = {};
    for (const p of [...pages]) {
      let entries: any[] = [];
      try { entries = await p.coverage.stopJSCoverage(); } catch {}
      for (const e of entries) {
        const url = String(e.url || '');
        const m = url.match(RE);
        if (!m) continue;
        const rel = m[1];
        // File-level coverage keeps the standard V8/CDP semantics: any executed
        // function in a served source file (including module-init wrappers and
        // generated helpers) marks the file as covered. This is the file-level
        // baseline.
        const hit = (e.functions || []).some((fn: any) => (fn.ranges || []).some((r: any) => r.count > 0));
        if (hit) files.add(rel);
        // Function execution edges: only NAMED functions actually DEFINED in the
        // original source file, dropping Vite React Refresh helpers, bundler
        // runtime helpers and anonymous top-level module-init wrappers.
        const allowed = WHITELIST[rel];
        if (!allowed) continue;
        for (const fn of (e.functions || [])) {
          if (!fn.functionName || !allowed.has(fn.functionName)) continue;
          for (const r of (fn.ranges || [])) {
            if (r.count > 0) {
              (funcsByFile[rel] ||= new Set<string>()).add(fn.functionName);
              break;
            }
          }
        }
      }
    }
    const funcs: Record<string, string[]> = {};
    for (const [f, names] of Object.entries(funcsByFile)) funcs[f] = [...names];
    fs.mkdirSync(OUT, { recursive: true });
    const id = testInfo.titlePath.join(' > ');
    fs.writeFileSync(path.join(OUT, id.replace(/[^\\w.-]+/g, '_') + '.json'),
      JSON.stringify({ test: id, files: [...files].sort(), funcs }));
  }, { auto: true }],
});
`;
}

// Variant for projects whose specs import { test, expect } from a custom
// fixtures module and create pages via `browser.newPage()` (so the page
// fixture is bypassed). We re-export their test, wrapped with an auto fixture
// that hooks browser.newPage per test to start coverage and collects at end.
export function covWrapFixtureSource(leaf = 'src', appImport = './fixtures', whitelist = null) {
  const WL = JSON.stringify(whitelist);
  return `// AUTO-GENERATED by covinject — CDP per-test coverage (newPage wrap). Do not edit.
import { test as appTest, expect } from '${appImport}';
import fs from 'node:fs';
import path from 'node:path';
export { expect };

const OUT = process.env.COV_OUT || 'cov_pertest';
const RE = ${fixtureLeafRe(leaf)};
const WHITELIST_RAW: Record<string, string[]> | null = ${WL};
const WHITELIST: Record<string, Set<string>> = {};
if (WHITELIST_RAW) for (const [k, v] of Object.entries(WHITELIST_RAW)) WHITELIST[k] = new Set(v);

export const test = appTest.extend<{ _cov: void }>({
  _cov: [async ({ browser }, use, testInfo) => {
    const orig = browser.newPage.bind(browser);
    const files = new Set<string>();
    const funcs: Record<string, string[]> = {};
    const seen = new Set<string>();
    const pending = new Set<any>();
    const collect = async (p: any) => {
      if (!pending.has(p)) return;
      pending.delete(p);
      let entries: any[] = [];
      try { entries = await p.coverage.stopJSCoverage(); } catch {}
      for (const e of entries) {
        const url = String(e.url || '');
        if (process.env.COV_DEBUG) seen.add(url);
        const m = url.match(RE);
        if (!m) continue;
        const rel = m[1];
        if (WHITELIST_RAW) {
          const allowed = WHITELIST[rel];
          if (!allowed) continue;
          const names = new Set<string>();
          for (const fn of (e.functions || [])) {
            if (!fn.functionName || !allowed.has(fn.functionName)) continue;
            for (const r of (fn.ranges || [])) if (r.count > 0) { names.add(fn.functionName); break; }
          }
          if (names.size) { files.add(rel); funcs[rel] = [...names]; }
          continue;
        }
        const hit = (e.functions || []).some((fn: any) => (fn.ranges || []).some((r: any) => r.count > 0));
        if (hit) files.add(m[1]);
        const names = new Set<string>();
        for (const fn of (e.functions || [])) {
          if (!fn.functionName) continue;
          for (const r of (fn.ranges || [])) if (r.count > 0) { names.add(fn.functionName); break; }
        }
        if (names.size) funcs[m[1]] = [...names];
      }
    };
    (browser as any).newPage = async (o: any) => {
      const p = await orig(o);
      try { await p.coverage.startJSCoverage({ resetOnNavigation: false }); } catch {}
      pending.add(p);
      const origClose = p.close.bind(p);  // collect BEFORE the test closes the page
      p.close = async (...args: any[]) => { await collect(p); return origClose(...args); };
      return p;
    };
    await use();
    (browser as any).newPage = orig;
    for (const p of [...pending]) await collect(p);
    fs.mkdirSync(OUT, { recursive: true });
    const id = testInfo.titlePath.join(' > ');
    fs.writeFileSync(path.join(OUT, id.replace(/[^\\w.-]+/g, '_') + '.json'),
      JSON.stringify({ test: id, files: [...files].sort(), funcs }));
    if (process.env.COV_DEBUG) fs.writeFileSync(path.join(OUT, '_urls.json'), JSON.stringify([...seen].slice(0, 60), null, 2));
  }, { auto: true }],
});
`;
}
