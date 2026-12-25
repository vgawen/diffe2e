import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from './paths.mjs';

// Guard for result-writing scripts: the baseline run is a read-only reference.
export function assertWritableRun(runId) {
  if (!runId || runId === 'baseline') {
    console.error('\nERROR: data/runs/baseline 是只读参考结果，不能被覆盖。');
    console.error('请先新建运行目录：node experiments/init_run.mjs <new-run-id>');
    console.error('然后使用 DIFFE2E_RUN=<new-run-id> 运行实验。\n');
    process.exit(1);
  }
  const runRoot = path.join(ROOT_DIR, 'data', 'runs', runId);
  if (!fs.existsSync(path.join(runRoot, 'run.json'))) {
    console.error(`\nERROR: run "${runId}" 尚未初始化。`);
    console.error(`请先运行：node experiments/init_run.mjs ${runId}\n`);
    process.exit(1);
  }
  return runId;
}
