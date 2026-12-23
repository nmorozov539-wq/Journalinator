# Handoff notes

## Phase 0 — confirm the baseline (23 December 2026)

Clean checkout on `funny-branch` at `683bc58`; ran `npm install --no-package-lock` (up to date, 66 packages).

**Environment:** Node v26.15.0, npm 12.2.3, Linux, 8 cores.

**Baseline before the fix:**

- `npm test` on Node 26: **2680 tests, 2680 pass, 0 fail, 0 cancelled, 0 skipped** (116592–206154 ms across runs).
- `npm run check`: passed — all module scripts passed syntax checks.
- Node v22.22.0, one core (`taskset -c 0`): **2680 tests, 2607 pass, 0 fail, 73 cancelled**, 380024 ms (~6m20s).
- 73 cancellations in 11 files, every one `cancelledByParent` with `Promise resolution is still pending but the event loop has already resolved`:
  - `tests/direct-appearance-layers.test.mjs` (10)
  - `tests/direct-editor.test.mjs` (4)
  - `tests/direct-mode.test.mjs` (4)
  - `tests/direct-performance.test.mjs` (8)
  - `tests/direct-stamp-appearance.test.mjs` (3)
  - `tests/direct-trash-integration.test.mjs` (5)
  - `tests/direct-trash.test.mjs` (11)
  - `tests/direct-write-safety.test.mjs` (11)
  - `tests/recovery-interleavings.test.mjs` (7)
  - `tests/round16c-note-appearance.test.mjs` (1)
  - `tests/save-claims-storage.test.mjs` (9)

**Cause and verdict:** a module bug exposed by the Node 22 test runner, not the tests and not the single core. `timerDelay()` in `scripts/socket/direct-editor.mjs` called `timer.unref?.()` on a timer that is the only resolver of an awaited promise; `handleDirectBegin` awaits it for the 500 ms acquisition window and `handleDirectSave` for the settle window. In Node, an unref'd timer does not keep the event loop alive, so Node 22's process-isolated test file exited before the promise settled and cancelled the test. Node 26 kept the loop alive and masked the bug. Browsers/Foundry ignore `unref` (numeric timer IDs), so live Foundry is unaffected by this call. One core was not required: `tests/direct-editor.test.mjs` failed 4/4 under Node 22 without `taskset`, and a minimal awaited-unref timer test failed on Node 22 but passed on Node 26; one core only stretched the run past five minutes.

**Fix applied (after approval):** removed the `unref` from timers that are the only resolvers of awaited promises, leaving all other `unref` calls alone:

- `scripts/socket/direct-editor.mjs` — `timerDelay()` no longer unrefs its timer.
- `scripts/socket/transport.mjs` — `requestWriteApplied()` and `requestEditReply()` timeout timers no longer unref.
- `scripts/app/editor/claim-recovery.mjs` — `withTimeout()` timer no longer unrefs.

**Post-fix verification:**

- Node v26.15.0: `npm test` — **2680 tests, 2680 pass, 0 fail, 0 cancelled, 0 skipped** (152833 ms). `npm run check` — passed.
- Node v22.22.0: `npm test` — **2680 tests, 2680 pass, 0 fail, 0 cancelled, 0 skipped** (221073 ms, default parallel run; the one-core Node 22 suite was not rerun after the fix).

**Not verified in live Foundry:** nothing was tried in live Foundry. No Foundry instance was launched; shared/private desks, editor, permissions, UI and camera behavior were not checked, and no new localization strings were needed.

**Open problems:** none for Phase 0. Live Foundry verification remains for the phases that require it.
