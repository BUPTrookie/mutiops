#!/usr/bin/env bash
set -euo pipefail

# Parallel Ascend dual-track profiler:
#   Track 1 (NPU): msprof op (PipeUtilization, MemoryUB, ResourceConflictRatio, L2Cache, Roofline)
#   Track 2 (CPU): msprof op simulator (Binary Simulation -> trace.json + instr_exe.csv + code_exe.csv)
# Both tracks run concurrently in isolated directories and are condensed into one compact JSON report.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

MODE="both"
CANN_ENV="${ASCEND_CANN_ENV:-}"
SOC_VERSION=""
DEVICE_ID="0"
CORE_ID="0"
WORK_ROOT="/dev/shm/ascend_dual_profile"
APP=""
APP_ARGS=""
SIM_APP=""
SIM_APP_ARGS=""
WARM_UP="2"
LAUNCH_COUNT="1"
SIM_TIMEOUT_SEC="180"
MIN_BYTES=""
OPS=""
B_PEAK=""
P_PEAK=""
HOST_MEDIAN_US=""
OUTPUT_JSON=""
KEEP_RAW="false"

usage() {
  cat <<'EOF'
Usage: run_dual_track_profile.sh [options]

Required:
  --app <path>              Executable for on-device profiling (and simulator fallback)
  --soc-version <ver>       Target SoC version for simulator (e.g. Ascend910B3)

Optional:
  --mode <both|device|sim>  Execution mode (default: both)
  --cann-env <path>         Path to CANN set_env.sh (optional if already sourced)
  --device-id <id>          ASCEND_RT_VISIBLE_DEVICES value (default: 0)
  --core-id <id>            Core id to parse in simulator (default: 0)
  --work-root <dir>         Working/temp root directory (default: /dev/shm/ascend_dual_profile)
  --app-args "<args>"       Arguments passed to --app
  --sim-app <path>          Optional separate executable (e.g. built with -g) for simulator
  --sim-app-args "<args>"   Arguments passed to --sim-app (defaults to --app-args)
  --warm-up <n>             On-device msprof op warm-up runs (default: 2)
  --launch-count <n>        Kernel launches to collect (default: 1)
  --sim-timeout <sec>       Timeout in seconds for simulator track (default: 180)
  --min-bytes <num>         Theoretical minimum GM read+write bytes for Roofline & memAmp
  --ops <num>               Theoretical FLOPs for Roofline AI / MFU
  --b-peak <num>            Peak HBM bandwidth in Bytes/s (e.g. 1.6e12)
  --p-peak <num>            Peak compute in Ops/s (e.g. 3.2e14)
  --host-median-us <num>    Optional host/ACL-event median latency (us) for launch overhead split
  --output-json <path>      Write condensed JSON report to file (also printed to stdout)
  --keep-raw                Keep raw OPPROF_* directories instead of deleting after parsing
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode) MODE="$2"; shift 2 ;;
    --cann-env) CANN_ENV="$2"; shift 2 ;;
    --soc-version) SOC_VERSION="$2"; shift 2 ;;
    --device-id) DEVICE_ID="$2"; shift 2 ;;
    --core-id) CORE_ID="$2"; shift 2 ;;
    --work-root) WORK_ROOT="$2"; shift 2 ;;
    --app) APP="$2"; shift 2 ;;
    --app-args) APP_ARGS="$2"; shift 2 ;;
    --sim-app) SIM_APP="$2"; shift 2 ;;
    --sim-app-args) SIM_APP_ARGS="$2"; shift 2 ;;
    --warm-up) WARM_UP="$2"; shift 2 ;;
    --launch-count) LAUNCH_COUNT="$2"; shift 2 ;;
    --sim-timeout) SIM_TIMEOUT_SEC="$2"; shift 2 ;;
    --min-bytes) MIN_BYTES="$2"; shift 2 ;;
    --ops) OPS="$2"; shift 2 ;;
    --b-peak) B_PEAK="$2"; shift 2 ;;
    --p-peak) P_PEAK="$2"; shift 2 ;;
    --host-median-us) HOST_MEDIAN_US="$2"; shift 2 ;;
    --output-json) OUTPUT_JSON="$2"; shift 2 ;;
    --keep-raw) KEEP_RAW="true"; shift 1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ -z "$APP" && "$MODE" != "sim" ]]; then
  echo "Error: --app is required for mode=$MODE" >&2
  exit 2
fi
if [[ -z "$SIM_APP" ]]; then
  SIM_APP="$APP"
fi
if [[ -z "$SIM_APP" && "$MODE" != "device" ]]; then
  echo "Error: --sim-app or --app is required for mode=$MODE" >&2
  exit 2
fi
if [[ -z "$SIM_APP_ARGS" ]]; then
  SIM_APP_ARGS="$APP_ARGS"
fi
if [[ "$MODE" != "device" && -z "$SOC_VERSION" ]]; then
  echo "Error: --soc-version is required when simulator track is enabled" >&2
  exit 2
fi

if [[ -n "$CANN_ENV" && -f "$CANN_ENV" ]]; then
  # shellcheck disable=SC1090
  source "$CANN_ENV" >/dev/null 2>&1
fi

RUN_ID="run_$(date +%Y%m%d_%H%M%S)_$$"
RUN_DIR="${WORK_ROOT%/}/${RUN_ID}"
DEV_OUT="${RUN_DIR}/dev"
SIM_OUT="${RUN_DIR}/sim"
TMP_ROOT="${WORK_ROOT%/}/.tmp"
mkdir -p "$DEV_OUT" "$SIM_OUT" "$TMP_ROOT"

export TMPDIR="$TMP_ROOT"
export TEMP="$TMP_ROOT"
export TMP="$TMP_ROOT"

cleanup() {
  if [[ "$KEEP_RAW" != "true" ]]; then
    rm -rf "$RUN_DIR"
  fi
}
trap cleanup EXIT

DEV_LOG="${RUN_DIR}/dev.log"
SIM_LOG="${RUN_DIR}/sim.log"
DEV_TIME_FILE="${RUN_DIR}/dev.elapsed"
SIM_TIME_FILE="${RUN_DIR}/sim.elapsed"

DEV_PID=""
SIM_PID=""
DEV_RC=0
SIM_RC=0

run_device_track() {
  local t0 t1 rc
  t0=$(date +%s)
  # shellcheck disable=SC2086
  set +e
  ASCEND_RT_VISIBLE_DEVICES="$DEVICE_ID" \
    msprof op \
      --output="$DEV_OUT" \
      --aic-metrics=PipeUtilization,MemoryUB,ResourceConflictRatio,L2Cache,Roofline \
      --launch-count="$LAUNCH_COUNT" \
      --warm-up="$WARM_UP" \
      "$APP" $APP_ARGS >"$DEV_LOG" 2>&1
  rc=$?
  set -e
  t1=$(date +%s)
  echo "$((t1 - t0))" >"$DEV_TIME_FILE"
  return "$rc"
}

run_sim_track() {
  local t0 t1 rc
  t0=$(date +%s)
  # shellcheck disable=SC2086
  set +e
  timeout "$SIM_TIMEOUT_SEC" \
    msprof op simulator \
      --output="$SIM_OUT" \
      --soc-version="$SOC_VERSION" \
      --aic-metrics=PipeUtilization,ResourceConflictRatio \
      --core-id="$CORE_ID" \
      --launch-count="$LAUNCH_COUNT" \
      "$SIM_APP" $SIM_APP_ARGS >"$SIM_LOG" 2>&1
  rc=$?
  set -e
  t1=$(date +%s)
  echo "$((t1 - t0))" >"$SIM_TIME_FILE"
  return "$rc"
}

WALL_T0=$(date +%s)

if [[ "$MODE" == "both" || "$MODE" == "device" ]]; then
  run_device_track &
  DEV_PID=$!
fi

if [[ "$MODE" == "both" || "$MODE" == "sim" ]]; then
  run_sim_track &
  SIM_PID=$!
fi

if [[ -n "$DEV_PID" ]]; then
  set +e
  wait "$DEV_PID"
  DEV_RC=$?
  set -e
fi

if [[ -n "$SIM_PID" ]]; then
  set +e
  wait "$SIM_PID"
  SIM_RC=$?
  set -e
fi

WALL_T1=$(date +%s)
WALL_ELAPSED=$((WALL_T1 - WALL_T0))
DEV_ELAPSED=$(cat "$DEV_TIME_FILE" 2>/dev/null || echo "0")
SIM_ELAPSED=$(cat "$SIM_TIME_FILE" 2>/dev/null || echo "0")

DEV_OPPROF_DIR="$(find "$DEV_OUT" -maxdepth 2 -type d -name 'OPPROF_*' | sort | tail -n 1 || true)"
SIM_OPPROF_DIR="$(find "$SIM_OUT" -maxdepth 2 -type d -name 'OPPROF_*' | sort | tail -n 1 || true)"

PARSER_ARGS=(
  "--core-id" "$CORE_ID"
  "--mode" "$MODE"
  "--device-rc" "$DEV_RC"
  "--sim-rc" "$SIM_RC"
  "--wall-sec" "$WALL_ELAPSED"
  "--dev-sec" "$DEV_ELAPSED"
  "--sim-sec" "$SIM_ELAPSED"
)
[[ -n "$DEV_OPPROF_DIR" ]] && PARSER_ARGS+=("--dev-dir" "$DEV_OPPROF_DIR")
[[ -n "$SIM_OPPROF_DIR" ]] && PARSER_ARGS+=("--sim-dir" "$SIM_OPPROF_DIR")
[[ -f "$DEV_LOG" ]] && PARSER_ARGS+=("--dev-log" "$DEV_LOG")
[[ -f "$SIM_LOG" ]] && PARSER_ARGS+=("--sim-log" "$SIM_LOG")
[[ -n "$SOC_VERSION" ]] && PARSER_ARGS+=("--soc-version" "$SOC_VERSION")
[[ -n "$MIN_BYTES" ]] && PARSER_ARGS+=("--min-bytes" "$MIN_BYTES")
[[ -n "$OPS" ]] && PARSER_ARGS+=("--ops" "$OPS")
[[ -n "$B_PEAK" ]] && PARSER_ARGS+=("--b-peak" "$B_PEAK")
[[ -n "$P_PEAK" ]] && PARSER_ARGS+=("--p-peak" "$P_PEAK")
[[ -n "$HOST_MEDIAN_US" ]] && PARSER_ARGS+=("--host-median-us" "$HOST_MEDIAN_US")
[[ -n "$OUTPUT_JSON" ]] && PARSER_ARGS+=("--output-json" "$OUTPUT_JSON")

python3 "${SCRIPT_DIR}/parse_dual_track_profile.py" "${PARSER_ARGS[@]}"
