# Journalinator

A shared corkboard journal for Foundry VTT v14, with per-user private canvases, note cards, pins and threads. English and Russian interfaces are included.

## Development status

Current source version: **0.11.2**. Implemented features can still have bugs; historical verification is not a guarantee of current behavior. See [CHANGELOG.md](CHANGELOG.md) for release history.

The [documentation index](docs/README.md) contains the 0.11.2 plan, decisions, workflow, verification gate, finding ledger and [execution record](docs/0.11.2-EXECUTION.md). The previous styling guide, system concept, and appearance API work orders are preserved under [the 0.11.1 documentation archive](docs/archive/0.11.1/).

0.11.2 hardens lease/target authority and object-key ingress, restores private label/stamp controls and editor-coordinator reuse, keeps delete/undo/permanent-delete graphs intact on both boards, validates appearance storage and asset paths, fixes live link contrast, bounds measurement and interactive hot paths, and corrects card/selection/background render caching. The socket, canvas, app, private workspace, appearance panels, remaining large modules and base CSS are now split into cohesive modules behind stable import paths. Offline tests, syntax checks and package inspection pass; the dedicated live Foundry v14 multiplayer/visual gate remains pending, so this build is not claimed as live-verified.

## Implemented note system

- **One Markdown body per note.** The first-line H1 is the visible title. Later H1s render as H2. Foundry's required page name is a hidden stable ID-based value, not a user-facing note name. Empty and duplicate titles are allowed.
- **Body-derived presentation.** A blank or untitled short note is a Blank. A usable first-line H1 gives a Document; a title followed by a standalone image and optional `## Caption` gives a Profile without a Layout command. Invalid Profile structure falls back safely without changing the source. Existing explicit layout data remains readable.
- **Template placeholders.** Document and Profile creation seed the exact starting content, with untouched title/image/annotation slots shown dimmed and editable. The image slot is a quiet in-paper placeholder, clicking a slot selects its text for replacement, and untouched scaffolding stays out of search. Every new note opens in the editor; template titles are selected for replacement, and Blank starts at its empty body.
- **Skins.** Cream, Amber and Parchment papers, four bundled fonts, torn edges and decorative background images. Tilt is seeded from the note ID, so it is stable across clients and reloads. Layout and skin changes never rewrite body text. Built-in paper is smooth; there is no procedural grain layer.
- **In-place editing.** The card itself becomes one continuous Markdown source surface. Native undo/redo, copy/paste and IME stay on the same paper. The title marker is muted but editable. There is no separate panel, paragraph widget or rich-text document model. The old Title/Divider/Portrait toolbar, Add title ghost and Done action are gone.
- **Right-edge note controls.** A selected note uses the same right-side icon-column pattern as the link inspector: Edit, camera+, Stamp, Appearance and History/Send/Copy/Delete, with hover/focus labels and anchored popovers. Camera+ inserts at the caret while editing and appends a paragraph outside editing; an untouched Profile image slot is replaced. Stamp opens the existing stamp picker. Automatic sizing is restored by double-clicking the resize handle.
- **Sizing and geometry.** Blanks may use the compact 220 px width while empty or short. Document and Profile start at 300 px and a 190 px paper height, grow to the 380 px width cap then vertically, and keep the main pin fixed. Painted paper, hit area, selection outline and resize handle share one rectangle. Notes have no internal vertical scrollbar; the paper grows with the content.
- **Editing, stamps and pins.** The title/body mirror and transparent textarea use matching size, weight and line metrics so the caret and typing stay aligned. Clicking an untouched title, image link or annotation inside the editor selects only the replacement text, excluding `#`, `##` and `![](...)`. Stamps use one resolved glyph mask so they render as ink shapes, not textured squares. Delete/Backspace removes a selected canvas or note pin reliably, while permanent main pins remain protected.
- **Outside-click editing.** A left-click outside the note and its own controls saves, closes and releases the lease. Clicks on the note controls, popovers, image dialog or native Foundry file picker stay inside the edit.
- **Autosave and live viewing.** Edits save automatically and other viewers see the rendered text update. The status row reports `Saved`, `Saving…`, offline, recovery-storage and failure states. Unsaved text is kept in a local browser draft and can be compared or recovered.
- **Whole-note GM-mediated leases.** One editor owns a note at a time. Other clients can read it but cannot mutate, drag, resize, restyle or delete it. The GM can force-unlock after an explicit confirmation. A missing GM leaves shared notes read-only.
- **History and recovery.** Each note keeps up to 20 distinct text snapshots with a session-start checkpoint, periodic checkpoints and a mandatory pre-restore checkpoint. The history dialog previews versions and restores text only; geometry, pins, appearance and threads are not restored. Local recovery drafts are author-local.
- **Private canvas.** Each user has an owner-scoped private workspace using the same creation, layout, skin, editor, history and trash controls. Private editing uses a local per-note tab lock plus the workspace revision guard instead of a GM lease. Private previews, drafts and history are never broadcast to the shared canvas.
- **Activity foundation.** Shared saves record deduplicated activity counters in the existing hidden journal page. There is no statistics screen or ranking UI, and private writing never enters shared activity.
- **Board backgrounds and mechanics.** The background picker offers the original cork, two photo boards and five smooth boards (Slate felt, Green baize, Midnight, Umber and Linen). Pins, free-pin selection and transfer, thread rendering and route-note operations remain. Note sizing is automatic by default, with manual resize, vertical growth and a fixed main pin.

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

Private canvases are isolated through application UI and Foundry document ownership, not encryption. The shared canvas must never include private content, and private work is not a live shared document. [The archived private workspace reference](docs/archive/0.11.1/concepts/PRIVATE-WORKSPACES.md) records the implemented boundary.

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
| Active 0.11.2 plan, workflow and execution record | [docs/](docs/README.md) |
| Historical system concepts and styling guide | [docs/archive/0.11.1/](docs/archive/0.11.1/) |

## License

[MIT](LICENSE).
