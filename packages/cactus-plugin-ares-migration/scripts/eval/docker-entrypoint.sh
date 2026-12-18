#!/usr/bin/env bash
# Container entrypoint for @hyperledger-cacti/cactus-plugin-ares-migration.
#
# Configures which experiments run and for how many measured repetitions via
# CLI arguments (`--experiment`, `--runs`, `--ledger`, `--report-dir`, ...) or
# image/container environment defaults:
#
#   ARES_EXPERIMENTS  experiment number (`1`..`4`), `all`, or comma-separated
#                     list such as `1,2,3` (empty = CLI default)
#   ARES_WARMUPS      warm-up runs per block, e.g. `1` (default) or `0`
#   ARES_RUNS         measured repetitions per block, e.g. `10` (default) or `20`
#   ARES_CONFIDENCE   target confidence level in (0, 1), e.g. `0.95` (default)
#   ARES_LEDGER       optional default ledger pair (`evm-evm`, `evm-fabric`, `fabric-evm`, or `fabric-fabric`)
#   ARES_REPORT_DIR   optional default `--report-dir`
#   ARES_WORKERS      optional parallel worker count (`--workers <n>`)
#   ARES_CORES        optional CPU core count (`--cores <n>`)
#   ARES_MAX_BLOCKS   optional block cap per invocation (`--max-blocks <n>`)
#   ARES_MAX_BATCHES  optional chunk-batch cap per invocation (`--max-batches <n>`)
#
# Explicit CLI flags always take precedence over environment defaults.

set -euo pipefail

has_flag() {
  local needle="$1"
  shift
  for arg in "$@"; do
    if [ "$arg" = "$needle" ]; then
      return 0
    fi
  done
  return 1
}

if [ "$#" -eq 0 ]; then
  if [ -n "${ARES_EXPERIMENTS:-}" ]; then
    set -- run
  else
    set -- setup
  fi
fi

SUBCOMMAND="$1"

case "$SUBCOMMAND" in
  run|report|all)
    shift
    EXTRA_ARGS=()
    if [ -n "${ARES_REPORT_DIR:-}" ] && ! has_flag "--report-dir" "$@"; then
      EXTRA_ARGS+=("--report-dir" "${ARES_REPORT_DIR}")
    fi
    if [ -n "${ARES_LEDGER:-}" ] && ! has_flag "--ledger" "$@"; then
      EXTRA_ARGS+=("--ledger" "${ARES_LEDGER}")
    fi
    if [ -n "${ARES_WARMUPS:-}" ] && ! has_flag "--warmups" "$@"; then
      EXTRA_ARGS+=("--warmups" "${ARES_WARMUPS}")
    fi
    if [ -n "${ARES_RUNS:-}" ] && ! has_flag "--runs" "$@"; then
      EXTRA_ARGS+=("--runs" "${ARES_RUNS}")
    fi
    if [ "$SUBCOMMAND" != "report" ]; then
      if [ -n "${ARES_CONFIDENCE:-}" ] && ! has_flag "--confidence" "$@"; then
        EXTRA_ARGS+=("--confidence" "${ARES_CONFIDENCE}")
      fi
      if [ -n "${ARES_WORKERS:-}" ] && ! has_flag "--workers" "$@"; then
        EXTRA_ARGS+=("--workers" "${ARES_WORKERS}")
      fi
      if [ -n "${ARES_CORES:-}" ] && ! has_flag "--cores" "$@"; then
        EXTRA_ARGS+=("--cores" "${ARES_CORES}")
      fi
      if [ -n "${ARES_MAX_BLOCKS:-}" ] && ! has_flag "--max-blocks" "$@"; then
        EXTRA_ARGS+=("--max-blocks" "${ARES_MAX_BLOCKS}")
      fi
      if [ -n "${ARES_MAX_BATCHES:-}" ] && ! has_flag "--max-batches" "$@"; then
        EXTRA_ARGS+=("--max-batches" "${ARES_MAX_BATCHES}")
      fi
    fi

    if [ -n "${ARES_EXPERIMENTS:-}" ] && ! has_flag "--experiment" "$@"; then
      IFS=', ' read -r -a EXPS <<< "${ARES_EXPERIMENTS}"
      if [ "${#EXPS[@]}" -le 1 ]; then
        exec bun run scripts/eval-bun/eval.ts "$SUBCOMMAND" --experiment "${EXPS[0]}" ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"} "$@"
      fi
      for EXP in "${EXPS[@]}"; do
        [ -z "$EXP" ] && continue
        bun run scripts/eval-bun/eval.ts "$SUBCOMMAND" --experiment "$EXP" ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"} "$@"
      done
      exit 0
    fi

    exec bun run scripts/eval-bun/eval.ts "$SUBCOMMAND" ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"} "$@"
    ;;
  setup|render)
    shift
    EXTRA_ARGS=()
    if [ -n "${ARES_REPORT_DIR:-}" ] && ! has_flag "--report-dir" "$@"; then
      EXTRA_ARGS+=("--report-dir" "${ARES_REPORT_DIR}")
    fi
    if [ "$SUBCOMMAND" = "render" ] && [ -n "${ARES_CONFIDENCE:-}" ] && ! has_flag "--confidence" "$@"; then
      EXTRA_ARGS+=("--confidence" "${ARES_CONFIDENCE}")
    fi
    exec bun run scripts/eval-bun/eval.ts "$SUBCOMMAND" ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"} "$@"
    ;;
  *)
    exec bun run scripts/eval-bun/eval.ts "$@"
    ;;
esac
