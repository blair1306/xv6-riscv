# Explorer help coverage (phase 1)

One stable, tab-keyed collapsed native `<details>` slot outside the inspector
body, plus one shared glossary (not repeated per pane). Routine body replacement
does not replace help; changing tabs changes only the guidance slot. Details
are keyboard/touch operated; opening help does not call the worker. No diagram
or visualization redesign is included.

| Audited group | Treatment / reason |
|---|---|
| Header transport and status | Shortcut dialog says Run to shell resets guest/disk/history; Step is one attempt/interrupt entry while Next line runs to mapped line/event; position is a history boundary and seek restores retained history. Reset button's existing warning/confirmation remains authoritative. |
| Theme, layout, welcome, pane/tab navigation, close | Obvious labels; navigation does not execute guest (welcome already states this). No gratuitous help. |
| Source/disassembly, selection, follow PC | Visible marker legend distinguishes current PC, selected source, and focused instruction; selection is navigation only. Glossary explains PC vs history position. |
| CPU registers, privilege, CSRs, trapframe, decode/pointer | Adjacent CPU details guidance expands U/S/M to mode names; explains ABI aliases and old/current values, key contextual CSRs, saved trapframe vs live CPU, decoder fields, and actionable underlined pointers. |
| Overview debugger controls/checkpoints | Guidance explains breakpoint-before, watch-after-write, trap-filter cause/origin matching, navigation vs execution, reset effects, and checkpoint retention (not exact samples of every event). |
| Memory/page tables: root/access/effective mode/PTE flags/raw value | Guidance identifies selected root and hypothetical access/effective privilege vs current CPU mode and hardware evidence. Shared glossary expands PTE/PPN/VPN and A/D/R/W/X/U/G/V; view text defines G global. |
| Processes: state/ownership/channel/samples/restore | Guidance says channel is a key address, samples are saved UI observations, clear-samples is separate from restore, and restore targets retained history rather than an exact sample checkpoint. |
| Traps: filters/from mode/events/before-after | Filter label calls mode the trap origin; choices name User/Supervisor/Machine. Guidance distinguishes current mode, origin, and event boundaries. |
| Files/devices: disk/cache/log/durable/reboot | Guidance distinguishes cache and pending log transaction from engine-reported completed writes, avoiding a general durability guarantee; reboot is a new run on selected disk state. |
| Timeline: position/history/branch | Guidance explains position boundary, retained seek, branch/future confirmation, event boundaries, and history gaps; does not imply a slider exists. |
| Guided actions/evidence | Guidance distinguishes opening a step from explicit action and evidence predicates. |
| Share recipe preview/reset/play | Guidance distinguishes inert preview/export from explicit playback; reset is a separate destructive guest/disk action. |
| Terminal queue vs Run | Visible status says Send queues bytes until execution runs; paused typing/sending does not resume. |
| Crash/restart | Existing crash banner explicitly warns the prior state was lost and restart uses a clean image. |
| Palette | Existing searchable command names, shortcuts, and dialog labels are self-explanatory; no duplicated help. |

Focused check: `node lab/tests/explorer-help.mjs <public-dir>` checks context for
every inspector, keyboard toggle/focus and touch toggle at desktop and 390px,
zero worker messages from help, stable open guidance through a real Walk body
rerender, and stale delayed Memory request ownership after switching to Traps.
It writes no screenshots.
