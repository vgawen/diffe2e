// 外部目录（不放在源码树内）。
// - EXTERNAL_DIR：克隆的外部项目仓库；默认 <parent>/diffe2e-external，可用 DIFFE2E_EXTERNAL 覆盖。
//   布局：real-projects/<项目>、reprobreak/aut/<owner>__<repo>、reprobreak/ReproBreak。
// - SUBJECT_DIR：受控实验对象独立仓库；固定为源码同级目录 <parent>/diffe2e-subject。
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(HERE, '..', '..');
export const EXTERNAL_DIR = process.env.DIFFE2E_EXTERNAL
  ? path.resolve(process.env.DIFFE2E_EXTERNAL)
  : path.join(ROOT_DIR, '..', 'diffe2e-external');
export const SUBJECT_DIR = path.join(ROOT_DIR, '..', 'diffe2e-subject');

export const ext = (...parts) => path.join(EXTERNAL_DIR, ...parts);
export const subj = (...parts) => path.join(SUBJECT_DIR, ...parts);

export const DATA_DIR = path.join(ROOT_DIR, 'data');

// ReproBreak 断裂清单（不可变基准输入）：baseline 直接读 data/inputs/；
// 其他 run 由 init_run.mjs 复制到 data/runs/<run>/rq3_repair/reprobreak/。
export function reprobreakBreaks(runId = process.env.DIFFE2E_RUN || 'baseline') {
  return runId === 'baseline'
    ? path.join(DATA_DIR, 'inputs', 'reprobreak_breaks.json')
    : path.join(DATA_DIR, 'runs', runId, 'rq3_repair', 'reprobreak', 'reprobreak_breaks.json');
}
