# Round 10 — Boards on one continuous desk

16 December 2026 · `feature/gm-independent-journal` · `ee425ad` · investigation only

## Verdict

**Keep the machinery. Riv's two rules are enough to describe ordinary placement. Two checks in the drag handler would leave holes.** The rules must hold for the resulting layout, including operations that move a board edge, restore a note or create several objects without a pointer. They also need a definition of “on a board.” I recommend requiring the saved placement point to be on the specific board named by the object. Paper may overhang. If every pixel must stay inside, this is a substantially larger project.

Keep one world coordinate system and one camera per existing workspace. The desk holds the flat `layout.subBoards` map. Store one local `boardId` on each live layout card and loose pin. Include free labels by default. Keep note pages, threads, anchors, attached pins and stamps as they are. Board membership is a layout property, independent of author, editing permissions and note content. No child lists to synchronize. No new documents.

A character can stay on Characters while a thread runs to a town on Locations. A party can also move a selection from one town to the next without losing threads back to the old town. Neither organization needs special board types. A move across boards within a workspace keeps every ID. A copy between shared and private workspaces still uses the existing transfer rules.

## Decisions for Riv

| Choice | Recommended starting behavior | Consequence |
| --- | --- | --- |
| What must fit? | Saved point inside the inclusive board rectangle. Show the point while placing. Allow overhang, including across the frame. | A growing note never blocks a text save. A border is not a clipping mask. |
| Can boards overlap? | Yes. Keep the current owner while its point still fits unless the user explicitly targets another board. Highlight the target. For a fresh ambiguous drop use the smallest containing board, then stable ID order. | Drawing or moving a board underneath objects never captures them. Offer an explicit target in overlaps, including coincident boards. |
| What about a group? | Translate together, resolve each point separately, show all destinations. Reject the entire drop if any point misses or any participant cannot move. | A selection may span boards before and after the move. No silent splitting of a failed gesture. |
| What about labels? | Treat loose labels as members. Attached stamps follow their note. | Matches today's board moves. Desk captions would be a deliberate exception. |
| First board and deletion | Offer the existing draw-board tool on an empty desk. Allow removal of the last empty board. Block nonempty deletion and shrinking past a member. | No surprise mass delete or automatic relocation. Preserve pending creation text while choosing a target. |
| No destination for import or restore | Keep the offer, clipboard or trash entry and request a board or placement. | Avoid an invisible copy at the origin. Allow intentional stacking if no collision-free spot fits. |

These are product defaults. Technical requirements are consistent point semantics, a valid destination at commit, recoverability on failure and the same policy across writers. Keep creator/GM controls for changing board geometry. A player with existing note rights should be able to place on someone else's shared board.

## What already works

Paths below are relative to `scripts/` unless marked otherwise.

- `visual-boards.mjs` has `validBoard`, `boardRect`, `resizeBoardEdge`, `containsPoint`, `cardBoardPoint`, `boardForPoint`, `boardMembers` and `planBoardAction`. A card's finite `autoSizeOrigin` wins, otherwise stored x/y. Edges count on both boards. The resolver sorts containing rectangles by area and then `localeCompare`. For a cross-client tie use a fixed code-unit comparison of the allowed IDs, or send and validate the highlighted target. A locale-dependent sort is unnecessary.
- **Today ownership is recomputed.** In a read-only probe a card with an explicit test field `boardId: "A"` and origin (200, 50) belonged to A (1200 × 900). Adding B (480 × 480) at the same origin transferred it to B without a card write. Removing B from the fixture, both deleting A and moving its left edge to x = 600 produced valid plans with empty note lists. The current tests intentionally allow leaving notes behind.
- A board move already translates board x/y, card x/y and stored origins, free pins and free labels. It skips records with `noteId`, checks safe keys and coordinate range and returns affected notes for locking. `socket/handlers/visual-boards.mjs` converts the plan with `keyedBoardChanges` and applies one layout update in both `socket/router.mjs` and `socket/direct.mjs`. Its path allowlist does not accept membership fields. A pure board translation need never change them.
- `app/private-workspace/visual-boards.mjs:visualBoardAction` applies the same plan inside `save` on the captured, revision-checked workspace. Its early preview checks `action.type`, while the layer sends `action.action`. The inner planner and lock check still run. Use the same action shape for both.
- `app/visual-board-layer.mjs` already arms creation, previews resize as an outline, moves mounted card elements and free pin overrides, and holds pending moves until refresh, rejection or timeout. Free labels are in the write plan but absent from the move preview list. Board selection clears the ordinary selection. Keep the artwork and gesture lifecycle.
- `app/canvas/viewport.mjs` already supplies `toWorld`, `applyTransform`, `fitBounds` and `visibleWorldBounds`. Fit a board with its rectangle. Keep `fitNotes` for content. An empty board needs a way to be found without a card, for example a fit-board action.

## Smallest common implementation

Extend the pure geometry and planning code in `visual-boards.mjs`. Use a few functions with explicit inputs. The following names describe proposed helpers.

1. **Read ownership.** `membersOf(layout, id)` scans cards, loose pins and loose labels once by ID. Include members outside the rectangle so a damaged record cannot disappear from delete checks. Exclude attached records. Use the same list for preview, locks, move, shrink and delete. Make the existing note-only `boardMembers` a projection if still useful. No persistent reverse index.
2. **Choose a destination.** `resolvePlacement(boards, point, currentId, requestedId)` validates a specific requested ID by own-key lookup, board validity and containment. Reject a stale explicit target. Otherwise retain a fitting current owner, then use the highlighted spatial candidate. No candidate means no commit. Use the same function for previews and final proposals. Never silently assign a different board during normalization or ordinary reads.
3. **Plan only changed objects.** Translate from stored state by world delta, including the origin. Validate finite final values and existing coordinate limits, then the final point against its named rectangle. Return participants and a narrow patch or a reason. Handle a board move by checking its members against the translated rectangle, resize against the proposed rectangle and delete against the member list. An unrelated old orphan must not block editing another note. Validate a whole proposed history/import change together when it also adds or removes boards.
4. **Apply through existing writers.** Replan against fresh data inside the relay queue, local direct handler or private save mutator. Check permissions, live status, locks and expected starting positions/owners. Emit only changed paths under validated IDs. Add a tightly scoped membership path for explicit transfers. Do not accept client-supplied patch maps. Preserve existing receipts, error handling and source validation.

Declare optional membership fields in `data/layout-model.mjs:LayoutModel.defineSchema` for cards, pins and labels. Enforce required membership for live independent objects at write time. Optional storage allows attached records and repair. `store/private-store/workspace.mjs:normalizeCurrentWorkspace` clones `subBoards` as an extension but reconstructs cards, trash cards, labels and pins field by field. Update `normalizeCard`, `normalizeLabel` and the pin loop or a private save will silently erase IDs. Keep this ID local to the layout. The board identifier in `socket/laser.mjs` addresses a wider workspace.

**What can go.** Remove repeated containment searches and sorts from `boardMembers`, the loose-item loop in `planBoardAction` and board preview. A move then scans the layout once instead of testing every item against every board. Remove duplicate mixed-drag write loops after both gestures use one batch. Consolidate the four free-spot searches in `socket/handlers/notes.mjs`, `socket/direct-notes.mjs`, `private-transfer.mjs` and `store/private-store/notes.mjs` around a shared candidate iterator and destination predicate. Keep callers' different size, rotation, retry and occupancy inputs. Remove unconditional off-board fallbacks. Retire the one-time assignment tool after verification.

**What stays spatial.** Choosing a new destination, point validation, shrink limits, optional collision avoidance, hit tests, marquee selection, tilted card bounds, snapping to note edges, route targeting, viewport fit and artwork visibility still need geometry. Membership alone answers none of those. Keep ID-based thread endpoints, sizing, locks, history and storage adapters.

## Where two checks would fail

### Card size and creation

`app/canvas/sizing.mjs` derives automatic top-left from the saved rotated top-center and measured width and height. Manual sizing uses stored top-left and can grow vertically. `app/journal-app/editor-host.mjs:resizeCard` retains the old origin for Auto. **That origin can differ from the visible manual pin.** Treat it as the stable logical point and show it on drag. For missing origins seed one consistently from known geometry during setup, or use the existing x/y fallback consistently until seeded. Avoid one client inventing it from fonts while another uses x/y. Test manual width changes, tilt, disabled main pins and Auto switching. Strict full fit would need agreed rotated bounds, an overflow policy for images, text and cards larger than a board, and handling for later reflow. Do not derive durable membership from DOM measurements.

`JournalCanvas.newCardPosition` uses viewport center. `app/journal-app/search.mjs:createFromSwitcher` uses it and clears the query. A blank desk or a gap between boards can therefore defeat keyboard creation. Resolve the board before clearing input. Use a selected board or one under the intended point, otherwise prompt and allow drawing the first board. Keep desk panning and drag travel across gaps free. For an explicit bare-desk drop show rejection, never silently send it to a distant board.

`socket/handlers/notes.mjs:createV2NotePage` builds an initial card from seeded tilt and layout dimensions. Check the actual `buildInitialCard` result before page creation and on missing-card receipt repair. Preserve completed retries. Page creation and card insertion are separate. A failed second write can leave a live page with no card. `JournalCanvas.update` defers newly arrived cardless notes, and `focusNote` returns immediately without a card. Keep receipt repair and a visible recovery entry. Private `makePrivateNote` in `store/private-store/notes.mjs` can displace the requested position via `findFreeSpot`. Check the final candidate inside the save too.

### Gestures and deletion

- `app/canvas/input.mjs:finishDrag` compensates for stale stored top-left on auto cards. Keep that delta math. The card branch sends notes, then one write per loose pin. `app/canvas/pins.mjs:groupOrigins` deduplicates attached owners and `commitGroupDrag` awaits the note callback before separate pin writes. Both can split a group. `socket/handlers/cards.mjs:handleMoveCards` already batches notes. Extend that plan to loose pins, including pin-only groups. `socket/handlers/clipboard.mjs:handleClipboardMoveShared` already demonstrates a single mixed update. Private `app/private-workspace/layout.mjs:moveCards` skips invalid entries. Preflight all before mutation instead. Keep independent label moves unless explicitly included in the gesture.
- Allow invalid previews across the desk. On cancel or refusal clear overrides, pending timers and route highlights, then redraw current authoritative positions. `pointercancel` currently enters `finishDrag` and the moved-card branch sends writes before checking for pointerup to open the route chooser. Gate commits on actual completion. Wait for successful placement before offering a route split. `app/journal-app.mjs` uses `requestWrite`, which can merely emit to a remote GM. Use `socket/transport.mjs:requestWriteApplied` for commands returning confirmed success, adapting handlers with void replies. On timeout refresh before retrying a delta.
- Block a nonempty board delete in the planner, `VisualBoardLayer.deleteSelectedForShortcut` and `app/journal-app/undo.mjs:deleteSharedSelection/deletePrivateSelection`. The latter issue independent tasks, board first. Reject an invalid mixed delete before optimistic removal or sibling writes. A history group cannot make them atomic. Check all edges on resize, including left/top shifts. Drawing or expanding over another board's members changes no owner.

### Pins, labels, links and search

`board-pins.mjs:resolvePin` resolves `n:` anchors and `p:` pins. A `p:` record can itself have a note owner. Check `noteId`, not just the prefix. Attached coordinates are normalized, loose coordinates are world points. Assign an ID on add or detach, recompute on loose move, clear it on attach. Validate before conversion creates a replacement or rewires links. Cover `socket/handlers/pins.mjs:handleBoardPinAction`, `socket/direct-pins.mjs:handleDirectBoardPinAction/handleDirectConvertPin`, and `app/private-workspace/pins.mjs:boardPinAction`. Preserve merge and conversion receipts. Use `board/labels.mjs:planLabelPatch` plus the current record to validate final loose label coordinates on partial updates, including shared add/update and private layout actions.

Keep note links, pin links, route waypoints and thread drawing global within the workspace. Neither endpoint needs a matching board. An attached anchor follows the card box, a referenced free pin follows its board. Inline thread bend coordinates are part of the link, independent of board ownership. Do not assign them to whichever rectangle a thread crosses. Keep existing transfer filtering for endpoints outside a copied selection.

`app/journal-app/search.mjs:activeNotes/selectFromSwitcher` and `app/note-search.mjs` can stay workspace-wide. `JournalCanvas.focusNote` uses measured dimensions with stored x/y. Use measured box coordinates too when available for auto cards. Keep damaged entries searchable and offer repair. A board filter can be optional later.

### Paste, duplicate and transfer

- `app/journal-app/clipboard.mjs:pasteState` separates same-canvas cut moves from imports. A repeated paste makes a fresh copy with a stacking offset. Validate after the offset and preserve relative positions. If any final point misses, keep the clipboard and ask for another placement. Preserve IDs on same-canvas moves via `handleClipboardMoveShared` and private `moveClipboardSelection`. Existing source hashes in `clipboard-model.mjs` include complete cards and free pins. Keep them. Also cover `handlePasteNote` and private `pasteNotes` where used. Board copying and loose-label clipboard support are currently excluded by selection handling and need no expansion.
- `private-transfer.mjs:buildClipboardTransfer` can pack selected free pins. Ordinary note transfers have narrower rules. `importPrivateTransfer/importCard` rebuild records, remap references and translate origins or search for space. Resolve new owners against the destination, never trust source board IDs. The temporary layouts in `socket/handlers/clipboard.mjs:handleClipboardPasteShared` and `socket/handlers/transfers.mjs:handlePublishPrivateMessage` omit `subBoards`. Supply destination rectangles before planning. Write only imported records.
- Include shared-to-private self-copy, incoming offers in `store/private-store.mjs` and private `importClipboardTransfer`. A recipient may have no board or no active canvas. Defer acceptance until a destination exists. Preserve offers and operation receipts on failure. Verify live pages, cards, free pins **and valid destinations** before acknowledging completion or removing cut sources. `completePasteDestination` checks existence, which alone cannot detect an orphan. Do not retry partially successful imports as fresh copies.

### Trash and undo

A trashed card is historical data. It need not keep a board alive. Shared `deleted.lastCard` is an object field, private trash uses normalized cards. If the board moved, shrank or vanished, prefer a valid spot on the saved board, then ask for another. Leave the entry in trash on failure. Private `app/private-workspace/notes.mjs:restoreTrash` currently puts the card back as saved if present. Require a usable card before restoring the note.

**Existing trap.** `socket/handlers/notes.mjs:handleRestoreNote` and `socket/direct-notes.mjs:buildRestoredCard` can choose a different spot due to occupancy and spread the saved card with new x/y but the old origin. An automatic note can render at its former position. Translate both by the same delta, preserve anchors and retry semantics, write the card before clearing the marker. Never overwrite a newer complete card on retry.

`canvas-history.mjs:canvasLayout` includes the board map and card fields. Relay `socket/canvas-history.mjs` and private `store/private-store/canvas-history.mjs` can validate the projected result before replay. Direct `direct-history.mjs:probesFor` captures move coordinates and origin, omits membership and does not track `visualBoard`. Add membership to move probes and include all mixed participants. Keep stale checks in `replayDirectHistory`, then validate affected destinations, including unchanged members of a board being undone. A board can have new members even when its own fields match. Refuse stale replay with an explanation. Direct board undo is a separate coverage gap. If enabled, record only the confirmed plan's board and member fields and guard the member set.

## Concurrent writes are the main risk

The relay serializes commands in `socket/transport.mjs`. Private saves use a captured page and expected revision in `app/private-workspace/persistence.mjs`. Independent clients share neither a global queue nor a cross-client board lock. `tests/direct-visual-boards.test.mjs` covers disjoint keyed moves and same-card last-write-wins. One dotted update reduces partial writes within a gesture. It cannot guarantee that the document still matches the read used to plan it.

| Interleaving | Failure | Minimum protection |
| --- | --- | --- |
| Alice moves A with note N while Bob transfers N to B. Alice's old member patch arrives last. | N can name B with coordinates on A. Rewriting the old ID too would undo Bob's transfer. | Check expected board, member IDs and starting geometry just before applying. Abort stale gestures. Keep board moves narrow. Recheck on document refresh. |
| Alice deletes an empty board or shrinks it while Bob places there. A board also can move while a new member arrives. | Both local checks pass. The new member can be stranded. | Revalidate touched owners after writes and incoming changes. Surface invalid items at their saved coordinates with a re-place action. Never hide, delete or silently adopt them. |
| A delayed resize or editor save follows a peer move. | Old origin or x/y can overwrite newer placement even when the body save succeeds. | Omit unchanged geometry, compare expected values before applying or retrying, keep the durable body and signal pending geometry on conflict. |
| A failed operation restores a full layout or writes a whole member list. | Unrelated peer edits disappear. A stale child patch after deletion can recreate a partial record. | Keep keyed writes, verify existence, reconcile partial outcomes. Never restore an old snapshot in direct mode. |

`socket/direct-editor.mjs:handleDirectSave` builds geometry via `socket/core.mjs:geometryPatchChanges`. `socket/direct-persistence.mjs:commitDirectWrite` retries the same supplied patch after writing the page. A blind retry does not recompute placement. Keep its explicit partial outcome. Also put `visualBoard` through the direct shared compatibility guard. It is absent from the dispatch list that guards ordinary moves. Check uncertain update results before reporting success.

**Limit of the guarantee.** Local checks cannot eliminate the race between the last read and write, or reconstruct a lost move if the final point happens to fit. Strict prevention would require conditional writes or shared serialization for conflicting operations. For the existing GM-less model, retain last-writer behavior for genuinely simultaneous same-field moves, decline known stale operations and make mismatches visible and repairable. Do not claim transaction safety.

## One small journal

No live data was inspected or changed. For the reported ten notes, back up the journal and layout, test on a copy, then use a quiet session with one writer and matching clients. Inventory live pages versus cards, valid boards, loose pins and labels. Preview assignments using today's point resolver once. Review overlaps. For uncovered items draw a board around their points with margin, or use several existing-size boards if spread out. Preserve world positions and IDs. Flag missing cards for manual placement. Apply reviewed IDs as a narrow layout update and use the owner save path for any private workspace. Leave trash for restore-time validation.

Reload and compare counts, bodies, coordinates, anchors, links and membership. Test Find and move a board on the copy. Stop on discrepancies and recover from the backup before reopening writes. No permanent legacy inference, automatic writes on open or dual storage. Keep the small repair action for real races.

## Performance boundary

[Round 9](GM-OFFLINE-ROUND-9-PERFORMANCE.md) measured first board art in 0.82–1.04 seconds at 360 notes, zero geometry passes on the measured jumps, and 339–429 ms warm A/B jumps in the final run. Opening still mounted 360 cards. The final first hittable card took 3.39 seconds. The synthetic fixture had nine visible cards on jumps and no dense threads or portraits.

Explicit membership removes repeated point searches during board actions. It saves no initial card mounts by itself. A town-by-town desk may later allow skipping many distant groups. A thematic desk can show several boards and many crossing threads at once. A dense visible board gains little from board-level skipping. Overhang means an off-screen rectangle does not prove all its paper is invisible. Any future rendering work needs separate measurements of open, zoom, fast pans, editing, search focus and crossing endpoints, including conservative bounds for visible content. Keep Round 9 artwork caching and invalidation. No new note quotas. The current 480–8192 board dimensions reflect existing geometry and texture constraints. The separate 100-board creation check and `normalizeBoards` truncation are existing policy. Remove the count check and matching slice together if lifting that policy. A hidden board must never be accepted as a destination.

## Staged implementation and regression gates

Relative estimates describe change surface and failure cost, not measured development time. Ship enforcement only after all writers and recovery paths are ready.

| Stage | Work and exit tests | Effort / risk |
| --- | --- | --- |
| 1. Data and pure plans | Add optional fields and shared helpers. Round-trip shared, private and trash. Test overlaps, exact borders, gaps, negative positions, stale targets, oversized paper, disabled pins and malformed IDs. Verify creating a board captures nothing. | Small–medium / medium. Existing planner, two different serializers. |
| 2. Layout gestures | Connect board, card, free pin and label paths. Test preview versus commit, cancel, timeout, locks, attach/detach, mixed groups spanning boards, one invalid member, all resize edges, nonempty delete, and threads back across the gap. Assert one keyed update or one private save. | Medium / high. Two drag entry points and separate pin handlers. |
| 3. Creation and recovery | Cover empty desk, search create, page-only retry, growth, duplicate offsets, same-desk cut, cross-workspace paste, incoming offer, publish, vanished board, occupied restore, undo/redo and a changed member set. Inject failure between page and layout writes. Assert no lost source or duplicate page. | Large / high. Multiple independent persistence and receipt paths. |
| 4. Concurrency and rollout | Interleave both write orders for each race above, including disjoint edits. Exercise GM-less, relay and private revision failure. Verify no broad rollback, recoverable invalid records, global Find, and unchanged link IDs. Rehearse the small assignment on a copy before enabling the rules. | Medium / high. Local validation cannot serialize peers. |

**Evidence checked.** Read-only source review, the in-memory overlap/resize/delete probe above and 16 focused Node test files passed on the current checkout, zero failures or skips. These establish baseline behavior. New rules still need tests. Update the old inference and permissive delete expectations explicitly. No server, live world, performance run or product changes.

```sh
node --test tests/{visual-boards,visual-board-ui,direct-visual-boards,direct-write-safety,direct-undo,direct-trash,direct-clipboard,clipboard-graph,private-transfer-v2,private-store-v2,canvas-history,canvas-gesture-cancel,pin-gestures,pin-transition,app-search,sizing-geometry}.test.mjs
```
