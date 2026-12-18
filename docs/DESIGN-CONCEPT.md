# Journalinator · One desk, many boards

**Product decisions through 18 December 2026** · Branch `funny-branch` · Round 12 in progress

Read this first, then the [roadmap](ROADMAP.md) for what exists, what to build and how to verify it. This document records Riv's decisions. Archived investigations describe earlier options. Where they differ, these decisions win. Final interface design has its own future specification.

## What a player experiences

You open Journalinator and see one named corkboard, almost filling the window. A little desk shows around its edges. You can start writing immediately. Zoom out and there is room to arrange more boards. Travel between them by panning and zooming. Keep the same camera when drawing a thread between two boards.

Two equally important ways to use the desk are grouping by subject (Characters, Locations, Quests) and grouping by story arc (Sandpoint, Magnimar, the next town). They can coexist. A character on Characters can connect to a location on Sandpoint. When the party leaves town, players can take selected notes with them and keep the connections back to Sandpoint.

The desk is the background and the space between boards. Each shared or private workspace has one continuous desk and one camera. Boards are finite, flat, movable surfaces. There is no nesting, mandatory grid, separate board window or per-board camera. Preserve existing coordinate limits for now. Players should experience plenty of room without needing to manage technical boundaries.

## Collaboration and data

GM-less editing is the sole development target for shared work. Ordinary players must be able to collaborate without an active GM. Private workspaces and the code they share with GM-less editing remain fully supported.

GM-coordinated editing (relay) is frozen. Leave it selectable during validation, with no promise of feature parity or reliable fallback. Remove it separately after Round 12D proves GM-less editing and recovery in real multiplayer play. The one-time GM permission setup remains a separate concern.

Build for fresh data. There is no legacy journal to preserve and no migration or backward compatibility requirement. Recovery still matters for interrupted saves and concurrent edits in the new design.

## What belongs where

| Element | Rule |
| --- | --- |
| Board | Lives on the desk. Has a stable ID, persistent editable name, position, dimensions and creator. Names are a core feature from the start. |
| Note | Belongs to exactly one board. The actual main pin must land on its cork. |
| Loose pin or loose label | Belongs to exactly one board. Its placement point must land on cork. |
| Attached pin, label or stamp | Follows its note. It has no separate board assignment. |
| Thread | Connects endpoints anywhere in the workspace. It may cross frames and empty desk. Keep bend points independent of board membership. |

Board membership describes location. It gives no extra permission over a note. Keep the existing shared and private access rules. Within one workspace, keep item IDs and connections when moving between boards. Transfers between shared and private workspaces still follow the existing copy, permission and link rules.

## How placement works

**The main pin is permanent and always enabled.** The point the player sees is the point the program saves and checks. Retire the disable control and associated disable-only routing machinery. Keep minor pins, threads, ordinary merging and conversion. Manual width changes, tilt, auto-sizing, late fonts and image loads must never make the visible pin disagree with the saved point. Typing a longer note must remain safe.

**Only cork accepts an attachment.** Paper may extend past the frame, across the desk or over another board. A note remains on its original board until its main pin lands on another board's cork. Overhang has no effect on membership. A pin on the wood or bare desk is an invalid drop.

**Boards cannot overlap.** Include the outer frames when checking collisions. During a drag a board may pass over another. Show an invalid preview and reject an overlapping drop, returning to the last valid position. Leave neighboring boards untouched. Check creation and resizing too. Keep frames available as move and resize handles.

**Move contents together.** Moving a board translates its members once, including main pins, loose pins and labels. Shrinking stops before any member's attachment would leave the cork. Only empty boards may be deleted. No implicit deletion or reassignment of their contents. An occupied board cannot be made empty by hiding pins or moving a frame over its contents.

**A failed gesture preserves the player's work.** Check all final attachment points before applying a group drop, including groups spanning boards. Reject the whole gesture if a participant is locked or has no valid destination. Preserve text, clipboard contents, pending offers and trash entries when a destination is missing. Ask for a valid board or point. Keep damaged items visible, searchable and recoverable.

No per-board note, pin or label quotas. The existing limit on the number of boards is a separate implementation constraint. Changing it needs a deliberate review of both creation and loading.

## Opening and navigation

- Create one usable, named board on a fresh desk. Give it consistent world dimensions for all clients. Fit the camera to the available window on first open, leaving a narrow desk margin. Avoid an empty setup screen.
- Remember each player's last view on close and restore it on reopen. Keep shared and private views separate. A player moving their camera must never move another player's view. If the saved view becomes unusable, focus an existing board or the overview.
- Support focusing a named board, seeing the entire desk and jumping to an individual note. An empty board must be reachable. Keep search workspace-wide.
- Board creation should make surrounding desk space easy to discover. The proposed flow zooms out to place a board, then focuses the new board. Keep ordinary cross-board work possible without forced camera jumps.

## Interface work comes later

Temporary plain controls are welcome during core development. A text label, rename dialog, board dropdown, focus button and simple valid/invalid outlines are enough. Keep business rules independent of these controls. Support English and Russian. Keep both Fantasy and Standard usable.

The leading navigation idea is a small schematic map whose tiles reflect board positions and proportions. Selecting a tile would focus its board. Explore highlighting the current view, identifying boards by name and hiding the map when it adds little. This is a navigation aid over a continuous desk. **Tile styling, automatic focus triggers, nameplates, animation and final controls remain proposals.** Specify and review them together before polished UI work. Board customization is a later priority. Do not build speculative settings now.

## Round 11 implementation notes

The current provisional first board is 1200 × 900 world units. The visible inner edge of the wooden frame determines the cork inset (108 texture units at the board beam scale). Boards may touch at outer edges. Duplicate names remain legal and the temporary label appends an ID prefix when needed. The stored board name remains unchanged. An empty last board can be removed intentionally; fresh page creation is what creates the initial board. Every player may create, rename, move, resize and delete an empty shared board, including the GM-created default, regardless of creator. Only deletion requires an empty board. The creator ID remains metadata. A private board follows its current workspace owner, including after reassignment. Existing workspace write access, note locks and note rights still apply.

## Decisions still open

The following are starting suggestions for review, not approved constraints.

| Question | Suggested starting point |
| --- | --- |
| Can outer frames touch? | Allow edge contact, forbid shared area. Derive the cork inset from the existing artwork. Test shared edges and zoom. |
| What if the last empty board is removed? | Keep Create Board reachable on an empty desk. Distinguish deliberate removal from a fresh install. |
| Who renames a board, and can names repeat? | Approved: every player manages shared boards; private boards follow the current workspace owner. Use IDs for identity, escape displayed names and handle duplicate names in navigation. |
| How large is the first board? | Test readable notes and a narrow desk margin on the laptop and a larger display. Tune camera fit before changing shared dimensions. |

## Performance intent

Keep small journals simple. Large journals should respond well whether players spread notes across towns or crowd one thematic board. A fast pan, zoom or search jump should not leave blank destinations. Preserve editing, selections and visible threads even when their endpoints are outside the view. Overhanging paper may be visible when its board is off-screen. Skipping entire boards solely by their frame bounds would be incorrect.

Membership can avoid repeated searches for owners. It cannot by itself reduce the number of cards created on opening. Measure before adding complexity. Rendering strategies, thresholds, memory budgets and any quality changes require separate evidence and review.
