# Breaking things once again

## 2026-12-11

Two sessions on the 0.10.x and 0.11.x builds gave us a concrete use case. In a long campaign, someone remembers an NPC’s name and wants to know what their deal was. These decisions concern future work.

- **Cut Scene Theme.** Sampling the active scene’s colors adds little when a player opens the journal to look up someone they met several scenes ago. This decision applies specifically to the scene-derived palette.
- **Keep player stats dormant.** The original appeal was recognizing the quiet player who keeps the party’s collective memory. Per-player note counts invite comparison and say little about who filled in a useful detail. Keep links out of contribution tracking. Drawing a connection takes little effort compared with writing up what happened.
- **Try an optional authorship highlight in the note editor.** Give each player a personal Appearance toggle, off by default. While editing, a subtle wash of the writer’s player color behind their words can show who contributed a passage. Adjacent words by the same writer should read as one highlight. The pin already identifies the note’s creator, and the earlier colored initial stamp did little to identify who wrote which part.
- **Attribute each word or number to its latest editor.** Changing `300` to `350` gives the editor the whole number. Inserting a word leaves its neighbors’ attribution intact. Undo should restore the previous text and its attribution together. Leave existing text with unknown authorship uncolored so opening an old note cannot give someone credit for it.
- **Ignore punctuation-only edits in prose.** Adding a comma after an NPC’s name leaves the name’s attribution intact and gives the comma no highlight. Spaces and line breaks carry no attribution either. Isolated flecks of color distract from the passages people wrote. Whether a standalone symbol entry such as `???` merits attribution is still open.

### Topics for discussion

1. **Revisit GM coordination.** The active GM can be playing on a weaker machine than the one hosting Foundry. Shared edit requests currently pass through the GM client. Version 0.13.2 coordinates GM tabs within a browser profile, but that still makes the GM browser responsible for the shared write queue. The replacement design is open.
2. **Bring pictures into notes during play.** Players want to paste an image directly from the clipboard or take an NPC picture from a token already on the scene. Both paths should spare them a low-resolution screenshot or a request to the person who has the original asset.
3. **Display lore-important Foundry items on the board.** A player wants to place an item from their character on the canvas so the party can inspect it later. The table currently has to ask the owner to share it in chat again. What other players can see through the displayed item is part of the design discussion.
