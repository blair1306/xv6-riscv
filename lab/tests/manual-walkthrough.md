# Manual Walkthrough (SPEC §§4,5,7)

Scope: static browser workbench only (`lab/public/`). This is a runnable checklist, **not** an execution log. No browser/manual run was performed for this checklist; labels/entrypoints below were validated against the UI code (`index.html`, `app.js`, `styles.css`, `sw.js`, `lessons.js`).

## Prerequisites / entrypoints

- Repository checkout with the lab sources. Required assets must already exist in `lab/public/assets/` (`manifest.json`, `metadata.json`, `kernel.bin`, `fs.img`, `engine.js`, `engine.wasm`).
- Serve `lab/public` as a static site under a Pages-style base path (relative URLs are used). Example (from repository root): `python3 -m http.server 8000 --bind 127.0.0.1` then open `http://127.0.0.1:8000/lab/public/` (subpath). For a deeper base-path smoke, serve a parent directory and open the nested `/lab/public/` path.
- Hard refresh after replacing assets/SW. If a previous service worker is present, DevTools Application > Service Workers / Clear Storage may be needed before the offline-reload check.

## How to record build/results

- Record **Build ID** shown in top bar (`#buildLabel`, format `build <12-char prefix> · single hart · RV64GC`) and the full manifest build ID from Inspector > `Overview` (manifest `buildId`) or `lab/public/assets/manifest.json`.
- Record browser/OS, viewport, input mode (keyboard/touch), theme, reduced-motion setting, online/offline state, and service-worker state.
- For each step capture: `Pass/Fail/Blocked`, observed result, screenshot/console note if relevant, and the stop reason/position shown in status line (`#statusBadge`, `#positionLabel`).
- If worker crashes, record banner text (`Worker unavailable.` / `Restart from clean image`) and whether restart recovered.

## Global pass/fail criteria

- **Pass:** observable behavior matches the expected result for the step; no guest auto-advance on forbidden actions; no console/SW errors that break the step.
- **Fail:** wrong/missing label or control, guest advances unexpectedly, state not preserved, wrong theme/persistence behavior, keyboard trap, transport action does not produce stated status/stop, offline reload cannot serve the app after first successful load, or worker cannot recover via `Restart from clean image`.
- **Blocked:** missing built assets/manifest, server not started, browser lacks required feature; record blocker (do not claim pass).

## 1) 1440×900 desktop, keyboard-only

Setup: desktop browser window 1440×900 (or responsive emulation), keyboard only (no mouse/touch after load except DevTools if needed for recording).

| Step | Action (runnable) | Expected observable result | Measured result |
|---|---|---|---|
| 1.1 Load | Open the served `lab/public/` URL. | Page title `xv6 Internals Lab`. Skip link `Skip to workbench` is first focusable control. Welcome card shows `Follow a live xv6 system call`, buttons `Follow a system call`, `Run to shell`, `Boot from entry`. Terminal placeholder says "Type a shell command; Send queues bytes at the current virtual boundary (paused typing does not resume execution)". | _Not run._ |
| 1.2 Build identity | Read top bar build label and open Inspector tab `Overview`. | Top bar shows `build <id12> · single hart · RV64GC`. Overview shows manifest build ID/schema/source revision. Build ID matches `assets/manifest.json`. | _Not run._ |
| 1.3 Keyboard focus | Press `Tab` from page start through transport and into main content. | Visible focus ring appears (`:focus-visible` outline). Focus reaches transport buttons `Run`, `Pause`, `Step`, `Back`, `Next line`, `Reset`, `Boot from entry`, `Run to shell`, theme button, detail controls, and the collapsed Terminal's `Show output` toggle. Open Terminal with that toggle (or press `/`); its input and `Send` become reachable. No invisible focus. | _Not run._ |
| 1.4 No accidental guest advance | With focus on a non-terminal control, switch Inspector tabs (`Overview`, `Memory & Sv39`, `Processes`, `Traps & calls`, `Files & devices`, `Timeline`, `Guided investigations`, `Share`) and Source/Disassembly tabs. | Pane/tab selection changes only; guest position/status does not advance (no new run). Opening guided lesson does not execute guest. | _Not run._ |
| 1.5a Terminal output focus | Open Terminal with `Show output`, then tab to `Serial terminal output` (`#terminal`). With the guest paused and `Guest input` empty, press `r`, `s`, `p`, `,`, `n`. | Focus remains on the output; global shortcuts do **not** trigger Run/Step/Pause/Back/Next; the guest position does not change; nothing is inserted into `Guest input` (the output is inert/non-editable). | _Not run._ |
| 1.5b Terminal input focus | Press `/` from a non-input control or activate `Show output`; tab/click into `Guest input`; type `echo hello` plus `r`, `s`, `p`, `,`, `n`, `/` without submitting. | Characters enter the input field as literal text, including `/`; global shortcuts do **not** trigger Run/Step/Pause/Back/Next while focus is in `#terminalForm`/input. | _Not run._ |
| 1.6 Transport shortcuts | Move focus to a non-input element (e.g. `Skip to workbench` target/main area), then press `s` (Step), `p` (Pause when running), `r` (Run), `,` (Back), `n` (Next line) as applicable. | Shortcuts invoke corresponding actions only when focus is not in text/input controls. Status/position updates after action. | _Not run._ |

## 2) 390×844 touch

Setup: mobile emulation 390×844 (or real touch device), touch primary input.

| Step | Action | Expected observable result | Measured result |
|---|---|---|---|
| 2.1 Layout | Load app at 390×844. | A compact brand/status header and horizontally scrollable transport row remain usable. The pane selector exposes Source, CPU, Inspector, and Terminal; selecting one shows its dedicated mobile pane. No clipped controls prevent core tasks. | _Not run._ |
| 2.2 Touch targets | Tap transport controls, mobile pane buttons, inspector sections, and welcome buttons. | Buttons have >=44px touch targets. Taps activate intended controls without precision hover. | _Not run._ |
| 2.3 Terminal send (paused) | Select the mobile `Terminal` pane, tap terminal input, enter `echo hello`, tap `Send` while guest is paused/not running. | Terminal opens in its dedicated pane. Toast/status indicates bytes queued at the recorded boundary; execution does **not** resume. `queuedLabel` shows queued byte count and "guest is paused; press Run to execute". | _Not run._ |
| 2.4 Pane switching continuity | Record guest position and terminal output, then select Source, CPU, Inspector, and Terminal. Optionally cross the 900px breakpoint and return. | Views switch without guest advance or worker command; position, serial output, and any unsent input draft remain intact. | _Not run._ |
| 2.5 On-screen keyboard | On a real mobile device, focus Guest input so the OS keyboard opens; also check a short viewport such as 390×600. | The input and Send remain reachable above/with the on-screen keyboard; the page can scroll without horizontal overflow. Browser emulation does not fully model the native keyboard/visual viewport, so record that limitation. | _Not run._ |

## 3) Zoom

Setup: desktop browser; test 200% browser zoom (and 400% if available). CSS zoom/device-scale emulation is a layout stress probe, not actual browser-chrome zoom.

| Step | Action | Expected observable result | Measured result |
|---|---|---|---|
| 3.1 Zoom in | Set zoom to 200%. Reload page. | Content remains readable without horizontal page trap for main controls; focus visible; transport/status/terminal still operable. | _Not run._ |
| 3.2 Operate at zoom | Use `Run to shell` then `Pause`/`Step` at 200% zoom. | Controls remain clickable/focusable; status/position updates; no overlapping text blocks core use. | _Not run._ |

## 4) Light/dark and persistence

| Step | Action | Expected observable result | Measured result |
|---|---|---|---|
| 4.1 Default theme | Load with cleared `localStorage` key `xv6-lab-theme` (or fresh profile). | Default is light (`html[data-theme="light"]`). Theme button label is `Dark` (aria-label "Toggle dark mode"). | _Not run._ |
| 4.2 Toggle dark | Activate `Dark` button. | Theme switches to dark (`data-theme="dark"`), button label becomes `Light`. UI remains readable. | _Not run._ |
| 4.3 Persistence | Reload page. | Theme remains dark after reload (localStorage `xv6-lab-theme=dark`). | _Not run._ |
| 4.4 Toggle back | Activate `Light`, reload. | Returns to light and persists as light. | _Not run._ |

## 5) Reduced motion

| Step | Action | Expected observable result | Measured result |
|---|---|---|---|
| 5.1 OS/browser reduced motion | Enable OS "Reduce motion" (or emulate `prefers-reduced-motion: reduce`). Reload app. | CSS reduced-motion rule applies (`animation-duration`/`transition-duration` near 0, `scroll-behavior:auto`). No nonessential motion; UI still functional. | _Not run._ |
| 5.2 Functional check | Perform `Run to shell`, open tabs, step. | All actions work with reduced motion enabled; no dependence on animation. | _Not run._ |

## 6) Terminal focus

| Step | Action | Expected observable result | Measured result |
|---|---|---|---|
| 6.1 Focus output | Tab to terminal output region (`Serial terminal output`, focusable). | Focus lands on terminal output; visible focus indicator. | _Not run._ |
| 6.2 Focus input | Tab/click into `Guest input` field. | Input receives focus; typing does not trigger global shortcuts. | _Not run._ |
| 6.3 Send queues bytes | With guest paused, type `ls` and press Enter / activate `Send`. | Form submit queues bytes (`ls\n`) via input command; toast like `Queued N bytes... execution not resumed`; input clears; no run starts. | _Not run._ |
| 6.4 Run consumes queued input | Press `Run` (or shortcut `r` when focus not in input). | Guest runs and queued input is consumed at recorded boundary; terminal shows command/output as UART bytes arrive. | _Not run._ |

## 7) Transport

Entry points (actual labels): `Run`, `Pause`, `Step`, `Back`, `Next line`, `Reset`, `Boot from entry`, `Run to shell` (top bar) and welcome equivalents.

| Step | Action | Expected observable result | Measured result |
|---|---|---|---|
| 7.1 Boot from entry | Activate `Boot from entry` (or welcome `Boot from entry`). | Confirm/reset flow performs clean reset to `_entry`; toast `Paused at _entry in machine mode` (welcome action) or reset toast; status shows paused/reset position at entry. | _Not run._ |
| 7.2 Run to shell | Activate `Run to shell`. | Clean reset then boot to shell; status becomes running-to-shell then paused/stopped state; on success toast `Boot gate: reached shell prompt`; terminal shows xv6 boot and `$ ` prompt. | _Not run._ |
| 7.3 Pause/Run | Activate `Run`, then `Pause`. | While running, status shows running; Pause interrupts and snapshot refreshes with a stop reason/position. | _Not run._ |
| 7.4 Step | From paused state, activate `Step`. | Executes one instruction attempt/interrupt entry; position/cycles advance; status shows step/stop reason (e.g. retired/trap). | _Not run._ |
| 7.5 Next line | Activate `Next line`. | Runs until next source-line/event boundary (bounded budget); UI refreshes with new position. | _Not run._ |
| 7.6 Back | After at least one step/run boundary, activate `Back`. | Restores previous retained history/checkpoint boundary; toast indicates restored target; output/snapshot resync. If none available, toast `No earlier retained boundary is available`. | _Not run._ |
| 7.7 Reset confirmation | After guest has advanced, activate `Reset`. | Confirmation dialog: `Reset to _entry, restore the pristine disk, and clear history?` Cancel leaves state unchanged; OK resets to `_entry`, clears terminal/history, restores pristine disk, toast `Reset: paused at _entry, pristine disk restored, history cleared`. | _Not run._ |

## 8) Guided actions

| Step | Action | Expected observable result | Measured result |
|---|---|---|---|
| 8.1 Open guided panel | Activate `Follow a system call` (welcome). | Inspector switches to `Guided investigations` tab; lesson B selected; toast says guided investigation B and that nothing advances just by opening. Guest position unchanged. | _Not run._ |
| 8.2 Select investigation | Use `Investigation:` selector. | Lessons A–E are available with titles from `lessons.js` (A reset→prompt, B where did hello go, C missing page legal, D who runs while shell waits, E when is file durable). Selecting changes visible lesson only; no guest advance. | _Not run._ |
| 8.3 Bounded action | In lesson B step B1 (`Submit echo hello and identify the echo child`), activate its bounded action `Submit echo hello and stop at echo entry`. | The button disables while running, then a toast reports `Stopped at echo entry`. The guest stops at echo's entry in a child process distinct from shell; the terminal shows the shell-input echo (`echo hello`) but no separate `hello` output line yet. The step gets the verified state only if live evidence satisfies the predicate. | _Not run._ |
| 8.4 Automatic predicate/evidence | Wait for the action to finish (there is no `Check predicate` button; predicates run automatically after each action), then open `Recorded evidence for this predicate` under B1. | Step shows green `callout ok` with `Predicate met by live recorded evidence...` and `✓ verified`; details JSON includes the current `echo` process, `shellPid`, `echoed: true`, `noHelloLineYet: true`, `position`, and `pc`. Opening the details or just opening the lesson does not mark it complete. | _Not run._ |
| 8.5 Failure recovery and restart | Advance the guest (for example `Run to shell`), select lesson C without having run C1, and activate C2's bounded action `Run to retry, inspect mapping, and retire store`. Observe failure/unmet state. Then activate `Reset`: first `Cancel` if it appears, then activate `Reset` again and `OK`. After reset, select C and restart with C1's bounded action `Run usertests lazy_alloc and stop at cause 15 from U`. | C2 without C1 produces visible toast `Action failed: No verified C1 evidence. Restart investigation C.` and C2 is not marked done. `Reset` shows the confirmation `Reset to _entry, restore the pristine disk, and clear history?`; `Cancel` changes nothing, `OK` shows `Reset: paused at _entry, pristine disk restored, history cleared`, clears done steps/evidence, and clears the last verified stop (`Return to last verified stop` reports no verified stop). Restarting C1 runs the bounded action and the automatic predicate marks it verified only when live evidence passes. | _Not run._ |

## 9) Offline reload under Pages-style base path

Prereq: same build assets present; first online load completed.

| Step | Action | Expected observable result | Measured result |
|---|---|---|---|
| 9.1 First online load | Open app under subpath (e.g. `http://127.0.0.1:8000/lab/public/`) with network online. Wait for app to load. | App boots; service worker registers (`./sw.js`, scope is the `lab/public/` base path). Manifest/assets fetched. | _Not run._ |
| 9.2 Confirm SW/cache | In DevTools, confirm the service worker is active and controlling the page for the subpath scope (for example `navigator.serviceWorker.controller` is non-null) and the cache named `xv6-lab-<buildId>` is fully populated. | Cache contains shell files and assets listed by SW (`index.html`, `app.js`, `styles.css`, `terminal.js`, `lessons.js`, `manifest.webmanifest`, `worker/worker.js`, manifest/metadata/kernel/disk/engine/log assets). | _Not run._ |
| 9.3 Offline reload | Set network Offline. Perform an **ordinary reload** of the same URL (not a hard reload, which can bypass service-worker handling). | Page reloads from cache under the same base path (no origin/subpath mismatch). UI renders; build label appears after cached manifest loads. | _Not run._ |
| 9.4 Basic offline operation | Activate `Boot from entry` / `Run to shell` offline (assets already cached). | Local worker/WASM/assets run from cached bundle; no network fetch required for core shell boot. If an uncached resource is requested, failure is visible (do not claim pass). | _Not run._ |
| 9.5 Recovery | Restore network and reload. | App loads normally; existing running session remains on its original bundle until reload/new SW activation. | _Not run._ |

## Evidence gaps / limitations

- No browser/manual execution was performed for this checklist. All "Measured result" fields are intentionally left unfilled.
- No screenshots/DOM capture were produced.
- Automated headless CSS 200% zoom plus 2× device-scale checks are not proof of browser-chrome zoom. Real mobile on-screen-keyboard/visual-viewport behavior likewise needs a device or suitable interactive browser.
- The environment used for this report cannot prove real touch, real reduced-motion OS setting, or real offline browser behavior; those require interactive browser execution.
- Service-worker behavior depends on serving over HTTP(S)/localhost and a secure context; file:// URLs are not valid evidence.
- `Run to shell` and guided actions depend on built `lab/public/assets/*` matching the manifest; if assets are missing/stale, mark Blocked.

## Read-only validation performed

- Drafted against baseline `eb9ffcbf0ce68500255f0ea9488cada4e10018d9`; corrected steps were rechecked against the current `lessons.js` and `app.js`.
- Confirmed UI labels/entrypoints in `lab/public/index.html` and handlers in `lab/public/app.js` (`Run`, `Pause`, `Step`, `Back`, `Next line`, `Reset`, `Boot from entry`, `Run to shell`, `Follow a system call`, `Send`, `Dark/Light` toggle, `Restart from clean image`).
- Confirmed theme persistence key `xv6-lab-theme`, keyboard shortcut handling/yield rules, terminal queue behavior, reset confirmation text, and SW registration path `./sw.js`.
- Confirmed SW uses relative base-path scope and buildId-versioned cache name `xv6-lab-<buildId>`.
- Confirmed reduced-motion and 44px touch-target CSS rules.
