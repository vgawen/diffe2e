import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isSpecFile, localImports, resolveLocalImport, detectChangedTestSpecs,
  matchTestsToSpecs, refreshTestEvidence,
} from './graph/selTest.mjs';

test('isSpecFile matches Playwright spec/test files only', () => {
  assert.equal(isSpecFile('e2e/cart.spec.ts'), true);
  assert.equal(isSpecFile('tests/login.test.jsx'), true);
  assert.equal(isSpecFile('tests/page-objects/cart.ts'), false);
  assert.equal(isSpecFile('src/cart.ts'), false);
});

test('localImports collects static, re-export, dynamic and require relative imports', () => {
  const code = `
    import { test } from '@playwright/test';
    import { helper } from './helpers/a';
    import type { T } from "./types";
    export { x } from './reexport.js';
    const m = await import('../lazy.mjs');
    const r = require('./legacy.cjs');
  `;
  const imps = localImports(code).sort();
  assert.deepEqual(imps, ['../lazy.mjs', './helpers/a', './legacy.cjs', './reexport.js', './types']);
});

test('resolveLocalImport handles extensionless, TS .js->.ts mapping and index files', () => {
  const files = new Set(['tests/helpers/a.ts', 'tests/types.ts', 'tests/util/index.ts', 'tests/lib.mts']);
  const exists = (f) => files.has(f);
  assert.equal(resolveLocalImport('tests/cart.spec.ts', './helpers/a', exists), 'tests/helpers/a.ts');
  assert.equal(resolveLocalImport('tests/cart.spec.ts', './reexport.js', exists), null);
  assert.equal(resolveLocalImport('tests/cart.spec.ts', './util', exists), 'tests/util/index.ts');
  const files2 = new Set(['tests/reexport.ts', 'tests/legacy.ts']);
  const exists2 = (f) => files2.has(f);
  assert.equal(resolveLocalImport('tests/cart.spec.ts', './reexport.js', exists2), 'tests/reexport.ts');
});

test('detectChangedTestSpecs: direct spec, level-1 helper and level-2 helper; not level-3', () => {
  const sources = {
    'tests/cart.spec.ts': "import { open } from './helpers/pom';\nopen();",
    'tests/login.spec.ts': "import { d } from './other/data';\nd();",
    'tests/helpers/pom.ts': "import { step } from './actions/step';\nexport function open() { step(); }",
    'tests/helpers/actions/step.ts': "import { deep } from './deep';\nexport function step() { deep(); }",
    'tests/helpers/actions/deep.ts': "export const deep = 1;",
    'tests/other/data.ts': 'export const d = 1;',
  };
  const specFiles = Object.keys(sources).filter(isSpecFile);
  const readFile = (f) => sources[f] || '';
  const exists = (f) => Object.prototype.hasOwnProperty.call(sources, f);
  // direct spec change
  assert.deepEqual(detectChangedTestSpecs(['tests/cart.spec.ts'], { specFiles, readFile, exists }), ['tests/cart.spec.ts']);
  // level-1 helper
  assert.deepEqual(detectChangedTestSpecs(['tests/helpers/pom.ts'], { specFiles, readFile, exists }), ['tests/cart.spec.ts']);
  // level-2 helper
  assert.deepEqual(detectChangedTestSpecs(['tests/helpers/actions/step.ts'], { specFiles, readFile, exists }), ['tests/cart.spec.ts']);
  // level-3 helper is beyond the 1–2 level closure
  assert.deepEqual(detectChangedTestSpecs(['tests/helpers/actions/deep.ts'], { specFiles, readFile, exists }), []);
  // unrelated helper
  assert.deepEqual(detectChangedTestSpecs(['tests/other/data.ts'], { specFiles, readFile, exists }), ['tests/login.spec.ts']);
  // application source change -> no Sel_Test
  assert.deepEqual(detectChangedTestSpecs(['src/cart.ts'], { specFiles, readFile, exists }), []);
});

test('matchTestsToSpecs matches coverage ids by spec basename', () => {
  const ids = ['cart.spec.ts > cart adds item', 'login.spec.ts > login submits', 'orders.spec.ts > orders totals'];
  assert.deepEqual(matchTestsToSpecs(ids, ['tests/cart.spec.ts', 'e2e/orders.spec.ts']),
    ['cart.spec.ts > cart adds item', 'orders.spec.ts > orders totals']);
});

test('refreshTestEvidence replaces modified, adds new, drops stale, keeps others', () => {
  const oldEv = [
    { test: 'cart.spec.ts > a', files: ['src/cart.ts'], funcs: { 'src/cart.ts': ['oldFn'] } },
    { test: 'login.spec.ts > b', files: ['src/login.ts'], funcs: { 'src/login.ts': ['login'] } },
    { test: 'orders.spec.ts > c', files: ['src/orders.ts'], funcs: { 'src/orders.ts': ['orders'] } },
  ];
  const newEv = [
    { test: 'cart.spec.ts > a', files: ['src/cart.ts', 'src/coupon.ts'], funcs: { 'src/cart.ts': ['newFn'], 'src/coupon.ts': ['apply'] } },
    { test: 'checkout.spec.ts > d', files: ['src/checkout.ts'], funcs: { 'src/checkout.ts': ['pay'] } },
    { test: 'login.spec.ts > b', files: ['src/changed.ts'], funcs: {} },
  ];
  const selTest = ['cart.spec.ts > a', 'checkout.spec.ts > d', 'orders.spec.ts > c'];
  const out = refreshTestEvidence(oldEv, newEv, selTest);
  const byTest = Object.fromEntries(out.map((e) => [e.test, e]));
  // modified -> new evidence
  assert.deepEqual(byTest['cart.spec.ts > a'].funcs['src/cart.ts'], ['newFn']);
  // new -> added from V_new evidence
  assert.deepEqual(byTest['checkout.spec.ts > d'].funcs['src/checkout.ts'], ['pay']);
  // Sel_Test test without fresh evidence -> stale edges dropped
  assert.equal(byTest['orders.spec.ts > c'], undefined);
  // untouched test keeps baseline evidence (V_new evidence for it is ignored)
  assert.deepEqual(byTest['login.spec.ts > b'].funcs['src/login.ts'], ['login']);
  assert.equal(out.length, 3);
});
