# Sub-boards — first-pass concept and collaborator handoff

**Status:** exploratory proposal, not an implementation order or a 0.11.2 requirement. The interface work may happen first; no version number is assigned here. This document gives a later collaborator a common shape to design against. Product and technical details below are proposals unless marked **agreed**.

**Visual reference:** `Image Board Concept.jpg`, supplied in the design conversation (local source: `/home/Riv/Downloads/Image Board Concept.jpg`). It shows a dark wood surface, irregular wood perimeter, and brass corner pieces. It is a visual reference, not a single image to stretch across every board size. The source image is not copied into the module package by this document.

## The object

A **sub-board** is a movable, resizable surface placed on the existing shared or private canvas. Notes and pins can belong to it. Moving the sub-board moves its members; moving a member does not move the sub-board. Resizing changes the surface area without scaling notes or pins. It is a visual/positioning container, not a separate workspace, scene, permission boundary, or replacement for the root board.

The term *sub-board* is provisional but describes the physical object and its grouping behavior better than *zone*. A zone could later mean a lighter, possibly invisible region.

### Agreed direction

- Players choose from **registered looks**. There are no controls for editing individual pieces, colors, textures, borders, or effects on an instance.
- Registration is **internal to Journalinator** for the first implementation. No third-party module API is required yet.
- First-generation looks all use the same **rectangular nine-piece structure**: center, four edges, and four corners. A different silhouette requires an explicit renderer-contract change, not type-specific code in the canvas.
- The creation tool likely belongs on the **top bar**.
- The decorative canvas **Frame** idea is being retired. A sub-board is a world object with membership and movement; it must not be built by repurposing the existing background `frame` setting. As of 0.11.4 the Frame editor is removed and new backgrounds no longer write a `frame` value; stored frame values remain read-compatible and continue to render, but there is no new way to create or edit one.

## Suggested code boundary

Keep three layers separate:

| Layer | Responsibility | Saved per instance? |
| --- | --- | --- |
| Sub-board instance | Stable ID, selected `typeId`, name if used, position, width, height, stacking order | Yes |
| Internal type registry | Validated, immutable manifest for each available look and its asset bundle | No; only `typeId` is referenced |
| Generic renderer | Assemble the nine pieces for any registered type; handle resize, zoom, loading, and fallback | No |

One type should be added by supplying its asset directory, a manifest, registration, and visual tests. It should **not** require edits to board movement, socket handlers, private persistence, zoom, or a new type-specific renderer. Type definitions contain data only: no callbacks, HTML, arbitrary CSS selectors, or code snippets.

Illustrative manifest shape, **not a final schema**:

```js
{
  id: "journalinator:dark-wood",
  labelKey: "JN.SubBoard.DarkWood",
  assets: {
    center: ".../center.webp",
    edges: { top: "...", right: "...", bottom: "...", left: "..." },
    corners: { tl: "...", tr: "...", br: "...", bl: "..." }
  },
  metrics: { edgeThickness: 64, cornerSize: 128, minWidth: 480, minHeight: 360 },
  paint: { center: "tile", edges: "repeat" }
}
```

The renderer should tile or otherwise repeat the center and edges without visible seams and keep the corners' proportions fixed. The reference's 8192-pixel dimensions do **not** define world-unit dimensions or a runtime texture size. Asset preparation should produce suitable pieces; loading a full-resolution square for each instance would waste memory. Reuse the module's validated asset loading/status path where practical.

The registry can follow the existing appearance registry's discipline—namespaced IDs, schema validation, duplicate rejection, immutable definitions, built-in protection, and revision tracking—without making sub-boards another appearance domain. An unavailable type should render a neutral fallback while preserving the saved `typeId`, geometry, and members. The picker should hide invalid or unavailable types and explain missing art where appropriate.

## Suggested membership model

Membership should be **explicit saved state**, not a fresh containment test on every render. A possible additive layout shape is `layout.subBoards[id]` plus optional `subBoardId` on cards, free pins, and possibly free labels. Existing objects without that field remain on the root board. Member positions are local to their sub-board; world position is derived from the sub-board position plus the member position. That makes a board move one board-position write instead of a write to every contained note and pin.

**Persistence note:** `layout.subBoards` is reserved in the private workspace normalizer (`scripts/store/private-store/workspace.mjs`) as an opaque bucket, so a private CAS write no longer drops it. Its inner schema is still owned by the implementation and must be validated there. Optional `subBoardId` fields on cards, pins and labels still need their own normalizer fields. The shared layout guard only checks `layout.cards`, so an additive shared field passes today.

Proposed interactions:

- Dropping an item onto a highlighted sub-board assigns it; dragging it out detaches it while preserving its on-screen position.
- Moving or enlarging a sub-board across existing root items does **not** silently capture them.
- The border is the move handle, corners are resize handles, and the interior remains available for note/pin interaction. Handles need usable screen-space hit targets at low zoom.
- Resizing does not scale members. The minimum size should protect their bounds or make overflow behavior explicit; clipping notes accidentally is undesirable.
- Initially allow one level only: a sub-board cannot contain another sub-board.
- Deleting a sub-board should default to dissolving it and leaving its members at the same world positions, with undo. Deleting its contents would be a separate, explicit action.

Attached pins and stamps follow their notes naturally. Free pins need explicit membership. Links retain their note/pin identities and resolve endpoints in world coordinates. Manual route points need a deliberate coordinate-space rule: routes entirely inside one sub-board may move with it, while cross-board routes may stay root-anchored. This requires a prototype and graph tests before the storage contract is fixed.

For shared boards, creation/movement should use the existing GM authority and lock checks; private boards should use the existing owner-scoped workspace/CAS path. “Belongs to a sub-board” must not confer document ownership or reveal private content.

## Proposed top-bar flow

Place **New sub-board** with the existing creation tools, near New note and Pin. It opens a compact picker of registered looks with previews. Choosing a look enters placement mode; a click places a sensible default size, or a drag could set the initial rectangle. Escape cancels. Selecting an existing sub-board exposes rename, change type, fit, and delete/dissolve actions, but no piece-level customization. The exact icon, grouping, and whether the last-used type is a one-click action belong to the interface pass.

## Zoom and large-board constraint

Current wheel zoom and Fit behavior bottom out at 0.3, which cannot show a campaign-sized sub-board in a normal window. This feature therefore needs a **Fit sub-board** action, a lower/dynamic zoom floor, and a readable overview. At small on-screen sizes, notes can become simplified cards and then selectable markers; sub-board name and member count should remain legible. Screen-space thresholds, culling, and the largest practical board size should be measured in a prototype, not inferred from the source image's pixel dimensions.

**Current groundwork (post-0.11.3):** the wheel, fit and restored-view paths now share a `MIN_ZOOM` of 0.05, and `JournalCanvas.fitBounds({ x, y, w, h }, { padding, maxZoom })` frames an arbitrary world rectangle. `fitNotes()` already uses that seam, and `visibleWorldBounds({ margin })` exposes the current viewport for culling. The canvas root also gets `jn-compact-zoom` and `jn-marker-zoom` classes below screen-space thresholds for title-only and body-free overview rendering. A **Fit sub-board** action should call `fitBounds()` with the sub-board's world box instead of adding another zoom path.

A useful prototype fixture would put a few hundred notes, pins, and links on one large sub-board, then exercise fit, pan, zoom, drag, resize, selection, and cross-board links. Keep the existing detailed note view at normal zoom.

## What the collaborator should demonstrate first

1. Two registered looks assembled by the **same renderer** from nine-piece asset bundles, at small, ordinary, and very large sizes. No seams, stretched corners, or full-image scaling.
2. A top-bar creation path and a placement/resize/move interaction that do not steal gestures from notes and pins.
3. Explicit membership that survives reload and moves members with one sub-board transform. Root items and cross-board links remain correct.
4. A Fit sub-board/overview prototype showing when notes become compact cards or markers.
5. Shared and private persistence, failure/undo behavior, and a missing-type fallback that never loses members.

Before implementation, the team should choose the precise local-coordinate and route-point representation, default/minimum size, membership behavior for free labels, and whether changing type after placement is always allowed. Those decisions should be written into the implementation work order. This concept deliberately leaves them open while keeping the agreed asset and registry boundary firm.
