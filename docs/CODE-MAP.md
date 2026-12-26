# Journalinator code map

Start with **which desk**, **what changed** and **where it stopped**. Both desks use the same canvas. A gesture that looks identical on screen can write to a shared layout page or to a player's private workspace.

[Entry points](#entry-points) · [Task index](#task-index) · [Saves](#trace-a-note-save) · [Permissions](#permissions-and-multiplayer) · [Undo](#undo-and-recovery) · [Checks](#running-checks)

## Entry points

- [module.json](../module.json) declares Foundry document types, languages and CSS load order. [init.mjs](../scripts/init.mjs) registers models and settings on `init`, runs setup on `ready` and opens the window through `openJournalApp`.
- [JournalApp](../scripts/app/journal-app.mjs) connects the shell, controllers and canvas callbacks. Search it for the callback name, such as `onMoveCard`, to find the handoff from a gesture to a command. [PrivateWorkspace](../scripts/app/private-workspace.mjs) wires the private equivalents.
- [JournalCanvas](../scripts/app/canvas.mjs) composes the drawing and input controllers. For a change that persisted but never appeared, follow the Foundry page hook through [document routing](../scripts/app/journal-app/document-router.mjs) and [render scheduling](../scripts/app/journal-app/render-scheduler.mjs). Check whether the app refreshed one card, queued a board frame or deferred a shell render during editing.

## Task index

Test names below omit `tests/` and `.test.mjs`. For example, run `node --test tests/direct-undo.test.mjs` for `direct-undo`.

| If you are changing… | Start here | Focused tests |
| --- | --- | --- |
| Window, toolbar or popover dismissal | [Shell markup](../scripts/app/journal-app/shell.mjs), [topbar events](../scripts/app/journal-app/topbar.mjs), [UI helpers](../scripts/app/ui-primitives.mjs), [Escape order](../scripts/app/journal-app/escape.mjs) | `round41-ui-primitives`, `ui-smoke` |
| Shortcuts or search | [Action definitions](../scripts/app/journal-app/actions.mjs), [key dispatch](../scripts/app/actions/dispatcher.mjs), [search controller](../scripts/app/journal-app/search.mjs), [note matching](../scripts/app/note-search.mjs) | `action-keybindings`, `app-search` |
| Selection, drag or inspector state | [Pointer input](../scripts/app/canvas/input.mjs) → [selection transitions](../scripts/app/canvas/selection.mjs) → [right inspector](../scripts/app/canvas/right-inspector.mjs) and [note controls](../scripts/app/selection-bar.mjs) | `canvas-selection-transitions`, `canvas-gesture-cancel` |
| Slow or stale rendering | [Card updates](../scripts/app/canvas/cards.mjs), [position-only changes](../scripts/layout-position-change.mjs), [measurement](../scripts/sizing/measure.mjs), [render scheduling](../scripts/app/journal-app/render-scheduler.mjs) | `round43-app-controllers`, `canvas-cards-sizing` |
| Zoom, map or saved camera | [Viewport](../scripts/app/canvas/viewport.mjs), [board navigation](../scripts/app/journal-app/board-navigation.mjs), [travel](../scripts/app/canvas/camera-travel.mjs), [shared camera scope](../scripts/app/journal-app/shared-camera.mjs) | `camera-memory`, `board-navigation` |
| Board bounds or card movement | [Placement rules](../scripts/visual-boards.mjs), [shared card writes](../scripts/socket/handlers/cards.mjs), [board changes](../scripts/socket/handlers/visual-boards.mjs), [private layout](../scripts/app/private-workspace/layout.mjs) | `direct-board-guard`, `direct-membership-guard`, `direct-motion-guard` |
| Note creation or trash | [Creation controller](../scripts/app/journal-app/creation.mjs), [createV2NotePage](../scripts/socket/handlers/notes.mjs), [shared trash and restore](../scripts/socket/direct-notes.mjs), [private note actions](../scripts/app/private-workspace/notes.mjs) | `creation-ui`, `direct-creation-offboard`, `direct-trash-integration` |
| Markdown, captions or images | [Parse and render](../scripts/document/index.mjs), [source surface](../scripts/editor/source-surface.mjs), [image editing](../scripts/editor/image-editor.mjs), [captions](../scripts/editor/image-caption.mjs), [token art](../scripts/token-picker.mjs) | `document-parser`, `image-editor`, `token-picker` |
| Pins, threads or routes | [Pin gestures](../scripts/app/canvas/pins.mjs), [shared pin writes](../scripts/socket/direct-pins.mjs), [keyed links](../scripts/board/link-store.mjs), [link plans](../scripts/board/link-write.mjs), [routes](../scripts/socket/handlers/routes.mjs) | `direct-pins`, `direct-links`, `canvas-links-routes` |
| Copy, Cut, Paste or chat links | [Native events](../scripts/app/journal-app/clipboard.mjs), [clipboard state](../scripts/clipboard-service.mjs), [pure plans](../scripts/socket/handlers/clipboard-plan.mjs), [ordered writes](../scripts/socket/handlers/clipboard.mjs), [chat](../scripts/chat.mjs) | `round40-native-clipboard`, `clipboard-confirmed`, `clipboard-session-retry` |
| Send, Inbox or Publish | [Send panel](../scripts/app/journal-app/transfers.mjs), [private offers](../scripts/socket/direct-transfers.mjs), [delivery](../scripts/store/private-store/direct-delivery.mjs), [shared publication](../scripts/socket/handlers/transfers.mjs) | `direct-transfers`, `direct-transfer-ui`, `direct-transfer-recovery` |
| Appearance or presets | [UI bridge](../scripts/app/journal-app/appearance-bridge.mjs), [target and preset operations](../scripts/app/journal-app/appearance-engine.mjs), [runtime and adapters](../scripts/appearance/runtime.mjs), [shared writes](../scripts/appearance/direct-shared.mjs) | `round45-customization-engine`, `round45-dormant-customization` |
| Styles or translated copy | Check [stylesheets](../styles/journal/) in manifest order. Follow [translation lookup](../scripts/i18n.mjs) to [English](../lang/en.json) and [Russian](../lang/ru.json). | `css-split`, `ui-smoke` |

### A worked example — a card snaps back

1. Check the selection and coordinates in [input](../scripts/app/canvas/input.mjs). Start at `onLayoutMotion` even for one card. The drag handler falls back to `onMoveCard` or `onMoveCards` when the host lacks that callback.
2. On Main, follow `layoutMotion` through [dispatchDirect](../scripts/socket/direct.mjs) to [handleDirectLayoutMotion](../scripts/socket/handlers/visual-boards.mjs). Check permission, placement and the [membership reservation](../scripts/socket/direct-membership.mjs) before changing the drag preview. On a private desk, check the [workspace save result](../scripts/app/private-workspace/persistence.mjs) and [snapshot revision](../scripts/app/private-workspace/snapshot.mjs).
3. If the stored position is correct, follow the refresh path under [Entry points](#entry-points). Reproduce with `layout-motion-gesture-integration` and `ui-refresh`.

## Trace a note save

[NoteEditor](../scripts/app/editor.mjs) owns the mounted editor. [NoteEditorSession](../scripts/editor/session.mjs) owns autosave, previews, acknowledgements and recovery timing. Choose the transport according to the desk.

**Main desk.** [The socket adapter](../scripts/editor/socket-transport.mjs) sends `saveNoteBody` through [requestEditReply](../scripts/socket/transport.mjs). The [local dispatcher](../scripts/socket/direct.mjs) calls [handleDirectSave](../scripts/socket/direct-editor.mjs). Check the lease, expected revision, save receipt and any [conflicting claims](../scripts/editor/save-claims.mjs). A preview alone does not confirm a save.

**Private desk.** [PrivateNoteEditor](../scripts/app/private-editor.mjs) binds the editor to a workspace page and a [local coordinator](../scripts/private/private-session/coordinator.mjs). Its [private transport](../scripts/private/private-session/transport.mjs) calls [privateStore.save](../scripts/store/private-store.mjs) with the expected workspace revision. A failed save can veto closing. If the workspace is reassigned, release the old lock and retain the [local draft](../scripts/editor/drafts.mjs). Never apply a delayed result to the replacement desk.

**Read path.** [Containers](../scripts/store/containers.mjs) records the journal and page IDs. [notesStore](../scripts/store/notes-store.mjs) reads [note content](../scripts/data/note-model.mjs) separately from [card geometry](../scripts/data/layout-model.mjs). Resolve the [desk binding](../scripts/store/desk-binding.mjs) because the layout can have a separate parent. Keep reads free of migrations and respect the [schema guard](../scripts/store/schema-guard.mjs).

Run `editor-session`, `direct-editor`, `direct-recovery`, `round44-editor-lifecycle`, `round46-private-snapshot` and `round47-private-loss` as relevant.

## Permissions and multiplayer

Independent editing is the only shared write path. [socket.mjs](../scripts/socket.mjs) binds the local dispatcher. [Transport](../scripts/socket/transport.mjs) also handles peer events and a small set of GM administration commands. A socket import alone tells you little about who writes the document.

| Operation | Authority and rules | Focused tests |
| --- | --- | --- |
| Enable or revoke Main desk editing | The active GM maintains ownership. [Permission setup](../scripts/store/direct-permissions.mjs) records the previous grants and restores them on revoke. Check `allowPlayersEditMainDesk` and `directModeWritable`. | `write-mode-setup`, `direct-permissions` |
| Change shared objects | The current client applies narrow updates. Preserve [board reservations](../scripts/socket/direct-board-guard.mjs), fresh reads and conflict checks. A peer can change unrelated keys while a write is pending. | `direct-contention`, `direct-write-safety` |
| Provision or reassign a private desk | [Provisioning](../scripts/store/private-store/provisioning.mjs) validates the GM-controlled parent registry. [Private admin](../scripts/socket/private-admin.mjs) forwards only create, accept and decline **desk** requests to the active GM. | `private-admin-direct`, `private-provisioning` |
| Exchange private note copies | Send, Accept and Decline use [bound outboxes](../scripts/store/private-store/outboxes.mjs) even with Main editing off and the GM offline. Validate recipient, sender binding and displayed offer fingerprint. Publishing to Main and sending from Main still require shared access. | `direct-outboxes`, `direct-transfers`, `direct-transfer-ui` |

Private desks provide UI privacy. Foundry clients may receive data the app hides. Keep workspace ownership separate from outbox reader access. See the [campaign guidance](../README.md#before-you-use-it-in-a-campaign).

## Undo and recovery

- **Canvas changes** go through [the Undo controller](../scripts/app/journal-app/undo.mjs). [Shared history](../scripts/direct-history.mjs) checks current write access on every replay, including GM actions and [appearance changes](../scripts/direct-history-appearance.mjs). [Private history](../scripts/store/private-store/canvas-history.mjs) belongs to one workspace. Preserve failed steps for retry. Run `direct-undo`, `canvas-history` and `round47b-shared-appearance-history`.
- **Text changes** use native editing shortcuts while typing. The version dialog reads [shared note checkpoints](../scripts/direct-note-history.mjs) or [private history](../scripts/app/private-workspace/history.mjs). Canvas replay must preserve newer Markdown. Run `direct-note-history` and `private-history-ui`.
- **Cross-desk Cut** confirms the destination before removing the source. Keep each desk's Undo step separate. Preserve operation IDs and receipts across uncertain retries. See [clipboard behavior](reference/SHORTCUTS-CLIPBOARD.md) and [Undo scopes](reference/UNDO-REDO.md).

## Running checks

From the repository root, install development dependencies with `npm install` if needed. Start with the focused tests, then run the full checks for code changes.

```sh
node --test tests/direct-transfers.test.mjs tests/direct-undo.test.mjs
npm run check
npm test
```

The suite uses a fake Foundry and jsdom. For real client timing, use a disposable world with separate players. Some older lab scenarios still reference the removed `sharedWriteMode` setting. Check setup before using them to judge current behavior.

Before removing an unused-looking control, check the [retired features register](Retirement-home.md) and [appearance API](reference/APPEARANCE-API.md). Hidden note materials, presets and pin or thread styling may still have stored values, renderers and tests.
