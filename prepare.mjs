#!/usr/bin/env node
// 实验准备：一条命令完成全部环境准备 —— core 依赖、受控主体（自动克隆并调用
// ../diffe2e-subject/prepare.mjs：依赖 / Chromium / 25-commit work 历史）、外部仓库克隆与依赖安装
// （mermaid-live-editor、actual、tldraw）。
// 注：已移除旧版 RQ3 修复实验的 ReproBreak 基准及 4 个被测仓库（新版论文仅保留测试选择实验）。
//
// 用法：
//   node prepare.mjs                 # 幂等：已就绪的步骤自动跳过
//   node prepare.mjs --force         # 强制重装/重克隆
//   node prepare.mjs --only=deps,repos  # 只做指定组（deps|subject|repos，可逗号分隔）
//   node prepare.mjs --skip=actual,subject  # 跳过指定仓库 / 受控主体
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ext, SUBJECT_DIR } from './experiments/lib/paths.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SUBJECT_REPO = 'https://github.com/vgawen/diffe2e-subject.git';
const args = process.argv.slice(2);
const FORCE = args.includes('--force');
const ONLY = (args.find((a) => a.startsWith('--only=')) || '').split('=')[1] || null;
const ONLY_GROUPS = ONLY ? ONLY.split(',') : null;
const SKIP = (args.find((a) => a.startsWith('--skip=')) || '').split('=')[1] || '';

const ok = (m) => console.log(`  \x1b[32m✓\x1b[0m ${m}`);
const info = (m) => console.log(`  \x1b[36m·\x1b[0m ${m}`);
const warn = (m) => console.log(`  \x1b[33m!\x1b[0m ${m}`);
const bad = (m) => console.log(`  \x1b[31m✗\x1b[0m ${m}`);

const rel = (p) => path.relative(ROOT, p) || '.';
const exists = (p) => fs.existsSync(p);

function run(cmd, cwd = ROOT, timeout = 1800000) {
  return execSync(cmd, { cwd, stdio: 'pipe', timeout, env: { ...process.env, COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' } }).toString();
}

// 克隆：全量（不用 --depth / --filter），失败重试 3 次并退避。
// 已有仓库可能处于"工作区被删文件/稀疏检出残留"的损坏状态（例如之前的 sparse-checkout
// 实验留下了大量未恢复的删除）。检测到只有删除、没有本地修改时自动 reset --hard 修复。
function repairWorktree(dest) {
  try {
    const st = run('git status --porcelain', dest).trim();
    if (!st) return true;
    const lines = st.split('\n');
    const onlyDeletions = lines.every((l) => /^\s*D\s/.test(l) || /^D\s/.test(l));
    if (!onlyDeletions) { warn(`${rel(dest)} 有本地修改，未自动修复`); return true; }
    info(`${rel(dest)} 工作区有 ${lines.length} 个缺失文件（损坏/残留），自动 git reset --hard`);
    run('git reset --hard HEAD', dest);
    ok(`${rel(dest)} 工作区已修复`);
    return true;
  } catch { return true; }
}

// 离线镜像：DIFFE2E_CLONE_MIRROR 指向一个包含同名仓库的本地目录（如
//   /data/mirrors/microsoft__playwright 或 /data/mirrors/microsoft/playwright）。
// 存在时优先从镜像克隆，避免受限网络下访问 GitHub；origin 仍指回原 URL。
function mirrorFor(url, dest) {
  const root = process.env.DIFFE2E_CLONE_MIRROR;
  if (!root || !exists(root)) return null;
  const slug = url.replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\//g, '__');
  const cands = [path.join(root, path.basename(dest)), path.join(root, slug), path.join(root, slug + '.git')];
  for (const c of cands) if (exists(path.join(c, '.git')) || exists(path.join(c, 'HEAD'))) return c;
  return null;
}

function checkDiskSpace() {
  const minGb = parseFloat(process.env.DIFFE2E_MIN_FREE_GB || '10');
  try {
    const out = execSync(`df -Pk ${JSON.stringify(ROOT)}`, { stdio: 'pipe' }).toString().trim().split('\n');
    const cols = out[out.length - 1].split(/\s+/);
    const availGb = parseInt(cols[3], 10) / 1024 / 1024;
    if (availGb < minGb) warn(`可用磁盘约 ${availGb.toFixed(1)} GB，低于建议的 ${minGb} GB（可用 DIFFE2E_MIN_FREE_GB 调整）；全量克隆可能失败`);
    else ok(`可用磁盘约 ${availGb.toFixed(1)} GB（建议 ≥ ${minGb} GB）`);
  } catch { /* df 不可用时不影响主流程 */ }
}

function cloneFull(url, dest, { retries = 3 } = {}) {
  if (exists(path.join(dest, '.git'))) {
    if (!FORCE) { ok(`${rel(dest)} 已存在，跳过`); repairWorktree(dest); return true; }
    info(`${rel(dest)} 已存在，--force 重新克隆`);
    fs.rmSync(dest, { recursive: true, force: true });
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const mirror = mirrorFor(url, dest);
  const src = mirror || url;
  for (let i = 1; i <= retries; i++) {
    try {
      info(`克隆 ${mirror ? `${src}（本地镜像）` : url} → ${rel(dest)}（第 ${i}/${retries} 次，全量）`);
      execSync(`git clone --quiet ${JSON.stringify(src)} ${JSON.stringify(dest)}`, { stdio: 'pipe', timeout: 3600000 });
      if (mirror) { try { run(`git remote set-url origin ${JSON.stringify(url)}`, dest); } catch { /* best effort */ } }
      ok(`${rel(dest)} 克隆完成`);
      return true;
    } catch (e) {
      warn(`第 ${i} 次失败：${String(e.message).split('\n')[0].slice(0, 120)}`);
      fs.rmSync(dest, { recursive: true, force: true });
      if (i < retries) execSync('sleep 5');
    }
  }
  bad(`${rel(dest)} 克隆失败（网络问题？可稍后重跑本脚本，已完成的步骤会跳过）`);
  return false;
}

const steps = [];
const failures = [];

// ---------- 1. 运行时 ----------
steps.push({
  group: 'deps', name: 'Node 版本',
  check: () => {
    const major = parseInt(process.versions.node.split('.')[0], 10);
    if (major < 24) throw new Error(`需要 Node 24+，当前 ${process.versions.node}`);
  },
});

// corepack shim：真实项目 Playwright 配置的 webServer 会调用裸 `pnpm`（mermaid）或 `yarn`（actual），
// 仅靠 `corepack pnpm ...` 不会在 PATH 里生成 pnpm 命令，这里显式启用。
steps.push({
  group: 'deps', name: 'corepack shim（pnpm / yarn）',
  check: () => {
    try { run('corepack enable pnpm', ROOT, 60000); run('corepack enable yarn', ROOT, 60000); }
    catch { throw new Error('corepack enable 失败（Node 安装目录不可写？）请手动执行：corepack enable pnpm && corepack enable yarn'); }
    ok('pnpm / yarn shim 已启用（Playwright webServer 可直接调用 pnpm）');
  },
});

// ---------- 2. 依赖安装 ----------
for (const dir of ['core']) {
  steps.push({
    group: 'deps', name: `npm install · ${dir}`,
    check: () => {
      if (!exists(path.join(ROOT, dir, 'package.json'))) { warn(`${dir} 无 package.json，跳过`); return; }
      if (exists(path.join(ROOT, dir, 'node_modules')) && !FORCE) { ok(`${dir}/node_modules 已存在，跳过`); return; }
      run('npm install', path.join(ROOT, dir));
      ok(`${dir} 依赖安装完成`);
    },
  });
}

// tree-sitter 原生模块自检（原生构建失败是最常见的环境坑）
steps.push({
  group: 'deps', name: 'tree-sitter 自检',
  check: () => {
    // 写临时探针脚本再执行，避免 shell 引号转义问题
    const probePath = path.join(ROOT, 'core', '.tree-sitter-probe.mjs');
    fs.writeFileSync(probePath, [
      "import Parser from 'tree-sitter';",
      "import TS from 'tree-sitter-typescript';",
      "const p = new Parser(); p.setLanguage(TS.tsx);",
      "if (p.parse('const a=1').rootNode.type !== 'program') process.exit(2);",
      "console.log('ok');",
    ].join('\n'));
    try { run(`node ${JSON.stringify(path.basename(probePath))}`, path.join(ROOT, 'core'), 120000); }
    catch { fs.rmSync(probePath, { force: true }); throw new Error('tree-sitter 原生模块加载失败（需 C++ 构建链：Xcode CLT / build-essential）'); }
    fs.rmSync(probePath, { force: true });
    ok('tree-sitter 可用（原生模块加载正常）');
  },
});

// lock 一致性自检：node_modules 必须与 package-lock.json 一致（防止版本漂移）。
// 用 `npm ls --package-lock-only` 校验依赖树可满足，并核对关键包的精确版本。
const LOCK_TARGETS = [
  { dir: 'core', keys: ['tree-sitter', 'tree-sitter-typescript', 'typescript'] },
];

steps.push({
  group: 'deps', name: 'lock 一致性 + 关键版本自检',
  check: () => {
    for (const t of LOCK_TARGETS) {
      const dirAbs = path.join(ROOT, t.dir);
      const lockPath = path.join(dirAbs, 'package-lock.json');
      const pkgPath = path.join(dirAbs, 'package.json');
      if (!exists(lockPath)) throw new Error(`${t.dir} 缺少 package-lock.json`);
      const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const declared = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      for (const key of t.keys) {
        const want = declared[key];
        if (!want) throw new Error(`${t.dir}/package.json 未声明 ${key}`);
        const entry = lock.packages[`node_modules/${key}`];
        if (!entry) throw new Error(`${t.dir}: package-lock.json 中缺少 ${key}`);
        const locked = entry.version;
        const installed = (() => {
          try { return JSON.parse(fs.readFileSync(path.join(dirAbs, 'node_modules', key, 'package.json'), 'utf8')).version; }
          catch { return null; }
        })();
        if (installed && installed !== locked) {
          throw new Error(`${t.dir}: ${key} 已安装 ${installed} ≠ lock ${locked}（先 npm ci）`);
        }
        if (!installed) throw new Error(`${t.dir}: ${key} 未安装（先在 ${t.dir} 执行 npm ci）`);
        info(`${t.dir}: ${key} ${locked}${/[~^*]/.test(want) ? `（声明 ${want}）` : '（精确锁定）'}`);
      }
    }
    ok('lock 与 node_modules 一致');
  },
});

// ---------- 3. 受控主体（独立仓库）----------
if (!SKIP.split(',').includes('subject')) {
  steps.push({
    group: 'subject', name: '受控主体（diffe2e-subject）',
    check: () => {
      if (!exists(path.join(SUBJECT_DIR, 'prepare.mjs'))) {
        info(`未找到受控主体仓库，克隆 ${SUBJECT_REPO} → ${path.relative(ROOT, SUBJECT_DIR)}`);
        if (!cloneFull(SUBJECT_REPO, SUBJECT_DIR)) throw new Error('受控主体仓库克隆失败');
      } else {
        ok(`${path.relative(ROOT, SUBJECT_DIR)} 已存在，跳过克隆`);
      }
      info('运行 diffe2e-subject/prepare.mjs（依赖 / Chromium / work 历史，幂等）');
      execSync(`node prepare.mjs${FORCE ? ' --force' : ''}`, { cwd: SUBJECT_DIR, stdio: 'inherit', env: { ...process.env } });
      ok('受控主体准备完成');
    },
  });
}

// ---------- 4. 全量仓库克隆 ----------
// 固定在论文 baseline 回放窗口的终点提交，避免最新 HEAD 的 engines/依赖要求漂移
// （例如 mermaid HEAD 要求 Node >=26，而 baseline 的 6 个提交只要求 Node >=24.16）。
function checkoutPinned(key, dest, ref) {
  info(`${key}: checkout ${ref}`);
  try { run(`git cat-file -e ${ref}^{commit}`, dest, 60000); }
  catch { info(`${key}: 本地无 ${ref}，尝试 fetch --depth=1`); run(`git fetch --depth=1 origin ${ref}`, dest, 600000); }
  run(`git checkout -q ${ref}`, dest);
  ok(`${key} 已切到 ${ref}（detached HEAD）`);
}

const REPOS = [
  // 真实项目回放（RQ1 real / RQ2 real 样本）
  { key: 'mermaid', url: 'https://github.com/mermaid-js/mermaid-live-editor.git', dest: ext('real-projects', 'mermaid-live-editor'),
    checkout: '7f08e5b',
    after: () => {
      info('mermaid: corepack pnpm install');
      run('npm_config_engine_strict=false corepack pnpm install', ext('real-projects', 'mermaid-live-editor'), 3600000);
      ok('mermaid 依赖安装完成');
    } },
  { key: 'actual', url: 'https://github.com/actualbudget/actual.git', dest: ext('real-projects', 'actual'),
    after: () => { info('actual: corepack yarn install'); run('corepack yarn install', ext('real-projects', 'actual'), 3600000); ok('actual 依赖安装完成'); } },
  { key: 'tldraw', url: 'https://github.com/tldraw/tldraw.git', dest: ext('real-projects', 'tldraw'),
    checkout: '2d72105',
    after: () => {
      info("tldraw: corepack pnpm install --filter '{./apps/examples}...'");
      // 目录选择器 + 依赖展开必须写成 '{./apps/examples}...'：pnpm 12 把 './apps/examples...'
      // 当成字面路径，只装 apps/examples 自身，不会装 packages/tldraw 等 workspace 包的依赖，
      // 导致 Vite 运行时报 Failed to resolve import "@tldraw/editor"。
      run("npm_config_engine_strict=false corepack pnpm install --filter '{./apps/examples}...' --frozen-lockfile --ignore-scripts --prefer-offline",
        ext('real-projects', 'tldraw'), 3600000);
      // 生成覆盖复跑专用的 untracked 配置（e2e/__cov_playwright.config.ts、vite.cov.config.ts），
      // tldraw adapter 的 testOneCmd/testAllCmd 依赖它们；缺少时 Playwright 会立即失败并被记为 SKIP no_cov_vold。
      info('tldraw: 生成覆盖复跑配置（init_tldraw_cov）');
      run('node experiments/real-adapters/init_tldraw_cov.mjs', ROOT, 60000);
      ok('tldraw 依赖安装完成 + 覆盖配置已生成');
    } },
];

for (const r of REPOS) {
  if (SKIP.split(',').includes(r.key)) { info(`跳过 ${r.key}（--skip）`); continue; }
  steps.push({
    group: 'repos', name: `克隆 · ${r.key}`,
    check: () => {
      if (!cloneFull(r.url, r.dest)) return;
      if (r.checkout) checkoutPinned(r.key, r.dest, r.checkout);
      if (r.after) r.after();
    },
  });
}

// ---------- 执行 ----------
const groups = ['deps', 'subject', 'repos'];
for (const g of groups) {
  if (ONLY_GROUPS && !ONLY_GROUPS.includes(g)) continue;
  console.log(`\n\x1b[1m[${g}]\x1b[0m`);
  if (g === 'repos') checkDiskSpace();
  for (const s of steps.filter((x) => x.group === g)) {
    try { await s.check(); }
    catch (e) { bad(`${s.name}: ${String(e.message).split('\n')[0].slice(0, 160)}`); failures.push(s.name); }
  }
}

console.log('\n\x1b[1m=== 准备结果 ===\x1b[0m');
const summary = [
  ['core/node_modules', exists(path.join(ROOT, 'core/node_modules'))],
  ['subject：base/sideeffect 依赖', exists(path.join(SUBJECT_DIR, 'base/node_modules')) && exists(path.join(SUBJECT_DIR, 'sideeffect/node_modules'))],
  ['subject：work（25 commit）', exists(path.join(SUBJECT_DIR, 'work/.git'))],
  ['external/real-projects/mermaid-live-editor', exists(ext('real-projects', 'mermaid-live-editor', '.git'))],
  ['external/real-projects/actual', exists(ext('real-projects', 'actual', '.git'))],
  ['external/real-projects/tldraw', exists(ext('real-projects', 'tldraw', '.git'))],
];
for (const [k, v] of summary) (v ? ok : warn)(k);

if (failures.length) {
  console.log(`\n\x1b[33m${failures.length} 个步骤未完成\x1b[0m（网络问题可重跑本脚本，已完成项会自动跳过）：`);
  for (const f of failures) console.log(`  - ${f}`);
  process.exitCode = 1;
} else {
  console.log('\n\x1b[32m全部就绪\x1b[0m → 可直接运行实验，见 README.md「快速开始与复现步骤」。');
}
