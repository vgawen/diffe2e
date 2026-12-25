import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { computeUidiffSelection } from './select_uidiff_dynamic.mjs';
import { ext } from '../lib/paths.mjs';

const root = ext('real-projects', 'cand_coverage');
const fixture = path.join(root, 'src', 'App.tsx');

test('computeUidiffSelection selects only the test referencing the changed Red button', {
  skip: fs.existsSync(fixture) ? false : 'external/real-projects/cand_coverage not present; clone it under DIFFE2E_EXTERNAL'
}, () => {
  const result = computeUidiffSelection({ root });

  assert.equal(result.full_count, 3);
  assert.deepEqual(result.selected, ['App.test.ts::red']);
  assert.equal(result.metrics.Reduction, 0.6667);
  assert.equal(result.metrics.Precision, 1);
});
