# Journalinator

A shared corkboard journal for **Foundry VTT v14**. Jump in, jot down a clue or read a note, and get back to the game.

The party works together on one desk, and each player also has a desk of their own for drafts and preparation. English and Russian are included.

## What you can do

- **Write notes on the board.** Click to place a note and type right on the card, in Markdown. Add pictures with captions; a heading on the first line becomes the title.
- **Connect the dots.** Pin notes, run threads between them and group them on named boards. Pins and threads take their creator's Foundry colour.
- **Find things fast.** Press `Ctrl/Cmd+K`, type, and jump to the note. The board map gets you around a large desk.
- **Share.** Send notes to other players, drop a note link into Foundry chat, or point at something with the laser.
- **Make it yours.** Choose from ten desk surfaces and adjust how notes and threads look.

## Install

This is still in development, so the latest release may be behind the newest branch.

In Foundry VTT, open **Add-on Modules → Install Module** and paste this manifest URL:

```text
https://github.com/nmorozov539-wq/Journalinator/releases/latest/download/module.json
```

For a manual install, extract the release's `fvtt-journalinator` folder into `<Foundry data>/Data/modules/`. Then enable **Journalinator** in your world and open it from its scene-control button.

## Before you use it in a campaign

- **Back up your world.** Once the GM finishes the one-time setup, players can edit the shared desk without a GM online. This gives them owner access to all of it, including other players' notes.
- **Private desks are not secret.** Other players cannot open them in the app, but Foundry still sends their text to every connected client. Don't keep secrets there.
- **Older data is not converted.** Journals from an earlier data format open read-only and are left unchanged.

Worlds that used the module before keep GM-relay editing until a GM changes **Game Settings → Journalinator → Main desk write mode**.

## Guides

- [Shortcuts, deletion and clipboard](docs/reference/SHORTCUTS-CLIPBOARD.md)
- [Undo and Redo](docs/reference/UNDO-REDO.md)
- [Changelog](CHANGELOG.md)

## Development

```sh
npm install
npm test
npm run check
```

The tests run offline against a fake Foundry. They do not replace checking in a live world.

- [Appearance API](docs/reference/APPEARANCE-API.md)
- [Plans and ideas](docs/Plans-and-ideas.md)
- [Retired and dormant features](docs/Retirement-home.md)
- [Two-player lab runner](tools/lab/README.md)

## License

[MIT](LICENSE).
