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

**Coordinator investigation, Foundry 14.367.** Aim for an initialized world where players can still use the shared board after the last GM disconnects. The standard module API exposes client scripts and socket relay. The world server already handles permitted document writes and has a built-in collaborative ProseMirror editor for text. Journalinator currently gives players observer access to the shared container and keeps edit leases in GM-client memory. Moving off that client therefore involves storage permissions and concurrent edits as well as message routing. The implementation choice remains open pending a two-player, GM-offline test.

### Pictures

- **Paste where the player is working.** In a note editor, paste a clipboard image at the caret and let one Undo remove it. On empty board space, paste creates an image note at the pointer so the player can pin a clue now and caption it later.
- **Add “Pick from scene” to Add image.** From an open note, pick a visible token and return to the same note with its artwork inserted at source resolution. Seeing the token is enough to pick its displayed artwork. Offer a distinct actor portrait as a second choice only when the player already has access to it. Insert directly when there is just one choice.
- **Keep the picture the player picked.** The note retains the chosen image when the token changes appearance or leaves the scene. The masked traveler the party met can remain in their journal after the unmasking.

## 2026-12-13

### Proposed item sharing

Drag an item from a character sheet onto empty board space to create a card, or onto an existing note to attach it. Before pinning, preview the artwork, name and description the party will see. Use the player-facing details so an unidentified item keeps its mystery.

Keep that shared view available when its owner is offline or the item leaves their inventory. The owner can deliberately update the board copy after a discovery. Other players can inspect it, annotate the note and draw threads without needing ownership of the character.
