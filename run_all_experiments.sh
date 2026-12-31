#!/usr/bin/env bash
# ============================================================================
# DiffE2E 新论文实验一键运行脚本（2026-12-31）
#
# 覆盖当前论文所需的全部补跑/复跑实验：
#   1. 受控对象函数级覆盖采集（run_func_cov）
#   2. 受控 24 过渡四层逐层消融（run_ablation_layers）
#   3. actual-budget 稳态增量建图计时（measure_incremental_graph）
#   4. actual-budget 9 过渡三策略端到端实测（measure_three_strategy_cost --measure-full）
#   5. actual-budget 9 过渡四层归因 + --layers 逐层消融（run_rq1_real_graph）
#   6. mermaid-live-editor 5 过渡四层归因回放
#   7. tldraw-examples 12 过渡四层归因回放
#   8. 表 4-1 全量耗时补测（controlled / mermaid / tldraw，各 3 次中位）
#
# 用法（在任意目录执行均可）：
#   ./run_all_experiments.sh                       # 默认 run-id = paper_fill_YYYYMMDD
#   ./run_all_experiments.sh my_run_20261231       # 指定 run-id
#   ./run_all_experiments.sh --prepare             # 先执行 node prepare.mjs 环境准备
#   ./run_all_experiments.sh --force               # 忽略已有输出，强制全部重跑
#   ./run_all_experiments.sh --dry-run             # 只打印将要执行的命令，不实际运行
#
# 说明：
#   - 结果写入 data/runs/<RUN_ID>/，不会覆盖只读的 baseline；
#   - 同一 RUN_ID 重复执行会跳过已经完成的阶段（断点续跑）；
#   - 环境需已经执行过 `node prepare.mjs`（或加 --prepare 自动执行）；
#   - 全套实验耗时较长（约 2–3 小时，取决于机器与网络）。
# ============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$SCRIPT_DIR"
cd "$ROOT"

usage() {
  sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'
}

RUN_ID="${RUN_ID:-paper_fill_$(date +%Y%m%d)}"
FORCE=0
DO_PREPARE=0
DRY_RUN=0

for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    --prepare) DO_PREPARE=1 ;;
    --dry-run) DRY_RUN=1 ;;
    -h|--help) usage; exit 0 ;;
    --*) echo "未知参数：$arg" >&2; usage >&2; exit 1 ;;
    *) RUN_ID="$arg" ;;
  esac
done

if [ "$RUN_ID" = "baseline" ]; then
  echo "拒绝使用 baseline 作为 run-id（baseline 是只读参考结果）；请换一个 run-id。" >&2
  exit 1
fi

case "$RUN_ID" in
  *[!A-Za-z0-9._-]*|'')
    echo "非法 run-id：$RUN_ID（仅允许字母、数字、. _ -）" >&2
    exit 1
    ;;
esac

export DIFFE2E_RUN="$RUN_ID"
export COREPACK_ENABLE_DOWNLOAD_PROMPT="${COREPACK_ENABLE_DOWNLOAD_PROMPT:-0}"
export npm_config_engine_strict="${npm_config_engine_strict:-false}"

TARGET="$ROOT/data/runs/$RUN_ID"
BASELINE="$ROOT/data/runs/baseline"
EXTERNAL_DIR="${DIFFE2E_EXTERNAL:-$ROOT/../diffe2e-external}"
LOG_DIR="$TARGET/logs"
if [ "$DRY_RUN" != "1" ]; then
  LOG="$LOG_DIR/run_all_experiments_$(date +%Y%m%d_%H%M%S).log"
  mkdir -p "$LOG_DIR"
  exec > >(tee -a "$LOG") 2>&1
fi

trap 'echo "[ERROR] 第 $LINENO 行失败：$BASH_COMMAND" >&2' ERR

echo "============================================================"
echo "DiffE2E 全部实验一键运行"
echo "时间: $(date '+%Y-%m-%d %H:%M:%S')"
echo "工作目录: $ROOT"
echo "RUN_ID: $RUN_ID"
echo "输出目录: $TARGET"
echo "FORCE=$FORCE PREPARE=$DO_PREPARE DRY_RUN=$DRY_RUN"
echo "Node: $(node -v 2>/dev/null || echo '未找到 node')"
echo "============================================================"

run_cmd() {
  if [ "$DRY_RUN" = "1" ]; then
    printf '[dry-run]'
    printf ' %q' "$@"
    echo
    return 0
  fi
  echo "+ $(printf '%q ' "$@")"
  "$@"
}

need_path() {
  if [ ! -e "$1" ]; then
    echo "缺少必需路径：$1" >&2
    echo "请先运行：cd \"$ROOT\" && node prepare.mjs" >&2
    exit 1
  fi
}

copy_if_missing() {
  local src="$1" dst="$2"
  if [ -s "$dst" ]; then
    return 0
  fi
  if [ ! -s "$src" ]; then
    echo "缺少基线输入文件：$src" >&2
    exit 1
  fi
  if [ "$DRY_RUN" != "1" ]; then
    mkdir -p "$(dirname "$dst")"
  fi
  echo "复制输入：$src -> $dst"
  run_cmd cp "$src" "$dst"
}

graph_ok() {
  # 校验 graph jsonl：行数=expected、每行含 graph/cov_only、不是 SKIP/error 记录
  python3 - "$1" "$2" <<'PY'
import json, sys
path, expected = sys.argv[1], int(sys.argv[2])
try:
    rows = [json.loads(l) for l in open(path, encoding='utf-8') if l.strip()]
except Exception:
    sys.exit(1)
if len(rows) != expected:
    sys.exit(1)
for r in rows:
    if not isinstance(r, dict):
        sys.exit(1)
    if 'skipped' in r or 'error' in r:
        sys.exit(1)
    if not isinstance(r.get('graph'), dict) or not isinstance(r.get('cov_only'), dict):
        sys.exit(1)
sys.exit(0)
PY
}

run_stage() {
  local name="$1" marker="$2"; shift 2
  if [ "$DRY_RUN" != "1" ] && [ "$FORCE" != "1" ] && [ -s "$marker" ]; then
    echo "[SKIP] $name（已有输出：$marker）"
    return 0
  fi
  echo ""
  echo "------------------------------------------------------------"
  echo "[START] $name  ($(date '+%H:%M:%S'))"
  echo "------------------------------------------------------------"
  run_cmd "$@"
  if [ "$DRY_RUN" != "1" ]; then
    if [ ! -s "$marker" ]; then
      echo "[ERROR] 阶段未生成预期输出：$marker" >&2
      exit 1
    fi
    echo "[OK] $name"
  fi
}

run_graph_stage() {
  local name="$1" out="$2" expected="$3"; shift 3
  if [ "$DRY_RUN" != "1" ] && [ "$FORCE" != "1" ] && [ -s "$out" ] && graph_ok "$out" "$expected"; then
    echo "[SKIP] $name（已有有效输出：$out）"
    return 0
  fi
  if [ "$DRY_RUN" != "1" ] && [ -e "$out" ]; then
    echo "[WARN] $name：已有输出但校验未通过（行数/SKIP/error），将重跑并覆盖：$out"
    rm -f "$out"
  fi
  echo ""
  echo "------------------------------------------------------------"
  echo "[START] $name  ($(date '+%H:%M:%S'))"
  echo "------------------------------------------------------------"
  run_cmd "$@"
  if [ "$DRY_RUN" != "1" ]; then
    if ! graph_ok "$out" "$expected"; then
      echo "[ERROR] $name 输出校验失败（预期 $expected 行且无 SKIP/error）：$out" >&2
      exit 1
    fi
    echo "[OK] $name（$expected 行）"
  fi
}

# ---------------------------------------------------------------------------
# 0. 可选环境准备
# ---------------------------------------------------------------------------
if [ "$DO_PREPARE" = "1" ]; then
  echo ""
  echo "------------------------------------------------------------"
  echo "[START] prepare：环境准备  ($(date '+%H:%M:%S'))"
  echo "------------------------------------------------------------"
  run_cmd node prepare.mjs
fi

if [ "$DRY_RUN" != "1" ]; then
  # corepack shim（mermaid/actual Playwright webServer 需要裸 pnpm/yarn 命令）
  if command -v corepack >/dev/null 2>&1; then
    corepack enable pnpm >/dev/null 2>&1 || true
    corepack enable yarn >/dev/null 2>&1 || true
  fi
fi

# ---------------------------------------------------------------------------
# 1. 前置检查 + 新建/恢复 run 目录
# ---------------------------------------------------------------------------
need_path "$ROOT/core/node_modules"
need_path "$ROOT/../diffe2e-subject/work"
need_path "$EXTERNAL_DIR/real-projects/actual"
need_path "$EXTERNAL_DIR/real-projects/mermaid-live-editor"
need_path "$EXTERNAL_DIR/real-projects/tldraw"
need_path "$BASELINE/rq1_selection/rq1_dataset.jsonl"
need_path "$BASELINE/rq1_selection/real/actual_desktop_rq1.jsonl"
need_path "$BASELINE/rq1_selection/real/mermaid_live_rq1.jsonl"
need_path "$BASELINE/rq1_selection/real/tldraw_examples_rq1.jsonl"

ACTUAL_REPO="$EXTERNAL_DIR/real-projects/actual"
if [ "$DRY_RUN" != "1" ]; then
  if ! git -C "$ACTUAL_REPO" cat-file -e 19cea1a^{commit} 2>/dev/null; then
    echo "actual 仓库缺少提交 19cea1a，请先确保 prepare 已克隆完整历史。" >&2
    exit 1
  fi
fi

if [ "$DRY_RUN" != "1" ]; then
  if [ ! -d "$TARGET" ]; then
    echo "[INIT] 新建 run 目录：$RUN_ID"
    node experiments/init_run.mjs "$RUN_ID"
  else
    echo "[RESUME] run 目录已存在，继续使用：$TARGET"
    mkdir -p "$TARGET/rq1_selection/real" "$TARGET/rq4_cost/real"
  fi
else
  echo "[dry-run] 若目录不存在则执行：node experiments/init_run.mjs $RUN_ID"
fi

# 拷贝冻结的基线输入（只读 baseline -> 当前 run；已存在则保留）
copy_if_missing "$BASELINE/rq1_selection/rq1_dataset.jsonl" "$TARGET/rq1_selection/rq1_dataset.jsonl"
copy_if_missing "$BASELINE/rq1_selection/real/actual_desktop_rq1.jsonl" "$TARGET/rq1_selection/real/actual_desktop_rq1.jsonl"
copy_if_missing "$BASELINE/rq1_selection/real/mermaid_live_rq1.jsonl" "$TARGET/rq1_selection/real/mermaid_live_rq1.jsonl"
copy_if_missing "$BASELINE/rq1_selection/real/tldraw_examples_rq1.jsonl" "$TARGET/rq1_selection/real/tldraw_examples_rq1.jsonl"

# ---------------------------------------------------------------------------
# 2. 受控对象：函数级覆盖采集 + 四层逐层消融（表 4-7）
# ---------------------------------------------------------------------------
run_stage "1/8 受控对象函数级覆盖采集（run_func_cov）" \
  "$TARGET/rq1_selection/func_cov_result.json" \
  node experiments/rq1_selection/run_func_cov.mjs

run_stage "2/8 受控 24 过渡逐层消融（run_ablation_layers）" \
  "$TARGET/rq1_selection/ablation_layers.json" \
  node experiments/rq1_selection/run_ablation_layers.mjs

# ---------------------------------------------------------------------------
# 3. actual-budget 稳态增量建图计时（表 4-10 最右列）
#    需在 19cea1a 快照上测量（与论文 1,523 个源文件口径一致）
# ---------------------------------------------------------------------------
if [ "$DRY_RUN" != "1" ]; then
  echo ""
  echo "[PREP] actual 仓库切到 19cea1a（measure_incremental_graph 按当前 HEAD 统计）"
  git -C "$ACTUAL_REPO" checkout -f 19cea1a
fi
run_stage "3/8 actual-budget 稳态增量建图计时（measure_incremental_graph）" \
  "$TARGET/rq4_cost/real/actual_desktop_incremental_timing.json" \
  node experiments/rq4_cost/measure_incremental_graph.mjs \
  experiments/real-adapters/adapters/actual_desktop.json 10 5 3

# ---------------------------------------------------------------------------
# 4. actual-budget 9 过渡三策略端到端成本实测（表 4-11 / 下载版表 4-7）
#    阶段 1：采集 V_old 覆盖并校验选中清单
#    阶段 2：--measure-only --measure-full（9 个过渡全量也实跑，每臂 3 次）
# ---------------------------------------------------------------------------
PLAN_FILE="$TARGET/rq4_cost/real/actual_desktop_three_strategy_plan.json"
FINAL_FILE="$TARGET/rq4_cost/real/actual_desktop_three_strategy.json"
if [ "$FORCE" = "1" ]; then
  run_stage "4a/8 三策略成本：阶段1 采集覆盖/重算清单（--plan-only --force-plan）" \
    "$PLAN_FILE" \
    node experiments/rq4_cost/measure_three_strategy_cost.mjs --plan-only --force-plan
else
  run_stage "4a/8 三策略成本：阶段1 采集覆盖/重算清单（--plan-only）" \
    "$PLAN_FILE" \
    node experiments/rq4_cost/measure_three_strategy_cost.mjs --plan-only
fi
run_stage "4b/8 三策略成本：阶段2 实测计时（--measure-only --measure-full）" \
  "$FINAL_FILE" \
  node experiments/rq4_cost/measure_three_strategy_cost.mjs --measure-only --measure-full

# ---------------------------------------------------------------------------
# 5. actual-budget 9 过渡四层归因回放 + --layers 逐层消融
# ---------------------------------------------------------------------------
ACTUAL_GRAPH="$TARGET/rq1_selection/real/actual_desktop_rq1_graph.jsonl"
ACTUAL_LAYERS="$TARGET/rq1_selection/real/actual_desktop_rq1_layers.jsonl"
ACTUAL_LAYERS_SUMMARY="$TARGET/rq1_selection/real/actual_desktop_rq1_layers_summary.json"
if [ "$DRY_RUN" != "1" ] && [ "$FORCE" != "1" ] \
   && [ -s "$ACTUAL_GRAPH" ] && graph_ok "$ACTUAL_GRAPH" 9 \
   && [ -s "$ACTUAL_LAYERS" ] && [ -s "$ACTUAL_LAYERS_SUMMARY" ]; then
  echo "[SKIP] 5/8 actual-budget 四层归因 + --layers 逐层消融（已有有效输出）"
else
  echo ""
  echo "------------------------------------------------------------"
  echo "[START] 5/8 actual-budget 四层归因 + --layers 逐层消融  ($(date '+%H:%M:%S'))"
  echo "------------------------------------------------------------"
  run_cmd node experiments/real-adapters/run_rq1_real_graph.mjs \
    experiments/real-adapters/adapters/actual_desktop.json 9 --layers
  if [ "$DRY_RUN" != "1" ]; then
    if ! graph_ok "$ACTUAL_GRAPH" 9; then
      echo "[ERROR] actual-budget graph 回放输出校验失败：$ACTUAL_GRAPH" >&2
      exit 1
    fi
    if [ ! -s "$ACTUAL_LAYERS" ] || [ ! -s "$ACTUAL_LAYERS_SUMMARY" ]; then
      echo "[ERROR] actual-budget --layers 输出缺失：$ACTUAL_LAYERS / $ACTUAL_LAYERS_SUMMARY" >&2
      exit 1
    fi
    echo "[OK] 5/8 actual-budget 四层归因 + --layers"
  fi
fi

# ---------------------------------------------------------------------------
# 6. mermaid-live-editor 5 过渡四层归因回放
# ---------------------------------------------------------------------------
run_graph_stage "6/8 mermaid-live-editor 5 过渡四层归因回放" \
  "$TARGET/rq1_selection/real/mermaid_live_rq1_graph.jsonl" 5 \
  node experiments/real-adapters/run_rq1_real_graph.mjs \
  experiments/real-adapters/adapters/mermaid_live.json 5

# ---------------------------------------------------------------------------
# 7. tldraw-examples 12 过渡四层归因回放
# ---------------------------------------------------------------------------
TLDRAW_GRAPH="$TARGET/rq1_selection/real/tldraw_examples_rq1_graph.jsonl"
if [ "$DRY_RUN" != "1" ] && [ "$FORCE" != "1" ] \
   && [ -s "$TLDRAW_GRAPH" ] && graph_ok "$TLDRAW_GRAPH" 12; then
  echo "[SKIP] 7/8 tldraw-examples 12 过渡四层归因回放（已有有效输出）"
else
  if [ "$DRY_RUN" != "1" ] && [ -e "$TLDRAW_GRAPH" ]; then
    echo "[WARN] tldraw 已有输出校验未通过，将重跑：$TLDRAW_GRAPH"
    rm -f "$TLDRAW_GRAPH"
  fi
  echo ""
  echo "------------------------------------------------------------"
  echo "[START] 7/8 tldraw-examples 12 过渡四层归因回放  ($(date '+%H:%M:%S'))"
  echo "------------------------------------------------------------"
  # 确保多源覆盖配置已生成（init_tldraw_cov 写入两个 untracked 配置文件，幂等）
  run_cmd node experiments/real-adapters/init_tldraw_cov.mjs
  run_cmd node experiments/real-adapters/run_rq1_real_graph.mjs \
    experiments/real-adapters/adapters/tldraw.json 12
  if [ "$DRY_RUN" != "1" ]; then
    if ! graph_ok "$TLDRAW_GRAPH" 12; then
      echo "[ERROR] tldraw graph 回放输出校验失败：$TLDRAW_GRAPH" >&2
      exit 1
    fi
    echo "[OK] 7/8 tldraw-examples 四层归因回放"
  fi
fi

# ---------------------------------------------------------------------------
# 8. 表 4-1 全量耗时补测（controlled / mermaid / tldraw）
# ---------------------------------------------------------------------------
TABLE41_SUMMARY="$TARGET/rq4_cost/real/table41_full_timing_summary.json"
run_stage "8/8 表 4-1 全量耗时补测（controlled / mermaid / tldraw）" \
  "$TABLE41_SUMMARY" \
  node experiments/rq4_cost/measure_table41_full_timing.mjs

# ---------------------------------------------------------------------------
# 9. 完成 + 输出清单
# ---------------------------------------------------------------------------
echo ""
echo "============================================================"
echo "[DONE] 全部实验阶段完成  $(date '+%Y-%m-%d %H:%M:%S')"
echo "输出目录：$TARGET"
echo "关键产物："
for f in \
  "$TARGET/rq1_selection/func_cov_result.json" \
  "$TARGET/rq1_selection/ablation_layers.json" \
  "$TARGET/rq4_cost/real/actual_desktop_incremental_timing.json" \
  "$TARGET/rq4_cost/real/actual_desktop_three_strategy_plan.json" \
  "$TARGET/rq4_cost/real/actual_desktop_three_strategy.json" \
  "$TARGET/rq1_selection/real/actual_desktop_rq1_graph.jsonl" \
  "$TARGET/rq1_selection/real/actual_desktop_rq1_layers.jsonl" \
  "$TARGET/rq1_selection/real/actual_desktop_rq1_layers_summary.json" \
  "$TARGET/rq1_selection/real/mermaid_live_rq1_graph.jsonl" \
  "$TARGET/rq1_selection/real/tldraw_examples_rq1_graph.jsonl" \
  "$TARGET/rq4_cost/real/table41_full_timing_summary.json"; do
  [ -s "$f" ] && echo "  $f"
done
if [ "$DRY_RUN" != "1" ] && [ -n "${LOG:-}" ]; then
  echo "运行日志：$LOG"
fi
echo "============================================================"
