// Estimate LLM token and dollar cost for already-run RQ2/RQ3/ReproBreak arms.
//
// Usage:
//   node experiments/rq4_cost/run_llm_cost.mjs
//
// This is an estimate because the previous experiment runs did not persist API
// usage fields. Future provider calls should capture exact usage from responses.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readJsonl, summarizeLlmCost, writeLlmCost } from './llm_cost.mjs';
import { assertWritableRun } from '../lib/run.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const RUN_ID = process.env.DIFFE2E_RUN || 'baseline';
const dataRoot = path.join(here, '..', '..', 'data', 'runs', RUN_ID);
const out = path.join(dataRoot, 'rq4_cost');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function main() {
  assertWritableRun(RUN_ID);
  const summary = summarizeLlmCost({
    rq2: readJson(path.join(dataRoot, 'rq2_generation', 'rq2_results.json')),
    rq2Annotate: readJsonl(path.join(dataRoot, 'rq2_generation', 'rq2_subject_to_annotate.jsonl')),
    rq3: readJson(path.join(dataRoot, 'rq3_repair', 'rq3_results.json')),
    reprobreak: readJson(path.join(dataRoot, 'rq3_repair', 'reprobreak', 'reprobreak_e2e.json')),
  });
  const written = writeLlmCost(summary, out);
  console.log(`LLM cost estimate: calls=${summary.total.calls} input=${summary.total.input_tokens_est} output=${summary.total.output_tokens_est} usd=$${summary.total.estimated_usd.toFixed(6)}`);
  console.log(`  wrote ${path.relative(process.cwd(), written.json)}${written.md ? ` and ${path.relative(process.cwd(), written.md)}` : ''}`);
}

main();

