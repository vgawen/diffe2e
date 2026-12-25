// Initialize a fresh experiment run directory: data/runs/<run-id>/
//
// Usage:
//   node experiments/init_run.mjs <run-id>
//
// Creates a NEW run directory with the standard RQ subdirectories and copies
// immutable input data (ReproBreak breaks) from data/inputs/. The run id must
// not exist yet; baseline is a read-only reference and cannot be re-created.
// Then run any experiment with:
//   DIFFE2E_RUN=<run-id> node experiments/<script>.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const runsRoot = path.join(here, '..', 'data', 'runs');
const args = process.argv.slice(2);
const runId = args.find((a) => !a.startsWith('--'));
if (!runId || runId.startsWith('--')) {
  console.error('usage: node experiments/init_run.mjs <run-id>');
  process.exit(1);
}
if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(runId)) {
  console.error(`invalid run id "${runId}" (use letters, digits, . _ -)`);
  process.exit(1);
}
if (runId === 'baseline') {
  console.error('"baseline" is the read-only reference run; choose a new run id.');
  process.exit(1);
}
const runRoot = path.join(runsRoot, runId);
if (fs.existsSync(runRoot)) {
  console.error(`run "${runId}" already exists: ${path.relative(process.cwd(), runRoot)}`);
  console.error('init_run only creates a new run; choose a different run id.');
  process.exit(1);
}

const dirs = [
  'rq1_selection/real',
  'rq2_generation/real',
  'rq3_repair/reprobreak',
  'rq4_cost/real',
  'common/annotation', 'common/uidiff_case',
];
for (const d of dirs) fs.mkdirSync(path.join(runRoot, d), { recursive: true });

// Copy immutable benchmark input (ReproBreak breaks) from data/inputs/.
const srcBreaks = path.join(here, '..', 'data', 'inputs', 'reprobreak_breaks.json');
const dstBreaks = path.join(runRoot, 'rq3_repair', 'reprobreak', 'reprobreak_breaks.json');
if (fs.existsSync(srcBreaks) && !fs.existsSync(dstBreaks)) {
  fs.copyFileSync(srcBreaks, dstBreaks);
  console.log(`copied input: ${path.relative(process.cwd(), dstBreaks)}`);
}

const meta = {
  run_id: runId,
  created_at: new Date().toISOString(),
  input_from: 'data/inputs/reprobreak_breaks.json',
  note: 'Run scripts with DIFFE2E_RUN=' + runId + '; results are written under data/runs/' + runId + '/',
};
fs.writeFileSync(path.join(runRoot, 'run.json'), JSON.stringify(meta, null, 2) + '\n');

console.log(`initialized ${path.relative(process.cwd(), runRoot)}`);
console.log(`use: DIFFE2E_RUN=${runId} node experiments/<script>.mjs`);
