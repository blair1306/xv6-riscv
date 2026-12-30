#!/bin/sh
# Build the RV64GC machine model to WebAssembly.
# Usage: ./build_engine.sh OUTPUT_DIR
set -eu
OUT=${1:-../public/assets}
SRC="$(cd "$(dirname "$0")" && pwd)/engine.c"
mkdir -p "$OUT"
FUNCS="eng_ram_ptr eng_disk_ptr eng_ram_size eng_disk_size eng_out_ptr eng_out_len eng_out_clear eng_evt_ptr eng_evt_count eng_evt_clear eng_regs_ptr eng_stop_ptr eng_dev_ptr eng_dirty_ptr eng_dirty_size eng_ddisk_ptr eng_ddisk_size eng_dirty_clear eng_ddisk_clear eng_reset eng_reset_cpu eng_run eng_step eng_bp_clear eng_bp_add eng_bp_remove eng_bp_skip_once eng_watch_add eng_watch_clear eng_trap_filter eng_trap_filter_clear eng_input_at eng_input_clear eng_inspect_phys eng_peek_phys eng_walk_ptr eng_walk_readonly eng_snapshot_devices eng_state_size eng_state_ptr eng_state_load eng_state_save eng_api_version eng_cycles eng_retired eng_time"
EXPORTS=""
for f in $FUNCS; do EXPORTS="$EXPORTS,_$f"; done
EXPORTS=${EXPORTS#,}
emcc "$SRC" -O3 -std=gnu11 \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createXv6Engine \
  -sENVIRONMENT=web,worker,node -sWASM_BIGINT=1 \
  -sALLOW_MEMORY_GROWTH=0 -sINITIAL_MEMORY=150MB -sSTACK_SIZE=262144 \
  -sFILESYSTEM=0 -sNO_DYNAMIC_EXECUTION=1 -sASSERTIONS=0 \
  -sEXPORTED_FUNCTIONS="[$EXPORTS]" \
  -sEXPORTED_RUNTIME_METHODS="[HEAPU8,HEAP8,HEAP16,HEAPU16,HEAP32,HEAPU32,HEAPU64,HEAPF64]" \
  -o "$OUT/engine.js"
