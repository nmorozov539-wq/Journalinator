# Handoff notes

## Phase 0 — confirm the baseline (23 December 2026)

Clean checkout on `funny-branch` at `683bc58`; ran `npm install --no-package-lock` (up to date, 66 packages). No module code changed.

**Environment:** Node v26.15.0, npm 12.2.3, Linux, 8 cores.

- `npm test`: **2680 tests, 2680 pass, 0 fail, 0 cancelled, 0 skipped** (206154 ms; an earlier run on the same setup passed 2680/2680 in 116592 ms).
- `npm run check`: passed — all module scripts passed syntax checks.

**Node 22 review — confirmed.** Reproduced with Node v22.22.0:

- Full suite on one core (`taskset -c 0`): **2680 tests, 2607 pass, 0 fail, 73 cancelled**, 380024 ms (~6m20s).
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

**Cause and verdict:** a module bug exposed by the Node 22 test runner, not the tests and not the single core. `timerDelay()` in `scripts/socket/direct-editor.mjs` calls `timer.unref?.()` on a timer that is the only resolver of an awaited promise; `handleDirectBegin` awaits it for the 500 ms acquisition window and `handleDirectSave` for the settle window. In Node, an unref'd timer does not keep the event loop alive, so Node 22's process-isolated test file exits before the promise settles and cancels the test. Node 26 keeps the loop alive and masks the bug, which is why an earlier agent saw all passing. Browsers/Foundry ignore `unref` (numeric timer IDs), so live Foundry is not affected by this call. One core is not required: `tests/direct-editor.test.mjs` fails 4/4 under Node 22 without `taskset` and a minimal awaited-unref timer test fails on Node 22 but passes on Node 26; one core only stretches the run past five minutes.

**Proposed fix — not applied, awaiting approval:** drop the `unref` from `timerDelay` in `scripts/socket/direct-editor.mjs`, and audit the same awaited-promise pattern in `scripts/socket/transport.mjs` (`requestWriteApplied` / `requestEditReply` timeout timers) and `scripts/app/editor/claim-recovery.mjs` (`withTimeout`). Keep `unref` only for fire-and-forget background timers. Then re-run the suite on Node 22.

**Not verified in live Foundry:** nothing was tried in live Foundry. No Foundry instance was launched; shared/private desks, editor, permissions, UI and camera behavior were not checked, and no new localization strings were needed.

**Open problems:** Node 22 still cancels 73 tests in 11 files; module code is unchanged; the fixes above need approval before Phase 1.
