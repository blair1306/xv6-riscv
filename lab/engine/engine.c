// xv6 Internals Lab - single-hart RV64GC machine model
//
// This file is compiled to WebAssembly with Emscripten and also with a
// host C compiler for tests.  It executes the pinned xv6 kernel image
// unmodified and models the QEMU 'virt' machine devices used by the fork:
// RAM, 16550 UART, PLIC, Sstc timer and modern virtio-mmio block.
//
// Design notes:
//  - The virtual clock advances one tick per instruction attempt.  Idle
//    WFI advances the clock directly to the next eligible timer event.
//    This policy is deterministic and independent of browser frame rate.
//  - All inspection exports are side-effect free.  Translation walks for
//    the debugger do not set A/D bits and do not consume UART or PLIC data.
//  - 64-bit values stay in 64-bit fields in WASM memory; JS reads them with
//    DataView.getBigUint64 (no lossy Number conversions).
//  - No floating point instructions occur in the pinned xv6 binaries.  If
//    an unsupported instruction is encountered it traps as illegal instead
//    of being skipped.

#include <stdint.h>
#include <stddef.h>
#include <string.h>

#define RAM_BASE   0x80000000ULL
#define RAM_SIZE   (128ULL * 1024ULL * 1024ULL)
#define RAM_PAGES  (RAM_SIZE / 4096ULL)
#define PAGE_SIZE  4096ULL
#define PHYSTOP    (RAM_BASE + RAM_SIZE)

#define DISK_BYTES (2ULL * 1024ULL * 1024ULL)
#define DISK_SECTORS (DISK_BYTES / 512ULL)

#define UART0      0x10000000ULL
#define UART0_IRQ  10
#define VIRTIO0    0x10001000ULL
#define VIRTIO0_IRQ 1
#define PLIC       0x0c000000ULL
#define PLIC_SIZE  0x04000000ULL
#define TRAMPOLINE (0x40000000ULL - 4096ULL)
#define MAXVA      (1ULL << 38)

#define PTE_V (1ULL << 0)
#define PTE_R (1ULL << 1)
#define PTE_W (1ULL << 2)
#define PTE_X (1ULL << 3)
#define PTE_U (1ULL << 4)
#define PTE_A (1ULL << 6)
#define PTE_D (1ULL << 7)

#define SSTATUS_SIE   (1ULL << 1)
#define SSTATUS_SPIE  (1ULL << 5)
#define SSTATUS_SPP   (1ULL << 8)
#define SSTATUS_SUM   (1ULL << 18)
#define SSTATUS_MXR   (1ULL << 19)
#define SSTATUS_UXL   (3ULL << 32)
#define SSTATUS_READONLY_MASK (SSTATUS_UXL | (1ULL << 63))

#define MSTATUS_MIE   (1ULL << 3)
#define MSTATUS_MPIE  (1ULL << 7)
#define MSTATUS_MPP_MASK (3ULL << 11)
#define MSTATUS_MPP_S (1ULL << 11)
#define MSTATUS_MPP_U (0ULL << 11)
#define MSTATUS_MPP_M (3ULL << 11)
#define MSTATUS_UXL   (3ULL << 32)
#define MSTATUS_SXL   (2ULL << 34)

#define MENVCFG_ADUE (1ULL << 61)
#define MENVCFG_STCE (1ULL << 63)

#define PRIV_U 0
#define PRIV_S 1
#define PRIV_M 3

#define CAUSE_ILLEGAL 2
#define CAUSE_BREAKPOINT 3
#define CAUSE_MISALIGNED_LOAD 4
#define CAUSE_MISALIGNED_STORE 6
#define CAUSE_ECALL_U 8
#define CAUSE_ECALL_S 9
#define CAUSE_ECALL_M 11
#define CAUSE_FETCH_PAGE 12
#define CAUSE_LOAD_PAGE 13
#define CAUSE_STORE_PAGE 15
#define CAUSE_FETCH_ACCESS 1
#define CAUSE_LOAD_ACCESS 5
#define CAUSE_STORE_ACCESS 7

#define IRQ_S_SOFT 1
#define IRQ_S_TIMER 5
#define IRQ_S_EXTERNAL 9

// ---------------------------------------------------------------- storage

static uint8_t ram[RAM_SIZE] __attribute__((aligned(4096)));
static uint8_t disk[DISK_BYTES] __attribute__((aligned(4096)));

// 4 KiB bitmap for 32768 RAM pages; 512 bytes for 4096 disk sectors.
static uint8_t ram_dirty[RAM_PAGES / 8];
static uint8_t disk_dirty[DISK_SECTORS / 8];

#define EVT_CAP 32768
#define EVT_BYTES 64
typedef struct __attribute__((packed)) {
  uint64_t seq;
  uint32_t kind;
  uint32_t flags;
  uint64_t before;
  uint64_t after;
  uint64_t pc;
  uint64_t a;
  uint64_t b;
  uint64_t c;
} Event;
static Event events[EVT_CAP];
static uint32_t evt_r = 0, evt_w = 0;
static uint64_t evt_seq = 1;

enum {
  EVT_TRAP = 1,
  EVT_TRAP_RETURN = 2,
  EVT_BREAKPOINT = 3,
  EVT_WATCH = 4,
  EVT_UART_TX = 5,
  EVT_UART_RX = 6,
  EVT_DISK_REQ = 7,
  EVT_DISK_DONE = 8,
  EVT_TIMER = 9,
  EVT_ECALL = 10,
  EVT_STOP = 11,
  EVT_IDLE = 12,
  EVT_RESET = 13,
  EVT_SYSCALL_RET = 14,
  EVT_INPUT_QUEUED = 15,
  EVT_ECALL_ARGS = 16
};

#define OUT_CAP (256 * 1024)
static uint8_t out_buf[OUT_CAP];
static uint32_t out_len = 0;

// Input queue entries delivered at exact virtual-clock boundaries.
#define INPUT_CAP 4096
typedef struct {
  uint64_t time;
  uint8_t byte;
  uint8_t pad[7];
} InputEntry;
static InputEntry input_q[INPUT_CAP];
static uint32_t input_head = 0, input_tail = 0;

// ---------------------------------------------------------------- CPU

typedef struct {
  uint64_t x[32];
  uint64_t pc;
  uint32_t priv;      // PRIV_U/S/M
  uint64_t cycles;    // virtual time / execution history position
  uint64_t retired;
  uint64_t attempts;

  // CSRs
  uint64_t sstatus, sie, stvec, sscratch, sepc, scause, stval, satp;
  uint64_t stimecmp;
  uint64_t mstatus, misa, medeleg, mideleg, mie, mtvec, mscratch;
  uint64_t mepc, mcause, mtval, mip;
  uint64_t mcounteren, menvcfg;
  uint64_t pmpaddr0, pmpcfg0;
  uint64_t mhartid;

  // LR/SC reservation
  uint64_t reserve_addr;
  uint32_t reserve_valid;

  uint64_t instret_counter;
} CPU;

static CPU cpu;

// Direct-mapped software TLB.  Invalidated on satp writes, sfence.vma and
// on reset/state restore.
#define TLB_SIZE 512
typedef struct {
  uint64_t tag;      // vpn, valid encoded with generation below
  uint64_t pa_page;
  uint32_t gen;
  uint16_t flags;    // PTE permission bits R/W/X/U/A/D
  uint16_t pad;
} TlbEntry;
static TlbEntry tlb[TLB_SIZE];
static uint32_t tlb_gen = 1;
static inline void tlb_flush(void) { tlb_gen++; if (tlb_gen == 0) { memset(tlb,0,sizeof(tlb)); tlb_gen=1; } }

// ---------------------------------------------------------------- devices

typedef struct {
  uint8_t ier;
  uint8_t lcr;
  uint8_t fcr;
  uint8_t mcr;
  uint8_t scr;
  uint8_t dll;
  uint8_t dlm;
  uint8_t tx_irq;
  uint8_t initialized;
  uint8_t rx[4096];
  uint32_t rx_r, rx_w, rx_count;
  uint64_t tx_bytes;
  uint64_t rx_bytes;
  uint64_t backspaces;
} Uart;

static Uart uart;

typedef struct {
  uint32_t priority[64];
  uint32_t pending;
  uint32_t senable;
  uint32_t threshold;
  uint32_t claim_count;
  uint32_t complete_count;
} Plic;

static Plic plic;

typedef struct {
  uint32_t magic, version, device_id, vendor_id;
  uint32_t status;
  uint32_t driver_features;
  uint32_t queue_sel;
  uint32_t queue_num;
  uint32_t queue_ready;
  uint64_t desc_addr, avail_addr, used_addr;
  uint32_t last_avail_idx;
  uint32_t interrupt_status;
  uint32_t notify_count;
  uint32_t last_used_idx;
  uint32_t pad;
  uint64_t tx_requests;
  uint64_t completed_requests;
  uint8_t last_error;
  uint8_t pad2[7];
} Virtio;

static Virtio vio;

typedef struct {
  int kind;        // 0 physical, 1 virtual
  uint64_t addr;
  uint32_t len;
  int enabled;
} Watch;

#define MAX_BP 64
static uint64_t bps[MAX_BP];
static uint8_t bp_enabled[MAX_BP];
static int bp_count = 0;
static int bp_skip_once = 0;

static Watch watches[16];
static int watch_count = 0;
static int watch_fired = 0;
static uint64_t watch_fire_addr = 0;
static uint32_t watch_fire_size = 0;
static int watch_fire_origin = 0;
static int watch_fire_space = 0;
static uint64_t watch_fire_pa = 0;
static uint64_t watch_fire_old = 0;
static uint64_t watch_fire_new = 0;

static int trap_filter_active = 0;
static uint64_t trap_filter_cause = ~0ULL;
static uint32_t trap_filter_priv_mask = 0xf; // bit0 U, bit1 S, bit2 M
static int trap_filter_hit = 0;

static int panic_seen = 0;
static uint64_t last_panic_time = 0;
static int idle_stopped = 0;

// Stop reasons (shared with worker protocol).
enum {
  STOP_BUDGET = 0,
  STOP_BREAKPOINT = 1,
  STOP_WATCH = 2,
  STOP_TRAP_FILTER = 3,
  STOP_IDLE = 4,
  STOP_PANIC = 5,
  STOP_FAILURE = 6,
  STOP_STEP_RETIRED = 7,
  STOP_STEP_TRAPPED = 8,
  STOP_STEP_INTERRUPT = 9,
  STOP_EVENT_FULL = 10,
  STOP_OUTPUT_FULL = 11
};

static uint64_t pub_regs[32 + 96];
static uint64_t pub_stop[16];
static uint64_t pub_dev[96];

// Versioned machine state serialization buffer.
//
// Format (little-endian):
//   header:  magic (u32), version (u32), total_len (u32), reserved (u32)
//   payload: CPU/CSRs/reservation, UART, PLIC, virtio, absolute input ring
//            head/tail/count plus pending (time u64, byte u8) entries, then
//            event sequence and panic marker.
// The total_len field must equal the exact byte length passed to
// eng_state_load(); the variable-length input payload must consume the
// remaining bytes with no truncation or trailing data.
//
// Intentional exclusions from this snapshot:
//   - TLB entries are a derived translation cache; eng_state_load() flushes
//     the TLB and architectural/CSR state is restored in full.
//   - Debugger configuration (breakpoints, watches, trap filters) is session
//     state, not guest state; the worker reapplies it after restore.  The
//     loader clears transient debug hit/skip flags.
//   - RAM and disk bytes are tracked by the worker's checkpoint deltas/disk
//     copies and are not embedded in this fixed device/CPU snapshot.
#define STATE_BUF_CAP 65536
#define STATE_HEADER_BYTES 16u
#define STATE_MAGIC 0x54535658u /* "XVST" */
#define STATE_VERSION 2u
static uint8_t state_buf[STATE_BUF_CAP];
static uint32_t state_len = 0;

// Explicit loader status values (returned by eng_state_load()).
enum {
  STATE_OK = 0,
  STATE_ERR_LENGTH = -1,     // zero length or shorter than header
  STATE_ERR_OVERSIZED = -2,  // length exceeds STATE_BUF_CAP
  STATE_ERR_HEADER = -3,     // bad magic or nonzero reserved field
  STATE_ERR_VERSION = -4,    // unsupported format version
  STATE_ERR_TRUNCATED = -5,  // payload ended before all fixed fields/entries
  STATE_ERR_LENGTH_MISMATCH = -6, // header length/trailing-byte mismatch
  STATE_ERR_INPUT = -7,      // invalid input ring cursor/count
  STATE_ERR_FIELD = -8       // invalid scalar field value
};

// ---------------------------------------------------------------- helpers

static inline uint64_t sext(uint64_t v, unsigned bits) {
  uint64_t m = 1ULL << (bits - 1);
  v &= (bits == 64) ? ~0ULL : ((1ULL << bits) - 1);
  return (v ^ m) - m;
}

static inline uint32_t sext32(uint32_t v, unsigned bits) {
  uint32_t m = 1u << (bits - 1);
  v &= (bits == 32) ? ~0u : ((1u << bits) - 1u);
  return (v ^ m) - m;
}

static inline int64_t imm_i(uint32_t insn) {
  return (int64_t)(int32_t)sext32(insn >> 20, 12);
}

static uint32_t last_dirty_pg = 0xffffffffu;
static inline void mark_ram_dirty(uint64_t pa) {
  if (pa >= RAM_BASE && pa < PHYSTOP) {
    uint32_t pg = (uint32_t)((pa - RAM_BASE) >> 12);
    if (pg == last_dirty_pg) return;
    last_dirty_pg = pg;
    uint8_t bit = (uint8_t)(1u << (pg & 7));
    if (!(ram_dirty[pg >> 3] & bit))
      ram_dirty[pg >> 3] |= bit;
  }
}

static inline void mark_disk_dirty(uint64_t off) {
  if (off < DISK_BYTES) {
    uint32_t sec = (uint32_t)(off / 512ULL);
    disk_dirty[sec >> 3] |= (uint8_t)(1u << (sec & 7));
  }
}

static void push_event(uint32_t kind, uint32_t flags, uint64_t before,
                       uint64_t after, uint64_t pc, uint64_t a, uint64_t b,
                       uint64_t c) {
  if (evt_w >= EVT_CAP)
    return;
  Event *e = &events[evt_w++];
  e->seq = evt_seq++;
  e->kind = kind;
  e->flags = flags;
  e->before = before;
  e->after = after;
  e->pc = pc;
  e->a = a;
  e->b = b;
  e->c = c;
}

static void output_byte(uint8_t c) {
  if (out_len < OUT_CAP) {
    out_buf[out_len++] = c;
  }
  uart.tx_bytes++;
  push_event(EVT_UART_TX, 0, cpu.cycles, cpu.cycles + 1, cpu.pc, c, 0, 0);
  // Recognize xv6 panic output without interpreting guest text for anything
  // else.  "panic:" is emitted by printk before panicked is set.
  static const char panic_str[] = "panic:";
  static uint64_t history = 0;
  static unsigned matched = 0;
  history = (history << 8) | c;
  if (c == (uint8_t)panic_str[matched]) {
    matched++;
    if (matched == 6) {
      panic_seen = 1;
      last_panic_time = cpu.cycles;
    }
  } else {
    matched = (c == 'p') ? 1 : 0;
  }
}

// Raw physical RAM helpers.
static inline int phys_in_ram(uint64_t pa, uint64_t len) {
  return pa >= RAM_BASE && len <= RAM_SIZE && pa - RAM_BASE <= RAM_SIZE - len;
}

static inline uint64_t ram_read_unsafe(uint64_t pa, uint32_t size) {
  uint8_t *p = ram + (pa - RAM_BASE);
  if (size == 8) { uint64_t v; memcpy(&v, p, 8); return v; }
  if (size == 4) { uint32_t v; memcpy(&v, p, 4); return v; }
  if (size == 2) { uint16_t v; memcpy(&v, p, 2); return v; }
  if (size == 1) return p[0];
  uint64_t v = 0;
  for (uint32_t i = 0; i < size; i++)
    v |= ((uint64_t)p[i]) << (8 * i);
  return v;
}

static inline void ram_store_raw(uint64_t pa, uint32_t size, uint64_t v) {
  uint8_t *p = ram + (pa - RAM_BASE);
  if (size == 8) { memcpy(p, &v, 8); return; }
  if (size == 4) { uint32_t w = (uint32_t)v; memcpy(p, &w, 4); return; }
  if (size == 2) { uint16_t w = (uint16_t)v; memcpy(p, &w, 2); return; }
  if (size == 1) { p[0] = (uint8_t)v; return; }
  for (uint32_t i = 0; i < size; i++)
    p[i] = (uint8_t)(v >> (8 * i));
}

static inline void ram_write_tracked(uint64_t pa, uint32_t size, uint64_t v) {
  ram_store_raw(pa, size, v);
  if (((pa & (PAGE_SIZE - 1)) + size) <= PAGE_SIZE) {
    mark_ram_dirty(pa);
  } else {
    uint64_t end = pa + size;
    uint64_t a = pa & ~(PAGE_SIZE - 1);
    while (a < end) {
      mark_ram_dirty(a);
      a += PAGE_SIZE;
    }
  }
}

static inline void ram_write_untracked(uint64_t pa, uint32_t size, uint64_t v) {
  ram_store_raw(pa, size, v);
}

// ---------------------------------------------------------------- PLIC/UART/Virtio

static int uart_irq_line(void) {
  int tx = (uart.ier & 2) && uart.tx_irq;
  int rx = (uart.ier & 1) && uart.rx_count > 0;
  return tx || rx;
}

static int virtio_irq_line(void) {
  return (vio.interrupt_status & 3) != 0;
}

static int device_irq_line(int irq) {
  if (irq == UART0_IRQ)
    return uart_irq_line();
  if (irq == VIRTIO0_IRQ)
    return virtio_irq_line();
  return 0;
}

static void plic_raise(int irq) {
  if (irq > 0 && irq < 32)
    plic.pending |= (1u << irq);
}

static inline int plic_best_irq(void) {
  uint32_t usable = plic.pending & plic.senable;
  if (!usable)
    return 0;
  int best = 0;
  uint32_t bestprio = 0;
  while (usable) {
    int irq = __builtin_ctz(usable);
    usable &= usable - 1;
    if (irq == 0)
      continue;
    uint32_t prio = plic.priority[irq];
    if (prio > plic.threshold && prio > 0 &&
        (best == 0 || prio > bestprio || (prio == bestprio && irq < best))) {
      best = irq;
      bestprio = prio;
    }
  }
  return best;
}

static void uart_reset(void) {
  memset(&uart, 0, sizeof(uart));
}

static void virtio_reset(void) {
  memset(&vio, 0, sizeof(vio));
  vio.magic = 0x74726976u;
  vio.version = 2;
  vio.device_id = 2;
  vio.vendor_id = 0x554d4551u;
  vio.queue_num = 0;
  vio.last_avail_idx = 0;
  vio.last_used_idx = 0;
}

static void plic_reset(void) {
  memset(&plic, 0, sizeof(plic));
}

static void uart_update_irq(void) {
  if (uart_irq_line())
    plic_raise(UART0_IRQ);
}

static void push_uart_rx(uint8_t b, int from_guest_delivery) {
  if (uart.rx_count >= sizeof(uart.rx))
    return;
  uart.rx[uart.rx_w] = b;
  uart.rx_w = (uart.rx_w + 1) % sizeof(uart.rx);
  uart.rx_count++;
  uart.rx_bytes++;
  if (from_guest_delivery)
    push_event(EVT_UART_RX, 0, cpu.cycles, cpu.cycles + 1, cpu.pc, b, 0, 0);
  uart_update_irq();
}

static uint8_t uart_read_reg(uint32_t off) {
  if (uart.lcr & 0x80) {
    if (off == 0) return uart.dll;
    if (off == 1) return uart.dlm;
  }
  switch (off) {
  case 0: // RHR
    if (uart.rx_count == 0)
      return 0;
    {
      uint8_t b = uart.rx[uart.rx_r];
      uart.rx_r = (uart.rx_r + 1) % sizeof(uart.rx);
      uart.rx_count--;
      return b;
    }
  case 1: // IER
    return uart.ier;
  case 2: // ISR/IIR: reading acknowledges pending transmit interrupt
    uart.tx_irq = 0;
    return (uint8_t)((uart.rx_count > 0) ? 0x04 : 0x01);
  case 3:
    return uart.lcr;
  case 4:
    return uart.mcr;
  case 5: // LSR
  {
    uint8_t v = 0x60; // THR empty and transmitter idle
    if (uart.rx_count > 0)
      v |= 0x01;
    return v;
  }
  case 6:
    return 0x01; // modem status
  case 7:
    return uart.scr;
  default:
    return 0;
  }
}

static void uart_write_reg(uint32_t off, uint8_t v) {
  if (uart.lcr & 0x80) {
    if (off == 0) { uart.dll = v; return; }
    if (off == 1) { uart.dlm = v; return; }
  }
  switch (off) {
  case 0: // THR
    output_byte(v);
    if (uart.ier & 2) {
      uart.tx_irq = 1;
      plic_raise(UART0_IRQ);
    }
    break;
  case 1: // IER
    uart.ier = v;
    if ((v & 1) && uart.rx_count > 0)
      plic_raise(UART0_IRQ);
    if ((v & 2) && uart.tx_irq)
      plic_raise(UART0_IRQ);
    break;
  case 2:
    uart.fcr = v;
    break;
  case 3:
    uart.lcr = v;
    break;
  case 4:
    uart.mcr = v;
    break;
  case 7:
    uart.scr = v;
    break;
  default:
    break;
  }
}

// Forward declarations for DMA helpers.
static void dma_write(uint64_t pa, uint32_t size, uint64_t v, uint32_t origin);
static uint64_t dma_read(uint64_t pa, uint32_t size);

static void virtio_process_queue(void) {
  if (!(vio.status & 4) || !vio.queue_ready || vio.queue_num == 0)
    return;
  uint32_t num = vio.queue_num;
  if (num > 8)
    num = 8;
  uint64_t avail = vio.avail_addr;
  uint64_t used = vio.used_addr;
  uint64_t desc = vio.desc_addr;
  if (!avail || !used || !desc)
    return;
  for (int guard = 0; guard < 64; guard++) {
    uint64_t avail_idx = dma_read(avail + 2, 2) & 0xffffu;
    if (avail_idx == (vio.last_avail_idx & 0xffffu))
      break;
    uint32_t slot = vio.last_avail_idx % num;
    uint32_t head = (uint32_t)(dma_read(avail + 4 + 2 * slot, 2) & 0xffffu);
    vio.last_avail_idx++;
    if (head >= num)
      continue;
    // Collect descriptor chain.
    uint32_t idx[8];
    uint64_t addr[8];
    uint32_t len[8];
    uint16_t flags[8];
    int n = 0;
    uint32_t cur = head;
    for (int i = 0; i < 8; i++) {
      if (cur >= num)
        break;
      uint64_t base = desc + (uint64_t)cur * 16;
      uint64_t a = dma_read(base, 8);
      uint32_t l = (uint32_t)dma_read(base + 8, 4);
      uint16_t f = (uint16_t)dma_read(base + 12, 2);
      uint16_t nxt = (uint16_t)dma_read(base + 14, 2);
      idx[n] = cur;
      addr[n] = a;
      len[n] = l;
      flags[n] = f;
      n++;
      if (!(f & 1))
        break;
      cur = nxt;
    }
    if (n < 2)
      continue;
    uint32_t type = (uint32_t)dma_read(addr[0], 4);
    uint32_t reserved = (uint32_t)dma_read(addr[0] + 4, 4);
    (void)reserved;
    uint64_t sector = dma_read(addr[0] + 8, 8);
    uint64_t data_addr = addr[1];
    uint32_t data_len = len[1];
    uint64_t status_addr = addr[n - 1];
    uint32_t status_val = 0;
    vio.tx_requests++;
    push_event(EVT_DISK_REQ, (uint32_t)(type & 0xff), cpu.cycles, cpu.cycles + 1,
               cpu.pc, sector, (uint64_t)data_len, data_addr);
    if (type == 0) { // read from disk
      uint64_t off = sector * 512ULL;
      for (uint32_t i = 0; i < data_len; i++) {
        uint8_t b = 0;
        if (off + i < DISK_BYTES)
          b = disk[off + i];
        // byte DMA write to preserve dirty/watch accounting
        dma_write(data_addr + i, 1, b, 2);
      }
    } else if (type == 1) { // write to disk
      uint64_t off = sector * 512ULL;
      for (uint32_t i = 0; i < data_len; i++) {
        uint8_t b = (uint8_t)dma_read(data_addr + i, 1);
        if (off + i < DISK_BYTES) {
          disk[off + i] = b;
          mark_disk_dirty(off + i);
        }
      }
    } else {
      // flush or unknown command: complete successfully without changing data
    }
    // status byte (device writable)
    if (status_addr)
      dma_write(status_addr, 1, status_val, 2);
    // used ring elem
    uint32_t used_slot = vio.last_used_idx % num;
    dma_write(used + 4 + (uint64_t)used_slot * 8, 4, head, 2);
    dma_write(used + 8 + (uint64_t)used_slot * 8, 4, 0, 2);
    vio.last_used_idx++;
    uint64_t old_used = dma_read(used + 2, 2) & 0xffffu;
    dma_write(used + 2, 2, (old_used + 1) & 0xffffu, 2);
    vio.completed_requests++;
    vio.interrupt_status |= 1;
    push_event(EVT_DISK_DONE, (uint32_t)(type & 0xff), cpu.cycles, cpu.cycles + 1,
               cpu.pc, head, sector, data_len);
    plic_raise(VIRTIO0_IRQ);
  }
}

static uint64_t virtio_read_reg(uint32_t off) {
  switch (off) {
  case 0x000: return vio.magic;
  case 0x004: return vio.version;
  case 0x008: return vio.device_id;
  case 0x00c: return vio.vendor_id;
  case 0x010: return 0; // device features low word
  case 0x020: return vio.driver_features;
  case 0x034: return 8; // queue num max
  case 0x044: return vio.queue_ready;
  case 0x060: return vio.interrupt_status;
  case 0x070: return vio.status;
  case 0x080: return (uint32_t)(vio.desc_addr);
  case 0x084: return (uint32_t)(vio.desc_addr >> 32);
  case 0x090: return (uint32_t)(vio.avail_addr);
  case 0x094: return (uint32_t)(vio.avail_addr >> 32);
  case 0x0a0: return (uint32_t)(vio.used_addr);
  case 0x0a4: return (uint32_t)(vio.used_addr >> 32);
  default: return 0;
  }
}

static void virtio_write_reg(uint32_t off, uint64_t v) {
  switch (off) {
  case 0x020: vio.driver_features = (uint32_t)v; break;
  case 0x030: vio.queue_sel = (uint32_t)v; break;
  case 0x038: vio.queue_num = (uint32_t)v; break;
  case 0x044: vio.queue_ready = (uint32_t)v; break;
  case 0x050:
    vio.notify_count++;
    if ((uint32_t)v == 0)
      virtio_process_queue();
    break;
  case 0x064:
    vio.interrupt_status &= ~((uint32_t)v & 3);
    break;
  case 0x070:
    vio.status = (uint32_t)v;
    if (vio.status == 0) {
      // reset queue state except device identity
      uint32_t magic = vio.magic, version = vio.version;
      uint32_t did = vio.device_id, vid = vio.vendor_id;
      virtio_reset();
      vio.magic = magic; vio.version = version; vio.device_id = did;
      vio.vendor_id = vid;
    }
    break;
  case 0x080: vio.desc_addr = (vio.desc_addr & 0xffffffff00000000ULL) | (uint32_t)v; break;
  case 0x084: vio.desc_addr = (vio.desc_addr & 0xffffffffULL) | ((uint64_t)(uint32_t)v << 32); break;
  case 0x090: vio.avail_addr = (vio.avail_addr & 0xffffffff00000000ULL) | (uint32_t)v; break;
  case 0x094: vio.avail_addr = (vio.avail_addr & 0xffffffffULL) | ((uint64_t)(uint32_t)v << 32); break;
  case 0x0a0: vio.used_addr = (vio.used_addr & 0xffffffff00000000ULL) | (uint32_t)v; break;
  case 0x0a4: vio.used_addr = (vio.used_addr & 0xffffffffULL) | ((uint64_t)(uint32_t)v << 32); break;
  default: break;
  }
}

typedef struct {
  uint64_t addr;
  uint32_t len;
  uint16_t flags;
  uint16_t next;
} VirtqDesc;

// ---------------------------------------------------------------- watches

static void check_watch(uint64_t space_addr, uint64_t pa, uint32_t size,
                        uint64_t oldv, uint64_t newv, int origin, int space) {
  if (watch_fired)
    return;
  for (int i = 0; i < watch_count; i++) {
    Watch *w = &watches[i];
    if (!w->enabled || w->kind != space)
      continue;
    uint64_t wend = w->addr + w->len;
    uint64_t aend = space_addr + size;
    if (space_addr < wend && w->addr < aend) {
      watch_fired = 1;
      watch_fire_addr = space_addr;
      watch_fire_size = size;
      watch_fire_origin = origin; // 0 CPU, 1 DMA
      watch_fire_space = space;   // 0 physical, 1 virtual
      watch_fire_pa = pa;
      watch_fire_old = oldv;
      watch_fire_new = newv;
      push_event(EVT_WATCH, ((uint32_t)size & 0xff) | ((uint32_t)origin << 8) |
                                ((uint32_t)space << 9),
                 cpu.cycles, cpu.cycles + 1, cpu.pc, space_addr, oldv, newv);
      return;
    }
  }
}

// ---------------------------------------------------------------- bus

static void device_write(uint64_t pa, uint32_t size, uint64_t v);

static uint64_t bus_read_phys(uint64_t pa, uint32_t size) {
  if (phys_in_ram(pa, size))
    return ram_read_unsafe(pa, size);
  if (pa >= UART0 && pa < UART0 + 8) {
    return uart_read_reg((uint32_t)(pa - UART0));
  }
  if (pa >= VIRTIO0 && pa < VIRTIO0 + 0x1000) {
    return virtio_read_reg((uint32_t)(pa - VIRTIO0));
  }
  if (pa >= PLIC && pa < PLIC + PLIC_SIZE) {
    uint64_t off = pa - PLIC;
    if (off < 0x1000) {
      uint32_t irq = (uint32_t)(off / 4);
      if (irq < 64)
        return plic.priority[irq];
      return 0;
    }
    if (off == 0x1000)
      return plic.pending;
    if (off >= 0x2080 && off < 0x2080 + 0x100) {
      if ((off - 0x2080) < 4)
        return plic.senable;
      return 0;
    }
    if (off >= 0x201000 && off < 0x201000 + 0x2000) {
      uint64_t local = off - 0x201000;
      if (local < 4)
        return plic.threshold;
      if (local == 4) {
        int irq = plic_best_irq();
        if (irq) {
          plic.pending &= ~(1u << irq);
          plic.claim_count++;
        }
        return (uint64_t)irq;
      }
      return 0;
    }
    if (off == 0x2000) // pending bits for hart 0 view
      return plic.pending;
    return 0;
  }
  return 0;
}

static inline void bus_write_phys(uint64_t pa, uint32_t size, uint64_t v, int origin,
                           int space, uint64_t space_addr) {
  if (phys_in_ram(pa, size)) {
    if (watch_count && !watch_fired) {
      uint64_t oldv = ram_read_unsafe(pa, size <= 8 ? size : 8);
      uint64_t newv = v;
      check_watch(space ? space_addr : pa, pa, size, oldv, newv, origin, space);
      if (space)
        check_watch(pa, pa, size, oldv, newv, origin, 0);
    }
    ram_write_tracked(pa, size, v);
    return;
  }
  if (pa >= UART0 && pa < UART0 + 8) {
    uart_write_reg((uint32_t)(pa - UART0), (uint8_t)v);
    return;
  }
  if (pa >= VIRTIO0 && pa < VIRTIO0 + 0x1000) {
    virtio_write_reg((uint32_t)(pa - VIRTIO0), v);
    return;
  }
  if (pa >= PLIC && pa < PLIC + PLIC_SIZE) {
    uint64_t off = pa - PLIC;
    if (off < 0x1000) {
      uint32_t irq = (uint32_t)(off / 4);
      if (irq < 64)
        plic.priority[irq] = (uint32_t)v;
      return;
    }
    if (off == 0x1000) {
      plic.pending |= (uint32_t)v;
      return;
    }
    if (off >= 0x2080 && off < 0x2080 + 0x100) {
      if ((off - 0x2080) < 4)
        plic.senable = (uint32_t)v;
      return;
    }
    if (off >= 0x201000 && off < 0x201000 + 0x2000) {
      uint64_t local = off - 0x201000;
      if (local < 4)
        plic.threshold = (uint32_t)v;
      else if (local == 4) {
        // completion write
        uint32_t irq = (uint32_t)v;
        plic.complete_count++;
        if (irq > 0 && irq < 32 && device_irq_line((int)irq))
          plic.pending |= (1u << irq);
      }
      return;
    }
    return;
  }
  // Unmapped MMIO writes are ignored (no device), matching simple platform.
  (void)size;
}

static uint64_t dma_read(uint64_t pa, uint32_t size) {
  if (!phys_in_ram(pa, size))
    return 0;
  return ram_read_unsafe(pa, size);
}

static void dma_write(uint64_t pa, uint32_t size, uint64_t v, uint32_t origin) {
  if (!phys_in_ram(pa, size))
    return;
  bus_write_phys(pa, size, v, (int)origin, 0, pa);
}

// ---------------------------------------------------------------- MMU

// Returns 0 on success or a page-fault cause.  If update=1, hardware A/D
// bits are updated in memory (when ADUE is enabled).
static inline int page_perm_ok(uint16_t pflags, int access, int priv) {
  int r = (pflags & PTE_R) != 0, w = (pflags & PTE_W) != 0,
      x = (pflags & PTE_X) != 0, u = (pflags & PTE_U) != 0;
  if (priv == PRIV_U && !u) return 0;
  if (priv == PRIV_S) {
    if (access == 2 && u) return 0;
    if (access != 2 && u && !(cpu.sstatus & SSTATUS_SUM)) return 0;
  }
  int mxr = (cpu.sstatus & SSTATUS_MXR) != 0;
  if (access == 0) return r || (mxr && x);
  if (access == 1) return w;
  return x;
}

static inline __attribute__((always_inline)) int translate_va(uint64_t va, int access, int priv, int update,
                        uint64_t *out_pa) {
  // access: 0=read, 1=write, 2=fetch
  if (priv == PRIV_M) {
    *out_pa = va;
    return 0;
  }
  uint64_t satpmode = cpu.satp >> 60;
  if (satpmode == 0) {
    *out_pa = va;
    return 0;
  }
  if (satpmode != 8)
    return access == 2 ? CAUSE_FETCH_PAGE
                       : (access == 1 ? CAUSE_STORE_PAGE : CAUSE_LOAD_PAGE);
  uint64_t vpn = va >> 12;
  TlbEntry *te = &tlb[(uint32_t)vpn & (TLB_SIZE - 1)];
  if (te->gen == tlb_gen && te->tag == vpn) {
    if (!page_perm_ok(te->flags, access, priv))
      return access == 2 ? CAUSE_FETCH_PAGE
                         : (access == 1 ? CAUSE_STORE_PAGE : CAUSE_LOAD_PAGE);
    if (!(access == 1 && !(te->flags & PTE_D))) {
      *out_pa = te->pa_page | (va & 0xfff);
      return 0;
    }
  }
  // Sv39 canonical check: bits 63:39 must equal bit 38.
  uint64_t top = va >> 38;
  if (top != 0 && top != 0x3ffffffULL)
    return access == 2 ? CAUSE_FETCH_PAGE
                       : (access == 1 ? CAUSE_STORE_PAGE : CAUSE_LOAD_PAGE);
  uint64_t a = (cpu.satp & ((1ULL << 44) - 1)) << 12;
  for (int level = 2; level >= 0; level--) {
    if (!phys_in_ram(a, PAGE_SIZE))
      return access == 2 ? CAUSE_FETCH_ACCESS
                         : (access == 1 ? CAUSE_STORE_ACCESS : CAUSE_LOAD_ACCESS);
    uint64_t vpn = (va >> (12 + 9 * level)) & 0x1ffULL;
    uint64_t pte_addr = a + vpn * 8;
    if (!phys_in_ram(pte_addr, 8))
      return access == 2 ? CAUSE_FETCH_ACCESS
                         : (access == 1 ? CAUSE_STORE_ACCESS : CAUSE_LOAD_ACCESS);
    uint64_t pte = ram_read_unsafe(pte_addr, 8);
    if (!(pte & PTE_V))
      return access == 2 ? CAUSE_FETCH_PAGE
                         : (access == 1 ? CAUSE_STORE_PAGE : CAUSE_LOAD_PAGE);
    if ((pte >> 54) != 0)
      return access == 2 ? CAUSE_FETCH_PAGE
                         : (access == 1 ? CAUSE_STORE_PAGE : CAUSE_LOAD_PAGE);
    int r = (pte & PTE_R) != 0, w = (pte & PTE_W) != 0, x = (pte & PTE_X) != 0;
    if (w && !r)
      return access == 2 ? CAUSE_FETCH_PAGE
                         : (access == 1 ? CAUSE_STORE_PAGE : CAUSE_LOAD_PAGE);
    if (!(r || w || x)) {
      if (level == 0)
        return access == 2 ? CAUSE_FETCH_PAGE
                           : (access == 1 ? CAUSE_STORE_PAGE : CAUSE_LOAD_PAGE);
      a = ((pte >> 10) << 12);
      continue;
    }
    // leaf PTE
    uint64_t ppn = pte >> 10;
    if (level > 0) {
      uint64_t lowmask = (1ULL << (9 * level)) - 1;
      if (ppn & lowmask)
        return access == 2 ? CAUSE_FETCH_PAGE
                           : (access == 1 ? CAUSE_STORE_PAGE : CAUSE_LOAD_PAGE);
    }
    int u = (pte & PTE_U) != 0;
    if (priv == PRIV_U && !u)
      return access == 2 ? CAUSE_FETCH_PAGE
                         : (access == 1 ? CAUSE_STORE_PAGE : CAUSE_LOAD_PAGE);
    if (priv == PRIV_S) {
      if (access == 2 && u)
        return CAUSE_FETCH_PAGE;
      if (access != 2 && u && !(cpu.sstatus & SSTATUS_SUM))
        return access == 1 ? CAUSE_STORE_PAGE : CAUSE_LOAD_PAGE;
    }
    int mxr = (cpu.sstatus & SSTATUS_MXR) != 0;
    int allowed = 0;
    if (access == 0)
      allowed = r || (mxr && x);
    else if (access == 1)
      allowed = w;
    else
      allowed = x;
    if (!allowed)
      return access == 2 ? CAUSE_FETCH_PAGE
                         : (access == 1 ? CAUSE_STORE_PAGE : CAUSE_LOAD_PAGE);
    // A/D
    int need_a = !(pte & PTE_A);
    int need_d = (access == 1) && !(pte & PTE_D);
    if (need_a || need_d) {
      if (!(cpu.menvcfg & MENVCFG_ADUE)) {
        return access == 2 ? CAUSE_FETCH_PAGE
                           : (access == 1 ? CAUSE_STORE_PAGE : CAUSE_LOAD_PAGE);
      }
      uint64_t npte = pte | PTE_A | (access == 1 ? PTE_D : 0);
      if (update)
        ram_write_tracked(pte_addr, 8, npte);
      pte = npte;
    }
    uint64_t mask = (1ULL << (12 + 9 * level)) - 1;
    uint64_t base = ((pte >> 10) << 12) & ~mask;
    *out_pa = base | (va & mask);
    if (level == 0 && (pte & PTE_A) && (!(access == 1) || (pte & PTE_D))) {
      // The TLB tag is the complete VPN, not this level's 9-bit index.
      // Keep it consistent with the lookup above (and avoid false aliases).
      te->tag = va >> 12;
      te->pa_page = base;
      te->flags = (uint16_t)(pte & 0x3ff);
      te->gen = tlb_gen;
    }
    return 0;
  }
  return access == 2 ? CAUSE_FETCH_PAGE
                     : (access == 1 ? CAUSE_STORE_PAGE : CAUSE_LOAD_PAGE);
}

// ---------------------------------------------------------------- traps/CSR

static void trap_enter(uint64_t cause, int is_interrupt, uint64_t tval) {
  uint64_t oldpc = cpu.pc;
  uint32_t oldpriv = cpu.priv;
  int delegated = 0;
  if (cpu.priv <= PRIV_S) {
    if (is_interrupt)
      delegated = (cpu.mideleg >> (cause & 0x3f)) & 1;
    else if (cause < 64)
      delegated = (cpu.medeleg >> cause) & 1;
  }
  uint32_t target = delegated ? PRIV_S : PRIV_M;
  uint64_t fullcause = (is_interrupt ? (1ULL << 63) : 0) | cause;
  if (target == PRIV_S) {
    cpu.sepc = oldpc;
    cpu.scause = fullcause;
    cpu.stval = tval;
    uint64_t st = cpu.sstatus;
    uint64_t old_sie = (st & SSTATUS_SIE) ? 1 : 0;
    st &= ~(SSTATUS_SIE | SSTATUS_SPIE | SSTATUS_SPP);
    if (old_sie)
      st |= SSTATUS_SPIE;
    if (cpu.priv == PRIV_S)
      st |= SSTATUS_SPP;
    st |= SSTATUS_UXL;
    cpu.sstatus = st;
    cpu.priv = PRIV_S;
    uint64_t base = cpu.stvec & ~3ULL;
    if ((cpu.stvec & 3) == 1 && is_interrupt)
      cpu.pc = base + 4 * (cause & 0x3f);
    else
      cpu.pc = base;
  } else {
    cpu.mepc = oldpc;
    cpu.mcause = fullcause;
    cpu.mtval = tval;
    uint64_t ms = cpu.mstatus;
    uint64_t old_mie = (ms & MSTATUS_MIE) ? 1 : 0;
    ms &= ~(MSTATUS_MIE | MSTATUS_MPIE | MSTATUS_MPP_MASK);
    if (old_mie)
      ms |= MSTATUS_MPIE;
    ms |= ((uint64_t)cpu.priv << 11);
    cpu.mstatus = ms;
    cpu.priv = PRIV_M;
    uint64_t base = cpu.mtvec & ~3ULL;
    if ((cpu.mtvec & 3) == 1 && is_interrupt)
      cpu.pc = base + 4 * (cause & 0x3f);
    else
      cpu.pc = base;
  }
  cpu.reserve_valid = 0;
  uint32_t flags = (is_interrupt ? 1u : 0u) | (oldpriv << 8) | (target << 12);
  if (is_interrupt && cause == IRQ_S_TIMER)
    push_event(EVT_TIMER, flags, cpu.cycles, cpu.cycles + 1, cpu.pc, cause, tval,
               oldpc);
  push_event(EVT_TRAP, flags, cpu.cycles, cpu.cycles + 1, cpu.pc, cause, tval,
             oldpc);
  if (trap_filter_active && trap_filter_cause == cause &&
      (trap_filter_priv_mask & (1u << oldpriv)))
    trap_filter_hit = 1;
}

static int timer_pending(void) {
  return (cpu.menvcfg & MENVCFG_STCE) &&
         (cpu.stimecmp != ~0ULL) && (cpu.cycles >= cpu.stimecmp);
}

static int pending_interrupt(void) {
  if (cpu.priv == PRIV_M) {
    // M-level timer not used by xv6
    return 0;
  }
  int enabled_s = (cpu.priv == PRIV_U) || (cpu.sstatus & SSTATUS_SIE);
  if (!enabled_s)
    return 0;
  if ((cpu.mideleg & (1ULL << IRQ_S_TIMER)) && (cpu.sie & (1ULL << IRQ_S_TIMER)) &&
      timer_pending())
    return IRQ_S_TIMER;
  if ((cpu.mideleg & (1ULL << IRQ_S_EXTERNAL)) &&
      (cpu.sie & (1ULL << IRQ_S_EXTERNAL)) && plic_best_irq())
    return IRQ_S_EXTERNAL;
  if ((cpu.mideleg & (1ULL << IRQ_S_SOFT)) && (cpu.sie & (1ULL << IRQ_S_SOFT)))
    return IRQ_S_SOFT;
  return 0;
}

// ---------------------------------------------------------------- memory access

static inline __attribute__((always_inline)) int cpu_mem_access(uint64_t va, int access, uint32_t size,
                          uint64_t *val, int is_load) {
  uint64_t pa;
  int cause = translate_va(va, access, (int)cpu.priv, 1, &pa);
  if (cause) {
    trap_enter((uint64_t)cause, 0, va);
    return -1;
  }
  if (!is_load) {
    bus_write_phys(pa, size, *val, 0, 1, va);
    return 0;
  }
  if (phys_in_ram(pa, size))
    *val = ram_read_unsafe(pa, size);
  else
    *val = bus_read_phys(pa, size);
  return 0;
}

static int fetch16(uint64_t va, uint16_t *out) {
  uint64_t pa;
  int cause = translate_va(va, 2, (int)cpu.priv, 1, &pa);
  if (cause) {
    trap_enter((uint64_t)cause, 0, va);
    return -1;
  }
  if (phys_in_ram(pa, 2)) {
    uint16_t v; memcpy(&v, ram + (pa - RAM_BASE), 2);
    *out = v;
  } else {
    *out = (uint16_t)bus_read_phys(pa, 2);
  }
  return 0;
}

// ---------------------------------------------------------------- CSR access

static int csr_read_ok(uint32_t addr) {
  switch (addr) {
  case 0x100: case 0x104: case 0x105: case 0x140: case 0x141:
  case 0x142: case 0x143: case 0x144: case 0x180: case 0x14d:
  case 0x300: case 0x301: case 0x302: case 0x303: case 0x304:
  case 0x305: case 0x306: case 0x30a: case 0x340: case 0x341:
  case 0x342: case 0x343: case 0x344: case 0x3a0: case 0x3b0:
  case 0xf11: case 0xf12: case 0xf13: case 0xf14:
  case 0xc00: case 0xc01: case 0xc02:
    return 1;
  default: return 0;
  }
}

static int csr_write_ok(uint32_t addr) {
  switch (addr) {
  case 0x100: case 0x104: case 0x105: case 0x140: case 0x141:
  case 0x144: case 0x180: case 0x14d:
  case 0x300: case 0x302: case 0x303: case 0x304: case 0x305:
  case 0x306: case 0x30a: case 0x340: case 0x341: case 0x342:
  case 0x343: case 0x344: case 0x3a0: case 0x3b0:
    return 1;
  default: return 0;
  }
}

static int csr_priv(uint32_t addr) {
  uint32_t p = (addr >> 8) & 3;
  if (addr >= 0xc00 && addr <= 0xcff)
    return PRIV_U;
  return p;
}

static int read_csr(uint32_t addr, uint64_t *out) {
  if (!csr_read_ok(addr))
    return -1;
  int need = csr_priv(addr);
  if ((int)cpu.priv < need)
    return -1;
  if (addr == 0xc01) {
    // time: S/U need mcounteren.TM
    if (cpu.priv != PRIV_M && !(cpu.mcounteren & 2))
      return -1;
    *out = cpu.cycles;
    return 0;
  }
  if (addr == 0xc00) {
    if (cpu.priv != PRIV_M && !(cpu.mcounteren & 1))
      return -1;
    *out = cpu.cycles;
    return 0;
  }
  if (addr == 0xc02) {
    if (cpu.priv != PRIV_M && !(cpu.mcounteren & 4))
      return -1;
    *out = cpu.instret_counter;
    return 0;
  }
  if (addr == 0x14d && cpu.priv != PRIV_M && !(cpu.menvcfg & MENVCFG_STCE))
    return -1;
  uint64_t v = 0;
  switch (addr) {
  case 0x100: v = cpu.sstatus | SSTATUS_UXL; break;
  case 0x104: v = cpu.sie; break;
  case 0x105: v = cpu.stvec; break;
  case 0x140: v = cpu.sscratch; break;
  case 0x141: v = cpu.sepc; break;
  case 0x142: v = cpu.scause; break;
  case 0x143: v = cpu.stval; break;
  case 0x144: {
    v = cpu.mip & (1ULL << IRQ_S_SOFT);
    if (timer_pending()) v |= (1ULL << IRQ_S_TIMER);
    if (plic_best_irq()) v |= (1ULL << IRQ_S_EXTERNAL);
    break;
  }
  case 0x180: v = cpu.satp; break;
  case 0x14d: v = cpu.stimecmp; break;
  case 0x300: v = cpu.mstatus; break;
  case 0x301: v = (2ULL << 62) | (1ULL << 0) | (1ULL << 2) | (1ULL << 8) |
                    (1ULL << 12) | (1ULL << 18) | (1ULL << 20); break;
  case 0x302: v = cpu.medeleg; break;
  case 0x303: v = cpu.mideleg; break;
  case 0x304: v = cpu.mie; break;
  case 0x305: v = cpu.mtvec; break;
  case 0x306: v = cpu.mcounteren; break;
  case 0x30a: v = cpu.menvcfg; break;
  case 0x340: v = cpu.mscratch; break;
  case 0x341: v = cpu.mepc; break;
  case 0x342: v = cpu.mcause; break;
  case 0x343: v = cpu.mtval; break;
  case 0x344: v = cpu.mip; if (timer_pending()) v |= (1ULL << IRQ_S_TIMER); break;
  case 0x3a0: v = cpu.pmpcfg0; break;
  case 0x3b0: v = cpu.pmpaddr0; break;
  case 0xf11: v = 0; break;
  case 0xf12: v = 0x554d4551; break;
  case 0xf13: v = 0; break;
  case 0xf14: v = cpu.mhartid; break;
  default: return -1;
  }
  *out = v;
  return 0;
}

static int write_csr(uint32_t addr, uint64_t v) {
  if (!csr_write_ok(addr))
    return -1;
  int need = csr_priv(addr);
  if ((int)cpu.priv < need)
    return -1;
  if (addr == 0x14d && cpu.priv != PRIV_M && !(cpu.menvcfg & MENVCFG_STCE))
    return -1;
  switch (addr) {
  case 0x100: cpu.sstatus = (v & ~SSTATUS_READONLY_MASK) | SSTATUS_UXL; break;
  case 0x104: cpu.sie = v; break;
  case 0x105: cpu.stvec = v; break;
  case 0x140: cpu.sscratch = v; break;
  case 0x141: cpu.sepc = v; break;
  case 0x144: cpu.mip = (cpu.mip & ~(1ULL << IRQ_S_SOFT)) | (v & (1ULL << IRQ_S_SOFT)); break;
  case 0x180: cpu.satp = v; tlb_flush(); break;
  case 0x14d: cpu.stimecmp = v; break;
  case 0x300: cpu.mstatus = (v & ~(MSTATUS_UXL | MSTATUS_SXL)) | MSTATUS_UXL | MSTATUS_SXL; break;
  case 0x302: cpu.medeleg = v; break;
  case 0x303: cpu.mideleg = v; break;
  case 0x304: cpu.mie = v; break;
  case 0x305: cpu.mtvec = v; break;
  case 0x306: cpu.mcounteren = v; break;
  case 0x30a: cpu.menvcfg = v; break;
  case 0x340: cpu.mscratch = v; break;
  case 0x341: cpu.mepc = v; break;
  case 0x342: cpu.mcause = v; break;
  case 0x343: cpu.mtval = v; break;
  case 0x344: cpu.mip = v; break;
  case 0x3a0: cpu.pmpcfg0 = v; break;
  case 0x3b0: cpu.pmpaddr0 = v; break;
  default: return -1;
  }
  return 0;
}

// ---------------------------------------------------------------- execute

// execute_instruction returns:
//   0  retired normally
//   1  trapped (trap_enter already called)
//  -1  failure/illegal handled as trapped
static int execute_instruction(uint32_t insn, uint64_t insn_pc, int compressed) {
  uint32_t opcode = insn & 0x7f;
  uint32_t rd = (insn >> 7) & 0x1f;
  uint32_t funct3 = (insn >> 12) & 0x7;
  uint32_t rs1 = (insn >> 15) & 0x1f;
  uint32_t rs2 = (insn >> 20) & 0x1f;
  uint32_t funct7 = (insn >> 25) & 0x7f;
  uint64_t next_pc = insn_pc + (compressed ? 2 : 4);
  uint64_t a = cpu.x[rs1], b = cpu.x[rs2];
  int trapped = 0;

  switch (opcode) {
  case 0x37: // LUI
    cpu.x[rd] = (uint64_t)(int64_t)(int32_t)(insn & 0xfffff000u);
    break;
  case 0x17: // AUIPC
    cpu.x[rd] = insn_pc + (uint64_t)(int64_t)(int32_t)(insn & 0xfffff000u);
    break;
  case 0x6f: { // JAL
    uint32_t imm = ((insn >> 31) << 20) | (((insn >> 12) & 0xff) << 12) |
                   (((insn >> 20) & 1) << 11) | (((insn >> 21) & 0x3ff) << 1);
    int64_t off = (int64_t)(int32_t)sext32(imm, 21);
    cpu.x[rd] = next_pc;
    next_pc = insn_pc + (uint64_t)off;
    break;
  }
  case 0x67: { // JALR
    int64_t imm = imm_i(insn);
    uint64_t target = (a + (uint64_t)imm) & ~1ULL;
    if (funct3 != 0) goto illegal;
    cpu.x[rd] = next_pc;
    next_pc = target;
    break;
  }
  case 0x63: { // branches
    uint32_t imm = ((insn >> 31) << 12) | (((insn >> 7) & 1) << 11) |
                   (((insn >> 25) & 0x3f) << 5) | (((insn >> 8) & 0xf) << 1);
    int64_t off = (int64_t)(int32_t)sext32(imm, 13);
    int take = 0;
    switch (funct3) {
    case 0: take = a == b; break;
    case 1: take = a != b; break;
    case 4: take = (int64_t)a < (int64_t)b; break;
    case 5: take = (int64_t)a >= (int64_t)b; break;
    case 6: take = a < b; break;
    case 7: take = a >= b; break;
    default: goto illegal;
    }
    if (take)
      next_pc = insn_pc + (uint64_t)off;
    break;
  }
  case 0x03: { // loads
    int64_t imm = imm_i(insn);
    uint64_t va = a + (uint64_t)imm;
    uint32_t size;
    switch (funct3) {
    case 0: size = 1; break;
    case 1: size = 2; break;
    case 2: size = 4; break;
    case 3: size = 8; break;
    case 4: size = 1; break;
    case 5: size = 2; break;
    case 6: size = 4; break;
    default: goto illegal;
    }
    uint64_t v = 0;
    if ((va & (size - 1)) == 0) {
      if (cpu_mem_access(va, 0, size, &v, 1) < 0) { trapped = 1; break; }
    } else {
      // misaligned: byte-wise with translation
      uint64_t acc = 0;
      for (uint32_t i = 0; i < size; i++) {
        uint64_t bv = 0;
        if (cpu_mem_access(va + i, 0, 1, &bv, 1) < 0) { trapped = 1; break; }
        acc |= (bv & 0xff) << (8 * i);
      }
      if (trapped) break;
      v = acc;
    }
    switch (funct3) {
    case 0: v = (uint64_t)(int64_t)(int8_t)(v & 0xff); break;
    case 1: v = (uint64_t)(int64_t)(int16_t)(v & 0xffff); break;
    case 2: v = (uint64_t)(int64_t)(int32_t)(v & 0xffffffffu); break;
    case 3: break;
    case 4: v &= 0xff; break;
    case 5: v &= 0xffff; break;
    case 6: v &= 0xffffffffu; break;
    }
    cpu.x[rd] = v;
    break;
  }
  case 0x23: { // stores
    uint32_t immraw = (((insn >> 25) & 0x7f) << 5) | ((insn >> 7) & 0x1f);
    int64_t imm = (int64_t)(int32_t)sext32(immraw, 12);
    uint64_t va = a + (uint64_t)imm;
    uint32_t size;
    switch (funct3) {
    case 0: size = 1; break;
    case 1: size = 2; break;
    case 2: size = 4; break;
    case 3: size = 8; break;
    default: goto illegal;
    }
    uint64_t val = b;
    if ((va & (size - 1)) == 0) {
      if (cpu_mem_access(va, 1, size, &val, 0) < 0) { trapped = 1; break; }
    } else {
      for (uint32_t i = 0; i < size; i++) {
        uint64_t bv = (val >> (8 * i)) & 0xff;
        if (cpu_mem_access(va + i, 1, 1, &bv, 0) < 0) { trapped = 1; break; }
      }
      if (trapped) break;
    }
    cpu.reserve_valid = 0;
    break;
  }
  case 0x13: { // OP-IMM
    int64_t imm = imm_i(insn);
    uint64_t shamt = (insn >> 20) & 0x3f;
    switch (funct3) {
    case 0: cpu.x[rd] = a + (uint64_t)imm; break;
    case 2: cpu.x[rd] = ((int64_t)a < imm) ? 1 : 0; break;
    case 3: cpu.x[rd] = a < (uint64_t)imm ? 1 : 0; break;
    case 4: cpu.x[rd] = a ^ (uint64_t)imm; break;
    case 6: cpu.x[rd] = a | (uint64_t)imm; break;
    case 7: cpu.x[rd] = a & (uint64_t)imm; break;
    case 1:
      if ((insn >> 26) != 0) goto illegal;
      cpu.x[rd] = a << shamt;
      break;
    case 5:
      if ((insn >> 26) == 0)
        cpu.x[rd] = a >> shamt;
      else if ((insn >> 26) == 0x10)
        cpu.x[rd] = (uint64_t)((int64_t)a >> shamt);
      else
        goto illegal;
      break;
    }
    break;
  }
  case 0x1b: { // OP-IMM-32
    int32_t imm = (int32_t)imm_i(insn);
    uint32_t aw = (uint32_t)a;
    uint32_t res = 0;
    switch (funct3) {
    case 0: res = aw + (uint32_t)imm; break;
    case 1:
      if ((insn >> 25) != 0) goto illegal;
      res = aw << ((insn >> 20) & 0x1f);
      break;
    case 5:
      if ((insn >> 25) == 0)
        res = aw >> ((insn >> 20) & 0x1f);
      else if ((insn >> 25) == 0x20)
        res = (uint32_t)((int32_t)aw >> ((insn >> 20) & 0x1f));
      else
        goto illegal;
      break;
    default: goto illegal;
    }
    cpu.x[rd] = (uint64_t)(int64_t)(int32_t)res;
    break;
  }
  case 0x33: { // OP + M extension
    uint64_t res = 0;
    if (funct7 == 1) { // M
      switch (funct3) {
      case 0: res = a * b; break;
      case 1: res = (uint64_t)(((__int128)(int64_t)a * (__int128)(int64_t)b) >> 64); break;
      case 2: res = (uint64_t)(((__int128)(int64_t)a * (__int128)(uint64_t)b) >> 64); break;
      case 3: res = (uint64_t)(((unsigned __int128)a * (unsigned __int128)b) >> 64); break;
      case 4:
        if (b == 0) res = ~0ULL;
        else if ((int64_t)a == INT64_MIN && (int64_t)b == -1) res = (uint64_t)INT64_MIN;
        else res = (uint64_t)((int64_t)a / (int64_t)b);
        break;
      case 5:
        res = (b == 0) ? ~0ULL : a / b;
        break;
      case 6:
        if (b == 0) res = a;
        else if ((int64_t)a == INT64_MIN && (int64_t)b == -1) res = 0;
        else res = (uint64_t)((int64_t)a % (int64_t)b);
        break;
      case 7:
        res = (b == 0) ? a : a % b;
        break;
      }
      cpu.x[rd] = res;
      break;
    }
    if (funct7 == 0x20) {
      switch (funct3) {
      case 0: res = a - b; break;
      case 5: res = (uint64_t)((int64_t)a >> (b & 0x3f)); break;
      default: goto illegal;
      }
    } else if (funct7 == 0) {
      switch (funct3) {
      case 0: res = a + b; break;
      case 1: res = a << (b & 0x3f); break;
      case 2: res = ((int64_t)a < (int64_t)b) ? 1 : 0; break;
      case 3: res = a < b ? 1 : 0; break;
      case 4: res = a ^ b; break;
      case 5: res = a >> (b & 0x3f); break;
      case 6: res = a | b; break;
      case 7: res = a & b; break;
      }
    } else {
      goto illegal;
    }
    cpu.x[rd] = res;
    break;
  }
  case 0x3b: { // OP-32
    uint32_t aw = (uint32_t)a, bw = (uint32_t)b;
    uint32_t res = 0;
    if (funct7 == 1) {
      switch (funct3) {
      case 0: res = aw * bw; break;
      case 4:
        if (bw == 0) res = 0xffffffffu;
        else if ((int32_t)aw == INT32_MIN && (int32_t)bw == -1) res = 0x80000000u;
        else res = (uint32_t)((int32_t)aw / (int32_t)bw);
        break;
      case 5: res = (bw == 0) ? 0xffffffffu : aw / bw; break;
      case 6:
        if (bw == 0) res = aw;
        else if ((int32_t)aw == INT32_MIN && (int32_t)bw == -1) res = 0;
        else res = (uint32_t)((int32_t)aw % (int32_t)bw);
        break;
      case 7: res = (bw == 0) ? aw : aw % bw; break;
      default: goto illegal;
      }
    } else if (funct7 == 0x20) {
      switch (funct3) {
      case 0: res = aw - bw; break;
      case 5: res = (uint32_t)((int32_t)aw >> (bw & 0x1f)); break;
      default: goto illegal;
      }
    } else if (funct7 == 0) {
      switch (funct3) {
      case 0: res = aw + bw; break;
      case 1: res = aw << (bw & 0x1f); break;
      case 5: res = aw >> (bw & 0x1f); break;
      default: goto illegal;
      }
    } else goto illegal;
    cpu.x[rd] = (uint64_t)(int64_t)(int32_t)res;
    break;
  }
  case 0x2f: { // AMO
    uint32_t size = (funct3 == 2) ? 4 : (funct3 == 3 ? 8 : 0);
    if (!size) goto illegal;
    uint64_t va = a;
    if (va & (size - 1)) {
      trap_enter(funct3 == 2 ? CAUSE_MISALIGNED_LOAD : CAUSE_MISALIGNED_STORE, 0, va);
      trapped = 1;
      break;
    }
    uint32_t funct5 = funct7 >> 2;
    if (funct5 == 0x02) { // LR
      if (rs2 != 0) goto illegal;
      uint64_t pa;
      int cause = translate_va(va, 0, (int)cpu.priv, 1, &pa);
      if (cause) { trap_enter((uint64_t)cause, 0, va); trapped = 1; break; }
      uint64_t v = bus_read_phys(pa, size);
      if (size == 4) v = (uint64_t)(int64_t)(int32_t)v;
      cpu.x[rd] = v;
      cpu.reserve_addr = pa;
      cpu.reserve_valid = 1;
      break;
    }
    if (funct5 == 0x03) { // SC
      uint64_t pa;
      int cause = translate_va(va, 1, (int)cpu.priv, 1, &pa);
      if (cause) { trap_enter((uint64_t)cause, 0, va); trapped = 1; break; }
      if (cpu.reserve_valid && cpu.reserve_addr == pa) {
        uint64_t sv = b;
        bus_write_phys(pa, size, sv, 0, 1, va);
        cpu.x[rd] = 0;
      } else {
        cpu.x[rd] = 1;
      }
      cpu.reserve_valid = 0;
      break;
    }
    uint64_t pa;
    int cause = translate_va(va, 1, (int)cpu.priv, 1, &pa);
    if (cause) { trap_enter((uint64_t)cause, 0, va); trapped = 1; break; }
    uint64_t old = bus_read_phys(pa, size);
    uint64_t old_ext = (size == 4) ? (uint64_t)(int64_t)(int32_t)old : old;
    uint64_t res = 0;
    switch (funct5) {
    case 0x01: res = b; break; // AMOSWAP
    case 0x00: res = old + b; break; // AMOADD
    case 0x04: res = old ^ b; break;
    case 0x0c: res = old & b; break;
    case 0x08: res = old | b; break;
    case 0x10: // MIN
      if (size == 4) res = (uint64_t)(int64_t)(((int32_t)old < (int32_t)b) ? (int32_t)old : (int32_t)b);
      else res = ((int64_t)old < (int64_t)b) ? old : b;
      break;
    case 0x14: // MAX
      if (size == 4) res = (uint64_t)(int64_t)(((int32_t)old > (int32_t)b) ? (int32_t)old : (int32_t)b);
      else res = ((int64_t)old > (int64_t)b) ? old : b;
      break;
    case 0x18: // MINU
      if (size == 4) res = (uint32_t)old < (uint32_t)b ? (uint32_t)old : (uint32_t)b;
      else res = old < b ? old : b;
      break;
    case 0x1c: // MAXU
      if (size == 4) res = (uint32_t)old > (uint32_t)b ? (uint32_t)old : (uint32_t)b;
      else res = old > b ? old : b;
      break;
    default: goto illegal;
    }
    bus_write_phys(pa, size, res, 0, 1, va);
    cpu.x[rd] = old_ext;
    cpu.reserve_valid = 0;
    break;
  }
  case 0x0f: // FENCE / FENCE.I
    break;
  case 0x73: { // SYSTEM
    if (funct3 == 0) {
      if (insn == 0x00000073) { // ECALL
        uint64_t cause = (cpu.priv == PRIV_U) ? CAUSE_ECALL_U :
                         (cpu.priv == PRIV_S ? CAUSE_ECALL_S : CAUSE_ECALL_M);
        push_event(EVT_ECALL, cpu.priv, cpu.cycles, cpu.cycles + 1, insn_pc,
                   cpu.x[17], cpu.x[10], cpu.x[11]);
        push_event(EVT_ECALL_ARGS, cpu.priv, cpu.cycles, cpu.cycles + 1,
                   insn_pc, cpu.x[12], cpu.x[13], cpu.x[14]);
        trap_enter(cause, 0, 0);
        trapped = 1;
        break;
      }
      if (insn == 0x00100073) { // EBREAK
        trap_enter(CAUSE_BREAKPOINT, 0, insn_pc);
        trapped = 1;
        break;
      }
      if (insn == 0x10200073) { // SRET
        if (cpu.priv < PRIV_S) goto illegal;
        uint64_t st = cpu.sstatus;
        uint64_t spp = (st & SSTATUS_SPP) ? 1 : 0;
        uint64_t spie = (st & SSTATUS_SPIE) ? 1 : 0;
        st &= ~(SSTATUS_SIE | SSTATUS_SPIE | SSTATUS_SPP);
        if (spie)
          st |= SSTATUS_SIE;
        st |= SSTATUS_SPIE;
        cpu.sstatus = st | SSTATUS_UXL;
        cpu.priv = (uint32_t)(spp ? PRIV_S : PRIV_U);
        uint64_t target = cpu.sepc;
        cpu.reserve_valid = 0;
        push_event(EVT_TRAP_RETURN, 0, cpu.cycles, cpu.cycles + 1, insn_pc,
                   spp ? PRIV_S : PRIV_U, target, 0);
        next_pc = target;
        break;
      }
      if (insn == 0x30200073) { // MRET
        if (cpu.priv != PRIV_M) goto illegal;
        uint64_t ms = cpu.mstatus;
        uint64_t mpp = (ms & MSTATUS_MPP_MASK) >> 11;
        uint64_t mpie = (ms & MSTATUS_MPIE) ? 1 : 0;
        ms &= ~(MSTATUS_MIE | MSTATUS_MPIE | MSTATUS_MPP_MASK);
        if (mpie)
          ms |= MSTATUS_MIE;
        ms |= MSTATUS_MPIE;
        cpu.mstatus = ms;
        cpu.priv = (uint32_t)mpp;
        uint64_t target = cpu.mepc;
        cpu.reserve_valid = 0;
        push_event(EVT_TRAP_RETURN, 0, cpu.cycles, cpu.cycles + 1, insn_pc, mpp,
                   target, 0);
        next_pc = target;
        break;
      }
      if (insn == 0x10500073) { // WFI
        // Advance virtual time directly to the next eligible event when
        // no interrupt is currently deliverable.
        uint64_t next = ~0ULL;
        if ((cpu.menvcfg & MENVCFG_STCE) &&
            (cpu.sie & (1ULL << IRQ_S_TIMER)) &&
            (cpu.mideleg & (1ULL << IRQ_S_TIMER)) &&
            cpu.stimecmp != ~0ULL)
          next = cpu.stimecmp;
        if (input_head != input_tail) {
          uint64_t t = input_q[input_head % INPUT_CAP].time;
          if (t < next) next = t;
        }
        if (next != ~0ULL && next > 0 && next - 1 > cpu.cycles) {
          uint64_t target = next - 1; // this instruction adds the final tick
          push_event(EVT_IDLE, 0, cpu.cycles, target, cpu.pc, 0, 0, 0);
          cpu.cycles = target;
        } else if (next == ~0ULL) {
          idle_stopped = 1;
          push_event(EVT_IDLE, 1, cpu.cycles, cpu.cycles, cpu.pc, 0, 0, 0);
        }
        break;
      }
      if (funct7 == 0x09) { // SFENCE.VMA
        tlb_flush();
        break;
      }
      goto illegal;
    }
    // CSR instructions
    uint32_t csr = insn >> 20;
    uint64_t oldv = 0;
    int is_imm = (funct3 & 4) != 0;
    uint64_t src = is_imm ? (uint64_t)rs1 : a;
    uint32_t op = funct3 & 3;
    if (funct3 != 1 && funct3 != 2 && funct3 != 3 &&
        funct3 != 5 && funct3 != 6 && funct3 != 7)
      goto illegal;
    if (funct3 == 1 || funct3 == 5) {
      // CSRRW / CSRRWI
      if (rd != 0) {
        if (read_csr(csr, &oldv) < 0) goto illegal;
      }
      if (write_csr(csr, src) < 0) goto illegal;
      cpu.x[rd] = oldv;
    } else if (funct3 == 2 || funct3 == 6) {
      // CSRRS / CSRRSI
      if (read_csr(csr, &oldv) < 0) goto illegal;
      if (rs1 != 0) {
        if (write_csr(csr, oldv | src) < 0) goto illegal;
      }
      cpu.x[rd] = oldv;
    } else {
      // CSRRC / CSRRCI
      if (read_csr(csr, &oldv) < 0) goto illegal;
      if (rs1 != 0) {
        if (write_csr(csr, oldv & ~src) < 0) goto illegal;
      }
      cpu.x[rd] = oldv;
    }
    (void)op;
    break;
  }
  default:
    goto illegal;
  }

  if (trapped)
    return 1;
  cpu.pc = next_pc;
  cpu.x[0] = 0;
  return 0;

illegal:
  trap_enter(CAUSE_ILLEGAL, 0, (uint64_t)insn);
  return 1;

}

// ---------------------------------------------------------------- compressed

static uint32_t enc_r(uint32_t op, uint32_t rd, uint32_t f3, uint32_t rs1,
                      uint32_t rs2, uint32_t f7) {
  return op | (rd << 7) | (f3 << 12) | (rs1 << 15) | (rs2 << 20) | (f7 << 25);
}
static uint32_t enc_i(uint32_t op, uint32_t rd, uint32_t f3, uint32_t rs1,
                      uint32_t imm) {
  return op | (rd << 7) | (f3 << 12) | (rs1 << 15) | ((imm & 0xfff) << 20);
}
static uint32_t enc_s(uint32_t op, uint32_t f3, uint32_t rs1, uint32_t rs2,
                      uint32_t imm) {
  return op | ((imm & 0x1f) << 7) | (f3 << 12) | (rs1 << 15) | (rs2 << 20) |
         (((imm >> 5) & 0x7f) << 25);
}
static uint32_t enc_b(uint32_t f3, uint32_t rs1, uint32_t rs2, uint32_t imm) {
  return 0x63 | (((imm >> 11) & 1) << 7) | (((imm >> 1) & 0xf) << 8) |
         (f3 << 12) | (rs1 << 15) | (rs2 << 20) |
         (((imm >> 5) & 0x3f) << 25) | (((imm >> 12) & 1) << 31);
}
static uint32_t enc_j(uint32_t rd, uint32_t imm) {
  return 0x6f | (rd << 7) | (((imm >> 1) & 0x3ff) << 21) |
         (((imm >> 11) & 1) << 20) | (((imm >> 12) & 0xff) << 12) |
         (((imm >> 20) & 1) << 31);
}

static int decompress(uint16_t c, uint32_t *out) {
  uint32_t q = c & 3;
  uint32_t f3 = (c >> 13) & 7;
  uint32_t rd = (c >> 7) & 0x1f;
  uint32_t rs2 = (c >> 2) & 0x1f;
  uint32_t rdp = 8 + ((c >> 2) & 7);
  uint32_t rs1p = 8 + ((c >> 7) & 7);
  uint32_t rs2p = 8 + ((c >> 2) & 7);
  uint32_t f2 = (c >> 10) & 3;
  uint32_t bit12 = (c >> 12) & 1;
  if (q == 0) {
    switch (f3) {
    case 0: { // C.ADDI4SPN
      uint32_t imm = (((c >> 11) & 3) << 4) | (((c >> 7) & 0xf) << 6) |
                     (((c >> 6) & 1) << 2) | (((c >> 5) & 1) << 3);
      if (imm == 0) return -1;
      *out = enc_i(0x13, rdp, 0, 2, imm);
      return 0;
    }
    case 1: return -1; // C.FLD unsupported
    case 2: { // C.LW
      uint32_t imm = (((c >> 10) & 7) << 3) | (((c >> 6) & 1) << 2) |
                     (((c >> 5) & 1) << 6);
      *out = enc_i(0x03, rdp, 2, rs1p, imm);
      return 0;
    }
    case 3: { // C.LD
      uint32_t imm = (((c >> 10) & 7) << 3) | (((c >> 5) & 3) << 6);
      *out = enc_i(0x03, rdp, 3, rs1p, imm);
      return 0;
    }
    case 4: return -1;
    case 5: return -1; // C.FSD unsupported
    case 6: { // C.SW
      uint32_t imm = (((c >> 10) & 7) << 3) | (((c >> 6) & 1) << 2) |
                     (((c >> 5) & 1) << 6);
      *out = enc_s(0x23, 2, rs1p, rs2p, imm);
      return 0;
    }
    case 7: { // C.SD
      uint32_t imm = (((c >> 10) & 7) << 3) | (((c >> 5) & 3) << 6);
      *out = enc_s(0x23, 3, rs1p, rs2p, imm);
      return 0;
    }
    }
    return -1;
  }
  if (q == 1) {
    switch (f3) {
    case 0: { // C.ADDI / C.NOP
      int32_t imm = (int32_t)sext(((c >> 2) & 0x1f) | (((c >> 12) & 1) << 5), 6);
      *out = enc_i(0x13, rd, 0, rd, (uint32_t)imm);
      return 0;
    }
    case 1: { // C.ADDIW
      if (rd == 0) return -1;
      int32_t imm = (int32_t)sext(((c >> 2) & 0x1f) | (((c >> 12) & 1) << 5), 6);
      *out = enc_i(0x1b, rd, 0, rd, (uint32_t)imm);
      return 0;
    }
    case 2: { // C.LI
      int32_t imm = (int32_t)sext(((c >> 2) & 0x1f) | (((c >> 12) & 1) << 5), 6);
      *out = enc_i(0x13, rd, 0, 0, (uint32_t)imm);
      return 0;
    }
    case 3: {
      if (rd == 2) { // C.ADDI16SP
        uint32_t imm = (((c >> 12) & 1) << 9) | (((c >> 6) & 1) << 4) |
                       (((c >> 5) & 1) << 6) | (((c >> 3) & 3) << 7) |
                       (((c >> 2) & 1) << 5);
        int32_t simm = (int32_t)sext(imm, 10);
        if (simm == 0) return -1;
        *out = enc_i(0x13, 2, 0, 2, (uint32_t)simm);
        return 0;
      } else if (rd != 0) { // C.LUI
        uint32_t imm6 = (((c >> 12) & 1) << 5) | ((c >> 2) & 0x1f);
        int32_t imm = (int32_t)sext(imm6, 6);
        if (imm == 0) return -1;
        uint32_t imm20 = ((uint32_t)imm & 0xfffff) << 12;
        *out = 0x37 | (rd << 7) | (imm20 & 0xfffff000u);
        return 0;
      }
      return -1;
    }
    case 4: { // ALU
      uint32_t shamt = (((c >> 12) & 1) << 5) | ((c >> 2) & 0x1f);
      if (f2 == 0) {
        *out = enc_i(0x13, rs1p, 5, rs1p, shamt);
        return 0;
      }
      if (f2 == 1) {
        *out = enc_i(0x13, rs1p, 5, rs1p, shamt | 0x400);
        return 0;
      }
      if (f2 == 2) {
        int32_t imm = (int32_t)sext(((c >> 2) & 0x1f) | (((c >> 12) & 1) << 5), 6);
        *out = enc_i(0x13, rs1p, 7, rs1p, (uint32_t)imm);
        return 0;
      }
      uint32_t sel = ((c >> 5) & 3) | (bit12 ? 1 : 0);
      if (!bit12) {
        switch ((c >> 5) & 3) {
        case 0: *out = enc_r(0x33, rs1p, 0, rs1p, rs2p, 0x20); return 0;
        case 1: *out = enc_r(0x33, rs1p, 4, rs1p, rs2p, 0); return 0;
        case 2: *out = enc_r(0x33, rs1p, 6, rs1p, rs2p, 0); return 0;
        case 3: *out = enc_r(0x33, rs1p, 7, rs1p, rs2p, 0); return 0;
        }
      } else {
        if (((c >> 5) & 3) == 0) {
          *out = enc_r(0x3b, rs1p, 0, rs1p, rs2p, 0x20); // SUBW
          return 0;
        }
        if (((c >> 5) & 3) == 1) {
          *out = enc_r(0x3b, rs1p, 0, rs1p, rs2p, 0); // ADDW
          return 0;
        }
        return -1;
      }
      (void)sel;
      return -1;
    }
    case 5: { // C.J
      uint32_t imm = (((c >> 12) & 1) << 11) | (((c >> 11) & 1) << 4) |
                     (((c >> 9) & 3) << 8) | (((c >> 8) & 1) << 10) |
                     (((c >> 7) & 1) << 6) | (((c >> 6) & 1) << 7) |
                     (((c >> 3) & 7) << 1) | (((c >> 2) & 1) << 5);
      int32_t simm = (int32_t)(int64_t)sext(imm, 12);
      *out = enc_j(0, (uint32_t)simm);
      return 0;
    }
    case 6: // C.BEQZ
    case 7: { // C.BNEZ
      uint32_t imm = (((c >> 12) & 1) << 8) | (((c >> 10) & 3) << 3) |
                     (((c >> 5) & 3) << 6) | (((c >> 3) & 3) << 1) |
                     (((c >> 2) & 1) << 5);
      int32_t simm = (int32_t)(int64_t)sext(imm, 9);
      *out = enc_b(f3 == 6 ? 0 : 1, rs1p, 0, (uint32_t)simm);
      return 0;
    }
    }
    return -1;
  }
  if (q == 2) {
    switch (f3) {
    case 0: { // C.SLLI
      if (rd == 0) return -1;
      uint32_t shamt = (((c >> 12) & 1) << 5) | ((c >> 2) & 0x1f);
      *out = enc_i(0x13, rd, 1, rd, shamt);
      return 0;
    }
    case 1: return -1; // C.FLDSP
    case 2: { // C.LWSP
      if (rd == 0) return -1;
      uint32_t imm = (((c >> 12) & 1) << 5) | (((c >> 4) & 7) << 2) |
                     (((c >> 2) & 3) << 6);
      *out = enc_i(0x03, rd, 2, 2, imm);
      return 0;
    }
    case 3: { // C.LDSP
      if (rd == 0) return -1;
      uint32_t imm = (((c >> 12) & 1) << 5) | (((c >> 5) & 3) << 3) |
                     (((c >> 2) & 7) << 6);
      *out = enc_i(0x03, rd, 3, 2, imm);
      return 0;
    }
    case 4: {
      if (!bit12) {
        if (rs2 == 0) { // C.JR
          if (rd == 0) return -1;
          *out = enc_i(0x67, 0, 0, rd, 0);
          return 0;
        }
        *out = enc_r(0x33, rd, 0, 0, rs2, 0); // C.MV
        return 0;
      } else {
        if (rd == 0 && rs2 == 0) { // C.EBREAK
          *out = 0x00100073;
          return 0;
        }
        if (rs2 == 0) { // C.JALR
          *out = enc_i(0x67, 1, 0, rd, 0);
          return 0;
        }
        *out = enc_r(0x33, rd, 0, rd, rs2, 0); // C.ADD
        return 0;
      }
    }
    case 5: return -1; // C.FSDSP
    case 6: { // C.SWSP
      uint32_t imm = (((c >> 9) & 0xf) << 2) | (((c >> 7) & 3) << 6);
      *out = enc_s(0x23, 2, 2, rs2, imm);
      return 0;
    }
    case 7: { // C.SDSP
      uint32_t imm = (((c >> 10) & 7) << 3) | (((c >> 7) & 7) << 6);
      *out = enc_s(0x23, 3, 2, rs2, imm);
      return 0;
    }
    }
    return -1;
  }
  return -1;
}

// ---------------------------------------------------------------- input queue

static void deliver_inputs(void) {
  while (input_head != input_tail) {
    InputEntry *e = &input_q[input_head % INPUT_CAP];
    if (e->time > cpu.cycles)
      break;
    uint8_t b = e->byte;
    input_head++;
    push_uart_rx(b, 1);
  }
}

// ---------------------------------------------------------------- run/step

static void sync_public(void) {
  for (int i = 0; i < 32; i++)
    pub_regs[i] = cpu.x[i];
  uint64_t *c = &pub_regs[32];
  c[0] = cpu.pc;
  c[1] = cpu.priv;
  c[2] = cpu.cycles;
  c[3] = cpu.retired;
  c[4] = cpu.attempts;
  c[5] = cpu.sstatus;
  c[6] = cpu.sie;
  c[7] = cpu.stvec;
  c[8] = cpu.sscratch;
  c[9] = cpu.sepc;
  c[10] = cpu.scause;
  c[11] = cpu.stval;
  c[12] = cpu.satp;
  c[13] = cpu.stimecmp;
  c[14] = cpu.mstatus;
  c[15] = cpu.mepc;
  c[16] = cpu.mcause;
  c[17] = cpu.mtval;
  c[18] = cpu.mtvec;
  c[19] = cpu.medeleg;
  c[20] = cpu.mideleg;
  c[21] = cpu.mie;
  c[22] = cpu.mip;
  c[23] = cpu.mcounteren;
  c[24] = cpu.menvcfg;
  c[25] = cpu.pmpaddr0;
  c[26] = cpu.pmpcfg0;
  c[27] = cpu.misa;
  c[28] = cpu.mhartid;
  c[29] = cpu.reserve_valid ? cpu.reserve_addr : 0;
  c[30] = (uint64_t)cpu.reserve_valid;
  c[31] = evt_seq;
  c[32] = timer_pending() ? 1 : 0;
  c[33] = (uint64_t)plic_best_irq();
  c[34] = (uint64_t)input_head;
  c[35] = (uint64_t)input_tail;
}

static void set_stop(uint64_t reason, uint64_t a, uint64_t b, uint64_t c) {
  pub_stop[0] = reason;
  pub_stop[1] = a;
  pub_stop[2] = b;
  pub_stop[3] = c;
  pub_stop[4] = cpu.cycles;
  pub_stop[5] = cpu.retired;
  pub_stop[6] = cpu.attempts;
  pub_stop[7] = cpu.pc;
  pub_stop[8] = cpu.priv;
  sync_public();
}

static int bp_at_pc(void) {
  for (int i = 0; i < bp_count; i++) {
    if (bp_enabled[i] && bps[i] == cpu.pc)
      return 1;
  }
  return 0;
}

// Execute one instruction attempt or an interrupting trap entry.
// Returns stop reason for step: STEP_RETIRED/TRAPPED/INTERRUPT/... or -1
// if run continues.
static int step_one(int is_step, int skip_bp) {
  if (input_head != input_tail)
    deliver_inputs();
  if (bp_count && !skip_bp && bp_at_pc()) {
    push_event(EVT_BREAKPOINT, (uint32_t)cpu.priv, cpu.cycles, cpu.cycles,
               cpu.pc, cpu.pc, 0, 0);
    return STOP_BREAKPOINT;
  }
  int irq = pending_interrupt();
  if (irq) {
    trap_enter((uint64_t)irq, 1, 0);
    cpu.attempts++;
    cpu.cycles++;
    cpu.instret_counter++;
    if (trap_filter_hit) {
      trap_filter_hit = 0;
      return STOP_TRAP_FILTER;
    }
    if (is_step)
      return STOP_STEP_INTERRUPT;
    return -1;
  }
  // Fetch instruction
  uint16_t lo = 0;
  uint64_t insn_pc = cpu.pc;
  uint64_t fetch_pa = 0;
  int fetch_pa_ok = 0;
  {
    int cause = translate_va(insn_pc, 2, (int)cpu.priv, 1, &fetch_pa);
    if (cause) {
      trap_enter((uint64_t)cause, 0, insn_pc);
      cpu.attempts++;
      cpu.cycles++;
      return is_step ? STOP_STEP_TRAPPED : -1;
    }
    if (phys_in_ram(fetch_pa, 2)) {
      memcpy(&lo, ram + (fetch_pa - RAM_BASE), 2);
      fetch_pa_ok = 1;
    } else {
      lo = (uint16_t)bus_read_phys(fetch_pa, 2);
    }
  }
  uint32_t insn = lo;
  int compressed = (lo & 3) != 3;
  if (!compressed) {
    uint16_t hi = 0;
    if (fetch_pa_ok && (insn_pc & 0xfff) <= 0xffc) {
      memcpy(&hi, ram + (fetch_pa - RAM_BASE) + 2, 2);
    } else {
      if (fetch16(insn_pc + 2, &hi) < 0) {
        cpu.attempts++;
        cpu.cycles++;
        return is_step ? STOP_STEP_TRAPPED : -1;
      }
    }
    insn = (uint32_t)lo | ((uint32_t)hi << 16);
  } else {
    // Fast path for common compressed integer operations.
    uint32_t q = lo & 3;
    if (q == 1) {
      uint32_t f3c = (lo >> 13) & 7;
      uint32_t rdc = (lo >> 7) & 0x1f;
      int64_t immc = (int64_t)(int32_t)(((lo >> 2) & 0x1f) |
                                        (((lo >> 12) & 1) << 5));
      immc = (immc ^ 32) - 32;
      if (f3c == 0) { // C.ADDI / C.NOP
        if (rdc == 0 && immc == 0) {
          cpu.pc = insn_pc + 2; cpu.x[0] = 0;
          cpu.attempts++; cpu.cycles++; cpu.retired++; cpu.instret_counter++;
          return is_step ? STOP_STEP_RETIRED : -1;
        }
        cpu.x[rdc] = cpu.x[rdc] + (uint64_t)immc;
        cpu.pc = insn_pc + 2; cpu.x[0] = 0;
        cpu.attempts++; cpu.cycles++; cpu.retired++; cpu.instret_counter++;
        return is_step ? STOP_STEP_RETIRED : -1;
      }
      if (f3c == 2 && rdc != 0) { // C.LI
        cpu.x[rdc] = (uint64_t)immc;
        cpu.pc = insn_pc + 2; cpu.x[0] = 0;
        cpu.attempts++; cpu.cycles++; cpu.retired++; cpu.instret_counter++;
        return is_step ? STOP_STEP_RETIRED : -1;
      }
    }
    uint32_t expanded;
    if (decompress((uint16_t)lo, &expanded) < 0) {
      trap_enter(CAUSE_ILLEGAL, 0, lo);
      cpu.attempts++;
      cpu.cycles++;
      return is_step ? STOP_STEP_TRAPPED : -1;
    }
    insn = expanded;
  }
  int trapped = 0;
  {
    uint32_t op = insn & 0x7f;
    uint32_t f3 = (insn >> 12) & 7;
    uint64_t next_pc = insn_pc + (compressed ? 2 : 4);
    if (op == 0x23 && (f3 <= 3)) { // store (aligned fast path)
      uint32_t rd = (insn >> 7) & 0x1f;
      uint32_t rs1 = (insn >> 15) & 0x1f;
      uint32_t rs2 = (insn >> 20) & 0x1f;
      uint32_t immraw = (((insn >> 25) & 0x7f) << 5) | rd;
      int64_t imm = (int64_t)(int32_t)sext32(immraw, 12);
      uint64_t va = cpu.x[rs1] + (uint64_t)imm;
      uint32_t size = (f3 == 0) ? 1 : (f3 == 1 ? 2 : (f3 == 2 ? 4 : 8));
      uint64_t val = cpu.x[rs2];
      if ((va & (size - 1)) == 0) {
        if (cpu_mem_access(va, 1, size, &val, 0) < 0) trapped = 1;
        else { cpu.reserve_valid = 0; cpu.pc = next_pc; }
      } else {
        trapped = execute_instruction(insn, insn_pc, compressed);
        goto fast_done;
      }
    } else if (op == 0x13 && f3 == 0) { // ADDI
      uint32_t rd = (insn >> 7) & 0x1f;
      uint32_t rs1 = (insn >> 15) & 0x1f;
      int64_t imm = imm_i(insn);
      cpu.x[rd] = cpu.x[rs1] + (uint64_t)imm;
      cpu.pc = next_pc;
    } else if (op == 0x63 && (f3 == 0 || f3 == 1)) { // BEQ/BNE
      uint32_t rs1 = (insn >> 15) & 0x1f;
      uint32_t rs2 = (insn >> 20) & 0x1f;
      uint32_t imm = ((insn >> 31) << 12) | (((insn >> 7) & 1) << 11) |
                     (((insn >> 25) & 0x3f) << 5) | (((insn >> 8) & 0xf) << 1);
      int take = (f3 == 0) ? (cpu.x[rs1] == cpu.x[rs2])
                           : (cpu.x[rs1] != cpu.x[rs2]);
      cpu.pc = take ? insn_pc + (uint64_t)(int64_t)(int32_t)sext32(imm, 13)
                    : next_pc;
    } else {
      trapped = execute_instruction(insn, insn_pc, compressed);
    }
  }
fast_done:
  cpu.attempts++;
  cpu.cycles++;
  if (trapped) {
    cpu.instret_counter++;
    if (trap_filter_hit) {
      trap_filter_hit = 0;
      return STOP_TRAP_FILTER;
    }
    return is_step ? STOP_STEP_TRAPPED : -1;
  }
  cpu.retired++;
  cpu.instret_counter++;
  if (watch_count && watch_fired)
    return STOP_WATCH;
  if (is_step)
    return STOP_STEP_RETIRED;
  return -1;
}

static int run_common(uint64_t budget, int is_step, int skip_bp_arg) {
  trap_filter_hit = 0;
  watch_fired = 0;
  idle_stopped = 0;
  if (is_step) {
    if (panic_seen) {
      set_stop(STOP_PANIC, last_panic_time, 0, 0);
      return STOP_PANIC;
    }
    int reason = step_one(1, 1);
    if (reason < 0)
      reason = STOP_BUDGET;
    if (idle_stopped) {
      idle_stopped = 0;
      set_stop(STOP_IDLE, cpu.pc, cpu.cycles, cpu.priv);
      return STOP_IDLE;
    }
    if (reason == STOP_WATCH) {
      uint32_t flags = ((uint32_t)watch_fire_size & 0xff) |
                       ((uint32_t)watch_fire_origin << 8) |
                       ((uint32_t)watch_fire_space << 9);
      set_stop(STOP_WATCH, watch_fire_addr, watch_fire_old, watch_fire_new);
      pub_stop[9] = flags;
      pub_stop[10] = watch_fire_pa;
      return STOP_WATCH;
    }
    set_stop((uint64_t)reason, cpu.pc, cpu.cycles, cpu.priv);
    return reason;
  }
  int reason = STOP_BUDGET;
  uint64_t done = 0;
  int first = 1;
  while (done < budget) {
    if (evt_w > EVT_CAP - 64) {
      reason = STOP_EVENT_FULL;
      break;
    }
    if (out_len > OUT_CAP - 256) {
      reason = STOP_OUTPUT_FULL;
      break;
    }
    if (panic_seen) {
      reason = STOP_PANIC;
      break;
    }
    int skip = 0;
    if (first) {
      skip = bp_skip_once || skip_bp_arg;
      bp_skip_once = 0;
    }
    first = 0;
    int r = step_one(0, skip);
    done++;
    if (r == STOP_BREAKPOINT) {
      reason = r;
      break;
    }
    if (r == STOP_TRAP_FILTER) {
      reason = r;
      break;
    }
    if (r == STOP_WATCH) {
      reason = r;
      uint32_t flags = ((uint32_t)watch_fire_size & 0xff) |
                       ((uint32_t)watch_fire_origin << 8) |
                       ((uint32_t)watch_fire_space << 9);
      set_stop(STOP_WATCH, watch_fire_addr, watch_fire_old, watch_fire_new);
      pub_stop[9] = flags;
      pub_stop[10] = watch_fire_pa;
      return reason;
    }
    if (idle_stopped) {
      idle_stopped = 0;
      reason = STOP_IDLE;
      break;
    }
  }
  set_stop((uint64_t)reason, cpu.pc, cpu.cycles, cpu.priv);
  return reason;
}

// ---------------------------------------------------------------- reset/state

static void cpu_reset(void) {
  memset(&cpu, 0, sizeof(cpu));
  tlb_flush();
  cpu.pc = 0x80000000ULL;
  cpu.priv = PRIV_M;
  cpu.mhartid = 0;
  cpu.sstatus = SSTATUS_UXL;
  cpu.mstatus = MSTATUS_UXL | MSTATUS_SXL;
  cpu.medeleg = 0;
  cpu.mideleg = 0;
  cpu.menvcfg = 0;
  cpu.pmpaddr0 = 0;
  cpu.pmpcfg0 = 0;
  cpu.stimecmp = ~0ULL;
}

static void machine_reset(int clear_ram) {
  if (clear_ram) {
    memset(ram, 0, RAM_SIZE);
  }
  memset(ram_dirty, 0, sizeof(ram_dirty));
  last_dirty_pg = 0xffffffffu;
  memset(disk_dirty, 0, sizeof(disk_dirty));
  cpu_reset();
  uart_reset();
  plic_reset();
  virtio_reset();
  input_head = input_tail = 0;
  evt_r = evt_w = 0;
  evt_seq = 1;
  out_len = 0;
  panic_seen = 0;
  watch_fired = 0;
  trap_filter_hit = 0;
  idle_stopped = 0;
  bp_skip_once = 0;
  sync_public();
  push_event(EVT_RESET, 0, 0, 0, cpu.pc, 0, 0, 0);
}

// Serialization helpers. The writer refuses overflow instead of emitting a
// silently truncated snapshot, and the reader bounds every access and tracks
// the exact consumed length.
typedef struct {
  uint8_t *p;
  uint32_t n;
  uint32_t cap;
  int err;
} Ser;
static void ser_put(Ser *s, const void *src, uint32_t n) {
  if (s->err || s->n > s->cap || n > s->cap - s->n) {
    s->err = 1;
    return;
  }
  memcpy(s->p + s->n, src, n);
  s->n += n;
}
static void ser_u64(Ser *s, uint64_t v) { ser_put(s, &v, 8); }
static void ser_u32(Ser *s, uint32_t v) { ser_put(s, &v, 4); }
static void ser_put_u8(Ser *s, uint8_t v) { ser_put(s, &v, 1); }

typedef struct {
  const uint8_t *p;
  uint32_t n;
  uint32_t len;
  int err;
} Deser;
static void des_get(Deser *s, void *dst, uint32_t n) {
  if (s->err || s->n > s->len || n > s->len - s->n) {
    s->err = 1;
    return;
  }
  memcpy(dst, s->p + s->n, n);
  s->n += n;
}
static uint64_t des_u64(Deser *s) {
  uint64_t v = 0;
  des_get(s, &v, 8);
  return v;
}
static uint32_t des_u32(Deser *s) {
  uint32_t v = 0;
  des_get(s, &v, 4);
  return v;
}
static uint8_t des_u8(Deser *s) {
  uint8_t v = 0;
  des_get(s, &v, 1);
  return v;
}

static void save_machine_state(void) {
  Ser s = {state_buf, 0, STATE_BUF_CAP, 0};
  ser_u32(&s, STATE_MAGIC);
  ser_u32(&s, STATE_VERSION);
  ser_u32(&s, 0); // total_len, patched after the payload is written
  ser_u32(&s, 0); // reserved, must be zero
  ser_put(&s, cpu.x, sizeof(cpu.x));
  ser_u64(&s, cpu.pc); ser_u32(&s, cpu.priv);
  ser_u64(&s, cpu.cycles); ser_u64(&s, cpu.retired); ser_u64(&s, cpu.attempts);
  ser_u64(&s, cpu.sstatus); ser_u64(&s, cpu.sie); ser_u64(&s, cpu.stvec);
  ser_u64(&s, cpu.sscratch); ser_u64(&s, cpu.sepc); ser_u64(&s, cpu.scause);
  ser_u64(&s, cpu.stval); ser_u64(&s, cpu.satp); ser_u64(&s, cpu.stimecmp);
  ser_u64(&s, cpu.mstatus); ser_u64(&s, cpu.misa); ser_u64(&s, cpu.medeleg);
  ser_u64(&s, cpu.mideleg); ser_u64(&s, cpu.mie); ser_u64(&s, cpu.mtvec);
  ser_u64(&s, cpu.mscratch); ser_u64(&s, cpu.mepc); ser_u64(&s, cpu.mcause);
  ser_u64(&s, cpu.mtval); ser_u64(&s, cpu.mip); ser_u64(&s, cpu.mcounteren);
  ser_u64(&s, cpu.menvcfg); ser_u64(&s, cpu.pmpaddr0); ser_u64(&s, cpu.pmpcfg0);
  ser_u64(&s, cpu.mhartid); ser_u64(&s, cpu.reserve_addr);
  ser_u32(&s, cpu.reserve_valid); ser_u64(&s, cpu.instret_counter);
  ser_put(&s, &uart.ier, 1); ser_put(&s, &uart.lcr, 1);
  ser_put(&s, &uart.fcr, 1); ser_put(&s, &uart.mcr, 1);
  ser_put(&s, &uart.scr, 1); ser_put(&s, &uart.dll, 1);
  ser_put(&s, &uart.dlm, 1); ser_put(&s, &uart.tx_irq, 1);
  ser_put(&s, &uart.initialized, 1);
  ser_u32(&s, uart.rx_r); ser_u32(&s, uart.rx_w); ser_u32(&s, uart.rx_count);
  ser_put(&s, uart.rx, sizeof(uart.rx));
  ser_u64(&s, uart.tx_bytes); ser_u64(&s, uart.rx_bytes);
  ser_u64(&s, uart.backspaces);
  ser_put(&s, plic.priority, sizeof(plic.priority));
  ser_u32(&s, plic.pending); ser_u32(&s, plic.senable);
  ser_u32(&s, plic.threshold); ser_u32(&s, plic.claim_count);
  ser_u32(&s, plic.complete_count);
  ser_u32(&s, vio.magic); ser_u32(&s, vio.version);
  ser_u32(&s, vio.device_id); ser_u32(&s, vio.vendor_id);
  ser_u32(&s, vio.status); ser_u32(&s, vio.driver_features);
  ser_u32(&s, vio.queue_sel); ser_u32(&s, vio.queue_num);
  ser_u32(&s, vio.queue_ready); ser_u64(&s, vio.desc_addr);
  ser_u64(&s, vio.avail_addr); ser_u64(&s, vio.used_addr);
  ser_u32(&s, vio.last_avail_idx); ser_u32(&s, vio.interrupt_status);
  ser_u32(&s, vio.notify_count); ser_u32(&s, vio.last_used_idx);
  ser_u64(&s, vio.tx_requests); ser_u64(&s, vio.completed_requests);
  ser_put_u8(&s, vio.last_error);
  uint32_t qcount = input_tail - input_head;
  if (qcount > INPUT_CAP) {
    s.err = 1;
    qcount = 0;
  }
  ser_u32(&s, (uint32_t)input_head); ser_u32(&s, (uint32_t)input_tail);
  ser_u32(&s, qcount);
  for (uint32_t i = 0; i < qcount; i++) {
    InputEntry *e = &input_q[(input_head + i) % INPUT_CAP];
    ser_u64(&s, e->time);
    ser_put_u8(&s, e->byte);
  }
  ser_u64(&s, evt_seq);
  ser_u32(&s, panic_seen ? 1u : 0u);
  ser_u64(&s, last_panic_time);
  if (s.err || s.n < STATE_HEADER_BYTES) {
    state_len = 0;
    return;
  }
  uint32_t total = s.n;
  memcpy(state_buf + 8, &total, 4);
  state_len = total;
}

static int load_machine_state(uint32_t len) {
  if (len == 0 || len < STATE_HEADER_BYTES)
    return STATE_ERR_LENGTH;
  if (len > STATE_BUF_CAP)
    return STATE_ERR_OVERSIZED;
  Deser s = {state_buf, 0, len, 0};
  uint32_t magic = des_u32(&s);
  uint32_t version = des_u32(&s);
  uint32_t total_len = des_u32(&s);
  uint32_t reserved = des_u32(&s);
  if (magic != STATE_MAGIC || reserved != 0)
    return STATE_ERR_HEADER;
  if (version != STATE_VERSION)
    return STATE_ERR_VERSION;
  if (total_len != len)
    return STATE_ERR_LENGTH_MISMATCH;

  // Parse and validate the complete payload into temporary state before
  // touching any live machine globals.  Malformed snapshots therefore fail
  // without mutating CPU, device, input, or event state.
  CPU ncpu;
  Uart nuart;
  Plic nplic;
  Virtio nvio;
  memset(&ncpu, 0, sizeof(ncpu));
  memset(&nuart, 0, sizeof(nuart));
  memset(&nplic, 0, sizeof(nplic));
  memset(&nvio, 0, sizeof(nvio));

  des_get(&s, ncpu.x, sizeof(ncpu.x));
  ncpu.pc = des_u64(&s); ncpu.priv = des_u32(&s);
  ncpu.cycles = des_u64(&s); ncpu.retired = des_u64(&s); ncpu.attempts = des_u64(&s);
  ncpu.sstatus = des_u64(&s); ncpu.sie = des_u64(&s); ncpu.stvec = des_u64(&s);
  ncpu.sscratch = des_u64(&s); ncpu.sepc = des_u64(&s); ncpu.scause = des_u64(&s);
  ncpu.stval = des_u64(&s); ncpu.satp = des_u64(&s); ncpu.stimecmp = des_u64(&s);
  ncpu.mstatus = des_u64(&s); ncpu.misa = des_u64(&s); ncpu.medeleg = des_u64(&s);
  ncpu.mideleg = des_u64(&s); ncpu.mie = des_u64(&s); ncpu.mtvec = des_u64(&s);
  ncpu.mscratch = des_u64(&s); ncpu.mepc = des_u64(&s); ncpu.mcause = des_u64(&s);
  ncpu.mtval = des_u64(&s); ncpu.mip = des_u64(&s); ncpu.mcounteren = des_u64(&s);
  ncpu.menvcfg = des_u64(&s); ncpu.pmpaddr0 = des_u64(&s); ncpu.pmpcfg0 = des_u64(&s);
  ncpu.mhartid = des_u64(&s); ncpu.reserve_addr = des_u64(&s);
  ncpu.reserve_valid = des_u32(&s); ncpu.instret_counter = des_u64(&s);
  des_get(&s, &nuart.ier, 1); des_get(&s, &nuart.lcr, 1);
  des_get(&s, &nuart.fcr, 1); des_get(&s, &nuart.mcr, 1);
  des_get(&s, &nuart.scr, 1); des_get(&s, &nuart.dll, 1);
  des_get(&s, &nuart.dlm, 1); des_get(&s, &nuart.tx_irq, 1);
  des_get(&s, &nuart.initialized, 1);
  nuart.rx_r = des_u32(&s); nuart.rx_w = des_u32(&s); nuart.rx_count = des_u32(&s);
  des_get(&s, nuart.rx, sizeof(nuart.rx));
  nuart.tx_bytes = des_u64(&s); nuart.rx_bytes = des_u64(&s);
  nuart.backspaces = des_u64(&s);
  des_get(&s, nplic.priority, sizeof(nplic.priority));
  nplic.pending = des_u32(&s); nplic.senable = des_u32(&s);
  nplic.threshold = des_u32(&s); nplic.claim_count = des_u32(&s);
  nplic.complete_count = des_u32(&s);
  nvio.magic = des_u32(&s); nvio.version = des_u32(&s);
  nvio.device_id = des_u32(&s); nvio.vendor_id = des_u32(&s);
  nvio.status = des_u32(&s); nvio.driver_features = des_u32(&s);
  nvio.queue_sel = des_u32(&s); nvio.queue_num = des_u32(&s);
  nvio.queue_ready = des_u32(&s); nvio.desc_addr = des_u64(&s);
  nvio.avail_addr = des_u64(&s); nvio.used_addr = des_u64(&s);
  nvio.last_avail_idx = des_u32(&s); nvio.interrupt_status = des_u32(&s);
  nvio.notify_count = des_u32(&s); nvio.last_used_idx = des_u32(&s);
  nvio.tx_requests = des_u64(&s); nvio.completed_requests = des_u64(&s);
  nvio.last_error = des_u8(&s);
  if (s.err)
    return STATE_ERR_TRUNCATED;

  uint32_t in_head = des_u32(&s);
  uint32_t in_tail = des_u32(&s);
  uint32_t in_count = des_u32(&s);
  if (s.err)
    return STATE_ERR_TRUNCATED;
  if (in_count > INPUT_CAP || (uint32_t)(in_tail - in_head) != in_count)
    return STATE_ERR_INPUT;
  uint32_t input_data_off = s.n;
  for (uint32_t i = 0; i < in_count; i++) {
    (void)des_u64(&s);
    (void)des_u8(&s);
  }
  uint64_t new_evt_seq = des_u64(&s);
  uint32_t new_panic = des_u32(&s);
  uint64_t new_last_panic = des_u64(&s);
  if (s.err)
    return STATE_ERR_TRUNCATED;
  if (s.n != len)
    return STATE_ERR_LENGTH_MISMATCH;

  if (!(ncpu.priv == PRIV_U || ncpu.priv == PRIV_S || ncpu.priv == PRIV_M) ||
      ncpu.reserve_valid > 1 || new_panic > 1 ||
      nuart.rx_r >= sizeof(nuart.rx) || nuart.rx_w >= sizeof(nuart.rx) ||
      nuart.rx_count > sizeof(nuart.rx))
    return STATE_ERR_FIELD;

  // Payload is fully validated; apply it now.  Input entries are copied into
  // the ring at their absolute head/tail positions so pending bytes and the
  // absolute cursors survive restore unchanged.
  cpu = ncpu;
  uart = nuart;
  plic = nplic;
  vio = nvio;
  input_head = in_head;
  input_tail = in_tail;
  Deser q = {state_buf, input_data_off, len, 0};
  for (uint32_t i = 0; i < in_count; i++) {
    InputEntry e;
    memset(&e, 0, sizeof(e));
    e.time = des_u64(&q);
    e.byte = des_u8(&q);
    input_q[(in_head + i) % INPUT_CAP] = e;
  }
  evt_seq = new_evt_seq;
  panic_seen = new_panic ? 1 : 0;
  last_panic_time = new_last_panic;
  // Event ring contents and transient run/debug hit flags are not part of the
  // guest snapshot.  TLB flush and debug exclusions are documented above.
  evt_r = evt_w = 0;
  watch_fired = 0;
  trap_filter_hit = 0;
  idle_stopped = 0;
  bp_skip_once = 0;
  tlb_flush();
  sync_public();
  return STATE_OK;
}

// ---------------------------------------------------------------- exports

#define EXPORT __attribute__((used))

EXPORT uint32_t eng_ram_ptr(void) { return (uint32_t)(uintptr_t)ram; }
EXPORT uint32_t eng_disk_ptr(void) { return (uint32_t)(uintptr_t)disk; }
EXPORT uint32_t eng_ram_size(void) { return (uint32_t)RAM_SIZE; }
EXPORT uint32_t eng_disk_size(void) { return (uint32_t)DISK_BYTES; }
EXPORT uint32_t eng_out_ptr(void) { return (uint32_t)(uintptr_t)out_buf; }
EXPORT uint32_t eng_out_len(void) { return out_len; }
EXPORT void eng_out_clear(void) { out_len = 0; }
EXPORT uint32_t eng_evt_ptr(void) { return (uint32_t)(uintptr_t)events; }
EXPORT uint32_t eng_evt_count(void) { return evt_w; }
EXPORT void eng_evt_clear(void) { evt_r = evt_w = 0; }
EXPORT uint32_t eng_regs_ptr(void) { return (uint32_t)(uintptr_t)pub_regs; }
EXPORT uint32_t eng_stop_ptr(void) { return (uint32_t)(uintptr_t)pub_stop; }
EXPORT uint32_t eng_dev_ptr(void) { return (uint32_t)(uintptr_t)pub_dev; }
EXPORT uint32_t eng_dirty_ptr(void) { return (uint32_t)(uintptr_t)ram_dirty; }
EXPORT uint32_t eng_dirty_size(void) { return sizeof(ram_dirty); }
EXPORT uint32_t eng_ddisk_ptr(void) { return (uint32_t)(uintptr_t)disk_dirty; }
EXPORT uint32_t eng_ddisk_size(void) { return sizeof(disk_dirty); }
EXPORT void eng_dirty_clear(void) { memset(ram_dirty, 0, sizeof(ram_dirty)); last_dirty_pg = 0xffffffffu; }
EXPORT void eng_ddisk_clear(void) { memset(disk_dirty, 0, sizeof(disk_dirty)); }

EXPORT void eng_reset(int clear_ram) { machine_reset(clear_ram); }
EXPORT void eng_reset_cpu(void) { machine_reset(0); }

EXPORT int eng_run(uint64_t budget) {
  return run_common(budget, 0, 0);
}
EXPORT int eng_step(void) {
  return run_common(1, 1, 1);
}

// Breakpoints/watches/filters.
EXPORT void eng_bp_clear(void) {
  bp_count = 0;
  for (int i = 0; i < MAX_BP; i++) bp_enabled[i] = 0;
}
EXPORT int eng_bp_add(uint64_t addr) {
  for (int i = 0; i < bp_count; i++) if (bps[i] == addr) { bp_enabled[i] = 1; return i; }
  if (bp_count >= MAX_BP) return -1;
  bps[bp_count] = addr;
  bp_enabled[bp_count] = 1;
  return bp_count++;
}
EXPORT void eng_bp_remove(uint64_t addr) {
  for (int i = 0; i < bp_count; i++) if (bps[i] == addr) bp_enabled[i] = 0;
}
EXPORT void eng_bp_skip_once(void) { bp_skip_once = 1; }

EXPORT int eng_watch_add(int kind, uint64_t addr, uint32_t len) {
  if (len == 0 || len > 8 || watch_count >= 16) return -1;
  watches[watch_count].kind = kind;
  watches[watch_count].addr = addr;
  watches[watch_count].len = len;
  watches[watch_count].enabled = 1;
  return watch_count++;
}
EXPORT void eng_watch_clear(void) { watch_count = 0; }

EXPORT void eng_trap_filter(uint64_t cause, uint32_t priv_mask) {
  if (cause == ~0ULL && priv_mask == 0) {
    trap_filter_active = 0;
    return;
  }
  trap_filter_active = 1;
  trap_filter_cause = cause;
  trap_filter_priv_mask = priv_mask ? priv_mask : 0xf;
}
EXPORT void eng_trap_filter_clear(void) { trap_filter_active = 0; }

// Input scheduling.
EXPORT int eng_input_at(uint32_t byte, uint64_t time) {
  if (input_tail - input_head >= INPUT_CAP) return -1;
  InputEntry *e = &input_q[input_tail % INPUT_CAP];
  e->time = time;
  e->byte = (uint8_t)byte;
  input_tail++;
  push_event(EVT_INPUT_QUEUED, (uint32_t)byte, cpu.cycles, time, cpu.pc,
             time, byte, 0);
  return 0;
}
EXPORT void eng_input_clear(void) { input_head = input_tail = 0; }

// Side-effect-free inspection.
EXPORT int eng_inspect_phys(uint64_t pa, uint32_t size, uint8_t *dst) {
  if (!phys_in_ram(pa, size)) return -1;
  memcpy(dst, ram + (pa - RAM_BASE), size);
  return 0;
}
EXPORT uint64_t eng_peek_phys(uint64_t pa, uint32_t size) {
  if (!phys_in_ram(pa, size)) return 0;
  return ram_read_unsafe(pa, size);
}

// Read-only Sv39 walk. Does not update A/D or any guest state.
// Results array (exported via eng_walk_ptr):
// [0] status (0 ok, else fault cause), [1] pa, [2] leaf level, [3] pte raw,
// [4] pte addr, [5] effective priv, [6] pte flags, [7] permission fault flag
static uint64_t walk_out[8];
EXPORT uint32_t eng_walk_ptr(void) { return (uint32_t)(uintptr_t)walk_out; }

EXPORT void eng_walk_readonly(uint64_t root_or_satp, uint64_t va,
                              int access, int priv, int use_satp) {
  uint64_t *out = walk_out;
  for (int i = 0; i < 8; i++) out[i] = 0;
  uint64_t satp = use_satp ? root_or_satp
                           : ((8ULL << 60) |
                              ((root_or_satp >> 12) & ((1ULL << 44) - 1)));
  int fault = access == 1 ? CAUSE_STORE_PAGE
                          : (access == 2 ? CAUSE_FETCH_PAGE : CAUSE_LOAD_PAGE);
  if (priv == PRIV_M) {
    out[0] = 0; out[1] = va; out[2] = 0; out[5] = (uint64_t)priv;
    return;
  }
  if ((satp >> 60) == 0) {
    out[0] = 0; out[1] = va; out[2] = 0; out[5] = (uint64_t)priv;
    return;
  }
  out[5] = (uint64_t)priv;
  if ((satp >> 60) != 8) { out[0] = (uint64_t)fault; return; }
  uint64_t top = va >> 38;
  if (top != 0 && top != 0x3ffffffULL) { out[0] = (uint64_t)fault; return; }
  uint64_t a = (satp & ((1ULL << 44) - 1)) << 12;
  for (int level = 2; level >= 0; level--) {
    uint64_t vpn = (va >> (12 + 9 * level)) & 0x1ffULL;
    uint64_t pte_addr = a + vpn * 8;
    if (!phys_in_ram(pte_addr, 8)) {
      out[0] = access == 1 ? CAUSE_STORE_ACCESS : CAUSE_LOAD_ACCESS;
      out[4] = pte_addr;
      return;
    }
    uint64_t pte = ram_read_unsafe(pte_addr, 8);
    out[3] = pte; out[4] = pte_addr; out[6] = pte & 0x3ff;
    if (!(pte & PTE_V)) { out[0] = (uint64_t)fault; return; }
    if ((pte >> 54) != 0) { out[0] = (uint64_t)fault; return; }
    int r = (pte & PTE_R) != 0, w = (pte & PTE_W) != 0, x = (pte & PTE_X) != 0;
    if (!(r || w || x)) {
      if (level == 0) { out[0] = (uint64_t)fault; return; }
      a = (pte >> 10) << 12;
      continue;
    }
    out[2] = (uint64_t)level;
    uint64_t ppn = pte >> 10;
    if (level > 0) {
      uint64_t lowmask = (1ULL << (9 * level)) - 1;
      if (ppn & lowmask) { out[0] = (uint64_t)fault; return; }
    }
    if (w && !r) { out[0] = (uint64_t)fault; return; }
    int u = (pte & PTE_U) != 0;
    int mxr = (cpu.sstatus & SSTATUS_MXR) != 0;
    int allowed = access == 0 ? (r || (mxr && x)) : (access == 1 ? w : x);
    if (priv == PRIV_U && !u) allowed = 0;
    if (priv == PRIV_S) {
      if (access == 2 && u) allowed = 0;
      if (access != 2 && u && !(cpu.sstatus & SSTATUS_SUM)) allowed = 0;
    }
    if (!allowed) { out[0] = (uint64_t)fault; out[7] = 1; return; }
    uint64_t mask = (1ULL << (12 + 9 * level)) - 1;
    out[1] = ((pte >> 10) << 12) | (va & mask);
    out[0] = 0;
    return;
  }
  out[0] = (uint64_t)fault;
}

EXPORT void eng_snapshot_devices(void) {
  memset(pub_dev, 0, sizeof(pub_dev));
  pub_dev[0] = uart.ier;
  pub_dev[1] = uart.lcr;
  pub_dev[2] = uart.rx_count;
  pub_dev[3] = uart.tx_irq;
  pub_dev[4] = uart_irq_line();
  pub_dev[5] = uart.tx_bytes;
  pub_dev[6] = uart.rx_bytes;
  pub_dev[7] = uart.rx_r;
  pub_dev[8] = uart.rx_w;
  pub_dev[9] = plic.pending;
  pub_dev[10] = plic.senable;
  pub_dev[11] = plic.threshold;
  pub_dev[12] = plic.priority[UART0_IRQ];
  pub_dev[13] = plic.priority[VIRTIO0_IRQ];
  pub_dev[14] = plic.claim_count;
  pub_dev[15] = plic.complete_count;
  pub_dev[16] = plic_best_irq();
  pub_dev[17] = vio.magic;
  pub_dev[18] = vio.version;
  pub_dev[19] = vio.device_id;
  pub_dev[20] = vio.vendor_id;
  pub_dev[21] = vio.status;
  pub_dev[22] = vio.queue_num;
  pub_dev[23] = vio.queue_ready;
  pub_dev[24] = vio.desc_addr;
  pub_dev[25] = vio.avail_addr;
  pub_dev[26] = vio.used_addr;
  pub_dev[27] = vio.last_avail_idx;
  pub_dev[28] = vio.last_used_idx;
  pub_dev[29] = vio.interrupt_status;
  pub_dev[30] = vio.notify_count;
  pub_dev[31] = vio.tx_requests;
  pub_dev[32] = vio.completed_requests;
  pub_dev[33] = vio.driver_features;
  pub_dev[34] = plic.claim_count + plic.complete_count;
  pub_dev[35] = timer_pending() ? 1 : 0;
  pub_dev[36] = cpu.stimecmp;
  pub_dev[37] = cpu.cycles;
  // UART rx snapshot (raw copy of fifo contents)
  // virtio queue indexes/addresses are enough for UI plus event log.
  sync_public();
}

EXPORT uint32_t eng_state_size(void) { save_machine_state(); return state_len; }
EXPORT uint32_t eng_state_ptr(void) { return (uint32_t)(uintptr_t)state_buf; }
EXPORT int eng_state_load(uint32_t len) { return load_machine_state(len); }
EXPORT void eng_state_save(void) { save_machine_state(); }

// Optional deterministic idle advance hook used by the run loop: exposed so
// tests can inspect behavior; normally WFI handling is done in run_common.
// (Defined as a no-op placeholder to keep ABI stable.)
EXPORT uint32_t eng_api_version(void) { return 2; }
EXPORT uint64_t eng_cycles(void) { return cpu.cycles; }
EXPORT uint64_t eng_retired(void) { return cpu.retired; }
EXPORT uint64_t eng_time(void) { return cpu.cycles; }
