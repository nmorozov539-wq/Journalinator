# Appearance UI handoff

Date: 2026-11-30. Branch: `appearance-api`. Last approved HEAD: `97786ec`.

This document hands the appearance-UI cutover to the next agent. Read `AGENTS.md`,
`UI-plan.md`, and `09-execution-record.md` first. The API-only work order (01-10) and
the UI plan remain the authority; this page records what is actually implemented,
what is validated, what is still uncommitted, and where the remaining work starts.

## Repository state

- Branch: `appearance-api` only. No worker worktrees, extra branches, merges, pushes,
  releases or version bumps.
- Last approved/committed state: `97786ec`.
- Full test suite at the last approved state: **1099 pass, 0 fail**.
- `npm run check`: pass. `git diff --check`: clean at the last approved state.
- No Foundry process, world, socket session, browser connection or live macro was used.

### Pre-existing user work: preserve

- Modified: `docs/appearance-api/08-ui-map.md` (user table formatting only).
- Untracked: `docs/appearance-api/UI-plan.md` (authoritative UI plan).
- Neither has been staged. Do not reset, revert, clean, overwrite or commit them as
  part of appearance work, and do not stage unrelated hunks.

### Uncommitted Stage 7 attempt: do not commit as-is

The working tree currently contains a rejected Stage 7 attempt. It is **not**
approved and must not be committed unchanged:

- `lang/en.json`, `lang/ru.json` — `JN.Stamp.SetDefault`, `JN.Stamp.DefaultSaved`,
  `JN.TopBar.NewNoteDefaults`.
- `scripts/app/canvas.mjs` — stamp-default seeding and a Set as default action.
- `scripts/app/journal-app.mjs` — stamp default callbacks and note creation-default
  application.

There are **no Stage 7 tests**. The full suite still passes because neither defect is
covered. See "Stage 7 blockers" below. The next agent may either rework these changes
or discard only these uncommitted edits and restart Stage 7; preserve the two
pre-existing docs paths either way.

## Completed stages

Each stage had an independent review, resolved findings, an inspected exact diff and
a coordinator commit. Approval evidence and limitations are in `09-execution-record.md`.

| Stage | Commit | Record commit | Result |
| --- | --- | --- | --- |
| 0 contracts/shared publication | `74c7ad3` | `2904934` | shared-interface target, active-GM snapshot, `followGM`, schema/resolver/runtime/presets |
| 1 interface paint/Appearance shell | `f398406` | `79da796` | anchored panel, tabs, Follow switch, roles/color control/presets, `--jn-ap-*` binding and compatibility CSS |
| 2 canvas paint/Canvas tab | `af7486c` | `173cbb4` | resolver background painter, shared/private parity, Canvas tab, presets, scene binding, draft lifecycle |
| 3 links | `39a7e31` | `79ce2dd` | canonical `renderLink` for note/pin/preview, registry materials, color wells, full-look presets, canonical wheel |
| 4 pins | `6b37fb3` | `dbc32b2` | per-pin canonical art/player color, anchored popover, player swatches, pin-tool defaults, corrected legacy pin projection |
| 5 stamps | `ce30e71` | `1f97e64` | canonical note slot/renderer, fixed bottom-right, ink/size/remove/unavailable, legacy corner preservation, private cleanup |
| 6 notes | `e91d588` | `97786ec` | `renderNote` host, material/effects/ink/font/tilt/shadow, Type/Material/Ink/Font/Effects, Auto order, multi-select, measurement invariants |

The API stages before this UI phase are `60c491f`, `b7f6b7a`, `d87f1c4`, `9f795ee`,
`da52819`, plus the repair and documentation commits recorded in `09`.

## What is implemented and safe to build on

- `game.journalinator.appearance` facade from the API delivery is live and used by the UI.
- Shared interface snapshot/target, viewer `followGM`, and GM-only shared-interface
  writes are cut over.
- Interface and Canvas tabs bind `--jn-ap-*` to JournalApp and explicitly owned dialog
  roots, with a temporary legacy `--jn-*` compatibility map. `applyTheme` no longer
  owns interface colors when the facade is present.
- Canvas background paint is resolver-driven (color/texture/picture/lighting/frame),
  the public/private canvases share it, and the old CSS board layers are hidden only
  while `data-jn-appearance="on"`.
- Note links, pin links and the pen preview share `renderLink`; legacy rendering stays
  exact when callbacks/facade are absent. Link writes are complete canonical snapshots.
- Pins resolve per anchor/board pin with player color precedence; the popover and pin
  defaults are canonical. Anchor/pin coordinates and link endpoints are untouched.
- Note stamps paint canonically at the fixed bottom-right slot; legacy labels keep
  their visual corner until edited; ink/size/remove/unavailable are implemented.
  Private legacy-stamp cleanup uses the private save/CAS path.
- Notes host `renderNote`; materials, effects, fonts, ink, renderer selection, Auto
  order, multi-select mixed state and measurement invariants are implemented. Missing
  renderer/material IDs are merged back from resolver `requestedIds`.
- Diagnostics exist at the main surfaces: Appearance warning/remote strips, Canvas
  palette status, link material/missing rows, pin unavailable, stamp unavailable,
  and note card diagnostics. They are not yet a single unified diagnostics system.

## Stage 7 blockers (must be resolved before approval/commit)

The Stage 7 attempt was independently rejected. Required work:

1. **Note creation defaults never applied.**
   - The attempt wrote resolved `viewer.placement.note` into the note target.
   - Resolved values contain a derived `renderer` object and resolved color strings;
     the note schema rejects them (`note.renderer is not allowed`; material colors must
     be `ColorValue`).
   - Use stored/validated placement settings (or a validated writable projection), not
     the resolved display value. Do nothing when placement is unset.
2. **Creation lease regression.**
   - Applying defaults through `#withShortLease` after `createNote` ends the creation
     lease before the editor reopens, creating a window for another client.
   - Apply defaults inside the existing creation/edit flow or extend the create protocol
     so defaults copy atomically without releasing/reacquiring.
3. **“Set as default” can erase a working stamp default.**
   - On an unstamped note it can write `{enabled:false, definitionId, ink, size}`;
     `resolveStampDefault()` then stops resolving.
   - Always write `enabled:true` (or preserve an existing valid default), await the
     result, close the picker, and show success only on a successful write.
4. **Missing Stage 7 scope.**
   - Split New note button and a default-appearance editor are not implemented; the
     `JN.TopBar.NewNoteDefaults` key is currently dead.
   - Pin and link creation still do not copy `viewer.placement`.
   - Private creation defaults are not wired.
   - Superseded legacy controls/settings/CSS consumers have not been removed.
5. **No Stage 7 tests.** Add focused tests for note/link/pin/stamp creation defaults,
   stamp default re-enable/preserve, failure paths, private parity and the split button/
   default editor before reconsidering approval.

Suggested correct direction for note defaults: extend the create-note protocol/payload to
carry validated placement appearance at creation, or apply the appearance under the same
lease granted by creation before it is released. Do not silently swallow the failure.

## Remaining limitations across completed stages

- Offline jsdom/fake-Foundry only: browser pixels, CORS/image readability, real font
  metrics, native `<details>`/color-picker timing and native Foundry internals are not
  certified.
- Shared/private writes are last-write-wins at the application layer; private revisions
  are optimistic CAS, not server transactions.
- Full JournalApp integration tests are still missing for some boundaries: shared/private
  note appearance writes, link/ pin target/revision wiring, private stamp label cleanup
  and the Stage 7 defaults.
- Link color control has no contrast warning; canonical `swatch`/`palette` references
  literalize on full-snapshot edits; selection width/zoom compensation differs from
  legacy; wheel trailing flush is not serialized.
- Stamp label-cleanup failure is silent; canonical settings can outlive a failed legacy
  label removal.
- Note controls do not visibly render all missing-asset diagnostics; some legacy paper
  decoration can remain over canonical paper; several note-control popovers lack final
  positioning/spacing polish.
- `08-ui-map.md` still describes the pre-cutover inventory; `UI-plan.md` remains the
  authority where they differ.

## Verification commands

From the repository root, offline only:

```sh
node --test tests/appearance-*.test.mjs
node --test tests/ui-smoke.test.mjs tests/appearance-ui-shell.test.mjs
node --test tests/card-render.test.mjs tests/note-geometry.test.mjs tests/paper-geometry.test.mjs
node --test tests/pin-gestures.test.mjs tests/pin-delete.test.mjs tests/pin-routing.test.mjs
node --test tests/link-inspector-ux.test.mjs tests/link-pen-canvas.test.mjs tests/link-thread.test.mjs
node --test tests/private-ui.test.mjs tests/private.test.mjs tests/note-protocol.test.mjs
npm test
npm run check
git diff --check
```

Baseline at `97786ec`: `npm test` 1099 pass / 0 fail; `npm run check` pass;
`git diff --check` clean. A full suite after the rejected Stage 7 attempt also passed
1099/1099, but that does not certify the Stage 7 defects above.

## Start here for the next agent

1. Read `AGENTS.md`, `UI-plan.md`, `09-execution-record.md`, this handoff.
2. Check `git branch --show-current` is `appearance-api` and inspect `git status`.
3. Decide whether to preserve or discard only the uncommitted Stage 7 attempt; never
   touch the pre-existing `08-ui-map.md` formatting or untracked `UI-plan.md`.
4. Re-read the Stage 7 section of `UI-plan.md` and rework the blockers above.
5. Add tests first at the failing boundaries, then implement, run focused checks,
   obtain independent review, record the exact diff, and commit explicitly staged paths.
6. Update `09-execution-record.md` with the final Stage 7 evidence; keep the final
   `npm test`, `npm run check` and `git diff --check` results honest.
