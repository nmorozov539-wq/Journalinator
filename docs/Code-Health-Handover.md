# Code Health Handover

Paste this document into a fresh chat to continue work on the Journalinator code-health pass.

## Workspace state

- Repo: `/home/Riv/Projects/fvtt-journalinator`
- Base commit: `b1fe8bc` (`Restore laser highlighting on note cards`)
- **All fixes and this handover are uncommitted by request. Do not commit.**
- Current working tree contains the changes listed below.
- Verification at handoff:
  - `npm run check` passes (all module scripts pass syntax checks).
  - `npm test` passes: **2,626 tests, 0 failures** (~110–120s).
  - Baseline before this pass was 2,618 tests; 8 regression tests were added.
- Tests are offline Node/jsdom with fake Foundry. No live Foundry, multiplayer, IME, or pixel/GPU verification was done.
- `docs/Retirement-home.md` is intentional shelfware. Do **not** flag retired/dormant code as redundant unless it breaks active behavior, costs measurable hot-path work, or contradicts that document.
- Useful working style for this user: use subagents for parallel read-only area audits, verify findings against code/tests, fix in deliberate small batches, add regression tests, run targeted tests then the full suite, and do not commit unless explicitly asked.

## Fixed in this pass

### Canvas interaction, selection, and geometry

- Dragging an unselected card now promotes it to primary selection (`selectedNoteId`) and notifies `onSelectNote`.
  - `scripts/app/canvas/input.mjs`
- Removed links are pruned from multi-link selections instead of leaving stale IDs that hid the note selection bar / consumed Delete.
  - `scripts/app/canvas/links.mjs`
- Read-only card drags no longer capture the pointer or leave gesture state stuck on pointerup.
  - `scripts/app/canvas/input.mjs`
- Link-tool pointermove reuses one card/pin/edge hit test instead of doing it twice; anchor lookup uses `notesById`.
  - `scripts/app/canvas/input.mjs`
- Manual pan:
  - Removed duplicate toolbar sync during pan.
  - Zoom compensation/pin sizing only runs when zoom actually changed (`_zoomCompViewK` tracks applied zoom; travel frames still settle correctly on interruption).
  - Root CSS variables are only written when their values changed.
  - `scripts/app/canvas.mjs`, `scripts/app/canvas/viewport.mjs`, `scripts/app/canvas/input.mjs`
- Pin geometry:
  - Pin point snapshot is resolved once per geometry pass instead of twice.
  - Occlusion precomputes card center/half-extents/inverse rotation once per pass and skips unchanged style/class writes.
  - `scripts/app/canvas.mjs`, `scripts/app/canvas/pins.mjs`

### Appearance and styles

- Targeted appearance writes now emit a targeted `change` event instead of global `settings`, so per-note refresh is reachable instead of forcing a full board refresh.
  - `scripts/appearance/api.mjs`
- Qualified `boardTheme` updates are recognized by the runtime hook (`matches("boardTheme")`).
  - `scripts/appearance/runtime/hooks.mjs`
- Marker-zoom hide rules now beat selected-card rules by including `.selected` in specificity.
  - `styles/journal/interface-0113.css`
- Registry `list({kind, domain})` filters entries before mapping/sorting.
  - `scripts/appearance/registry.mjs`
- Private appearance adapter removed a duplicate workspace normalization in `contextFor`; `getWorkspace` injection was removed from runtime/private adapter usage.
  - `scripts/appearance/adapters/private.mjs`, `scripts/appearance/runtime.mjs`
- Appearance context caches normalized private workspace snapshots by page/rev/raw reference.
  - `scripts/appearance/runtime/context.mjs`
- Added clone-free `libraryRevision()` to the preferences adapter; palette service uses it for resolution cache keys instead of cloning presets/palettes arrays.
  - `scripts/appearance/adapters/preferences.mjs`, `scripts/appearance/runtime/palette-service.mjs`
- Default rectangle notes no longer emit a redundant `clip-path`; shadows stay as paper `box-shadow`, while clipped/torn silhouettes use the host `drop-shadow` filter. Switching back to rectangle clears the host filter.
  - `scripts/appearance/render/note.mjs`, `scripts/app/canvas.mjs`

### Editor and app flows

- Relay-mode publish acknowledgements (`kind: "publish"`) now reach the transfers controller: success notice, completion of publication intent, no stale idempotency replay.
  - `scripts/app/journal-app.mjs`
- Image editor:
  - Reads caption from already-computed section instead of reparsing the whole body for every image.
  - Reuses the editor’s parsed document for `imageSections`.
  - Auto-resize only runs for changed/active gaps and captions, not every control each keystroke.
  - `scripts/editor/image-editor.mjs`, `scripts/app/editor.mjs`
- Source-surface mirror updates line nodes in place and only rebuilds changed lines; unchanged lines keep their DOM nodes.
  - `scripts/editor/source-surface.mjs`
- Recovery and image dialogs are local Escape targets and keep their own Escape handling.
  - `scripts/app/journal-app/escape.mjs`
- Template metadata short-circuits when all slot flags are already false, avoiding a second full parse per keystroke for those notes.
  - `scripts/editor/session/body-meta.mjs`
- Private clipboard cleanup fallback now also prunes dangling note-link pin refs and route waypoints.
  - `scripts/app/journal-app/clipboard.mjs`
- Find/switcher no longer computes the filtered note list twice per keystroke.
  - `scripts/app/journal-app/search.mjs`

### Document parsing and rendering

- `imageSections()` accepts an optional already-parsed document and reuses it when the normalized body matches; `renderDocument` and image editor pass the existing parse.
  - `scripts/document/image-layout.mjs`, `scripts/document/render.mjs`, `scripts/editor/image-editor.mjs`, `scripts/app/editor.mjs`
- Comment-heavy parsing optimized:
  - Binary search for line ranges / intersecting comments.
  - `addCommentBlocks` uses binary-search line mapping instead of scanning from line 0 per comment.
  - `classifyParagraphs` and `collectDefinitions` only walk intersecting comment ranges.
  - `prepareRenderLines` uses forward cursors for wrapped images and comments instead of scanning all ranges per line.
  - `scripts/document/parse.mjs`, `scripts/document/render.mjs`

### Persistence and private workspaces

- Interrupted private desk `accept()` after ownership grant is recoverable by the invitee: pending assignment may be absent when the only grant is that invitee’s OWNER grant. A pending page with no assignment entry and no grant still rejects (preserves existing security test).
  - `scripts/store/private-store.mjs`
- Private transport:
  - Stale/no-edit close releases the local coordinator lock.
  - Untouched or appearance-only fresh notes do not mint a session-end history snapshot.
  - History checkpointing avoids redundant full-workspace clones via `mutate` option when caller already owns a clone; `captureFinal` no longer clones before deciding a snapshot is needed.
  - `scripts/private/private-session/transport.mjs`, `scripts/private/private-history.mjs`
- `directModeWritable()`:
  - Non-desk backup check validates only version/status in O(1) instead of deep-normalizing all records.
  - Corrupt/unknown persisted backups fail closed.
  - `scripts/store/direct-permissions.mjs`
- Private workspace persistence refreshes an open editor transport’s workspace revision after its own save.
  - `scripts/app/private-workspace/persistence.mjs`
- Private history delete accepts `mutate: true`; `emptyTrash` uses it.
  - `scripts/private/private-history.mjs`, `scripts/app/private-workspace/notes.mjs`
- Direct inbox all-sender scans precompute provisioning registry and active workspace index once per scan instead of O(users × (users + private pages)).
  - `scripts/store/private-store/direct-delivery.mjs`

### Sync, direct mode, and schema gate

- `commitSharedGraph`:
  - Snapshots and restores full keyed link state (`linkStorageVersion`, `linkMap` with deletion markers, `linkTombstones`, `linkMigration`).
  - Uses `updateOrThrow` so resolved `null`/`false` updates count as failures.
  - `scripts/socket/core.mjs`
- `updateOrThrow` applied in geometry patch, link write/update/delete, narrow graph writes, and permanent-trash cleanup paths.
  - `scripts/socket/core.mjs`, `scripts/socket/handlers/links.mjs`, `scripts/socket/handlers/notes.mjs`
- Recent-command duplicate cache evicts definitive rejection results (`*Rejected` / `*Denied`) so transient `createNote`/`pasteNote` failures can be retried.
  - `scripts/socket/transport.mjs`
- Shared read-only gate now covers clipboard paste/move/remove in relay router and direct dispatch, and direct `beginNoteEdit`/`saveNoteAppearance`.
  - `scripts/socket/router.mjs`, `scripts/socket/direct.mjs`, `scripts/socket/direct-editor.mjs`
- Same-account GM follower tabs receive canvas-history state publication; leader applies locally and emits state to the originating sibling session without duplicating locally.
  - `scripts/socket/transport.mjs`
- Concurrent direct `createNote`/`pasteNote` calls with the same request id share one in-flight promise.
  - `scripts/socket/direct.mjs`
- `sharedWorldWritable()` uses an early-exit, zero-allocation `worldWritable()` predicate instead of building full schema reports.
  - `scripts/store/schema-guard.mjs`, `scripts/socket/core.mjs`

## Tests added/updated

- `tests/canvas-ui.test.mjs`: unselected-card drag primary selection; read-only drag releases gesture without pointer capture.
- `tests/canvas-links-routes.test.mjs`: removed links pruned from multi-link selection.
- `tests/escape-priority.test.mjs`: recovery/image dialogs own Escape outside app root.
- `tests/private.test.mjs`: interrupted accept after ownership grant retry.
- `tests/private-session.test.mjs`: stale no-edit close releases local lock.
- `tests/direct-permissions.test.mjs`: corrupt persisted backup fails closed.
- `tests/direct-write-safety.test.mjs`: keyed link state restored on `commitSharedGraph` rollback.
- `tests/appearance-runtime.test.mjs`: targeted `change` event assertion and qualified `boardTheme` invalidation assertion.

## Still open — recommended next work

1. **Canvas perf**
   - Manual pan still paints full-resolution desk background synchronously per pointermove (`scripts/app/canvas/background.mjs`, `desk-surface.mjs`). Consider rAF coalescing or travel-scale painting during active pan with a settle pass on pan end.
   - Pin occlusion remains O(pins × cards) per geometry pass even though trig/DOM writes are cheaper now (`scripts/app/canvas/pins.mjs`).
   - Resize pointermove still reads `offsetWidth`/`offsetHeight` after style writes, forcing layout (`scripts/app/canvas/input.mjs` around resize branch). Needs careful geometry approach to avoid pin-origin drift for content taller than `minHeight`.
   - `setSelection` still deliberately performs two toolbar syncs (existing `render-invalidation.test.mjs` asserts 2 for link selection + card selection); consider redesign only with tests updated intentionally.

2. **Appearance perf / cleanup**
   - `api.resolve()` still reads target and builds context before the cache lookup; cache hits still pay adapter reads/context construction (`scripts/appearance/api.mjs`, `runtime.mjs`). Private workspace snapshot context cache now helps but adapter `read()` still inspects workspace per resolve.
   - Thread/material layer recipes are duplicated in four modules (`scripts/link-thread.mjs`, `appearance/builtins.mjs`, `appearance/resolve/link.mjs`, `appearance/render/link.mjs`); shadow/pin fallbacks also duplicated. Consider one source of truth.
   - `resolveDeskInterface()` uncached contrast resolution was noted as minor.

3. **Persistence / sync perf**
   - `privateStore.transfers()` rehashes every pending transfer payload (`stableHash`) on every inbox read (`scripts/store/private-store.mjs`). A cache needs to stay tamper-safe if nested records can mutate in place.
   - `sharedWorldWritable()` still scans all notes per write; no hook-invalidated compatibility cache implemented.
   - Direct→relay switch still leaves old outboxes with OBSERVER grants and direct offers/decisions until later GM provisioning; `startPrivateTransferExpiry()` skips direct maintenance in relay mode (`private-store.mjs`, `direct-permissions.mjs`, `outboxes.mjs`).

4. **Dead/test-only modules not in Retirement-home**
   - `scripts/markdown-edit.mjs` (only `tests/markdown.test.mjs`)
   - `scripts/appearance/default-background.mjs` (only `tests/wood-default.test.mjs` + `tests/appearance-direct-shared-background.test.mjs`; runtime call was removed in commit `03af935`)
   - `scripts/snapshots.mjs` (unreferenced)
   - `scripts/app/note-dialog.mjs` (unreferenced compatibility re-export shim)
   - `scripts/app/canvas-appearance-panel.mjs` (only tests reference `CanvasAppearancePanel`; active desk panel uses other classes)
   - Decide whether to delete/move these to a shelf note; do not confuse with intentional `docs/Retirement-home.md` entries such as `scripts/stats.mjs`.

5. **Cross-canvas / document pathological perf**
   - Parser still has pathologically quadratic paths for huge unclosed backtick runs (`findInlineCodeRanges` / `inlineCodeSpansOnLine`) and some range membership checks (`isInsideAny` on protected ranges) if notes get extreme; normal and comment-heavy cases were improved in this pass.

## Verification commands

```sh
cd /home/Riv/Projects/fvtt-journalinator
npm run check
npm test
```

All changes are uncommitted. Do not commit unless the user asks.
