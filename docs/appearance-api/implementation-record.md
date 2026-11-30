# Journalinator 0.11.1 UI polish implementation record

This record tracks the staged implementation of
[`UI-polish-review.md`](UI-polish-review.md) on the existing `appearance-api`
branch. It is the working implementation log; the archived
[`archive/09-execution-record.md`](archive/09-execution-record.md) is historical
and was not edited.

## Delivery rules used

- Branch: `appearance-api` only. No branch switch, worktree, merge, push, tag or release ZIP.
- Stage 0 baseline: commit `d0cb48d` from the 0.11.0 handoff; planning commit `f6cb964` on top.
- One writer per shared file at a time; workers were assigned explicit file ownership and did not commit.
- Only the coordinator staged and committed reviewed diffs.
- No Foundry process, world, browser session, socket client or live macro was launched.
- All verification used Node, jsdom, the fake Foundry harness and static checks.

## Stage results

| Stage | Scope | Test command | Result | Reviewer findings | Commit | Limitations |
| --- | --- | --- | --- | --- | --- | --- |
| 0 | Baseline audit | `npm test`; `npm run check`; `git diff --check` | Pass: 1123 tests, 0 failures; syntax check clean; tree clean at `f6cb964` | None | — | Baseline only; no UI edits |
| 1a | Creation-entry registry, note preset `creationTypeId` | focused registry/preset/schema/creation tests; `npm test`; `npm run check` | Pass: 1140 tests, 0 failures; 59 focused | Reviewed: registry validates renderer existence when a facade exists; legacy presets stay valid; metadata is never applied to targets | `af44606` | Third-party renderer enforcement depends on a live appearance facade |
| 1b | Note provenance through shared/private create, copy and transfers; NoteModel field | focused provenance/transfer/schema tests; `npm test`; `npm run check` | Pass: 1146 tests, 0 failures | Reviewed: provenance lives outside `appearance`; old notes remain valid; live DataModel declares the optional field | `eea1d60` | Requires live Foundry persistence check for the new DataModel field |
| 2a | Split New note/Pin controls, creation picker, view rename/create, selection-mode shell, trash search | focused top-bar/jsdom tests; `npm test`; `npm run check` | Pass: 1160 tests, 0 failures | Reviewed: main creates immediately, chevron only selects; missing provider blocks; rename uses owned workspace not transient page; search preserves focus | `af7b912` | Pin filtering behavior and popover contents are Stage 3; pixel layout unverified |
| 2b | Selection-only Link style picker with canonical link previews | `tests/pen-menu-ui.test.mjs`; focused link tests; `npm test`; `npm run check` | Pass: 1165 tests, 0 failures; 11 focused | Reviewed: no save/delete/tip in toolbar; one pen write per selection; right-panel preset form retained | `af7b912` | Real SVG rendering/narrow-window scrolling unverified |
| 3a | Pins-only selection, attached-pin owner movement, grouped deletion, main-pin rule | `tests/pin-selection-mode.test.mjs`, pin gesture/delete/routing and canvas UI suites; `npm test`; `npm run check` | Pass: 1178 tests, 0 failures; 60 focused | Reviewed: stable pin refs, additive selection, placement precedence, deduplicated owner drags, main pins retained, batch delete preflights locks; fixed main-pin drag to remain Pins-only so All-mode link gestures still work | `8c4abc6` | Pin dropdown presets are Stage 3b; live pointer feel unverified |
| 3b | Pin dropdown with registered types, personal presets, color context and save/rename/delete | `tests/pin-dropdown.test.mjs`, pin popover/paint/legacy/selection suites; `npm test`; `npm run check` | Pass: 1183 tests, 0 failures; 25 focused | Reviewed: selection/default context, batch preflight, stored-values-only presets, missing-art diagnostics; added a guard so an unstyled pin cannot save an empty preset | `5d778aa` | Batch storage is sequential after preflight; live popover sizing unverified |
| 4 | Compact Appearance menu, autosave, Interface then Canvas, notices, Frame placeholder | `tests/appearance-panel.test.mjs`, `tests/appearance-canvas-panel.test.mjs`, `tests/appearance-ui-shell.test.mjs`; `npm test`; `npm run check` | Pass: 1172 tests, 0 failures; 57 focused | Reviewed: no rail/footer/token strip, autosave revision handling/recovery, New scene copy, preset rename/delete, Canvas previews, bounds, scene layer preservation, Frame read-only; tests consolidated from old draft/footer suite | `e0223cd` | Texture import remains the existing definition picker; live pixels and narrow-window layout unverified |
| 5 | Note control column, Auto freeze, direct FilePicker, incomplete Profile fallback, stamp contrast | note controls/preset/image/pin/stamp/render suites; `npm test`; `npm run check` | Pass: 1185 tests, 0 failures | Reviewed: exact button order, per-note Auto freeze preflight, material/text/effects stability, stored-only note presets with provenance (and a guard that a newly saved preset's creation type is currently registered), direct picker cancel-safe, tinted stamp tiles and no default/native color controls, Profile fallback keeps stored renderer; removed the superseded detached studio module/test | `171aacf` | Renderer batch writes are preflighted but sequential; live FilePicker/pixels unverified |
| 6 | Link right-panel Save as preset, preset rename/delete, Link terminology | link inspector/UX/pen suites; `npm test`; `npm run check` | Pass: 1189 tests, 0 failures; 29 focused | Reviewed: Save only for one real link and stored canonical fields, pen disabled, built-ins sealed, overflow rename/delete with confirm, no in-list form, EN/RU link vocabulary with key parity | `ca2d55d` | Legacy non-canonical pen presets cannot save canonical link presets; live popover pixels unverified |
| 7 | Offline integration, 0.11.1 version and packaging hygiene, changelog/README, static packaging assertions | `npm test`; `npm run check`; `git diff --check` | Pass: 1192 tests, 0 failures; syntax check clean; diff check clean | Reviewed: `module.json`, `package.json`, README and download URL all say 0.11.1; changelog 0.11.1 sits above 0.11.0; package script strips `docs/appearance-api/archive/` and `docs/appearance-api/screenshots/` after copying docs while still excluding tests, source maps, `node_modules` and stale `dist`; new test checks this statically without running the script | `c9f6fe6` | No release ZIP built; live Foundry pixels/window sizes, FilePicker runtime and batch write atomicity limits already noted remain unverified |

## Final summary

Offline acceptance areas verified:

- Shared and private New note/Pin split controls, the creation-entry registry, creation provenance and note presets scoped to a creation type.
- Pins-only selection, attached-pin owner movement, grouped drag/delete preflighting, and retention of main pins.
- Compact autosaving Appearance menu, Interface/Canvas controls, scene-layer preservation, notices, built-in sealing and the Frame “Coming soon” placeholder.
- Selected-note control order, Auto freeze and incomplete-Profile fallback, Material/Text/Effects stability, direct-picker adapters, stamp contrast, note preset save, history and delete paths.
- Selection-only Link style picker, link right-panel Save as preset, preset rename/delete and Link terminology.
- Trash search in shared and private surfaces, private canvas Rename, localization parity and jsdom keyboard/focus behavior.
- Version consistency, changelog coverage and static packaging filters; full Node/jsdom suite and syntax checks pass.

Explicitly unverified:

- Live Foundry pixel appearance, window sizes, pointer feel, popover placement and narrow-window layouts.
- The real FilePicker/upload permission path; the picker is covered with fakes and cancel-safety tests.
- Batch appearance, note and pin writes are preflighted but their underlying storage writes remain sequential, so the atomicity limits recorded in Stages 3b and 5 still apply to a mid-batch transport failure.
- No release ZIP, tag, push or publish was produced. The packaging script was inspected statically and not executed.
