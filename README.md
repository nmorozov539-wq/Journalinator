# Journalinator

A shared corkboard journal for Foundry VTT v14, with per-user private canvases, note cards, pins and threads. English and Russian interfaces are included.

Select one shared note and choose **Send → To chat** to post a public journal reference. The chat link uses its saved heading or opening words; clicking it opens the shared board and zooms to fit that note. Private notes and multiple-note selections have no chat option.

## Development status

Current source version: **0.13.2**. This patch fixes camera jumps during zoom and pan, improves multiplayer save and edit-lease handling, and makes private workspace transfers safer to retry. Threads still draw above cards, and card controls keep priority where threads cross them. The visual boards and Amber Archive update was contributed by [Uber112](https://github.com/Uber112). See [CHANGELOG.md](CHANGELOG.md) for version history and known limitations.

The [Appearance API guide](docs/reference/APPEARANCE-API.md) documents targets, storage, definitions, resolution, renderers and extension rules. Earlier desk planning records are kept in [docs/archive/](docs/archive/).

The interface refresh preserves scoped shortcuts, universal deletion, the shared note-and-pin clipboard and chat references. See [Shortcuts, deletion and clipboard](docs/reference/SHORTCUTS-CLIPBOARD.md) for defaults and limitations. Offline regression and syntax checks pass, and the compact inspectors were checked in live Foundry. Multiplayer, IME and GPU testing remains limited.

Undo/Redo has three independent scopes: general canvas, private canvas and native note-text editing. Canvas actions, including geometry and stored appearance, share their canvas's chronological history. Canvas Undo/Redo never changes note text. A cross-canvas Cut produces independent destination-paste and source-removal steps. See [Undo and Redo](docs/reference/UNDO-REDO.md) and [Shortcuts, deletion and clipboard](docs/reference/SHORTCUTS-CLIPBOARD.md) for shortcuts and limitations.

## Implemented note system

- **One Markdown body per note.** The first-line H1 is the visible title. Later H1s render as H2. Foundry's required page name is a hidden stable ID-based value, not a user-facing note name. Empty and duplicate titles are allowed.
- **Rendering types.** Auto detects registered Markdown patterns, then complete Profile structure, a Document title, or Blank fallback. The selected-note inspector also offers manual Blank, Document, Profile and registered renderer types. Changing rendering is visual and preserves exact Markdown; incomplete manual types retain their selection with a readable fallback.
- **New note tool.** The Note toolbar button is one direct action that arms a one-shot ordinary note placement cursor; clicking the board places the note with the main pin under the cursor. Empty-board double-click uses the same ordinary note path, while Ctrl/Cmd+N creates directly under the pointer when it is over a board without arming placement. Creation presets and the old type chooser remain dormant under the hood without a chevron, right-click menu or stored-default toggle.
- **Template placeholders.** Document and Profile creation seed the exact starting content, with untouched title/image/annotation slots shown dimmed and editable. The image slot is a quiet in-paper placeholder, clicking a slot selects its text for replacement, and untouched scaffolding stays out of search. Every new note opens in the editor; template titles are selected for replacement, and Blank starts at its empty body.
- **Skins.** Cream, Amber and Parchment papers, four bundled fonts, torn edges and decorative background images. Tilt is seeded from the note ID, so it is stable across clients and reloads. Layout and skin changes never rewrite body text. Built-in paper is smooth; there is no procedural grain layer.
- **In-place editing.** The card itself becomes one continuous Markdown source surface. Native undo/redo, copy/paste and IME stay on the same paper. The title marker is muted but editable. There is no separate panel, paragraph widget or rich-text document model. The old Title/Divider/Portrait toolbar, Add title ghost and Done action are gone.
- **Shared right inspector.** Selected notes show Material, Text, Layer and actions (Stamp, Send, History, Delete), with Auto and Type only for registered custom renderers; Add image lives on the card's camera button. Selected links use Presets, Color, Shape and Material sections plus their existing actions. The inspector reserves canvas space, scrolls within the application, and stays collapsed until explicitly reopened. Appearance changes apply immediately and join the relevant canvas Undo/Redo history; slider drags form one adjustment. Effects and Save as preset are hibernated under the hood and not exposed. Add image inserts at the caret during editing and appends a paragraph outside editing, replacing an untouched Profile image slot. Automatic sizing is restored by double-clicking the resize handle.
- **Right-click and dormant labels.** Canvas right-drag pans the camera and a plain right-click cancels or deactivates an armed tool or gesture; it never opens a menu or appearance editor. Pin customization stays available from the Pin button's dropdown. Label UI and the legacy label context menu stay dormant for now.
- **Sizing and geometry.** Blanks may use the compact 220 px width while empty or short. Document and Profile start at 300 px and a 190 px paper height, grow to the 380 px width cap then vertically, and keep the main pin fixed. Painted paper, hit area, selection outline and resize handle share one rectangle. Notes have no internal vertical scrollbar; the paper grows with the content.
- **Editing, stamps and pins.** The title/body mirror and transparent textarea use matching size, weight and line metrics so the caret and typing stay aligned. Clicking an untouched title, image link or annotation inside the editor selects only the replacement text, excluding `#`, `##` and `![](...)`. Stamps use one resolved glyph mask so they render as ink shapes, not textured squares. Delete/Backspace removes a selected canvas or note pin reliably, while permanent main pins remain protected.
- **Outside-click editing.** A left-click outside the note and its own controls saves, closes and releases the lease. Clicks on the note controls, popovers, image dialog or native Foundry file picker stay inside the edit.
- **Autosave and live viewing.** Edits save automatically and other viewers see the rendered text update. The status row reports `Saved`, `Saving…`, offline, recovery-storage and failure states. Unsaved text is kept in a local browser draft and can be compared or recovered.
- **Shared editing modes.** New installations use **Independent** by default. A GM must enter once to set up permissions. Players can then edit without a connected GM. They receive owner access to the entire shared journal and can edit or delete other players’ notes or the journal itself. Keep a backup. Players coordinate editing one note at a time, though network interruptions can still cause conflicts. Choose **GM relay** under Game Settings → Journalinator → Shared write mode to require a connected GM for shared edits. Existing saved choices are kept. Older installations with no saved choice stay on GM relay until a GM opts in through the upgrade prompt or settings.
- **History and recovery.** Each note keeps up to 20 distinct text snapshots with a session-start checkpoint, periodic checkpoints and a mandatory pre-restore checkpoint. The history dialog previews versions and restores text only; geometry, pins, appearance and threads are not restored. Local recovery drafts are author-local.
- **Private canvas.** Each user has an owner-scoped private workspace using the same creation, layout, skin, editor, history and trash controls. Private editing uses a local per-note tab lock. When an active GM is online, private saves go through that GM’s workspace revision queue. Without a GM, direct saves use a workspace lock within the same browser profile when Web Locks are available. Private previews, drafts and history stay off the shared canvas.
- **Activity foundation.** Shared saves record deduplicated activity counters in the existing hidden journal page. There is no statistics screen or ranking UI, and private writing never enters shared activity.
- **Shortcuts, deletion and clipboard.** Ctrl/Cmd+N creates a note under the pointer when it is over a board, Ctrl/Cmd+K searches the foreground canvas, Delete/Backspace deletes every selected category including board frames, and Escape dismisses one highest-priority state at a time (disarming tools and closing menus before it can close the app). One in-memory clipboard spans both canvases and carries notes, attached pins/labels and explicitly selected free pins with their eligible threads. Cut is a confirmed destination-first move. Shared-note clipboard text pastes as clickable `@Journalinator[<noteId>]` references into the v14 ProseMirror chat draft without sending it. See [Shortcuts, deletion and clipboard](docs/reference/SHORTCUTS-CLIPBOARD.md).
- **Board backgrounds and mechanics.** The background picker offers the original cork, two photo boards and five smooth boards (Slate felt, Green baize, Midnight, Umber and Linen). Pins, free-pin selection and transfer, thread rendering and route-note operations remain. Note sizing is automatic by default, with manual resize, vertical growth and a fixed main pin.

Shared GM tab coordination is scoped to the world, account, and browser profile. Use one browser profile for the active GM account. Foundry has no server-side conditional workspace update, so simultaneous direct private saves in separate profiles or across a GM handover can still conflict. Transfer retries use the stored acceptance receipt to avoid repeating an import.

## Clean break

This build reads exactly one stored format (schema v2). There is no migration, no legacy adapter and no compatibility mode. The GM vault and secret notes, Location notes, actor linking, the old block/paragraph editor, typed `[[wikilinks]]`, and the statistics UI are removed.

An older or corrupt shared journal shows a read-only notice in the Journalinator window; an older private workspace shows its own read-only notice. Existing data is not changed, overwritten or reset automatically. Use a fresh test world or ask the host to reset Journalinator data. Resetting the party's real data remains an owner action outside the module.

## Install the released version

Use Foundry's Add-on Modules installer with this manifest:

```text
https://github.com/nmorozov539-wq/Journalinator/releases/latest/download/module.json
```

For manual installation, extract the release's `fvtt-journalinator` folder into `<Foundry data>/Data/modules/`. Enable it in the world and open Journalinator from its scene-control button. Foundry loads the module directly; no build is required. See [CHANGELOG.md](CHANGELOG.md) for release history.

Use a separate checkout for development; the local canonical checkout may be linked to a live Foundry installation.

## Private canvases

Private canvases are isolated through application UI and Foundry document ownership for **writes**.
They are not confidential from connected clients: Foundry sends journal page flags, including
the plaintext private workspace, to other players even when they cannot open or edit its page.
Do not store secrets there. The shared canvas must never include private content, and private
work is not a live shared document. Private writes use owner-scoped workspace revisions and a
local note lock instead of the shared GM edit lease.

## Development

```sh
npm install
npm test
npm run check
```

`npm test` runs the Node and jsdom suites. The UI tests use a fake Foundry harness, not a live server. The suite is a local regression check, not a multiplayer or pixel-verification pass, and it does not launch Foundry. Do not mistake mocked tests for runtime visual or multiplayer verification.

| Area | Path |
| --- | --- |
| Startup and settings | `scripts/init.mjs` |
| Document parser, renderer and text derivation | `scripts/document/` |
| In-place editor, status row, drafts and recovery | `scripts/editor/`, `scripts/app/editor.mjs` + `scripts/app/editor/` |
| Autosave session and edit protocol | `scripts/edit-session.mjs`, `scripts/editor/session.mjs` + `scripts/editor/session/` |
| Sizing, auto measurement and geometry | `scripts/sizing/` |
| Private workspace, sessions and history | `scripts/private/` + `scripts/private/private-session/`, `scripts/app/private-workspace.mjs` + `scripts/app/private-workspace/`, `scripts/app/private-editor.mjs` |
| Persistence, schema guard and transfers | `scripts/store/` + `scripts/store/private-store/`, `scripts/socket.mjs` + `scripts/socket/`, `scripts/private-transfer.mjs` |
| Board façades and controllers | `scripts/app/canvas.mjs` + `scripts/app/canvas/`, `scripts/app/journal-app.mjs` + `scripts/app/journal-app/`, `scripts/app/selection-bar.mjs` + `scripts/app/selection-bar/`, `scripts/app/history-dialog.mjs` |
| Pins, routes and threads | `scripts/board-pins.mjs`, `scripts/anchors.mjs`, `scripts/link-thread.mjs`, `scripts/route-notes.mjs` |
| Shared pure board rules | `scripts/board/` (keys, graph, card geometry, labels, link endpoints) |
| Appearance API, storage, resolution and rendering | `scripts/appearance/` + `scripts/appearance/schema/`, `scripts/appearance/runtime/`; shared panel core in `scripts/app/appearance-panel/` |
| Styles (ordered manifest fragments) | `styles/journal/`, `styles/fonts.css`, `styles/stylized.css`, `styles/appearance-panel.css` |
| Tests and localization | `tests/`, `lang/` |
| Appearance API and contributor docs | [docs/reference/APPEARANCE-API.md](docs/reference/APPEARANCE-API.md), [Shortcuts](docs/reference/SHORTCUTS-CLIPBOARD.md), [Undo/Redo](docs/reference/UNDO-REDO.md) |
| Retirement inventory and planning notes | [Retirement-home.md](docs/Retirement-home.md), [Plans-and-ideas.md](docs/Plans-and-ideas.md) |

## License

[MIT](LICENSE).
