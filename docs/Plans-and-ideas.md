# Plans and ideas

A working scratchpad, not a commitment list. Items in **To do** are candidates worth revisiting;
items in **Ideas** are intentionally unresolved.

## To do

- **Retired-feature triage.** Review dormant surfaces listed in
  [Retirement-home.md](Retirement-home.md) (note material, Effects, note presets, creation
  presets, selected-link Shape/Material/Presets, Pin dropdown, Link style chevron/flyout, label
  UI, legacy pin/link colour data, hidden activity/statistics, scene-palette compatibility) and
  decide for each whether to restore, keep hidden, or remove later.
- **Parked link appearance pass.** Selected-link Shape, Material and Presets groups and the
  Link tool's style chevron/flyout are dormant; the Link tool is one direct placement button
  and the selected-link rail keeps Thread thickness/hang and actions. Revisit if playtesting
  shows players miss the retired controls.
- **Parked pin appearance pass.** The Pin tool chevron/dropdown and its default/selected-pin
  styling are dormant; pin colours follow the creator's live Foundry colour. Revisit if
  playtesting shows players miss pin styling.
- **Rendering and responsiveness pass.** Profile large desks and long sessions (many boards and
  notes, rapid pan/zoom, distant search, overview zoom, images and memory). Only add
  distant-board/card culling or other rendering cuts where measurements show a clear gain and
  overhang, threads, active editors and unseen updates stay correct.
- **UI/UX review pass.** Review the desk, board names, board map, camera gestures, placement
  feedback, first launch, toolbar, editor, sharing and error recovery at small window sizes,
  in English and Russian, on both Fantasy and Standard styles.
- **GM relay removal.** Independent shared editing is the primary mode. Decide when to remove
  the frozen GM-relay mode, its settings/handlers and dedicated tests after real multiplayer
  and recovery playtesting.
- **Reference docs freshness.** Keep the reference guides and README aligned after visible
  controls, shortcuts, appearance or storage behavior change.

## Ideas

### Laser-pointer camera steering

> laser pointer having a mode to steer the camer of all looking players to a note.

No details decided yet; just noting the idea.

### Notes pinned to the screen

> I want to edit one note and need to see anotehr for it. I pin it to the screen so it is always
> visible to me wherever I move.

An idea for a screen-fixed/pinned reference note, separate from board membership and normal
selection. Details are open.

### Optional authorship highlight in the editor

Give each player an opt-in personal appearance toggle, off by default. While editing, show a
subtle wash of each writer's player colour behind words they contributed. Adjacent words by the
same writer read as one highlight; spaces, line breaks and punctuation-only edits carry no
colour. Attribute words/numbers to their latest editor, keep undo restoring text and attribution
together, and leave existing text without known authorship uncoloured.

### Pictures during play

Paste a clipboard image directly into a note at the caret (one Undo removes it), or create an
image note at the pointer on empty board space. Keep the “Pick from scene” token-art picker in
the editor; an optional distinct actor portrait could be added when the player already has
access to it. Stored notes keep their chosen picture even if a token later changes appearance
or leaves the scene. Player file uploads remain cut.

### Items displayed on the board

Drag an item from a character sheet onto the board to create a note, or onto a note to attach
it. Preview the player-facing artwork, name and description before pinning, so unidentified
items keep their mystery. The shared copy should remain available if its owner is offline or the
item leaves their inventory, with deliberate owner updates possible after a discovery.

### Parked appearance work

Note material controls, note effects controls, materials/textures customization, selected-link
Shape/Material/Presets, the Pin tool appearance dropdown, the Link tool style chevron/flyout
and new preset/customization tools remain parked. Revisit if playtesting shows players miss
them.
