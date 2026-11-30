# Appearance UI handoff

Date: 2026-11-30. Branch: `appearance-api`. Last approved implementation HEAD: `ef676ca`.

This document hands the appearance-UI cutover to the next agent. Read `AGENTS.md`,
`UI-plan.md`, and `09-execution-record.md` first. The API-only work order (01-10) and
the UI plan remain the authority; this page records what is actually implemented,
what is validated, what is still uncommitted, and where the remaining work starts.

## Repository state

- Branch: `appearance-api` only. No worker worktrees, extra branches, merges, pushes,
  releases or version bumps.
- Last approved implementation state: `ef676ca` (UI Stage 7).
- Full test suite at the approved state: **113 test files pass, 0 fail** under Node 26's file-level reporter.
- `npm run check`: pass. `git diff --check`: clean at the last approved state.
- No Foundry process, world, socket session, browser connection or live macro was used.

### Pre-existing user work: preserve

- Modified: `docs/appearance-api/08-ui-map.md` (user table formatting only).
- Untracked: `docs/appearance-api/UI-plan.md` (authoritative UI plan).
- Neither has been staged. Do not reset, revert, clean, overwrite or commit them as
  part of appearance work, and do not stage unrelated hunks.

### UI Stage 7 result

Stage 7 was reworked, independently reviewed and committed as `ef676ca`. The rejected
attempt described in the original handoff is historical. The final implementation
copies stored defaults during fresh creation, keeps the note creation lease intact,
supports shared/private note, link, pin and stamp paths, and provides the split New
note control with a rendered default-appearance draft editor. The pen menu mirrors
its future-link style into viewer placement. Details, review findings and exact diff
identity are in `09-execution-record.md`.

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
| 7 creation defaults | `ef676ca` | `09-execution-record.md` | atomic stored note defaults, link/pin/stamp defaults, split New note editor, focused regression tests |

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

## Stage 7 resolution

- Fresh note creation takes validated stored placement settings in the initial shared
  create request or private workspace save. It does not resolve display values or
  perform a second write after the editor lease is granted. Creation rejects invalid,
  stale and unavailable defaults without creating an unstyled fallback note.
- New links, board pins, pin links and minor anchors copy canonical placement once.
  The pen menu persists its current future-link style to viewer placement; link
  creation waits for a pending local pen write. Existing objects are not restyled.
- The New note control has a separate default-editor arrow on both boards. Its draft
  uses canonical note controls and a rendered sample. Save writes viewer placement;
  Cancel discards. A normal toolbar rerender reanchors the open draft.
- Stamp “Set as default” stores `enabled:true`, waits for success and keeps the picker
  open with feedback on failure.
- Legacy theme settings, no-facade paint fallbacks and the `--jn-*` compatibility map
  remain because they still have live consumers and tested API/fallback contracts.
  This is recorded explicitly in `09-execution-record.md`.

## Remaining limitations across completed stages

- Offline jsdom/fake-Foundry only: browser pixels, CORS/image readability, real font
  metrics, native `<details>`/color-picker timing and native Foundry internals are not
  certified.
- Shared/private writes are last-write-wins at the application layer; private revisions
  are optimistic CAS, not server transactions.
- Full JournalApp integration tests are still missing for some older boundaries:
  shared/private note appearance writes, link/pin target/revision wiring and private
  stamp label cleanup. Stage 7 has focused creation and split-control tests.
- Link color control has no contrast warning; canonical `swatch`/`palette` references
  literalize on full-snapshot edits; selection width/zoom compensation differs from
  legacy; wheel trailing flush is not serialized.
- Stamp label-cleanup failure is silent; canonical settings can outlive a failed legacy
  label removal.
- Note controls do not visibly render all missing-asset diagnostics; some legacy paper
  decoration can remain over canonical paper; several note-control popovers lack final
  positioning/spacing polish.
- If a rerender removes the New note arrow entirely, an open default editor remains
  until Save/Cancel or application close.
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

Approved Stage 7 state at `ef676ca`: `npm test` passed all 113 test files (Node 26
file-level reporter), `npm run check` passed and `git diff --check` was clean.

## Start here for the next agent

1. Read `AGENTS.md`, `UI-plan.md`, `09-execution-record.md`, this handoff.
2. Check `git branch --show-current` is `appearance-api` and inspect `git status`.
3. Preserve the pre-existing `08-ui-map.md` formatting and untracked `UI-plan.md`.
4. Treat the UI stages as implemented. Use the residual limitations above for any
   subsequent polish or live integration work; keep verification offline under the
   current work order.
