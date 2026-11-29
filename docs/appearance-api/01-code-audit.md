# Verified code audit

Audited actual working tree on main at `554de2dc13babd54c39da97f4b1ed6563d977eb1`, version 0.10.3 in the working manifests. This is a dirty working tree, not a clean HEAD snapshot. Audit performed 2026-11-29. No applicable AGENTS.md was found at checkout or ancestor levels during the audit; executor must check again.

## Findings and required consequences

| Source / symbol | Verified behavior | Implementation consequence |
| --- | --- | --- |
| `scripts/init.mjs`, `exposeThemeApi` | Registers `boardTheme`, `customThemes`, `linkPen`; assigns `game.journalinator`; theme registration hook fires at ready | Preserve existing themes API and hook. Augment its object without overwriting siblings. Install new appearance service at init; readiness hook at ready |
| `scripts/styles/themes.mjs`, `normalizeTheme`, `themeToVars`, `applyTheme` | Themes mix interface, board, paper, fonts and thread tokens; current background list has eight entries | Do not treat old themes as a new universal category. Build explicit compatibility projections; do not change old pickers or CSS |
| `styles/stylized.css`, `styles/journal.css` | Later material rules override older board/theme CSS; null texture currently restores defaults | New settings need explicit off semantics; do not repurpose the old normalizer |
| `scripts/scene-palette.mjs` | 64x64 sampling, six clusters, eight iterations, OKLab/OKLCH, eight-entry cache; `activeSceneSource` prefers viewed canvas scene | Reuse color math/extraction. Separate world-active versus viewer source and return reusable swatches, not a theme |
| `scripts/data/note-model.mjs` | v2 body, revision, enum layout/skin, attachment, links; no general appearance object | Add optional versioned appearance envelope; keep legacy layout/skin fields intact |
| `scripts/data/layout-model.mjs` | v2 cards/anchors, labels, pins, pinLinks; stamp reference is a label, not on note | Add optional background and pin/link appearance fields. Use non-destructive stamp compatibility reader |
| `scripts/store/schema-guard.mjs` | Raw-source check prevents old notes becoming empty v2 documents; registered legacy paper/font required | Preserve v2 guard. New unknown definition IDs must not make the note incompatible |
| `scripts/socket.mjs`, `enqueueWrite` | Active GM serializes shared mutations; drops work after loss of authority | Add appearance messages to same queue, with acknowledged replies and revalidation; no parallel socket authority |
| `handleAppearanceSave` in socket | Existing layout/skin save requires a valid sender-owned whole-note lease, does not increment body revision | Add appearance revision independently; keep old save path and its behavior |
| `scripts/store/private-store.mjs` | Workspace format 3 serialized JSON in page private flag, optimistic workspace rev check; normalizers rebuild objects | Explicitly preserve new fields in every normalizer, trash and copy path; reuse same storage |
| `scripts/private/private-session.mjs` | Local tab coordinator, lease, workspace revision rejection; private appearance transport saves layout/skin | Extend this seam for API note mutations. Never bypass local lease or workspace rev |
| `scripts/app/private-workspace.mjs`, `#save` | UI mutations clone workspace, normalize anchors then save with rev | Extract reusable guarded private mutation adapter; preserve existing behavior and callbacks |
| `scripts/private-transfer.mjs` | Explicit transferVersion 2 packing/import fields; normalizes notes, links, labels, pins | Add optional envelope preservation throughout; new IDs must survive absent providers |
| `scripts/app/card-view.mjs`, `createCardView` | Body parsed, skin resolved, renderDocument output used; source remains Markdown | Keep existing renderer unchanged; new renderer host reuses parser and sanitizer offline |
| `scripts/document/parse.mjs` | Auto-like presentation detects first-line H1, profile portrait/H2; ranges are normalized UTF-16 offsets | Freeze built-in Auto behavior with fixtures; do not reinterpret Markdown or store derived titles |
| `scripts/sizing/measure.mjs` | Current auto widths/floors, injected test measurement, DOM measurement helper and cache | New host supplies output to same measurement seam; include renderer/material versions in new cache keys |
| `scripts/tear.mjs`, canvas `#cardSilhouette` | Seeded torn polygon for paper and thread masks; other cards use rectangle | Expose one geometry recipe for new effects, not three independent shape approximations |
| `scripts/presentation.mjs`, `resolveLinkCosmetics` | Linen/double, thickness .8–5, slack 0–.25; slots for colors | Reuse physics and bounds; new API gets general color values without changing legacy enum protocol |
| `scripts/thread-render.mjs`, `scripts/link-thread.mjs` | Shared renderer for note and free-pin links; geometry separate from strokes | New detached link adapter consumes one resolved result for both; no duplicate rendering pipeline |
| `scripts/board-pins.mjs`, `resolvePin` | n:note:anchor and p:pin references; anchor coordinate authority separate from art | Appearance never rewrites endpoint references or geometry |
| canvas `#renderPins` / `#renderBoardPins` | Note-wide legacy style; main anchor creator color; board pins hardcoded enamel | Per-anchor/per-board-pin appearance is additive; preserve legacy lookup when absent |
| `scripts/stamps.mjs`, canvas `#stampImage`, socket addLabel | 15 IDs; attached label has noteId/corner; one current attached impression; alpha mask; painted size fixed at 108 despite label size | Legacy projection uses actual 108-unit painted size. Keep old labels and actions; new canonical slot lives on note |
| `scripts/history.mjs`, private-history | Current history is body/revision only | Do not expand body history into appearance history. Appearance changes must not create body snapshots |
| `scripts/snapshots.mjs`, styles registry, parts of presentation | Legacy/dead code exists alongside active v2 paths | Do not use old snapshot/block/presentation migration helpers as current integration seams |

## Offline baseline

- `npm test`: 704 tests, 704 pass, 0 fail, 0 skipped; approximately 12.9 seconds.
- `npm run check`: all module scripts passed syntax checks.
- Tests use Node built-ins, fake Foundry and jsdom. `tests/ui-smoke.test.mjs` imports `tests/ui/smoke.mjs`; this is offline, despite its name.
- CI is `.github/workflows/test.yml`, Node 22, npm test and npm run check. No live Foundry check is needed.

## Pre-existing user changes

Modified: CHANGELOG.md, README.md, docs/STYLING-GUIDE.md, lang/en.json, lang/ru.json, module.json, package.json, scripts/app/canvas.mjs, scripts/editor/source-surface.mjs, scripts/styles/themes.mjs, scripts/templates.mjs, scripts/thread-render.mjs, styles/journal.css, tests/patch-notes.test.mjs, tests/removals.test.mjs, tests/theme.test.mjs.

Deleted: PROGRESS-0.10.1.md, WORK-ORDER-0.10.1.md, docs/PRIVATE-WORKSPACES.md.

Untracked before planning: assets/boards/{green-baize,linen,midnight,slate-felt,umber}.webp; docs/README.md; docs/concepts/; scripts/editor/link-fold.mjs; tests/link-fold.test.mjs.

Record a fresh status/diff at executor startup; this list is evidence, not permission to undo later changes. The planning directory is the only output of this planning task. Preserve source hashes of pre-existing modifications before implementing overlapping files.
