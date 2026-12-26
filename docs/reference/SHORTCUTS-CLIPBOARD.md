# Shortcuts, deletion and clipboard

Journalinator uses one scoped action model for the canvas. Toolbar controls and keyboard
dispatch invoke the same command implementation; a handled key press is consumed once and
never also reaches an old handler.

## Default shortcuts

| Shortcut | Action |
| --- | --- |
| Ctrl/Cmd+N | Create a new note under the pointer (when over a board) |
| Ctrl/Cmd+K | Search/jump on the active canvas |
| Ctrl/Cmd+C / X / V | Object clipboard on a focused canvas; native text editing in a field |
| V | Set the active canvas selection mode to All (existing plain `selection.all` default; ignored while typing in a field) |
| Ctrl/Cmd+Z | Active canvas Undo |
| Ctrl/Cmd+Shift+Z, Ctrl/Cmd+Y | Active canvas Redo |
| Delete, Backspace | Delete the complete current canvas selection |
| Enter | Edit the selected note |
| Escape | One highest-priority dismissal (see below) |
| Ctrl/Cmd+S | Flush/save the open note editor (unchanged) |

Every other registered toolbar action starts unbound. There are no single-letter tool
hotkeys; plain V is only the existing default for the `selection.all` selection-mode command.
A versioned binding editor exists behind `createBindingEditor()` for future work but
is not mounted, exposed in Foundry Settings, or reachable from a toolbar control.

Ctrl/Cmd+N creates an ordinary note immediately under the pointer when the pointer is over a
board; it never arms placement or opens a chooser. Off-board pointers show the board rule and
create nothing. The Note toolbar button and empty-board double-click use the same ordinary
note path. The old creation type/preset menus are dormant.

The Note, Link, Pin, Board and Laser tools stay armed until backed out. After placing a note,
the Note tool stays armed for the next click; the first content change (typing, pasting or
adding an image) quietly disarms it. With the Note tool armed and its freshly placed note
still blank, the first Escape disarms the tool and keeps the editor open. The Link tool stays
armed after each finished thread. Pressing the right mouse button does not cancel a tool:
releasing within the 5 px drag threshold is a right-click that backs out one step (an
unfinished thread or draft first, then the tool), while a right-drag pans the camera and
leaves the tool armed.

## Universal deletion

Delete and Backspace produce the same result for the same selection. Selected visual-board
frames are included alongside notes, links, removable/free pins and labels. A board frame
deletion removes only the frame; unselected notes, pins and labels inside it remain. A mixed
selection is one canvas Undo/Redo adjustment, including bulk deletes
of more than 100 affected threads. Permanent main pins still refuse deletion, and locks or
invalid members reject the plan before changes.

## Escape order

One Escape press performs at most one action. With the Note tool armed and its freshly placed
note still blank, Escape first disarms the Note tool and keeps the editor open. Otherwise:

1. Dismiss the innermost open Journalinator popup/dialog/menu.
2. Flush/save and close the open note editor; a failed save keeps its state.
3. Cancel an active pointer gesture (including an unfinished thread) and restore its
   uncommitted preview.
4. Deactivate the armed tool (note, link, pin, board or laser).
5. Clear the complete canvas selection, including boards, notes, labels, pins and links.
6. Leave the press to Foundry, which may close the foreground Journalinator window.

The note editor keeps its own save/cancel handling. Selection modes such as Notes, Pins,
Links or Boards only are a resting mode and are not turned off by Escape. Armed tools and
open menus consume Escape even when DOM focus has drifted outside the app; with nothing
pending, Escape still reaches Foundry.

## Clipboard

There is one note-and-pin clipboard for the current user and world. It survives switching
between the shared and private canvases and reopening Journalinator during the same page
session. The in-memory snapshot is persisted only in the owner tab's `sessionStorage`; a new
page session starts empty. Closing Journalinator downgrades a pending Cut to an ordinary Copy so
an old move can never delete anything later.

Supported objects are selected notes and explicitly selected free pins. Copying a note carries
its body, template, provenance, appearance, card geometry, anchors, attached labels/stamps and
every attached pin, including unused pins. Threads travel only when both actual endpoint owners
are included. Free pins travel only when explicitly selected; a connected free pin is never
pulled in automatically. Boards and loose labels are outside clipboard scope, and a mixed
selection containing them is rejected rather than partially copied.

Paste places the bundle at the last pointer point inside the destination canvas, or at the
visible centre when there is no valid point. Relative arrangement is preserved with one
translation and fresh ids. Repeated Paste offsets by 24 world pixels. A successful paste is one
destination Undo/Redo step; selecting the pasted notes/free pins is automatic, but the editor is
not opened.

Cut is separate from deletion. The source is only marked until destination persistence is
confirmed. Same-canvas Cut repositions the original ids and keeps external connections.
Cross-canvas Cut copies first and then removes the source as a separate source-canvas action, so
the two canvases retain independent Undo/Redo histories. A changed, locked or missing source
refuses the move; a failed source cleanup leaves both copies and reports it.

Shared destinations confirm each write locally and keep operation receipts; the player's own client writes without a connected GM. Private destinations use one owner-local revision-checked workspace save. A timed-out or uncertain destination is never blindly retried, and its source is never removed unless the destination is confirmed.

## Chat references

Copying shared notes also writes public reference tokens such as
`@Journalinator[<noteId>]` as plain text. Pasting that clipboard into the Foundry v14 chat
editor inserts those tokens at the caret through a narrow ProseMirror transaction. It does not
send the message, create a chat message, or change the current public/whisper mode. Submitted
tokens render as escaped, clickable labels that open the live shared note; legacy **To chat**
links still work under their original message-flag validation.

Private-origin and pin-only text is an opaque marker. It is rejected by chat instead of leaking
a body or pasting marker junk. Cutting shared notes to chat never removes the source or consumes
the pending move. A later completed move can make an older token reference unavailable; old
messages are not rewritten.

## Verification boundary

The offline Node/jsdom suites cover binding normalization and dispatch, hidden editor behavior,
mixed board deletion and Undo, Escape ordering, clipboard graph packing/import, confirmed shared
paste/move/remove and chat token rendering/ProseMirror insertion transactions. They are not a
live Foundry session. Actual Electron/browser Ctrl/Cmd+N interception, Foundry keyboard-manager
propagation and the real v14 chat ProseMirror DOM still require live verification.
