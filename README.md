# Journalinator

A shared corkboard journal for **Foundry VTT v14**, with a private desk for every player. Write notes in Markdown, pin them to boards, connect them with threads and keep the party's clues, NPCs and plans together. English and Russian interfaces are included.

## What you can do

- **Shared Main desk.** Everyone with access writes on one collaborative board. A brand-new world starts with one named board so you can begin writing immediately.
- **Private desks.** Each player gets an owner-scoped desk for personal notes, drafts and preparation. Private desks use the same boards, notes, links and appearance tools as the Main desk.
- **Boards and navigation.** Create named boards, move or resize them, and keep their notes and pins together. Use the board map, camera memory and note search (`Ctrl/Cmd+K`) to move around a large desk.
- **Notes that stay Markdown.** Notes are edited in place on the card. Formatting, images, image layouts and captions are stored as ordinary Markdown; first-line headings become titles.
- **Pins, threads and layers.** Draw persistent link threads between notes or pins, hang threads, merge pins, set note layers and adjust thread thickness or hang with the mouse wheel.
- **Appearance.** Ten desk surfaces with matching interface colours, note materials and fonts, and saved personal looks. Pins and threads automatically follow their creator's Foundry user colour.
- **Copy, transfer and chat references.** Copy, Cut and Paste notes and pins within or between desks, Send notes to other players' private desks, and share clickable `@Journalinator[...]` note references in Foundry chat.
- **Undo, redo and recovery.** Canvas Undo/Redo is scoped per desk and keeps note text on its own native undo history. Notes keep autosaved drafts, version history and conflict recovery.

## Install

In Foundry VTT, open **Add-on Modules → Install Module** and use this manifest URL:

```text
https://github.com/nmorozov539-wq/Journalinator/releases/latest/download/module.json
```

For manual installation, extract the release's `fvtt-journalinator` folder into `<Foundry data>/Data/modules/`. Then enable **Journalinator** in the world and open it from its scene-control button. No build step is required.

See [CHANGELOG.md](CHANGELOG.md) for release history and patch notes.

## Shared editing and privacy

- **Independent editing is the default** on fresh installations. Once an active GM completes the one-time setup, participating players can edit the Main desk without a GM connected. Players receive **owner access to the entire Main desk**, including other players' notes, so keep a world backup. Existing worlds with no saved choice stay on **GM relay** until a GM chooses otherwise under Game Settings → Journalinator → Main desk write mode.
- **Private desks are not confidential from connected clients.** Foundry sends journal page ownership and flags, including the plaintext private workspace, to other players even when they cannot open or edit the page. Do not store secrets there.
- **Format:** this build reads only the current schema v2 format. Older or corrupt data shows a read-only notice and is left unchanged; it is not migrated or overwritten automatically.

## Documentation

- [Shortcuts, deletion and clipboard](docs/reference/SHORTCUTS-CLIPBOARD.md)
- [Undo and Redo](docs/reference/UNDO-REDO.md)
- [Appearance API guide](docs/reference/APPEARANCE-API.md) — for module and extension authors
- [Retirement home](docs/Retirement-home.md) — dormant features and compatibility surfaces
- [Plans and ideas](docs/Plans-and-ideas.md) — scratchpad for future work
- [Lab runner](tools/lab/README.md) — disposable two-player Foundry verification tooling

## Development

```sh
npm install
npm test
npm run check
```

`npm test` runs the offline Node/jsdom regression suite with a fake Foundry harness; it does not launch Foundry. `npm run check` runs syntax checks on the module scripts. Live multiplayer, IME and GPU checks are still limited.

## License

[MIT](LICENSE).
