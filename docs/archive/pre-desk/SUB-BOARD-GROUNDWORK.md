# Sub-board implementation seams

**Status:** groundwork note for the collaborator implementing sub-boards. The concept in
[SUB-BOARD-CONCEPT.md](SUB-BOARD-CONCEPT.md) remains the product/design reference. This page
records what the current source already provides, and what the feature still owns.

## Already provided

- **Viewport fit seam.** `JournalCanvas.fitBounds({ x, y, w, h }, { padding, maxZoom })` frames
  any world rectangle. `fitNotes()` uses the same path. A *Fit sub-board* action should call
  `fitBounds()` with the board's world box; do not add a second transform/zoom implementation.
- **Visible-bounds seam.** `JournalCanvas.visibleWorldBounds({ margin })` returns the current
  viewport as a world rectangle. Use it for culling or overview decisions without reading
  `view.x/view.y/view.k` directly.
- **Shared low zoom floor.** `MIN_ZOOM` (0.05) is used by wheel zoom, fit and restored views.
  `MAX_ZOOM` and `WHEEL_MAX_ZOOM` are separate so a persisted view may be more magnified than a
  wheel gesture reaches.
- **Overview classes.** `canvas/viewport.mjs` toggles `jn-compact-zoom` and `jn-marker-zoom` on
  the canvas root. CSS keeps the stored note and DOM unchanged; compact preserves title/caption,
  marker drops the body. Sub-board names and member counts can add their own rules on those
  classes.
- **Reserved layout bucket.** `layout.subBoards` survives a private workspace CAS write as an
  opaque object (`scripts/store/private-store/workspace.mjs`). The shared layout guard already
  ignores additive layout keys. The inner shape is still owned by the implementation.
- **Authority paths.** Shared graph writes go through `commitSharedGraph` and the existing GM
  lock checks; private writes go through the owner-scoped workspace CAS. Reuse those paths.
- **Registry pattern.** The appearance registry (`scripts/appearance/registry.mjs`) and asset
  service (`scripts/appearance/assets.mjs`) already implement namespaced IDs, validation,
  duplicate rejection, immutable definitions, built-in protection, revisions and asset status.
  Copy the discipline for a separate sub-board-look registry; do not add sub-boards as another
  appearance domain.
- **Large-board fixture.** `tests/perf/fixture.mjs` builds a deterministic dense board for fit,
  pan, zoom and render-characterization tests.

## Still owned by the sub-board implementation

- The instance schema, membership model, local-coordinate rule and route-point rule.
- `subBoardId` (or equivalent) on cards, free pins and labels, including their private
  normalizers and transfer/import paths.
- Creation, movement, resize, selection, delete/dissolve and undo handlers on both boards.
- Nine-piece renderer, registered look manifests, missing-art fallback and visual tests.
- The top-bar creation entry and the selected-board inspector.
- Culling and any sub-board-specific overview labels or member counts.
- Trash/undo graph restoration for boards and their members.

## Suggested integration order

1. Pure schema and membership/geometry helpers with unit tests.
2. Private normalizer and shared layout guard coverage for the final stored shape.
3. Registry + renderer with two built-in looks and a missing-type fallback.
4. Canvas creation/move/resize/drop-to-assign interactions, then `fitBounds()` wiring.
5. Shared socket and private CAS write paths, including permissions and locks.
6. Trash/undo, transfer, and cross-board link/route tests.
7. Live Foundry visual/multiplayer pass; the offline suite cannot verify pixels or sockets.
