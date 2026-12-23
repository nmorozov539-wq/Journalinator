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

## Phase 1 — quick wins (23 December 2026)

**Changed (one commit per item):**

1. **Search rows** (`13a066f`): the result menu keeps the panel's fixed width, hides horizontal overflow, and gives the title line, snippet line and long create-query row explicit `overflow: hidden`, `text-overflow: ellipsis` and `white-space: nowrap`; the copy cell now fills and can shrink. Updated `styles/journal/core.css`, `styles/toolrail.css` and added a regression test in `tests/app-search.test.mjs`. (The pre-change headless live row did not visibly widen, but the layout now explicitly guarantees each row is one clipped title line plus one clipped snippet line.)
2. **Focus zoom** (`43a7dde`): `focusNote` now uses the existing camera travel with a note navigation target in `scripts/app/canvas/desk-camera.mjs`. Sub-100% zoom rises to 100% (capped by the display's native zoom), 100%+ zoom is kept, and an oversized note zooms out just enough to fit; the rotated card bounds are centered. Selection stays immediate; note travel cancels if the card disappears. Updated `tests/navigation-travel.test.mjs` and `tests/desk-camera.test.mjs`.
3. **Pause blur** (`328c3de`): reproduced in live Foundry. Cause: Foundry's dark theme renders `.application .window-content` with `backdrop-filter: blur(4px)` over a translucent `.application` background (`--background: var(--color-cool-5-90)`), so the native FilePicker window over a paused world shows the pause label through it as a large blurred shape. `scripts/image-picker.mjs` now adds `body.jn-file-picker-open` only while a module-opened picker is active and clears it on selection, close or failure; scoped CSS in `styles/journal/core.css` makes `#file-picker.application` opaque `var(--color-cool-5)` and removes the backdrop filter. Added coverage in `tests/image-picker.test.mjs`.
4. **External image links** (`6cef55b`, no code change): verified in live Foundry for GM and player on both shared and private desks. Pasting a direct image URL with the real clipboard onto an empty line converted it to standalone `![](https://...)` Markdown, switched to visual mode and persisted. Player file uploads remain cut.

**Verification:**

- Node v26.15.0: `npm test` — **2683 tests, 2683 pass, 0 fail, 0 cancelled, 0 skipped** (121463 ms). `npm run check` — passed.
- Live Foundry v14.367 (local temporary copy of the lab world, headless Chromium, world paused):
  - Search rows on shared and private desks: 280px panel / 262px menu stayed fixed; long untitled title (400-character unbroken body), long titled snippet, and a 240-character unbroken query in the create row all clipped with ellipses and had no horizontal overflow.
  - Focus jumps on shared and private desks: below-100% zoom animated to 100% centered; an oversized shared card (`700×1400`) zoomed out to ~0.505 to fit centered; private note jump to 100% centered.
  - Paused world + module-opened native FilePicker: picker background computed opaque `rgb(11, 10, 19)`, `.window-content` backdrop blur `none`, pause label no longer blurred through the window; selecting `worlds/jn-lab/assets/test-image.webp` returned that path and cleared the body class.
  - External URL paste: GM shared, GM private, player shared and player private all produced `![](https://example.com/…)` and stored the expected body.

**Not verified in live Foundry:** search, focus and pause-blur checks were run as GM on both desks; external URL paste was also run as player on both desks. No hardware-accelerated GPU browser (headless Chromium reported hardware acceleration disabled), no high-DPR display, no simultaneous multi-client editing during search/focus/pause, and pasted external image URLs were not fetched over the network. Player file uploads were left cut and not retested.

**Open problems:** none found for Phase 1.

## Phase 2 — your Foundry colour (23 December 2026)

**Changed:**
- New `scripts/author-colors.mjs` resolves live author colours (recorded creator, then source-note author, then neutral `#8d8d97`) and mutes thread colours in OKLCH. Pins use the author colour as-is. Added dual dark/light contrast halos in CSS for thread strokes and pin art so very dark/light colours stay visible on every desk surface.
- Pins and threads ignore stored colour overrides when drawing while keeping all old stored values untouched. Link resolution gained author context (`targetLinkAuthors`, `creatorPlayerId`/`noteAuthorId`), so note links and pin links repaint from the creator's current Foundry colour when a user colour changes. Legacy/preview/canonical render paths and canvas signatures all include the author-derived colour.
- Pin links now record `createdBy` in the layout model, normalizer, shared/direct/private creation paths, and transfer packing. New link/pin creation defaults omit colour overrides (`creation-defaults.mjs`, `link-creation.mjs`).
- Copy/paste/Send imports preserve the source note author and pin/anchor/link/pin-link creator IDs instead of replacing them with the recipient; route splits and paste/thread hooks keep the original author. Undo/redo and trash restore continue to preserve the stored author fields.
- Hid all pin and thread colour controls: pin popover colour section and saved swatches, link inspector colour wells/legacy slot swatches, and Link pen colour swatches. Thickness, hang, material, pattern, ends, style selection and presets remain. Recorded in `docs/Retirement-home.md`.
- Updated existing tests for the new author-colour semantics and added `tests/author-colors.test.mjs` plus `tests/author-colors-canvas.test.mjs` (author precedence, live colour changes, muted threads, ignored stored colours, author preservation through transfers/routes, and retired controls).

**Verification:**
- `npm test` — **2694 tests, 2694 pass, 0 fail, 0 cancelled, 0 skipped** (112058 ms).
- `npm run check` — passed (all module scripts passed syntax checks).

**Not verified in live Foundry:** no Foundry instance was launched. Two-player author-colour visibility, live user-colour changes on old pins/threads, visibility of very dark/light colours across all desk surfaces, and copy/paste/Send/undo author preservation were verified only through tests and headless DOM, not in the live UI.

**Open problems:** none known. Existing stored colour overrides remain dormant in data and are intentionally not migrated or deleted.

## Phase 3 — link tool and shared tool rules (23 December 2026)

**Changed:**
- Right-button rules for Pin, Link and Note tools: right press no longer cancels; a release within the 5 px drag threshold is a right-click that backs out one step (unfinished thread first, then the tool), while a right-drag pans and leaves the tool armed. `drag.moved` keeps its maximum so returning to the press point stays a drag, with no time limit. Context menus never cancel tools. Esc follows the same one-step back-out order.
- Link tool: split Link button (main button arms the tool like Pin; chevron opens a presets-only flyout with preview, no editing controls, presets carry no colour). Clicking a note starts/finishes on its main pin (magnet anchors still exist near pins); clicking empty board starts/drops a free pin; clicking the last dropped pin again ends there. The tool stays armed after every thread, clicking the starting note again does nothing, locked notes refuse, and cancelled drafts write no pins. Added atomic `boardPinAction` `path` planning in `scripts/board/pin-path.mjs` across shared, direct and private paths so a thread through free pins and its new pins are one undo step. Direct note-to-note clicks still create a normal note link; threads using free pins create pin-link chains.
- Note tool: stays armed after placing; every click places another note and blank notes stay; new notes open for editing; first content change (typing, pasting, adding an image) quietly disarms; with a still-blank placed editor, Esc disarms the tool and keeps the editor open. Updated English/Russian placement hint text and `docs/Retirement-home.md` for retired flyout editing controls.
- Tests updated for the new persistent tool rules and added `tests/phase3-link-tool.test.mjs`, `tests/phase3-note-tool.test.mjs`, `tests/phase3-note-content.test.mjs`, plus shared/direct path undo, Escape priority and toolbar flyout coverage in existing files.

**Verification:**
- `npm test` — **2708 tests, 2708 pass, 0 fail, 0 cancelled, 0 skipped** (108193 ms).
- `npm run check` — passed (all module scripts passed syntax checks).

**Not verified in live Foundry:** no Foundry instance was launched. The split Link button/chevron layout geometry, live right-click/right-drag choreography, cursor-following link preview and draft-pin clicking, multi-thread placement, new-note focus/Esc behavior across shared and private desks, and shared/direct/private path undo in the live UI were verified only through tests and headless DOM.

**Open problems:** no test failures. Link-tool clicks on empty board outside a board are rejected by the atomic path write without a dedicated pre-click warning (nothing is left behind). Free-pin threads create pin-link chains rather than a note link with inline bends; live selection/inspector feel for those chains remains to be checked.

## Phase 4 — search rework (23 December 2026)

**Changed:**
- Find now only searches the current desk. Ctrl/Cmd+K or the rail button opens just the search field; an empty query shows no list. Typing shows at most five matches (author colour dot, derived title, and a snippet centered on the matching visible text) plus a “N more” line. Author names still match; non-matching notes dim while a query is active.
- Arrows move the highlighted result; Enter or click jumps via the existing Phase 1 `focusNote` zoom rule and closes search. Escape closes search, clears the query/dimming and leaves the camera unchanged.
- Hid the author chips, layout filter, old count/clear footer and the in-panel quick-create row. Retired filter state is kept in data/APIs but is ignored by results, dimming, indicators and the rail dot; saved per-desk state never restores retired filters into the active predicate. Recorded in `docs/Retirement-home.md`. Updated `JN.Find.More` in `lang/en.json` and `lang/ru.json` (no new keys).
- Updated `tests/app-search.test.mjs`, `tests/ui-refresh.test.mjs`, `tests/app-surfaces.test.mjs`, `tests/creation-split-ui.test.mjs` and `tests/appearance-note-creation-defaults.test.mjs` (the latter now exercises the retained quick-create API directly).

**Verification:**
- `npm test` — **2711 tests, 2711 pass, 0 fail, 0 cancelled, 0 skipped** (110344 ms).
- `npm run check` — passed (all module scripts passed syntax checks).

**Not verified in live Foundry:** no Foundry instance was launched. Live Ctrl/Cmd+K focus and keyboard navigation, the snippet/more-line layout and clipping at the real theme font, author dot colours, board dimming, jump/zoom animation and Escape camera preservation on both shared and private desks were checked only through jsdom/integration tests.

**Open problems:** none known in tests. The in-panel quick-create row is retired, so creating from the Find field is no longer a visible path; the Note tool and dormant quick-create APIs remain.

## Phase 5 — pasted image links and long links (23 December 2026)

**Changed:**
- **Part 1 (`d225206`):**
  - Pasted direct image extensions keep converting synchronously to standalone `![](url)` Markdown on an empty line.
  - Added `scripts/image-url.mjs` helpers (`pastedHttpUrl`, `isDataImageUrl`, `probeImageUrl`). A single http(s) URL under 1000 chars without an image extension is test-loaded in the client (`Image` load/error/abort/timeout) on an empty source or visual line; only a successful load converts it. A failed load inserts the pasted URL as a normal link.
  - Async probes preserve any text typed while loading: success only auto-converts while the original empty-line context is unchanged; otherwise the result is inserted safely without replacing typed text. Source and visual gap paste, scoped image-paste undo/redo, and save continue through the existing editor paths.
  - Pasting a `data:image` URL is rejected with the new `JN.Editor.DataImagePasteWarning` string in `lang/en.json` and `lang/ru.json` (“Copy a web link instead”), shown through Foundry’s usual `ui.notifications.warn` in source, visual gaps and captions (inline editor hint only as a non-Foundry fallback).
  - Updated `tests/note-regressions.test.mjs` (non-extension links are now probe candidates; data-image now warns) and added `tests/paste-image-links.test.mjs`.
- **Part 2:**
  - Added `scripts/long-link.mjs` and `LongLinkFolds`. Long `http:`, `https:` and `data:` links over 60 characters display as the first 50 characters plus `…` in cards/reading (`renderDocument` post-pass) and in visual editor gaps and captions. Stored Markdown, parsed bodies, link href/src targets, code/pre text (reading) and search keep the full value; image Markdown still renders as a picture.
  - Added `scripts/editor/link-textarea.mjs` (`LinkTextControl`) for visual gaps/captions: links already in a note arrive collapsed; pasted links collapse immediately; typed links stay expanded until followed by a space or Enter; collapsed links never expand, selection/caret skips or snaps to the whole link, arrows step over it, Backspace/Delete remove the whole URL with one scoped undo/redo, and copy/cut returns the full URL including surrounding selected text. Caption previews also show the shortened display.
  - Source mode keeps raw text (the existing source-surface image-Markdown fold remains unchanged for its existing tests); no stored body mutation was introduced.
  - Added `tests/long-links.test.mjs` covering rendering/search/target preservation, visual folding, paste/typing timing, adjacent typing, caret snapping, arrow skipping, Backspace/Delete, undo/redo, full-URL copy, save round trips and EN/RU string presence.

**Verification:**
- `npm test` — **2727 tests, 2727 pass, 0 fail, 0 cancelled, 0 skipped** (114252 ms).
- `npm run check` — passed (all module scripts passed syntax checks).

**Not verified in live Foundry:** no Foundry instance was launched. Real browser image test-loads over the network (including CORS/mixed-content failure behavior and timeout timing), clipboard paste/copy events in Foundry, live visual-editor caret/selection/IME feel, rendered long-link shortening in cards/reading at the real theme/font, and shared/private desk behavior were verified only through Node/jsdom tests. Player/GM live interaction and real network loading remain unverified.

**Open problems:** none known in tests. The client probe depends on the browser actually loading the image resource; servers that block hotlinking/CORS or return non-image content fail closed to an ordinary link.

## Release pass — 0.14.0 (23 December 2026)

- Bumped `module.json` and `package.json` to **0.14.0** and updated the manifest download URL.
- Rewrote `README.md` as a concise user-facing overview/install/navigation guide. Refreshed
  `docs/reference/APPEARANCE-API.md`, `SHORTCUTS-CLIPBOARD.md`, `UNDO-REDO.md`,
  `docs/Plans-and-ideas.md`, `docs/Retirement-home.md` and `tools/lab/README.md`.
- Deleted the completed/archived planning pile from `docs/archive/` (retained in git history)
  and moved still-open ideas into `docs/Plans-and-ideas.md`; removed both completed handoff
  briefs (`Code-Health-Handover.md`, `Journalinator handoff plan.md`). Updated the stale
  `scripts/board/graph-ops.mjs` header comment.
- Expanded `CHANGELOG.md` with a complete user-facing `0.14.0` section covering the changes
  since 0.13.2.
- Verification after the release pass: `npm run check` passed; `npm test` passed **2,743 tests,
  0 failures, 0 cancelled**.
- Not verified in live Foundry for this release pass: no Foundry instance was launched. Live
  verification boundaries from the phase notes above still apply.
