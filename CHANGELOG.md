# Journalinator Patch Notes

## 0.14.3 — Independent editing and recovery fixes

- Independent editing is now the only way to edit the Main desk. The GM can enable “Allow players to edit the Main desk” during setup or in world settings. This grants participating players ownership of all Main desk notes. Turning it off restores the recorded permissions.
- Undo and Redo now cover grouped pin deletions, shared appearance changes and more thread edits. After cutting from the Main desk to a private desk, you can undo the source removal separately.
- A failed save keeps the private editor open. If a desk is reassigned during editing, Journalinator releases the old lock and keeps a local recovery draft.
- Shared appearance presets work without a connected GM. The unavailable GM force-unlock button is hidden. Editing locks still expire automatically.

## 0.14.2 — Pin, dialog and undo fixes

- Note pins placed on notes are now canonical card anchors, including pins dragged onto a note or dropped from the Pin tool. Direct-mode single deletion handles minor anchors and attached board pins, restores their dependent links, and records complete pin-link groups as one Undo step; path-pin merges keep their links.
- Move and delete rejections now explain their actual reason: off-board drops, stale selections, locked notes, concurrent changes or occupied boards that still contain notes, pins or labels.
- Empty-board double-click note creation now uses a 250 ms tap window and ignores slower native double-clicks, reducing accidental notes.
- Private Desks and Trash are single-instance modal windows that stay above Journalinator. Desk menus close on outside clicks and Escape, nested prompts stack modally, and opening History closes the previous dialog. Creation pickers and the Camera+ token picker reuse their active instance, and repeated Camera+ clicks insert one image.
- Fixed image-picker blur and opacity: native Foundry pickers stay opaque until they actually close and legacy picker classes are covered, while the Journalinator window and its module dialogs opt out of Foundry's backdrop blur.
- Fixed Ctrl/Cmd+Z after deleting a focused note: canvas shortcuts remain active when DOM focus falls back to the document body, while a deliberate outside click releases them.
- Preserved exact leading and trailing Markdown whitespace in direct saves, recovery claims and per-note history by disabling Foundry StringField trimming.

## 0.14.1 — Retired interface parts

- Retired the note Material popover, the Pin tool appearance dropdown, the Link tool's
  default-style chevron/flyout and the selected-link Shape, Material and Presets controls from
  the visible interface. Notes keep Amber paper, pins use their creator's colour and default
  artwork, links use their default look, and selected links keep Thread thickness/hang plus
  More/Delete actions. The controls and handlers remain dormant under the hood.
- Fixed Independent mode: Undo and Redo now cover creating notes, pasting on the shared desk and same-desk Cut/Paste moves.

## 0.14.0 — Independent shared editing and the continuous desk

This release gathers all changes since 0.13.2: GM-free shared editing, private-desk administration and transfers, named boards with spatial navigation, persistent tools, search and image/link editing improvements, author-derived colours, faster canvas updates and much broader recovery hardening.

**Shared editing, collaboration and recovery**

- Added **Independent** shared editing, now the default on fresh installations. After a one-time GM permission setup, participating players can create, edit, move, resize, layer, trash/restore, link, pin, copy/cut/paste, transfer and publish shared notes without a connected GM. The setting keeps **GM relay** selectable; older worlds with no saved choice stay on GM relay until the GM chooses through the upgrade prompt or Settings.
- Independent setup grants participating players owner access to the Main desk, including other players' notes. Added the explicit warning, permission snapshot, all-or-nothing grant/revoke and rollback, orphan cleanup, and reconciliation when users are promoted or demoted without a GM reload.
- Provisioned owner-scoped private desks and sender-owned outboxes for every non-observer user, including GMs. Private saves use workspace revisions, per-note local tab locks, save-time ownership checks and recovery after interrupted provisioning or reassignment.
- Redesigned **Private Desks** administration: players and desks sit in two columns, assigned desks are linked to their owners, stored desks can be dragged onto a player as an offer with accept/decline, replacement needs confirmation while keeping the previous desk, and generated silly desk names can be renamed or deleted with safeguards. Pending offers expire and can be retried safely.
- Added GM-free sharing through **Send** and incoming transfer offers: players can send shared or private notes to their own private desk, publish private notes to the Main desk, and exchange copies through GM-provisioned outboxes without requiring an active GM. Offers are hidden until the sender receipt is verified, retries are idempotent, and expired offers are swept.
- Added cooperative shared editing: one editor per note with peer intent, heartbeats, expiry and a visible “who is editing” state; other players can still read, move and edit unrelated notes, while destructive actions wait. Shared drafts keep the local text on conflicts, reconnect and stale replies instead of overwriting it.
- Added durable recovery claims and a visible recovery dialog: competing saved versions can be compared, copied, discarded, restored or saved as a new note; a stale save is kept as a claim rather than silently losing text. Each note also keeps bounded Markdown history snapshots with explicit restore.
- Added per-user independent-mode Undo/Redo for movement, sizing, layers, trash/restore, links, pins and labels; conflicts recheck the current state and preserve unrelated peer changes. Added keyed link/pin storage and conflict-safe graph writes so simultaneous edits to different links or pins no longer replace a whole array.
- Improved shared map/graph writes: mixed selections and group moves, paste, Cut cleanup, publication, pin conversion/merging and deep trash/restore are preflighted and coordinated across players; failed multi-page writes roll back only what they own, and restored notes can return to their original board or a chosen board.
- Hardened clipboard and transfer semantics across desks: confirmed destination-first Cut, idempotent repeat Paste, uncertain-paste recovery across reload, rejected off-board/occupied/locked placements without losing text, and shared-note references in chat. Same-account GM tabs coordinate within one browser profile; cross-profile/device GM coordination and simultaneous direct private saves remain limited.

**Boards, desk navigation and layout**

- Added named **boards** with stable IDs and editable names, stored membership on cards, pins and labels, and a new-board tool. Fresh shared and private desks start with one 1200 × 900 board.
- Made placement rules consistent: only a board's cork accepts a note, pin or loose label; paper may overhang; boards cannot overlap; moving a board keeps its contents together; shrinking stops before an attached item leaves the cork; and only empty boards can be deleted. Invalid drops highlight and refuse without changing saved data.
- Restored shared and private board controls with inline board renaming, screen-sized labels, member previews and rollback of rejected drags. Returning from trash or dropping an item that has no valid board now asks for a valid destination instead of silently placing it.
- Added a compact spatial **board map** and keyboard navigation, Fit desk, board-by-board navigation, independent per-world/player/workspace camera memory, first-open fitting, and interruptible camera travel. Find and navigation focus notes by raising sub-100% zoom to 100% (capped by the display's native scale) or zooming out just enough to fit an oversized note. The old Fit-button action remains dormant behind the board map.
- Fixed note sizing and pin anchoring across manual/automatic sizing, rotation, tilt, long content and late image loads; fixed board/note drag lag, camera jumps during zoom/pan and threads staying aligned while cards move.

**Notes, search, images and links**

- Simplified new-note creation to one ordinary Markdown note path: the Note button, empty-board double-click and Ctrl/Cmd+N create directly at a valid board point; the old creation type/preset chooser, chevron menu and stored-default toggle are dormant. The Note tool now stays armed for consecutive placements, opens each new note for editing, and quietly disarms on the first content change.
- Added per-image layouts (inline, left, right) with captions edited directly in Markdown below the image; removed the redundant per-image caption toggle. Image insertion keeps existing text/captions and replaces an untouched Profile image slot when present.
- Added the Camera+ scene token picker: choose a visible token on the canvas to add its verified artwork to the open note. Pasted direct image URLs convert to standalone image Markdown on empty lines; other pasted http(s) URLs are test-loaded in the browser and only convert on success; failed loads stay ordinary links. Pasting a `data:image` URL is refused with a Foundry warning. Player file uploads remain cut.
- Added long-link folding: links over 60 characters display shortened in cards/reading and in visual editor gaps/captions (first 50 characters + ellipsis) while stored Markdown, link targets, search text and copied URLs keep the full value. Folded links in the visual editor select, copy, delete and undo as one URL, and never expand from a caret click.
- Reworked **Find** into a current-desk search: Ctrl/Cmd+K opens the search field, an empty query shows no list, typing shows up to five matches with author colour dot, derived title and snippet plus a “N more” line, and non-matching notes dim. Arrow keys choose, Enter/click jumps and closes search, Escape closes without moving the camera. Author/layout filter chips and the in-panel quick-create row are retired.
- Added a persistent **Link tool** workflow: arm the tool, start from a note main pin or free board point, drop middle pins on empty board, finish on a note or by clicking the last pin, then keep placing threads. Right-click/Escape backs out one step (unfinished thread first, then tool), and a right-drag pans without disarming. Free-pin threads create pin-link chains and each placed thread plus its new pins is one undo step.
- Retired ordinary canvas right-click menus and legacy label creation/editing UI; right-click release backs out one step instead of opening a menu. Pin styling and presets remain reachable from the split Pin control's dropdown, and selection modes include All, Notes, Pins, Links, Boards only and exclude-main-pins.
- Improved note/link appearance controls: notes show compact Material, Text, Layer and action controls; links show Presets, Thread (thickness/hang), Shape (pattern/ends), Material and actions; saved link presets and wheel thickness/hang adjustments remain. Effects and Save-as-preset stay hibernated under the hood.

**Appearance, desk surfaces and author colours**

- Added ten personal desk surfaces — Night, Graphite, Ink, Ember, Wood, Chalk, Museum, Linen, Kraft and Azure — each paired with a matching interface palette and optional vignette. Personal desk looks can be copied, saved, renamed and deleted; scene-colour sampling and automatic palette extraction are retired while saved palette data remains compatible.
- Pins and threads now follow their creator's live Foundry user colour, falling back to the source note's author and then neutral grey. Threads use a slightly muted version of that colour and both paint with dark/light contrast halos so very dark and very light colours stay readable on every desk. Stored colour overrides and saved colour swatches are preserved in data but no longer drive paint; colour editing controls are retired.
- Copy, paste, Cut, Send, publication and Undo/Redo preserve creator/authorship identity so transferred pins and threads keep the right colour.
- Refined the compact rail, right inspector, light-theme controls, tooltips, inbox menu, desk names, link-tool pins, selection filters, right-click tools and laser highlights. Laser now uses a smooth player-colour trail with board/control highlights and consistent right-click/right-drag handling.
- Fixed the paused-world image picker blur: native Foundry FilePicker windows opened by the module are opaque and no longer show the pause label blurred through them. Search result rows clip long titles/snippets at a fixed menu width.

**Performance and verification**

- Reduced canvas and editor work through incremental card/geometry updates, batched measurements, reused viewport bounds, bounded caches, targeted appearance refresh, selective page reads, incremental source-mirror updates, lighter note dragging, and faster history/undo capture. Optimized comment-heavy parsing and image-layout measurement.
- Expanded the offline test suite with focused regressions for independent permissions, board placement/motion, private provisioning/transfers, recovery interleavings, author colours, collaborative tools, Find, long links, image URL probing and direct-mode safety. The release suite passes **2,743 offline tests** and syntax checks.
- Verified in live Foundry v14.367 for compact inspectors, search clipping, focus zoom, paused-world FilePicker opacity, external image URL paste and core GM-less creation/edit flows. Multiplayer races, IME, hardware-accelerated GPU rendering and cross-profile/device coordination remain limited or unverified; see the project documentation for the exact boundaries.

## 0.13.2 — Camera and multiplayer fixes

- Keep the camera steady when zooming during a drag, when player updates arrive mid-pan, and when the first note arrives after moving an empty board.
- Keep thread visuals above cards while giving cards priority for ordinary clicks and drags. Open new notes for editing once their layout cards arrive, and release unused leases on cancellation.
- Coordinate GM tabs within a browser profile, make edit-lease loss respond promptly, and report paste and delete success after the write lands. Recover shared note layout and trash state after partial write failures.
- Recheck private ownership at save time, preserve Undo for GM-mediated private edits, and make transfer retries idempotent while offers remain pending. Sweep expired offers and keep card layers on import.
- Same-account GM coordination across browser profiles or devices remains outside the browser lock. Simultaneous direct private saves across profiles or during a GM handover can still conflict.

## 0.13.1 - Thread layers and smoother note creation

- Draw note and pin threads above all note layers, including during hover and editing.
- Reuse the board, existing cards, thread geometry and background when creating a note. Keep the compact Find panel synchronized.
- Use native text and caret rendering for plain notes, including soft-wrapped lines.

## 0.13.0 — Compact inspectors, styles and note layers

- Refresh the left toolbar and selected-note/link inspectors with compact, unified rails, clearer icons, bounded menus and consistent keyboard dismissal. Consolidate canvas appearance and search controls; resize Private Journals to its content without horizontal scrolling.
- Give notes dedicated type, material, text, effects, layer, preset, stamp, Send and history controls. Keep text controls expanded, show materials by name with the selected note as the preview, and offer live stamp previews. Preserve registered renderers and existing note data.
- Organize selected-thread thickness, hang, colours, patterns and ends into labelled menus; keep selected-thread changes separate from new-link defaults and personal presets.
- Add eleven saved note layers (-5 through +5), relative and absolute layer controls, and Ctrl+wheel adjustment. Preserve layers through shared/private saves, transfers and canvas history.
- Let Ctrl+wheel change selected-thread thickness and Alt+wheel change its slack; ordinary wheel input still zooms.
- Offer Fantasy and Standard canvas styles with independent saved backgrounds, original Fantasy paper/pin artwork, and raised Standard cards, coloured pin heads and a subtle grid. Keep interface appearance synchronized across nested and detached windows.
- Move free pins and thread endpoints with board-frame previews and restore them when a save is rejected. Keep text visible at compact zoom, hide covered rear pins, and align pin-merge highlighting with thread attachment targets.
- Fix Markdown image destinations containing a newline before the closing parenthesis without changing stored text.
- Include the authoritative editing, incremental geometry and caching improvements documented under 0.12.0 below; that source version was not published separately.
- Verified with offline regression tests and syntax checks, plus live Foundry checks of compact inspectors and menu dismissal. Multiplayer, IME and GPU coverage remains limited.

Patch notes for every published Journalinator version, plus the historical investigation-board/pre-alpha builds that were skipped at the time. Versions 0.4–0.7 were not published as separate Journalinator releases; 0.7.25 is the investigation-board build recorded here.

## 0.12.0 — Authoritative state, incremental canvas work and caching

- Fixed editor consistency: a successful edit grant now synchronizes an untouched source surface with the authoritative body and presentation metadata, while typing, IME composition and an intentionally recovered draft are preserved. Type-then-revert is still treated as a deliberate edit.
- A failed edit acquisition now closes its mounted session (keeping the local draft) so the next attempt acquires a real lease instead of returning `alreadyEditing`; late grants after close/switch release their lease and never revive a discarded editor.
- Single-note edit-state replies now carry authoritative body and revision together. Timeouts, malformed/missing responses, deleted notes and body/revision mismatches remain uncertain and never become fabricated successful saves. History restore checkpoints use the granted body+revision and refuse replacement when the mandatory checkpoint did not persist.
- Private workspace document updates reload only the matching confirmed page, active-page deletion clears stale state without writing, viewport flushes are serialized with the page write queue and target their captured page, and private move/resize/auto-size/deletion/visual-board actions respect private coordinator locks.
- Canvas geometry is proportional to changed objects: board pins and pin-link groups reconcile by stable id, dependent note links include routed notes and explicitly referenced pins, unchanged masks/threads keep their nodes and paths, and a geometry-only refresh no longer reapplies an unchanged camera transform or repeats toolbar synchronization.
- Appearance invalidations refresh only their target note unless the change is global; hidden/unchanged inspectors skip measurements; shared schema status is cached with complete field-signature invalidation.
- Typing now performs one mirror render per ordinary input. Card view reuses its parse in the canonical note renderer when body/layout/template match; search labels/excerpts/match text and DOM text/height/image measurements use bounded caches keyed by their real dependencies.
- Shared history captures only the affected layout/notes for single-object commands, with explicit full-snapshot fallback for create/delete/trash/paste/publish/clipboard/pin-graph operations. Private body/history writes reuse the validated workspace snapshot, and viewport-only writes skip canvas history entirely.
- Validated with the offline test suite, syntax/whitespace checks and isolated operation-count benchmarks. No live Foundry multiplayer, IME, GPU, image/font-load or layout checks were performed for this pass; those remain pending.

## 0.11.9 — Shortcuts, universal deletion and clipboard

- Added one scoped action/keybinding foundation shared by the left toolbar and keyboard dispatch. The approved defaults are Ctrl/Cmd+N for one-shot note creation, Ctrl/Cmd+K for canvas search, object Copy/Cut/Paste on a focused canvas, the existing Undo/Redo chords, Delete/Backspace for selection deletion and Enter for editing the selected note. All other registered toolbar actions start unbound. A working versioned binding editor exists in code but is deliberately not mounted, exposed in Settings or reachable from the UI in this release.
- Ctrl/Cmd+N now begins creation with one-shot placement: a configured default arms directly, while no default opens the normal type/preset chooser anchored to the Note control. The choice does not rewrite the stored default, repeated presses do not duplicate or toggle placement off, and Escape cancels the chooser or placement. Mouse creation behavior is unchanged.
- Delete and Backspace now run the same universal selection deletion on both canvases, including selected visual-board frames, notes, links, removable/free pins and labels. Deleting a board removes only its frame; unselected contents stay. Mixed selections remain one canvas Undo/Redo step, and the 0.11.8 bulk-deletion graph preservation is unchanged.
- Added deterministic Escape priority: innermost Journalinator popup, then note editor save/close, then pointer gesture, then armed tool, then one complete canvas selection, and only then Foundry's normal window close. One press performs at most one action. Ordinary right-click cancellation and mouse gestures are unchanged.
- Replaced the separate shared/private note clipboards with one owner-client, world-scoped note-and-pin clipboard. Copying a note carries its body, template/provenance, card geometry, anchors, every attached pin (including unused ones), attached labels/stamps and appearance. Threads travel only when both actual endpoint owners travel; explicitly selected free pins travel with their internal threads. Visual boards and loose labels remain outside clipboard scope and reject mixed copy/cut selections.
- Canvas Paste places one self-contained bundle at the pointer/visible center with relative arrangement preserved, fresh ids and one destination Undo/Redo step. Repeated Paste offsets by 24 world pixels. Cut is a deferred, confirmed move: the source remains until destination persistence is acknowledged; same-canvas Cut repositions stable ids, while cross-canvas Cut performs a destination-first copy and a separate source cleanup. Failed or uncertain destination writes never remove originals, and a source cleanup failure leaves both copies with an explicit notice.
- Shared clipboard writes now use confirmed targeted request/reply and operation receipts; private destinations use one revision-checked workspace save. Source fingerprints reject edited, locked, deleted or missing Cut sources before destination changes. Operation receipts make repeat Paste and uncertain retries idempotent.
- Added native clipboard transport with an opaque custom marker and public `@Journalinator[<noteId>]` plain-text references. Private/pin-only clipboard text stays opaque. Shared references pasted into Foundry v14 chat use a narrowly scoped ProseMirror transaction at the caret, never send or create a chat message, preserve the current message mode and remain normal draft text until submitted. Rendered token references become escaped clickable labels that open the live shared note; legacy To chat links still require their original message flag.
- Updated English and Russian strings, package/module metadata and documentation. The offline regression suite and syntax checks pass; live Foundry v14 focus, Electron/browser Ctrl/Cmd+N, Escape propagation and actual ProseMirror chat checks remain pending.

## 0.11.8 — Three Undo/Redo scopes

- Fixed bulk selection deletion splitting notes, threads, pins and labels into separate Undo steps. One Delete now forms one canvas adjustment; connections and attached stamps/pins belonging to trashed notes remain recoverable, including large selections.
- Unified each canvas's reversible actions into one chronological Undo/Redo history: creation, trash/restore, movement, sizing, visual boards, labels, pins, threads and stored appearance. General and private canvases retain independent histories; note text keeps native editing history.
- Enabled canvas Redo and focus-scoped Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z and Ctrl/Cmd+Y. Removed separate appearance history and color-picker Undo/Redo controls. Slider gestures form one grouped canvas adjustment.
- Record confirmed writes, retain failed/stale steps for retry, preserve later unrelated changes and text, respect edit locks and private workspace revisions, and attempt rollback if a shared multi-page replay fails. Permanent deletion invalidates affected history entries.
- Kept the active text editor, draft, caret and native undo surface intact when using the canvas history controls. Validated with all 155 offline test files and syntax checks, including shared/private regression coverage for 16 notes, 120 connecting threads, free pins and mixed selections. Live Foundry multiplayer verification remains pending.

## 0.11.7 — Chat references and compact inspectors

- Added **To chat** to the existing Send menu when exactly one live shared note is selected. It immediately posts a public “See in journal” reference, labeled with the saved heading or opening words. Private and multiple-note selections have no chat option. Clicking a reference opens the shared board, clears filters, selects the referenced note and zooms to fit it; deleted or unavailable notes report a notice.
- Replaced the wide persistent inspector with a compact icon rail and bounded panels opening to its left, following the supplied HTML demo. Text and effect settings use collapsible groups; note and link preset names are entered inline. The rail appears only for selected notes or links, overlays the canvas without a backing strip, and matches the left toolbar button size. Existing appearance leases, Markdown preservation and slider Undo remain in use.
- Added readable captions and a two-column stamp picker while retaining Amber Archive artwork. Picker masks use absolute URLs so stylesheet-relative resolution cannot hide the stamp art.
- Corrected font-picker spacing and kept Add image on the note. Effects remain interactive beneath a diagonal “Caution, unfinished part” notice.
- Integrated Uber112’s exact board assets, corrected frame/corner composition, seamless backing and physical-pixel camera zoom limits.
- Validated with all 153 offline test files, syntax checks, package verification and live Foundry v14 inspector checks. Multiplayer verification remains pending.

## 0.11.6 — Visual boards and Amber Archive

Visual boards and Amber Archive update by [Uber112](https://github.com/Uber112).

- Added framed, resizable visual boards with cropped artwork, four corner handles, Backspace deletion and grouped movement of contained notes and pins. Board artwork uses cropped textures, bounded caches and zoom-dependent raster resolution; decoded image swaps retain the visible board and tile edges avoid dark seams.
- Use compact board artwork: a 2048px surface, a 204×4096px frame and a 400px corner replace the retired tile set while preserving board gestures, layout data, note membership and cache/zoom behavior.
- Added the Absolute BG dark wood background at its native 4096px scale, proportional frames and soft board shadows. Automatic note paper/text are larger; pin artwork is 88 world pixels. Notes and stamps retain their shadows and bottom-right stamp anchoring.
- Added Amber Archive pins, creator-colored ruby gemstones, consistent drag previews, context appearance choices, thread textures and seal artwork. Pin artwork remains visible at overview zoom. Main-pin merges reroute connections and support Undo.
- Moved shell tools into the compact left rail, removed the user-color badge, and placed canvas Undo/Redo above the shared 0.11.5 right inspector. Tools switch with one click. The new inspector and appearance Undo preserve earlier board features.
- Maximum zoom is native 1:1 at 100% system/browser scaling. Thread defaults use dark red #6e0d02 at 3px; thickness controls and validated shared/private writes allow up to 15px.
- Updated regression checks for the larger automatic notes, 88px pins, 3px default threads, native zoom cap, board schema and compact tool rail. CSS checks validate the live stylesheet cascade rather than freezing historical file hashes. Live Foundry visual/GPU verification remains pending.

## 0.11.5 — Shared right inspector

- Replaced the note and link icon rails with one bounded, scrollable right inspector that reserves canvas space. Explicit collapse survives selection changes; sections reset when selecting another object or reopening. Edge selections pan into view without changing zoom or stored object positions.
- Added Rendering, Text, Material and Effects sections for notes, with Auto and manual Blank, Document, Profile and registered rendering types. Auto reports its resolved type, uses deterministic detection priority and falls back to Blank. Rendering changes preserve exact Markdown.
- Fixed appearance writes during editing to reuse the active editor lease, preserving the draft, caret, focus and editing session. Added session-local appearance Undo, with one adjustment per slider drag.
- Consolidated link controls into Presets, Color, Shape and Material, keeping existing actions accessible. Modified preset appearances show Custom without rewriting saved presets. Improved labels, font specimens, material previews, color explanations and compact disabled effects, with English and Russian strings.
- Validated with offline behavioral tests and syntax checks. Live Foundry visual checks at 1440 × 900 and smaller application sizes remain pending. This source version has no GitHub release or version tag.

## 0.11.4 — Laser pointer and pin merging

- Moving a single pin in Pins only mode can now snap and merge when dropped on the highlighted pin. Drawing a thread keeps both pins. The destination keeps its appearance, threads reroute, and one Undo restores the original pins and threads. Two main pins cannot merge.

- Added the hold-to-point Laser tool. It uses each player's Foundry color for a fading board trail, whole-note outlines and visible control highlights. Shared board viewers can all point, while private board gestures stay local.

- Lowered the shared canvas zoom floor from 0.3 to 0.05 and aligned wheel, fit and restored-view floors around shared constants. Added `fitBounds()` for arbitrary world rectangles, `visibleWorldBounds()` for culling, and compact/marker overview tiers for low zoom. These are groundwork for the sub-board implementation; live Foundry visual verification is still pending.
- Retired the decorative Canvas Frame editor. New backgrounds no longer write a `frame` value; stored frame data remains read-compatible and continues to render. Removed the unused Frame placeholder, CSS and localization strings.
- Reserved `layout.subBoards` in the private workspace normalizer so a sub-board bucket survives private CAS writes. The inner schema remains owned by the sub-board implementation.
- Kept the topbar fold control inside the topbar: it is smaller, no longer hangs below the panel into the canvas, and the collapsed bar keeps a slim strip so the control still has a home.
- Delete/Backspace now removes every selected category together: notes, links, removable pins and labels in one press, with no confirmation. The selected objects are hidden immediately while the writes run so they no longer disappear category by category. Note undo/trash recovery is unchanged; pin and link undo still need their own pass.
- Ordered the rightmost shared toolbar group as Search, Fit, Trash so Search is no longer the last button.
- Moved Pin options off right-click/Shift-click onto a split chevron beside the Pin placement button. The pin popover is now a compact 280px surface with smaller rows, toggles from its chevron, and closes on an outside app press or Escape.
- Reordered the selected-note rail to Auto, Save as preset, Text, Material, Effects, Stamp, Send, History, Delete. Add image is now a small camera+ button on the selected note's top-left corner instead of a rail control.
- Reworked the Note tool into a one-shot placement control with a small type-menu chevron. Left-click arms a note cursor; the next board click places a Blank note when no default is set, or the saved default type/preset when one is, with the main pin under the cursor. Right-click/chevron opens the type menu with one client-wide "Set as default" toggle, built-in types and flat preset names. Empty-board double-click uses the same placement and default rules, and a newly arrived note waits for its layout card so it cannot flash at the world origin.

## 0.11.3 — Interface pass

- Moved the canvas switcher onto the board and added a fully collapsing, right-aligned toolbar, button-driven search, canvas Undo, and a visible disabled Redo control. Note and Pin use single icons; choosing a note type creates it, while Pin defaults open from its context menu or Shift-click.
- Moved Send to the selected-note rail; added sub-board and laser placeholders; removed free-label creation and display while retaining stored data and attached stamps.
- Added Notes and Links selection filters and box selection for links. Personal note creation presets can optionally include note text without copying pins.

## 0.11.2 — Integrity, appearance and render hardening

- Bound every whole-note command to its lease's own note, added ingress-safe object keys and own-property appearance lookups, and made renderer/asset/stored-envelope handling fail closed.
- Restored private label and stamp controls, reused the open private editor's coordinator for short writes, serialized private writes/undo around a single CAS snapshot, and kept private copy/paste template metadata and viewports.
- Made delete/trash/undo/permanent delete preserve or clean the complete note/card/pin/pin-link/label/link graph on both boards; expanded shared lock/write sets and rollback, made pin undo requester-scoped, and bounded move coordinates.
- Corrected live note-link contrast on all papers, preserved `expectedRevision:null`, made viewer presets stop following the GM, fixed private legacy layout and auto-renderer/asset dependencies, filtered runtime hooks and bounded asset status maps.
- Fixed measurement layout/width/cache dependencies, added per-card render diffing, selection-bar signature gating, pre-resolver appearance caching, static background pan geometry, shared card-box geometry and interactive hit/write coalescing.
- Split the socket, canvas, journal app, private workspace, remaining large modules and base CSS into cohesive modules behind the existing façades. The base stylesheet is now 13 ordered fragments; only selectors with verified absent producers were removed, statistics CSS is preserved, and tests read the manifest cascade.
- Known limitation: offline tests, checks and package inspection pass, but the dedicated Foundry v14 multiplayer/visual gate remains pending. No tag, push, publish or deploy is included.

## 0.11.1 — Interface polish and appearance presets

- Replaced the full-screen Appearance editor with a compact toolbar menu that autosaves personal looks. Interface look rows show labeled palette swatches with an inline color editor; Canvas rows show background previews and expand into Picture, Texture and Lighting controls. Scene color, notices and Frame-as-“Coming soon” stay explicit, built-ins remain sealed, and failed writes stay visible and retryable.
- Split New note and Pin into joined main-action/chooser controls. The New note picker groups registered creation entries and personal note presets by creation type; note presets store appearance only and new notes record creation-entry provenance. The Pin picker applies registered or saved pin appearances and colors to new pins or the current selection.
- Added Pins only selection with an optional main-pin exclusion. Attached pins drag their owning note, grouped drags move each affected note once, and grouped deletion removes removable pins and their links while retaining main pins after a single confirmation. Main-pin disabling is no longer offered.
- Decomposed the selected-note controls into Auto, Material, Text, Effects, Add image, Stamp, History, Delete and Save as preset. Auto freezes or resumes renderer following without rewriting body text, incomplete Profile content keeps its stored renderer with a readable fallback, Add image opens Foundry's FilePicker directly, and stamp choices show tinted artwork on a contrasting tile.
- Made the top Link style menu selection-only with canonical link previews. The link right panel now saves one selected link's stored appearance as a personal preset, with labeled rename/delete overflow actions and consistent Link terminology.
- Added search to shared and private Trash using the main Search matching rules, and kept private canvas Rename reachable whenever an owned workspace exists.
- Kept shared and private surfaces on the same appearance, lease, revision and permission paths. Updated the source version and download URL to 0.11.1, and excluded `docs/appearance-api/archive/` and `docs/appearance-api/screenshots/` from future module archives.
- Verified with offline Node and jsdom tests only. No live Foundry session, pixel comparison or window-size check was performed for this version.

## 0.11.0 — Appearance API and first UI integration

- Added the canonical appearance API for interface, canvas, note, link, pin, and stamp settings, with registry definitions, resolution, presets, scene palettes, and permission-aware storage.
- Integrated the API into shared and private canvas rendering and controls. Interface and background appearance, links, pins, stamps, notes, and creation defaults now use the new appearance system.
- Added the Appearance panel, registered material and renderer controls, per-object appearance editors, and viewer placement defaults. The existing UI still needs the polish specified for 0.11.1.
- Verified the initial integration with offline Node and jsdom tests. No live Foundry session was used for this branch work.

## 0.10.3 — Thread fade, link folding and board backgrounds

- Threads drawn between notes now fade where they cross a hovered, focused or edited note, matching threads drawn between pins. The shared silhouette mask was already built for the canvas but was only applied to pin-drawn thread strokes.
- Long image links in the in-place editor now show a compact URL stub ending in an ellipsis. The full URL remains in the Markdown source, saves, history and every selection offset; editing over the stub replaces or removes the whole URL cleanly.
- Added five smooth board backgrounds: Slate felt, Green baize, Midnight, Umber and Linen. They appear in the background picker after the original cork and photo boards, with English and Russian labels. The board, paper and thread materials remain independently themed.

## 0.10.2 — Package weight

Packaging-only release. No gameplay, storage, localization or API changes.

- Stamp glyphs now ship as 256×256 WebP masks instead of RGBA PNGs. The RGB channel held one flat ink colour and only the alpha was used for the CSS mask, so the new files keep the same dimensions, alpha shape and stamp appearance. The 15 glyphs drop from 670 KiB to 195 KiB.
- Removed the unused investigation-board textures `assets/themes/investigation-paper.webp` and `assets/themes/investigation-wood.webp`. They were left over from the 0.7.25 board and had no runtime references.
- The ready-to-install archive is about 36% smaller (1.67 MB to 1.07 MB). Stamp IDs, colours, corners and stored note data are unchanged.

## 0.10.1 — Note interaction and paper repair

This release repairs the 0.10.0 note interactions. It does not add a new note type, storage format or link design.

- Right-clicking the canvas while the Pin tool is armed now cancels the pending gesture and turns the tool off in one action. It clears the preview thread, placement cursor and transient pointer state without creating, moving or deleting anything. The next ordinary right-click keeps its normal behaviour, and Escape still cancels.
- Document and Profile creation now use the exact starting content `# Your cool title` and the five-line Profile seed with an image slot and `## Your cool annotation`. Untouched title, image and annotation slots render as quiet, dimmed in-paper placeholders; the image slot makes no broken-image request. Clicking a slot edits it and selects its placeholder text for replacement. Placeholder copy is localized in English and Russian, and untouched scaffolding is kept out of search.
- Presentation is derived from the Markdown body. A first-line H1 gives a Document; a title followed by a standalone image and optional H2 gives a Profile without a Layout command. Invalid Profile structure falls back safely without changing the source. The separate Layout control is gone from normal note controls.
- Every newly created note opens the in-place editor immediately. Blank starts at the empty body; Document and Profile select `Your cool title` so the first keystroke replaces the placeholder. Blanks use the compact 220 px width only while empty or short. Document and Profile start at 300 px and a 190 px paper height, grow to the 380 px automatic width cap and then vertically, and never collapse back to compact sizing while titled.
- The painted paper, card hit area, selection outline and bottom-right resize handle now share one rectangle. Short notes no longer leave a large invisible box under the paper, and automatic growth/shrink keeps the main pin fixed.
- Notes no longer contain an internal vertical scrollbar. The source mirror and transparent textarea share the same size, weight and line metrics, so the caret, selection and typing stay aligned, and content grows the paper in Auto and manual sizing. Clicking any untouched placeholder inside the editor selects only its replacement text: the title without `#`, the annotation without `##`, and the image link without `![](...)`.
- The horizontal note toolbar, Add title ghost and Done action are removed. Selected notes use the existing right-edge icon column for Edit, camera+, Stamp, Appearance and History/Send/Copy/Delete, with labels on hover/focus and anchored popovers. Automatic sizing is restored by double-clicking the resize handle.
- Left-clicking outside a note and its own controls now saves, closes and releases the edit lease. Clicks on its controls, popovers, image dialog or the native Foundry file picker do not close it. Failed saves keep the editor open with the recovery draft intact.
- Deleting a selected canvas or note pin is no longer blocked by a previously selected protected main pin or a click-armed connection. Delete/Backspace clears stale pin targets and never falls through to notes or links.
- Stamps render through a single resolved glyph mask. They no longer fall back to a textured square when a second noise mask cannot be composited in the runtime's Chromium version.
- Camera+ works inside and outside editing. Inside editing it inserts Markdown at the captured caret/selection, or replaces an untouched Profile image slot. Outside editing it appends an image paragraph through the normal lease/write path. Cancelling changes nothing, and only validated Foundry-accessible paths are stored.
- Built-in note skins no longer paint the procedural grain tile. Paper colour, fonts, corners, shadows, decorative user backgrounds, the cork board and the ink-stamp glyph shapes remain.
- Shared and private notes keep their existing lease, autosave, recovery, history and ownership paths. Existing notes never gain template placeholders. Links, thread materials and hang/slack behaviour are unchanged.

## 0.10.0 — Note system rewrite

This release replaces the note system. It includes the 0.9.7 link overhaul and visual polish below.

- One note is one Markdown body. The first-line H1 is the title; later H1s render as headings. The old separate note name, label, title/heading fields, block list and paragraph widgets are gone. Duplicate and empty titles are allowed, and Foundry's page name is hidden.
- Notes open directly on the card as a single Markdown source surface. Title, Divider and Portrait tools edit the source; native undo/redo, selection, copy/paste and IME remain available. The editor autosaves, shows `Saved`/`Saving…`/offline/failure states, and keeps unsaved text in a local recovery draft.
- Other viewers see the rendered text update while the editor types. Cards grow automatically with their content up to the layout width cap, then vertically. Manual resize overrides Auto, and automatic resizing keeps the main pin fixed.
- Plain and Profile layouts replace note types. Profile requires a first-line title, an optional underline, a portrait image and an optional `## Caption`; an incomplete Profile renders as Plain and shows one editor-only hint. Blank, Document and Profile creation templates choose the initial body, layout and skin.
- Appearance is a skin: Cream, Amber or Parchment paper, Default/Serif/Handwritten/Display font, torn edges and an optional decorative background. Tilt is seeded from the note ID and stays stable. Changing layout or skin never rewrites the note text.
- A whole-note edit lease replaces paragraph locks. One client edits at a time; other clients can read but cannot mutate, drag, resize, restyle, delete or transfer a locked note. A missing GM leaves shared notes read-only, and a GM can force-unlock after confirmation.
- History keeps up to 20 distinct text snapshots per note with session-start, periodic and pre-restore checkpoints. The history dialog previews versions and restores text only; it does not restore pins, threads, appearance or geometry.
- Search and the quick switcher use derived titles and excerpts, falling back to `Image note` or `Empty note`. Filters are All/Plain/Profile plus author; the old Location and style-as-type filters are gone.
- Transfers, clipboard, publishing and route notes use the schema v2 payload. Copies get fresh identities, remap eligible internal connections, and report dropped external links or route waypoints. Private canvases keep their owner/admin path and add local tab coordination plus a workspace revision guard; their history stays workspace-local.
- Removed: the GM secret/vault system, secret notes and hidden blocks/links, Location notes, actor linking, the statistics window and rankings, the old block/paragraph editor, and typed `[[wikilink]]` creation.
- Clean break: there is no migration or legacy adapter. Older shared or private data is shown with a read-only notice and is left unchanged. Use a fresh test world or ask the host to reset Journalinator data.

## 0.9.7 — Link overhaul

- Thread controls now live only on the right panel, next to the note controls. The floating menu
  that opened when you tapped a thread is gone. The panel works on every kind of thread (drawn
  between pins, or note links), shows each control's current value, and has a new actions group
  for delete, GM hide/hint, route detach and clearing free pins.
- Fixed the controls that appeared to do nothing. Threads drawn between pins used a separate,
  stripped-down renderer; they now share one with note links, so ends (loose tails), alternating
  colors, material and pattern all show. The alternating pattern finally has an accent-color
  picker in the Pattern group.
- Threads no longer carry text labels (place a small note next to a thread instead). Existing
  labels disappear from the board; the stored data is kept.
- Loose threads now hang like a rope: the thread is a single smooth curve that leaves each pin
  steeply and sags under gravity, instead of being pulled down in the middle. Hang is the old
  Slack, as a share of the span with no 100 px cap; near-vertical threads bow sideways.
- New link style (the "pen"): a menu next to the Pin tool picks the style new threads start with,
  from the four built-in presets or your own saved presets. With the Pin tool on and nothing
  selected, the right panel tunes it. The draw preview now shows the real thread.
- Shortcuts: while dragging a new thread, the mouse wheel changes thickness and Alt+wheel changes
  hang. The same keys work over the selected thread.
- Dragging a thread or pin to the edge of the board now scrolls the camera.
- Fixed dropping a note onto a thread to route it, which needed an update for the new curve.

## 0.9.6 — Pin selection

- Box selection now includes free board pins. Selecting an attached pin selects its owning note,
  because attached pins are handles for the note rather than separate board objects.
- Selected free pins move with the selected note group during card dragging, and their final
  positions are saved with the notes.
- Pins with no transferable connection are treated as orphaned and never cross canvases. A
  note-owned pin only travels when a packed pin link references it, even when its note is
  selected; free pins and pins connected only to unselected objects stay behind.

## 0.9.5 — Pin stability and scaling

- Deleting a manually placed pin now removes the pin and all of its connected pin links from the
  saved board, and they stay deleted after reopening. Main pins keep their protected behavior.
- Pin conversion during a move now removes the old note anchor explicitly, and pin undo/rollback
  restores the exact previous anchor and attachment state.
- Pins no longer jump after save/sync rerenders or reconnection. Deferred renders measure the
  finished card before positioning pins and thread endpoints, including auto-sized cards.
- Pin heads keep a fixed board size so they scale naturally with the cards. Their hit targets and
  the link magnet stay screen-sized, so links snap when they touch a pin at any zoom.
- Pin buttons and the drag ghost no longer inherit Foundry's 500 ms button transition, so pins
  track card movement and pin dragging immediately.

## 0.9.4 — Canvas interaction polish

- Notes no longer show a player signature; authorship and permissions remain in saved data.
- Pins draw above existing and preview threads, keep a steady screen size while zooming, and
  remain the first pointer target where they overlap a thread.
- The Pin tool stays visibly selected while active. Manually placed pins can be removed with
  Backspace, which also removes their attached connections; default pins are protected.
- Moving a pin now updates its position and connected threads with the pointer before saving
  its final owner and position.
- Existing threads can be selected through a wider invisible hit area, and their settings are
  saved and restored on both canvases.
- Double-clicking note text edits that note. Double-clicking empty canvas opens a single-level
  note-type menu and creates a note only after a type is chosen.
- The module zip now contains the `fvtt-journalinator` folder expected by Foundry.

## 0.9.3 — Canvas gestures and free pins

- Double-click a note's text to edit it, or double-click empty canvas to create a note there.
  A single click selects without opening the editor, and a double-click on a note or pin does
  not create a note underneath it.
- Right-button dragging pans the camera even when it starts on a note or pin. Note actions
  moved to the right panel, and the interactive canvas no longer opens a browser context menu.
- The Connection tool was replaced by one **Pin** tool. Every new note has a fixed top-center
  default pin. Extra pins can be placed anywhere on a note or on empty canvas without edge
  snapping. All pins share the primary pin appearance.
- Start connections from any pin with a click or a drag. A click leaves a preview thread
  following the pointer; click a destination pin or note body to finish. Dropping on a note body
  uses that note's default pin. Clicking empty canvas or the source pin cancels the preview.
- Move a manually placed pin by double-clicking it to pick it up, or by dragging on the second
  press of a double-click. Pins can move between notes and the canvas without losing their
  connections. The fixed default pin cannot be moved.
- Threads may reach pins from any direction and cross notes without an outside-edge hook.
- The selected private note has one **Send to…** action in the right panel. It offers the Main
  Canvas and eligible private canvases. Publishing or transferring a private note leaves the
  source in place; a GM's existing secret-note publication still removes its secret source.
- Saved canvases retain pin identity, ownership, exact position, and connection endpoints.
  Existing notes and legacy anchor-linked connections remain readable; moving a legacy pin
  converts its endpoints to the new pin reference format.

## 0.9.2 — Themes, images, and canvas fixes

- Themes are now data, not a two-value switch: a theme controls the board background (colour,
  dots/grid pattern, size, opacity, vignette, local image), every note type's surface, edge,
  radius, shadow, author stripe, and title/heading/body typography, and all shared colour roles.
- The palette menu lists registered themes dynamically. Classic and Warm keep their look; a new
  light **Parchment** theme ships as a demonstration.
- `game.journalinator.themes.register(id, theme, { persist })` adds a theme from a macro or another
  module. Saved themes load from a client setting. `journalinatorThemeChanged` and
  `journalinatorRegisterThemes` hooks are available.
- Theme values are validated and clamped; images are restricted to Foundry data routes.
- Note portraits and card backgrounds now accept a path inside Foundry's data folder as well
  as an external `http(s)` URL, and the image dialog has a **Browse…** button that opens the
  Foundry file picker.
- **From scene** generates a theme from the active scene's background: OKLab clustering, a
  scene-tuned role picker, automatic dark/light mode, contrast-corrected text, and semantic
  GM/hint/danger colours preserved. It follows the active scene and falls back to Classic when
  the image is unreadable.
- Link colors are theme slots now. Classic keeps its old three colors; other themes pick their
  own, and **From scene** derives three link colors from the map.
- Selected links get a soft ring, a thicker line, and larger pins and arrowheads.
- Link labels and pins follow the board color, so custom boards no longer show bright patches.
- Link pins, arrows, and labels keep a steadier size while zooming.
- A **Patch notes** button in the bottom-left corner of the canvas opens this changelog. Versions
  are grouped into foldable series and shown one at a time.
- Pin rendering now measures the finished note, keeping attachments aligned with notes whose
  text or images change their size. Existing pins stay visible as the primary thread endpoints.
- Pin and link writes refresh the final canvas state after Foundry document updates, reducing
  brief endpoint jumps. Removing a connection cleans up stale legacy minor anchors.
- Scene-control activation checks handle Foundry's tool collections consistently, and the
  toolbar's Trash button is available on the private canvas when it has a workspace.

## 0.9.1 — Safe deletion and control-mode fixes

- **Scene control no longer reopens on deactivation.** Foundry calls a scene control's
  `onChange(event, active)` on both activation and deactivation. Journalinator now opens only for
  the activating call, reuses the one rendered window, brings it to the front, and never renders a
  closed instance. Closing the window returns the left control bar to **Tokens**; choosing another
  control leaves Journalinator closed.
- **Deletion confirmation and recovery.** Deleting a single note stays immediate but now says
  **"Deleted N note(s). Restore from Trash or press Ctrl+Z."** Selecting several notes (shared or
  private) asks for confirmation first; cancelling deletes nothing, including selected labels.
- **Trash shows deletion details.** Each trash row now names who deleted a shared note and when,
  or shows a neutral fallback when older data has no deletion metadata. Private trash rows show
  when the notes were deleted. Both dialogs explain that trash contents are recoverable.
- **Trash badge.** The Trash toolbar button shows a count badge while the shared or private trash
  is non-empty, so missing notes are discoverable without opening the dialog. The badge floats in
  the toolbar and reserves no canvas space.
- **Private save conflicts are clearer.** The revision guard still refuses stale writes, and the
  warning now explains that another tab or GM changed the private space, that the latest data was
  reloaded, and that unsaved local changes were not saved.
- **Filter state is visible.** A compact top-bar indicator reports **"N hidden by filter"** (or
  **"Filtered"**) while search or style/author filters are active, so dimmed cards are not mistaken
  for deleted notes. The stats window continues to disclose **trash not counted**.

## 0.9.0 — Fit view, private transfers, and live stats

- **Fit all:** a new canvas control frames every note at once, with a safe zoom limit so tiny and
  huge boards both stay usable.
- **Private note transfers:** select notes on your private canvas and send a copy to another
  player. The recipient accepts or declines from an incoming-notes list. Transfers wait in the
  private journal container until accepted. A failed save leaves the offer intact, and if the
  copy saves but its inbox removal fails, retrying recognises the acceptance receipt and removes
  the stale offer without importing duplicate notes. After an accept save, the importer re-reads
  the workspace and re-imports once if a stale owner save overwrote the copied notes; if they are
  still missing, the offer is kept and the recipient sees a localized retry error instead of a
  false success. This is best-effort mitigation: Foundry's journal update has no server-side CAS,
  so a write landing after the final verification can still overwrite a copy.
- Pending inboxes are bounded: at most 20 offers per recipient, at most 5 from one sender to one
  recipient, and offers older than 30 days are hidden on read and their flag keys deleted on the
  next add.
- Transfers copy only the selected notes, their cards, and stamps or labels attached to those
  notes. Images, backgrounds, presentation, attachment settings, and note text travel with the
  copy; links to notes outside the selection and route waypoints on outside notes are dropped,
  and the sender/recipient see the actual dropped-link and dropped-waypoint counts. Free board
  labels are never included, and shared or vault content is never copied.
- Imported notes get fresh note, card, link, and label ids, keep their original spacing near the
  source positions without overlapping existing cards (rotated cards use their true rotated
  bounds), and belong to the recipient. A recipient with a pending private page activates it
  before importing so the copy is visible immediately. Private journals and their pending
  transfers remain plaintext: Foundry sends journal flags to every connected client, so this is
  UI privacy, not encryption.
- **Main-canvas stats count live shared notes only.** Trash is disclosed separately, and private
  notes, private trash, pending transfers, and vault/secret notes are never counted in the shared
  statistics window, even when the GM vault is unlocked and merged into the canvas.

## 0.8.4 — Keep the note type when copying

- Ctrl/Cmd+C and Ctrl/Cmd+V now preserve the card type between the main and private canvases,
  including the Target card's heading. Content links, images, stamps, and layout are still left
  behind.

## 0.8.3 — Private canvas controls and journal manager

- Private notes now have the same canvas controls as the main board: note types, labels, stamps,
  card backgrounds, links, style filters, theme, stats, and trash.
- Deleting a private note now correctly removes its card and keeps a restorable trash copy.
- The workspace picker is a proper dropdown. The button beside New Note is gone, and the private
  entry has a pencil icon for renaming the workspace.
- The Private Journals manager is now a two-column layout: players on the left, journals on the
  right, with lines showing ownership. Right-click a journal for rename, assign, detach, and
  delete.
- Archived journals were removed; unowned journals are simply listed as unassigned.

## 0.8.2 — Copy and paste notes

- Select notes and use Ctrl/Cmd+C and Ctrl/Cmd+V to copy them between the main canvas and the
  private canvas, in either direction. The same shortcut duplicates notes inside one canvas.
- Copies contain only the title and text. Links, images, styles, and card layout are not copied.
- Pasting onto the shared canvas needs a GM; duplicate titles get a numeric suffix.

## 0.8.1 — Private canvas fix

- Private workspaces now use a standard Foundry journal page type. This fixes the
  “private is not a valid page type” error when the Foundry server was started before the
  module update.
- Existing private pages created during the beta still open and save.
- Restart Foundry after updating so the browser, server manifest, and module files all match.

## 0.8.0 — Private canvases

- Every player profile gets a **Private canvas** next to the main board. Private notes, cards,
  search, and trash stay out of the shared canvas.
- Private journals can be renamed. Players get their own; the GM can create, detach, assign, or
  delete them from the management panel.
- If a player is deleted or recreated, their old private journal is kept and can be reassigned.
  The receiving player must accept the offer first.
- A private note can be published to the shared board as a new copy. Only the title and text are
  copied; links, images, styles, and layout stay private.
- Private workspaces are UI-private, not encrypted.

## 0.7.25 — Investigation-board build

This pre-alpha build folded the investigation-board experiments into the Journalinator canvas. It was the last build before private canvases.

- Added the stamp/seal library (16 bundled stamps), investigation paper and wood board themes, connection sockets on card edges, nearest-side dynamic link endpoints, and the target/memo card styles.
- Expanded canvas selection, editor interaction, link threading and board controls. This line was superseded by 0.8.0 and is not migrated.

## 0.3.0 — Delete shortcut and undo restore

- Added the Delete/Backspace shortcut for selected notes, labels and stamps.
- Added undo restore for deleted shared notes, and kept permanent deletion limited to the GM.

## 0.2.0 — Canvas interactions and dynamic links

- Replaced the basic double-click creation with a right-click board menu for notes, Locations and labels.
- Added rectangle selection, middle-drag panning, wheel zoom, and four always-visible card connection handles.
- Links now follow the nearest card sides while a card is dragged; double-clicking a link removes it.
- Added the packaging and release workflow used by later versions.

## 0.1.0 — Initial shared corkboard journal

- First release: one shared corkboard canvas with note cards, Obsidian-style paragraph editing, per-paragraph locks arbitrated by the active GM, links and `[[wikilinks]]`, three card styles, quick switcher/search, trash and statistics.
- Included the encrypted GM vault for secret notes, hidden blocks/links and hints; English and Russian interfaces; and read-only behavior when no GM is connected. The vault, Location notes and paragraph model were later removed in 0.10.0.

## UI polish and fixes

- Card images are smaller and have rounded corners, so they take up less room on the board.
- The little pencil badge that shows someone is editing a note now sits in the top-right corner and no longer jumps when you hover.
- Link labels have a stronger outline, so they stay readable over busy backgrounds.
- The toolbar is grouped into clearer sections. New note, label, link, filters, theme, trash, and stats are easier to scan and each button has a proper tooltip.
- The search box no longer stretches across the whole toolbar on wide screens.

## Writing notes

- Note text now displays Markdown: headings, bold and italic text, lists, quotes, tables, code, links, images, and task checkboxes.
- Task checkboxes work. Click one to mark it done or not done, and the note saves the change.
- Typing an opening bracket, quote, or bold marker adds the matching closing character for you. Selected text can be wrapped the same way.
- Joining two paragraphs no longer throws away text that was typed but not saved yet.
- Before a hidden paragraph or secret note is made public, the confirmation now checks what is currently in the editor, including unsaved typing.

## Finding things and moving around

- The quick switcher now respects the author and note-style filters, not just the search text.
- Links between notes stay curved all the way to the card. They no longer snap into a straight line when two cards are close together.
- Session summaries in the statistics window now include every day up to the next session marker, not only the marker day itself.
- Links created by typing `[[Note]]` now count toward “links drawn” in the statistics.

## Reliability

- If one of the journal’s helper pages or containers goes missing, it is restored automatically the next time the world loads.
- When no GM is connected, the board clearly switches to read-only. Editing buttons are disabled, card and label changes are blocked, and anyone who tries a write gets a short warning instead of silence.
- Two GMs editing the secrets vault at the same time no longer silently overwrite each other’s work. Recent changes are kept and re-applied.
- The board re-checks itself when players connect or disconnect, so the read-only state and controls update without a reload.
- Long sessions are less likely to build up stale background work after repeated board redraws.
# 0.11.6 — exact board source assets

- Restore the supplied original 400px corner and use the exact 102×2048px rail and 2048px backing, without regenerated artwork.
- Compensate for the rail's half-resolution source to preserve its displayed thickness and alignment with corners.
- Composite the RGB corner's border-connected white matte transparently at render time; retain cast shadows and leave source files unchanged.
- Refresh cached texture URLs for the replacement assets. Board interaction and saved layout data are unchanged.

# 0.11.6 — restore the original frame/corner coordinate system

- Keep the original 8192px assembly reference: the 400px corner retains its original artwork scale, while the 2048px rail is restored by 4× before applying the common board scale.
- Match the rail's 27px opaque face to the original 108px frame/corner junction. Transparent shadow padding is not treated as wooden frame thickness.
- Keep the backing inset at the same world position and refresh the texture revision.

# 0.11.6 — native crops and physical-pixel camera limit

- Crop rail strips at native pixel density instead of stretching them along board edges or rebuilding an 8192px source plane. Use mirrored continuation only when an edge exceeds the available strip length.
- Keep backing texels 1:1. Limit shared rail decoration scale to 0.5–1; align the original corner arm to the rail face with the fixed 27/108 source ratio.
- Disable interpolation for exact native crops; retain high-quality filtering for reduced previews and corner artwork.
- Cap all camera paths at one world/image pixel per physical display pixel, compensating for Windows/browser DPI. An 8192px board spans 8192/1920 = 4.267 FHD screen widths at maximum zoom.

# 0.11.6 — reference-sized frame and seamless backing

- Match the reference proportions: the visible wooden frame is approximately 2% of the board's shorter side, with matching corner plates.
- Restore the original 400×8012 high-resolution rail losslessly from the supplied source archive; crop it along each edge, with only modest uniform decoration scaling.
- Prepare a periodic backing from the original texture using smooth overlap blending at its edges. Draw it as one wrapping pattern, removing mirrored folds and separately filtered tile seams.
- Preserve native backing texels outside the blended borders and avoid fractional-bound stretching. The physical 1:1 maximum camera zoom remains unchanged.

