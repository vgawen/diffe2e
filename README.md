# DiffE2E：代码变更感知的端到端回归测试实验包

## 目录结构

```
diffe2e/
├── README.md                    本文件
│
├── core/                        纯函数内核 + 共置单测
│   ├── fixtures/                Semantic UI Diff 的 JSX 夹具（App.old.tsx / App.new.tsx）
│   └── src/
│       ├── graph/               建图与选择：extract / resolve / semanticResolve /
│       │                        fileRoutes / testEdges / select / attribution / graph / workspace
│       ├── llm/                 LLM client（无 key 时走确定性 stub）
│       ├── selector / metrics / outcome_oracle / statedep / covinject / covpath / gap /
│       │  diff / astEntities / coverageMap / uidiff / domdiff / generate / fewshot /
│       │  repair / staleness / locatorEquiv / stats / oracle / reporter
│       └── *.test.mjs           与源码同目录的单元测试
│
├── experiments/                 实验驱动代码（按 RQ / 用途分组）
│   ├── aggregate.mjs            跨 RQ 汇总 → data/runs/<run>/common/aggregate.json
│   ├── init_run.mjs             新建独立运行目录 data/runs/<run-id>/（仅允许不存在的 run-id；baseline 只读）
│   ├── lib/                     共享模块：paths.mjs（外部目录/基准输入）、replay.mjs（subject 回放/覆盖率/清单）、
│   │                            baselines.mjs（基线选择器）、compute.mjs（选择指标计算）
│   ├── rq1_selection/           RQ1：run_rq1、run_graph_selection（四层归因选择）、run_func_cov、
│   │                            func_cov_attribution、analyze、analyze_real、uidiff_loop、run_uidiff_dynamic、
│   │                            select_uidiff_dynamic、run_sideeffect、run_safety_mutation、verify_graph_incremental 等
│   ├── rq2_generation/          RQ2：run_rq2
│   ├── rq3_repair/              RQ3：run_rq3、validate_rq3_diagnosis、reprobreak/（gate / reprobreak*）
│   ├── rq4_cost/                RQ4：run_rq4_cost、run_rq4_batch、rq4_batch、llm_cost、run_llm_cost
│   ├── real-adapters/           真实项目适配层：engine、adapters/、run_rq1_real*、run_rq2_real、validate_real_*、
│   │                            verify_real_incremental、fetch_repos、scan_ui、compare_pro90、init_tldraw_cov 等
│   ├── annotation/              人工标注与一致性校准流程
│   │   ├── lib/                 共享库（context 抓取/遮蔽、预标注共享、盲表行构造）
│   │   ├── materials/           盲评上下文 / 主表 / 工作表 / 盲评包生成
│   │   ├── prelabel/            LLM 预标注与重复采样分析
│   │   └── scoring/             回收合并、校验、分歧清单、评分与回填
│   └── archive/                 各历史批次的生成脚本与校验清单留档：
│                                expansion_20261108/{gaps,rq3}、new5_v2_20261108、new10_20261108
│
├── data/                        实验数据与实验结果（按 run + RQ 分）
│   ├── inputs/                  不可变基准输入（reprobreak_breaks.json：ReproBreak 449 条断裂）
│   └── runs/
│       ├── baseline/            当前论文定稿结果（默认 run）
│       │   ├── rq1_selection/   RQ1 数据集、图选择结果、真实项目 RQ1、副作用/召回验证
│       │   ├── rq2_generation/  RQ2 双臂结果（n=3，含受控盲表 rq2_subject_*）、真实项目 RQ2；扩样批次在 batches/（new5_v2 / new10 / repro_c03）
│       │   ├── rq3_repair/      RQ3 受控修复、ReproBreak 全套结果
│       │   ├── rq4_cost/        RQ4 成本、LLM 成本、真实项目 RQ4
│       │   └── common/          语义界面差分闭环案例、人工标注（annotation/）、扩样（batches/expansion_20261108）、aggregate.json
│       └── <run-id>/            后续复跑的独立目录（相同 RQ 结构）
│
├── prepare.mjs                  一键环境准备：core 依赖 / 受控主体 / Chromium / 外部仓库克隆
├── .env.example                 LLM key 模板（真实 key 不随包分发）
└── .gitignore                   运行产物与本地环境忽略规则
```
## 快速开始与复现步骤

**环境准备**（Node 24+；只需在仓库根目录运行一次 `node prepare.mjs`）：

```bash
node prepare.mjs   # 一键准备全部环境：core 依赖 + 受控主体（含 Chromium 与 25-commit work 历史）+ 外部仓库克隆 + 数据校验
```

**0) 新建独立运行目录（必须）**：`data/runs/baseline/` 是只读参考结果，不能被覆盖。`init_run.mjs` 只创建**不存在**的新 run-id（已存在或 `baseline` 会报错拒绝）：

```bash
node experiments/init_run.mjs repro_quickstart
export DIFFE2E_RUN=repro_quickstart
```

**1) 受控主体主实验**（无需 LLM key）：

```bash
node experiments/rq1_selection/run_rq1.mjs && node experiments/rq1_selection/analyze.mjs          # 文件级基线 + 统计（先生成 rq1_dataset.jsonl）
node experiments/rq1_selection/run_func_cov.mjs              # 采集 V_old 逐用例函数级 CDP 覆盖（依赖 rq1_dataset.jsonl）
node experiments/rq1_selection/run_graph_selection.mjs      # RQ1 主方法 → data/runs/<run>/rq1_selection/rq1_graph.json（依赖 rq1_dataset.jsonl + 函数级覆盖）
node experiments/rq1_selection/uidiff_loop.mjs && node experiments/rq1_selection/run_uidiff_dynamic.mjs  # 语义界面差分闭环案例
node experiments/rq1_selection/run_sideeffect.mjs && node experiments/rq1_selection/run_safety_mutation.mjs  # 副作用 / 召回压力测试
```

**2) 真实 LLM 实验：RQ2 / RQ3 / RQ4**（复制 `.env.example` 为 `.env` 并填入 `DEEPSEEK_API_KEY`；无 key 时走确定性 stub）：

```bash
node --env-file=.env experiments/rq2_generation/run_rq2.mjs
node --env-file=.env experiments/rq3_repair/run_rq3.mjs
node experiments/rq4_cost/run_rq4_cost.mjs experiments/real-adapters/adapters/actual_desktop.json "" 2 3 34
node experiments/rq4_cost/run_rq4_batch.mjs data/runs/baseline/rq1_selection/real/actual_desktop_rq1.jsonl data/runs/baseline/rq4_cost/real/actual_desktop_rq4.json dual
node experiments/rq4_cost/run_llm_cost.mjs
```

**3) ReproBreak（RQ3 修复边界）**：

```bash
# ReproBreak 仓库已由 node prepare.mjs 克隆到 ../diffe2e-external/reprobreak/ReproBreak
node experiments/rq3_repair/reprobreak/reprobreak.mjs                  # 离线刻画：可达性 + 改写器上界
RB_LIMIT=449 node --env-file=.env experiments/rq3_repair/reprobreak/reprobreak_e2e.mjs   # 端到端规则臂 + LLM 臂
# 可选：语义子集 n=90 的推理模型对照
LLM_MODEL=deepseek-v4-pro RB_SUBSET=semantic RB_LIMIT=90 RB_CONCURRENCY=6 \
  RB_OUT=data/runs/<run>/rq3_repair/reprobreak/reprobreak_e2e_pro90.json \
  node --env-file=.env experiments/rq3_repair/reprobreak/reprobreak_e2e.mjs
node experiments/real-adapters/compare_pro90.mjs
```

**人工校准评分**：对 `data/runs/baseline/common/annotation/rq2_real_to_annotate.csv` 或 `rq3_reprobreak_to_annotate.csv` 运行
`node experiments/annotation/scoring/score.mjs <csv>`（脚本见 `experiments/annotation/`）。

### 多次运行：结果按 run 独立存放

每次实验运行使用一个独立的 `run-id`；结果写入 `data/runs/<run-id>/`，互不覆盖。`baseline` 是当前论文使用的只读参考结果：实验脚本会拒绝写入 `baseline`，也必须先通过 `init_run.mjs` 新建一个不存在的 run-id 并设置 `DIFFE2E_RUN`（未设置时默认读取 `baseline`，运行实验会被拒绝）。

```bash
# 1) 初始化新的运行目录（自动创建 rq1/rq2/rq3/rq4/common 结构，并复制 ReproBreak 输入数据）
node experiments/init_run.mjs 2026-12-25_rerun

# 2) 之后所有实验命令前加 DIFFE2E_RUN 即可写入该 run（示例：重跑 RQ1，注意先产出 rq1_dataset.jsonl）
DIFFE2E_RUN=2026-12-25_rerun node experiments/rq1_selection/run_rq1.mjs
DIFFE2E_RUN=2026-12-25_rerun node experiments/rq1_selection/run_func_cov.mjs
DIFFE2E_RUN=2026-12-25_rerun node experiments/rq1_selection/run_graph_selection.mjs
DIFFE2E_RUN=2026-12-25_rerun node experiments/aggregate.mjs   # 汇总到 data/runs/2026-12-25_rerun/common/
```



## 单元测试

```bash
cd core && npm test
cd .. && node --test $(find experiments -name '*.test.mjs')
```

> 依赖由 `node prepare.mjs` 安装到 `core/node_modules`；若尚未安装，3 个导入 `typescript` 的实验单测会报 `Cannot find module 'typescript'`。
