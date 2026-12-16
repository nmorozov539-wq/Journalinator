# Right-hand panels implementation report

Date: 2026-12-09
Branch: `ui-slop`
Base inspected: `8409773`

This report covers the right-hand panel groundwork requested by
`docs/RIGHT-PANELS-IMPLEMENTATION.md`. The work was performed locally on `ui-slop`; nothing was
staged, committed, merged, published or version-bumped.

## Delivered behavior

### Shared right-side shell

- One authority (`scripts/app/canvas/right-inspector.mjs`) now positions, bounds and dismisses
  every module-owned right-edge surface: selected-note popovers, Layer, the link inspector and the
  stamp picker.
- Width prefers 230px and never exceeds 230px. Height is capped at
  `min(450px, floor(canvas content height / 2), content height − 16px)`. Panels open leftwards with
  a 6px gap, top-align to their trigger, clamp to an 8px content margin and never cross
  `content.right − 300px`.
- Width/height/top/left are measured from real `getBoundingClientRect()` values and converted
  through the containing block's transform scale where one exists.
- One panel is open at a time. Esc, outside pointer-down and the owning trigger dismiss it; there
  is no close cross. Esc restores trigger focus; outside dismissal lets focus follow the clicked
  target.
- Selection replacement, canvas switch and teardown close stale panels. Resize/scroll and open
  panel content changes re-position the panel. Observers/listeners are disconnected on teardown.
- Inspector-owned automatic canvas panning/`ensureVisible()` calls were removed. The public seam
  remains as a no-op for callers.

### Selected-note column

New control order:

`Auto`, `Type` | `Material`, `Text`, `Effects`, `Layer` | `Save as preset`, `Stamp`, `Send`,
`History` | `Delete`

- Auto is a direct 32px bolt toggle with independent on/off/mixed state. Turning Auto on writes
  `journalinator:auto`; turning a fully-Auto selection off freezes each note's resolved renderer
  through the existing per-note batch, all-or-nothing when any renderer is unresolved.
- Type is a compact renderer chooser, separate from Auto. It lists Blank, Document, Profile,
  registered extension renderers and a selected-but-unavailable identity. A mixed effective type
  shows Mixed without an asserted selection. Auto is not duplicated in this list.
- Type displays the common effective renderer while Auto is active and the common manual renderer
  otherwise, using the existing resolver rather than a new Markdown detector.
- Layer is now part of the same column/popover shell and reuses `scripts/app/canvas/layers.mjs`.
  It offers relative minus/plus, an absolute −5…+5 slider, Send to back and Bring to front.
  Slider input previews locally and commits once on change/end; Esc/close cancels the preview.
  No-op clamped values create no write/history. Mixed selections stay Mixed until values converge.
- Material, Text and Save as preset are compact panels inside the shared bounds. Existing
  definitions, writers, custom ink/font controls, preset validation/persistence and Effects
  content are retained.

### Stamp picker

- Uses all 19 shipped stamps and real artwork in a four-column, 46px-tile grid.
- Names are exposed through full tile accessible names/tooltips and a stable header hint on hover
  and keyboard focus; leaving restores the selected stamp name (or the placement prompt).
- Choosing art or ink writes immediately and keeps the picker open. The note and preview tiles use
  the real renderer, registry swatches and existing wax ink filter.
- Size keeps the 8–512 integer model, previews locally during a drag and persists one adjustment on
  change. Cancelling the picker discards an uncommitted preview.
- Remove is a header action while a stamp exists, including an unavailable stored stamp. It keeps
  the picker open in its no-stamp state and remains recoverable through canvas Undo.
- The missing-definition warning is one compact truncated line with full accessible detail. The
  unknown stored identity is retained until the user changes or removes it.
- Tile paper derives from the note's resolved material colour/paper token, not a hard-coded cream.

### Link inspector

Order: `Thread`, `Shape`, `Material`, `Presets`, conditional `More actions`, divider, `Delete link`.

- Thread owns thickness (0.8–15px), hang (0–25%) and the main dye. Canonical links use literal hex
  plus registry swatches and an inline custom editor with validation; legacy links keep theme-slot
  editing and an explanatory hint.
- Shape retains pattern, ends and conditional accent colour. Changing Thread's main dye does not
  reset the accent or pattern.
- Material and Presets retain their existing options, adapters, samples, save/rename/delete paths.
- Delete is a separate destructive button invoking the established selection-aware delete path.
  More actions appears only when the selected link has a real current clear-pins or detach route
  action; the More popover no longer contains a duplicate Delete.
- The right-side creation-defaults/pen column remains absent when no link is selected. The left
  Link style popover remains the only visible editor for new-link defaults.
- Multi-link selection behavior is unchanged: the inspector stays closed for multi-link selections
  rather than silently editing the first link; no unsupported batch capability was invented.

## Changed files

Runtime:

- `scripts/app/canvas/right-inspector.mjs`
- `scripts/app/canvas/layers.mjs`
- `scripts/app/canvas/inspector.mjs`
- `scripts/app/canvas/stamps.mjs`
- `scripts/app/canvas/context-menu.mjs`
- `scripts/app/canvas.mjs`
- `scripts/app/selection-bar/index.mjs`
- `scripts/app/selection-bar/render.mjs`
- `scripts/app/selection-bar/popover.mjs`
- `lang/en.json`
- `lang/ru.json`

Styles:

- `styles/journal/controls.css`
- `styles/appearance-panel.css`
- `styles/stylized.css`
- `styles/note-layers.css`

Tests updated/extended:

- `tests/appearance-note-controls.test.mjs`
- `tests/note-layers.test.mjs`
- `tests/appearance-stamp-picker.test.mjs`
- `tests/appearance-link-inspector.test.mjs`
- `tests/link-inspector-ux.test.mjs`
- `tests/canvas-inspector-selection-stamps.test.mjs`
- `tests/selection-bar-lock.test.mjs`
- `tests/canvas-ui.test.mjs`
- `tests/pin-gestures.test.mjs`
- `tests/private-ui.test.mjs`
- `tests/ui/smoke.mjs`

Preserved pre-existing work: `scripts/app/appearance-panel.mjs`, `tests/appearance-ui-shell.test.mjs`
and the existing `docs/README.md` edit were not reverted or rewritten.

## Validation commands and results

- `npm test` — **1607 pass, 0 fail** (`node --test tests/*.test.mjs`).
- `npm run check` — **All module scripts passed syntax checks**.
- `git -c core.whitespace=cr-at-eol diff --check` — no whitespace errors.
- `node -e` JSON parse of `lang/en.json` and `lang/ru.json` — valid.
- Added behavioral regressions cover: mixed/effective Type, unresolved Auto freeze atomicity,
  Layer local preview/one commit/cancel/no-op/mixed state, stamp focus/hover hints, stamp size
  preview without per-frame writes, Thread-vs-Shape ownership and accent preservation, separate
  Delete/conditional More, and shared popover exclusivity/outside/Esc dismissal.

## Browser measurements

A live Foundry world was not available in this environment, so no Foundry Dark/Light/user-look,
Private-write/Undo or real-renderer screenshot validation was claimed. Instead a temporary
headless-Chrome harness (`/tmp/opencode/right-panels-harness.html`, not part of the repository)
loaded the manifest CSS in order and imported the real `createRightInspector` positioning module.
The harness used representative note, stamp and Layer DOM; it is a layout verification, not an
end-to-end Foundry test.

Measured viewport-CSS-pixel bounds:

| Content area | Surface | Width | Height | Left | Right | Cap | Band left |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1280 × 540 | note material | 230 | 270 | 999 | 1229 | 270 | 980 |
| 1280 × 540 | stamp picker | 230 | 270 | 999 | 1229 | 270 | 980 |
| 1280 × 960 | note material | 230 | 320 | 999 | 1229 | 450 | 980 |
| 1280 × 960 | stamp picker | 230 | 419.5 | 999 | 1229 | 450 | 980 |
| 700 × 540 | note material | 230 | 270 | 419 | 649 | 270 | 400 |
| 700 × 540 | stamp picker | 230 | 270 | 419 | 649 | 270 | 400 |

All measured panels satisfied: width ≤ 230, height ≤ the computed cap, left ≥ content.right − 300
and right ≤ content.right. The stamp grid resolved to four 46px columns in every run. At 540px the
picker correctly scrolled inside 270px rather than growing past the viewport half-height.

A live-browser measurement of the real note column at 32px buttons and the actual renderers'
natural content heights still needs to be repeated in Foundry.

## Resolved code-map differences

- The branch already has 32px/13px compact controls, separate note/link controller seams and the
  `ui-slop` theme work; the 0.11.9 archive's wider panels and old color/action structure were not
  restored.
- The old Layer `details`/numeric `<select>` control was replaced by the integrated popover. Its
  model, clamping, acknowledgement and rollback behavior are unchanged.
- Type is a compact list, not the old `<select>` inside Rendering; the selected note renderer value
  and Markdown-preservation path are unchanged.
- The link toolbar no longer has a close cross, a separate Color group, or an Actions group that
  mixes Delete with route/pin operations.
- Canonical stamp swatches remain registry-driven; no demo palettes or custom stamp-color store
  were added.

## Remaining live checks

1. Repeat the geometry checks inside Foundry at 960px tall and a short viewport, with browser zoom
   and any application transform, and record the actual content rect/bounds.
2. Verify Dark, Light, an existing user look and scene-color overrides for all new panels,
   especially link hex editors, Layer mixed state, stamp tile paper and long localization.
3. Exercise shared and Private note deletion, link deletion, stamp removal, Layer changes, link
   colors and slider gestures against real shared/private Undo/Redo and failure feedback.
4. Verify Auto freeze with the real per-note resolver, mixed Auto/Type selections and extension /
   unavailable renderers in a disposable world.
5. Verify the stamp picker with all real stamp assets, wax seals, an unavailable stored stamp and a
   local size preview cancellation.
6. Confirm focus restoration/hover hints with keyboard-only navigation and a focused hex field
   surviving live updates.
7. Verify selected-link edits never leak into the left pen defaults in a live board, and that
   legacy-slot links retain theme recolouring.

Do not treat the headless harness measurements above as a substitute for those live checks.

## Working tree

`git status` before handoff: modified runtime, style, language and test files listed above, plus the
pre-existing `docs/README.md`, `scripts/app/appearance-panel.mjs` and
`tests/appearance-ui-shell.test.mjs` changes. New right-panel specification/report/reference files
remain untracked. No commit or publication was performed.

## Codex presentation polish — 2026-12-09

This follow-up supersedes the original presentation notes above where they differ. The
maintainer requested a shared plate like the left rail, simpler Material choices, always-open
Text controls, an updated Send surface, and framed link menus with clearer icons.

- Both right-hand columns now use a single 40px plate with the established 32px buttons and
  13px glyphs. Individual button frames/shadows were removed; grouping and active fills remain.
- Note Material lists names and selection state without misleading paper thumbnails. Its icon
  is a scroll (the maintainer’s final choice), distinct from Layer. Unknown-definition and mixed-state behavior is retained.
- Text uses a T icon and ordinary Ink/Font sections, with no accordion disclosure to open first.
- Every right-side popover has a panel-colored frame and visible title. Thread's individual
  field tiles and redundant explanatory paragraph were removed. Link icons distinguish parameter
  sliders, pattern waveform, thread reel and preset book; note preset saving uses a bookmark.
- Send opened from the selected-note column joins the existing right-inspector positioning and
  exclusivity controller without moving its app-owned DOM node. It shares the 230px width and
  height/band constraints, Escape focus restoration and outside dismissal. Its old close cross is
  hidden in this inspector mode. Existing recipients, chat/copy commands, permissions and payloads
  are unchanged. Non-inspector transfer/inbox entry points retain their established behavior.
- Added a behavioral Send regression for exclusivity, Escape focus return and outside dismissal;
  adjusted Material/Text and existing CSS geometry checks for the requested presentation.

Validation:

- All **169 test files passed across two runs**. `node --test --test-concurrency=4 tests/*.test.mjs`
  was terminated with exit 143 after 138 completed files had passed. Running the remaining
  31 files with the same runner passed all 31. No failures remained.
- `npm run check`: all module scripts passed syntax checks.
- `git -c core.whitespace=cr-at-eol diff --check`: clean.
- Real Foundry visual checks, after the maintainer signed in: selected-note plate; Material
  choices; Text sections and T icon; Send appearance/position; Escape returning focus to Send;
  selected board-pin-link Thread, Shape and Material menus. No live notes, links or recipients
  were edited, and no message or transfer was sent.
- Measured Text: 230px wide, about 327px tall, scrollWidth = clientWidth (229px).
  Thread: 230px wide, about 218px tall, no horizontal overflow. Shape and Material: 230px wide.
  Send: approximately 230px wide (230.06px due to fractional containing-block measurements),
  353px tall, inside the 300px band, no horizontal overflow; its close cross was not displayed.
- Screenshots are saved in the chat workspace:
  `/home/Riv/Documents/ChatGPT/Journalinator/review-screenshots/right-polish-text.jpg` and
  `/home/Riv/Documents/ChatGPT/Journalinator/review-screenshots/right-polish-thread.jpg`.
- Temporary static DOM fixtures helped inspect local fonts and assets while sign-in was pending;
  they were not treated as live interaction evidence. Their temporary localhost servers were
  stopped. The browser viewport override was reset after the live checks.

This polish did not repeat live destructive/transfer writes, shared/private Undo, custom-look,
scene-override or short-window checks; their earlier validation gaps are not erased by this
presentation pass. Validation was performed locally on `ui-slop` before the maintainer authorized committing and pushing this work.

Final maintainer selection: note Material uses `fa-scroll`. The maintainer approved the rest of
the presentation and requested that the accumulated interface work be committed and pushed.
