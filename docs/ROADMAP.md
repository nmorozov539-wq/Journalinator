# Journalinator · Coordinator handoff

**16 December 2026 · Round 11 checkpoint complete; Round 12 is next.** Read the [design concept](DESIGN-CONCEPT.md) first. It records the product decisions. This roadmap proposes how to deliver them. Keep these two files current as work lands.

## Start here

1. Work in `/home/Riv/Projects/fvtt-journalinator` on `funny-branch`. Check `git status -sb` and `git log -5 --oneline`. The branch starts at `ee425ad` on `feature/gm-independent-journal`, the known Round 9 checkpoint. Keep that branch available for playtesting. No desk implementation landed in this handoff.
2. Preserve unrelated work. At handoff, `tools/lab/run-gm-free.mjs` had a pre-existing, uncommitted lab change. Inspect its diff before using it. Stage only work you own. No release, merge, push or live data changes are part of this plan.
3. **The local Foundry installation links directly to the checkout.** The `fvtt` alias uses `/home/Riv/foundry-v14-data`. Its module link follows branch changes in this directory. Keep incomplete code out of actual play. Verify the served build before a session. Use a disposable lab, synthetic notes and a separate data path and port for tests. The user's usual port is 30001.
4. Read the [Round 10 source audit](archive/pre-desk/GM-OFFLINE-ROUND-10-BOARD-AUDIT.md) for precise file paths and failure cases. Its suggestions allowing overlap, disabled main pins, the entire board rectangle as a target and a blank first desk were superseded. The visible main pin, cork boundary, board names and initial board are mandatory.
5. Continue Round 11 below. Agree on any unresolved behavior that affects the stage before hard-coding it. Keep core work functional and visually plain. Reserve final UI decisions for the separate specification.

Riv prefers simple explanations, scoped work on a development branch and measurements on the local laptop. If delegating, give each worker a bounded task and retry budget, request local commits, test evidence, known gaps and a short report back. Avoid repeating a full live matrix to investigate one failure. Summarize progress here instead of accumulating competing active plans.

## Development priority

GM-less shared editing is the primary path. Test each shared feature with ordinary players and no active GM. Keep relay working during validation. Retire it separately after successful multiplayer and recovery tests and confirmation from actual play. Review initial permission setup independently of relay removal.

## Baseline inherited from the GM-less branch

| Area | Already present | Limits to preserve or investigate |
| --- | --- | --- |
| Foundry v14 shared editing | Independent mode defaults on fresh installs (`f1bce14`). A GM signs in once and waits for permission setup. Saved choices persist. Older worlds without a choice get a prompt. GM relay remains available. | Independent mode grants players owner access to the shared journal, including deletion. Keep the warning, permission snapshot and rollback. No new GM queue for ordinary edits. |
| Collaboration | Cooperative one-editor-per-note coordination (`a2545fb`), named indicator, 5 s heartbeat, 15 s expiry. Reading and movement remain possible. Destructive operations are blocked during edits. | Severe delay or partition can still allow competing edits. Preserve revision checks, saved drafts and recovery. Last move wins for genuinely concurrent moves. |
| Existing boards | Movable, resizable visual frames, spatial membership inference, free desk placement, existing board artwork and one camera per workspace. | Current overlap can silently change which board moves a note. No required stored membership, permanent-pin rule, named board workflow or cork-only enforcement yet. |
| Other workflows | Shared and private journals, pins, labels, links, Find, clipboard, transfers, trash and history exist. | Private UI access and existing write restrictions stay in place. Riv accepts the current privacy model. No encryption project. Direct board undo and mixed operations need work. |
| Rendering | Round 9 (`3e5aed7`) added cached bitmaps with PNG fallback, scoped sizing and selection updates, and viewport size caching. | Still mounts all cards. No board virtualization, adaptive detail or finished minimap. Membership alone does not deliver those gains. |

Round 9 reported 210 passing automated tests. Round 10 was a read-only audit with 16 focused test files and an in-memory probe. Neither proves the new rules work. Earlier evidence includes [permission rollback](archive/pre-desk/GM-OFFLINE-ROUND-5-REPORT.md), [two-player races](archive/pre-desk/GM-OFFLINE-ROUND-6-REPORT.md) and [cooperative editing](archive/pre-desk/GM-OFFLINE-ROUND-7-REPORT.md). The previous copied PF2e fixture had a mismatched world ID in its backup. Use a clean fixture and verify identity.

## Proposed order of work

### Round 11 · Names, membership and geometry — checkpoint complete

**First checkpoint (`4905a7e`).** Both sizing modes and board point checks now use the same main pin. A missing origin is calculated from stored geometry. Sizing requests omit unchanged positions, and cancelled resizes restore the saved layout. The 16-file baseline, syntax check and full suite (210 files) passed. After final cancellation cleanup, syntax and 10 focused files passed again. Tests simulated height changes and a GM-less move followed by a resize. Real client font/image loading and simultaneous edits still need lab verification.

**Round 11 implementation checkpoint (16 December 2026).** Shared and private layouts now persist board names and optional layout-local `boardId` fields on cards, loose pins and loose labels; private normalization retains them in trash. The planner uses saved membership instead of spatial inference. It checks cork attachment points, outer-frame collisions, occupied deletion, shrink and stale members. New shared layout pages and private pages start with one 1200 × 900 named board; repeat opens reuse the page. Basic EN/RU board labels, naming and renaming prompts, duplicate-name ID suffixes and invalid outlines are in place. The main pin resolves as permanent; disable requests and merges that consume it are rejected. The original sizing geometry checkpoint is unchanged.

**Gate evidence.** Focused board, store, direct, UI and pin tests passed, including synthetic round trips through private save/reload/trash and a JSON backup/restore projection. `npm run check` passed and `npm test` passed all 210 test files (zero failures). No live Foundry session or live data was used.

**Still for Round 12.** Item creation, transfer, clipboard, trash restore, mixed gesture and undo writers do not yet assign or validate `boardId` at final placement. Do not treat the board planner as full placement enforcement. Concurrent distinct clients still have no conditional layout write, so races can leave an invalid member for repair. Real multi-client joins, client font/image loading, and the served Foundry build remain unverified. Keep relay available.

**Provisional choices used here.** Outer frames may touch but not share area; the cork inset follows the visible inner edge of the wooden frame (108 texture units at beam scale). Any player may manage shared boards, including the GM-created default; private boards follow the current owner. Creator metadata, duplicate names identified by stable IDs, and intentional last-board removal are retained. The first board is 1200 × 900 world units. The final naming and management UI remains a product decision.

**Round 11B correction checkpoint (16 December 2026).** The planner now uses the visible wood frame hit width for cork placement across board sizes. Shared board management is available to every player regardless of creator, including the default board; only empty boards may be deleted. Private board actions verify the current workspace owner at preview and save. Private creation reserves a distinct 16-character page ID after detach or reassignment, preserving prior workspaces. Independent synthetic clients with separate caches and queues converged on one shared or private page after duplicate creation and delayed visibility. The obsolete main-pin toggle, redistribution and undo paths were removed; ordinary minor merges, link endpoints, conversion and undo remain covered. Focused tests cover direct GM-offline and relay management, private owner isolation, frame edges/corners, write failures preserving unrelated updates, limits, locks, dispatch, merge and undo.

**Round 11B gate.** `npm run check` passed and `npm test` passed all 211 test files (zero failures) after the correction pass.

**Round 11B evidence limits.** The independent-client harness uses shared synthetic persistence in one process; it does not simulate Foundry's network, document hooks or a live multiplayer world. Foundry has no conditional keyed layout update. Same-member concurrent writes remain last-writer-wins and could leave a stale or invalid member. Full live placement enforcement remains off until Round 12. Real client joins, ownership synchronization and served asset rendering remain unverified.

**Round goal.** Add a shared, testable placement planner and round-trip its data through both stores. Demonstrate a named default board, rename, and the same visible main pin under manual and automatic sizing. Keep partially converted writers off the live path until Round 12 closes the gaps.

- Extend `scripts/visual-boards.mjs` and `scripts/data/layout-model.mjs`. Preserve the flat `layout.subBoards` map, existing world coordinates and keyed writes. Store a board name and a layout-local `boardId` per live card, free pin and free label. Keep IDs stable across renames. No persistent child lists or separate Foundry documents. The laser's workspace identifier has a different scope.
- Update `normalizeBoards` and `scripts/store/private-store/workspace.mjs`, including private trash. Test save, reload, normalization, backup and restore. Attached items follow their note. Keep those fields optional in storage where necessary for attached items and repair. Require valid membership on final live placement.
- Establish one source of truth for the visible top-center main pin after rotation. Trace `scripts/app/canvas/sizing.mjs`, editor resizing, anchors and save patches. Use stable world geometry independent of client fonts. Cover auto/manual switching, tilt, growth, images, negative coordinates and missing origins. Retire pin disabling without breaking link endpoints.
- Share checks for outer-frame collisions, cork containment, changed members, move, resize and delete. Use the same calculations for previews and commits. Reject stale or unknown targets. Detect invalid members by ID even outside the frame. Test edges, corners, gaps, non-finite values and intentional overhang onto a neighboring board.
- Create the default board once per fresh workspace, safely across simultaneous joins. Use the existing authority and save paths. Add basic create/rename functions and temporary controls. Avoid creating a new board on every open.

**Pass condition.** Both stores retain names and membership. All clients agree on the pin. A board cannot capture a note by moving under it. A saved unrelated note never changes as a side effect of normalization.

### Round 12 · Apply rules to every operation and protect recovery

Review in four steps. Keep enforcement off until all four pass.

**Round 12A implementation checkpoint (16 December 2026).** Card-led and pin-led drags now submit one confirmed mixed motion across direct shared, relay and private stores. The pure motion planner checks the visible main-pin or loose-item cork point, current owner and expected starting geometry, then changes coordinates, card origin and any crossed `boardId` in one scoped layout update or private revision-checked save. Attached pins and labels remain attached; loose labels use the same motion path. Board gestures carry expected board geometry, member IDs and positions, so known stale moves or resizes refuse before writing. Board move previews include loose labels. Mixed Delete preflights occupied boards before optimistic removal or sibling tasks. Cancellation and rejected motion clear previews; dependent route choices wait for confirmed success. A pan that loses capture keeps its last view.

**12A evidence and gate.** Synthetic tests cover rotated pin placement, frame rejection, cross-board card/pin groups, stale positions and membership, locked members, assigned private saves, a GM-offline ordinary-player keyed update, relay dispatch and a failed relay write that preserves an unrelated board edit. The 17-file focused gate passed, `npm run check` passed, and `npm test` passed all 212 files after the gesture corrections. A final seven-file focused run and the added relay test also passed. No live Foundry world or player session was touched. The pre-existing dirty `tools/lab/run-gm-free.mjs` remains outside this work.

**12A scope boundary.** New creation and recovery writers still store optional or empty membership, so an unassigned item may move without automatic adoption. Full placement enforcement remains off until 12A–D pass. Creation, clipboard, transfers, restore and broad undo/recovery belong to 12B–D. Foundry still has no conditional keyed layout update across independent clients; a race after the final local check can leave a stale or invalid member. Mixed deletion preflights boards but the existing note, pin, label and link writes are separate operations; transaction and recovery behavior remains for 12C–D. Real multiplayer join, reconnect, served assets and font/image timing are unverified. Keep relay enabled. No final UI or camera changes are included.

**Round 12A.1 review correction (17 December 2026).** Ordinary standalone loose pin drops now use the same confirmed `layoutMotion` planner as mixed groups. Attached pin conversion and merging retain their existing route. Card-led and pin-led groups use one world-space release delta for every member, including when pointerup differs from the last pointermove or the camera is zoomed. A refused, cancelled, timed-out or delayed gesture reconciles the touched card, loose label and pin previews from the current canvas layout; generation tokens prevent an older reply repainting a newer gesture. Lost pointer capture cancels card and loose-label gestures for the owning pointer. Relay `layoutMotion` participates in one scoped canvas history step, including origins and board membership.

**12A.1 evidence and limits.** A synthetic end-to-end `JournalApp` test drives real pointer events through production callbacks, direct transport and keyed persistence with an ordinary player and no active GM. It covers card-led and pin-led cross-board groups, zoom and pointerup deltas, standalone loose pins, frame refusal with zero writes, rendered positions after refresh and preserved pin-link IDs. Focused gesture, relay history, direct board, private UI and pin transition tests pass; relay undo/redo restores the full mixed motion and a refused motion adds no history step. `npm run check` passed and `npm test` passed all 213 files. Independent clients, Foundry network timing and true concurrent document updates remain for 12D. The current canvas is the reconciliation source after an uncertain result; a late network update still needs the ordinary document refresh. Full placement enforcement remains off and 12B–D remain next.

**Round 12A.2 preview correction (17 December 2026).** An invalid loose-label drop restores the current saved position immediately while its pointer gesture still owns the label. Delayed motion replies reconcile each participant separately: an unrelated active gesture no longer blocks cleanup, while a newer gesture touching the same card, pin or label keeps its preview. Submitted-motion revision tokens continue to protect later writes. Pointer tests cover assigned label refusal on wood with zero writes, peer changes during an unrelated label drag, partial overlap with a newer pin drag, and same-item late-reply protection. Eight focused files passed, `npm run check` passed and `npm test` passed all 213 files. Reconciliation still reads the latest layout known to the canvas; 12D must validate delayed network refresh and cross-client races before placement enforcement is enabled.

1. **12A** — Board and item gestures, mixed moves, resize, deletion and cancellation.
2. **12B** — Creation, duplicate, clipboard, transfers and publication.
3. **12C** — Trash, undo/redo, failed writes and repair.
4. **12D** — Conflicting writes, reconnects and integration across stores.

- Wire the planner into shared direct, GM relay and private writes. Update the scoped patch allowlist. Check permissions, participants, locks, IDs, origin and current positions at commit. Consolidate mixed note/pin drag writes and the four free-spot searches identified by the audit. Keep real spatial tests for new placements, selection, sizing and hit testing.
- Cover board creation, moves, resizing, empty-only deletion, individual and group drops, attach/detach, conversion, search creation, duplicate/paste offsets, cut, publish, incoming transfers, private copies, trash restore and undo/redo. Reuse receipts and preserve the source on partial failure. Avoid unbounded fallback placement on the desk.
- Validate a whole proposed move before any write. Apply one keyed layout update or one revision-checked private save where possible. Update x/y, origin and membership together. Capture ownership and affected member sets for direct history. A delayed save must not overwrite newer geometry. Never roll back an entire layout over peer changes.
- Test simultaneous board move vs note transfer, resize/delete vs incoming placement, two competing board placements, stale undo and failures between page and layout writes. Recheck incoming changes. Local checks cannot guarantee atomic peer writes. Keep mismatches visible, searchable and repairable. Preserve shared locks, links, edit drafts and unrelated changes.

**Pass condition.** Test both orderings of conflicting writes with two separate players and no GM, plus relay and private regressions. Reopen both clients. Verify settled state, no lost body, duplicate or stranded invisible item, and no broken link. State any remaining race explicitly before enabling enforcement.

### Round 13 · Camera and navigation functions

Reuse `scripts/app/canvas/viewport.mjs`. Persist position and zoom locally per player, world and workspace. Fit the default board on first open, restore the previous view afterward, and recover if the last view becomes unusable. Provide fit-board, fit-all, focus-note and board enumeration by name and ID. Include empty boards and overhanging paper. Test actual window sizes, two users, shared/private switching, distant search and close/reopen. Plain controls suffice. Do not design the minimap or animations here.

### Round 14 · Reduce unnecessary rendering

Profile first. Keep small journals cheap. Prototype excluding distant boards and then individual cards inside large visible boards where measurements justify it. Include a buffer for rapid panning, conservative bounds for overhang, active editors, Find, group selection, off-screen endpoints and threads crossing the viewport. Keep geometry available without mounted cards. Check cache eviction, rapid changes of direction and updates to unseen notes. Keep the current rendering path available for comparison. No unapproved visual degradation.

### Round 15 · Technical validation before visual design

Repeat realistic cases on the laptop, including 15–30 visible notes, 100–300 total across thematic and town boards, a busy investigation board, Fit All, images, threads, rapid navigation and reconnects. Include simultaneous users, save recovery and a longer memory check. Separate a synthetic run from a real PF2e scene with hardware acceleration. Record sample counts, median and range, largest stalls, mounted cards, geometry passes and memory after repeated visits. Report what remains untested.

The [Round 8 baseline](archive/pre-desk/GM-OFFLINE-ROUND-8-PERFORMANCE.md) and [Round 9 measurements](archive/pre-desk/GM-OFFLINE-ROUND-9-PERFORMANCE.md) used synthetic Foundry with scene rendering disabled. At 360 notes and nine visible during jumps, final Round 9 first visits took 943 and 1,039 ms for artwork. Cached A/B switches took 339–429 ms. Opening artwork varied from 3.85 to 6.81 s. Time to a usable card differs from time to complete artwork. Treat <1 s first visit, <200 ms cached and <2 s opening as aspirations. Riv accepts a slower first open once per session. Prioritize smooth use and fast return visits.

### Later · UI/UX specification, visual implementation, customization

After core validation, prepare a separate UI/UX specification with Riv. Review the desk, board frames, names and nameplates, navigation map, focus and camera gestures, placement feedback, first launch and error handling. Cover Fantasy and Standard, English and Russian, small windows and keyboard access. Agree on mockups and interactions before replacing temporary controls. Repeat performance and regression checks after visual work. Board customization is deferred. Do not add a customization framework during core development.

## Data and verification practices

Use fresh disposable workspaces. No legacy migration, compatibility layer or one-off assignment is required. Test backup and restore with newly created records. Exercise partial writes and repair with synthetic fixtures. Do not modify live data.

Run focused tests while iterating, then `npm run check` and `npm test` before handoff. Use the audit's focused command for the initial baseline. Keep test evidence separate from production files. For each stage record commit IDs, changed behavior, tests, limitations and the next step. Avoid silently treating a proposed feature as shipped.

Current reference guides cover [appearance](reference/APPEARANCE-API.md), [shortcuts and clipboard](reference/SHORTCUTS-CLIPBOARD.md) and [undo](reference/UNDO-REDO.md). Historical reports and old worker prompts live in `docs/archive/`. Archived instructions are historical evidence only. The package script excludes that archive, so consult it from the source checkout.
