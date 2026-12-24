# Undo and Redo

Journalinator has three independent scopes:

| Scope | Owns |
| --- | --- |
| Shared canvas | Your shared-board actions, including note creation/paste, trash/restore, geometry, visual boards, labels/stamps, pins, threads and stored board/object appearance |
| Private canvas | The same kinds of changes in the current owner-scoped workspace |
| Note text | Native text editing inside the focused note source field |

Canvas Undo/Redo never restores a note's Markdown, text revision, template slots, save receipts or text checkpoints. Undoing note creation moves the note to trash and retains its current text and identity for Redo. Pan, zoom, selection and creation-tool defaults do not create history steps. Global interface preferences, preset-library management, personal shared-background preferences and cross-user transfers are outside canvas history.

## Controls

The canvas buttons always target the displayed canvas. On a focused canvas, **Ctrl/Cmd+Z** undoes; **Ctrl/Cmd+Shift+Z** or **Ctrl/Cmd+Y** redoes. Textareas, editable text and form fields retain native editing shortcuts. An empty scope does nothing and never falls through to another scope. The inspector has no separate Undo/Redo controls. A cross-canvas Cut is intentionally two scope-local steps: the destination paste and the later source removal. Undoing either canvas affects only that canvas; duplicates after a source Undo are safe. Same-canvas Cut/move is one step in that canvas. Pin and thread colours follow each creator's live Foundry user colour, so changing a user's colour is not a canvas history step.

Successful canvas writes enter one chronological history for their scope. A mixed Delete selection queues all board-frame, note, link, pin and label writes under one gesture id, so one Undo restores the entire selection. Delete and Backspace use the same command. Links and attached pins/stamps belonging to trashed notes stay with their note graph for ordinary restoration as well. Native slider input/change events share a group, so one note/link slider gesture is one canvas adjustment. A new canvas action clears that scope's Redo branch. Text saves do not clear canvas Redo. The separate note version-history dialog remains text recovery, rather than an additional canvas Undo stack.

## Storage and concurrency

`scripts/canvas-history.mjs` stores up to 100 before/after deltas per history. It groups adjustments, serializes replays, retains rejected/failed entries for retry and records new changes after an in-flight replay finishes.

Shared history depends on the Main desk write mode:

- **Independent (default):** `scripts/direct-history.mjs` keeps a history on each user's own client for the writes that client confirmed. No GM is involved.
- **GM relay:** history is captured in `socket/transport.mjs` around the serialized GM dispatcher. The GM keeps a history per requester and resets it when the world or GM session changes.

Only successful changes are recorded, and a player cannot spend another player's history.

Private history is captured after successful owner-local `privateStore.save` calls and keyed by world, current user and workspace page. Replays use a fresh workspace snapshot, explicit revision guard and local note locks. They retain current text and text-history data. A page switch cannot retarget an already captured replay to a different workspace.

Both paths compare the affected stored values before applying a delta. A later conflicting change or another editor's lock refuses the whole replay instead of overwriting it. Unrelated later changes survive. Appearance values restore inheritance with an empty envelope where needed, while live envelope revisions increase and replay receipts are discarded. Shared multi-page failures attempt rollback before retaining the step for retry. Permanent trash deletion remains irreversible and discards history entries that could restore the deleted graph.

These histories are in memory. Independent shared history and private history are lost on client reload; GM-relay history is lost when the GM reloads or changes. They are separate from persisted note text snapshots.
