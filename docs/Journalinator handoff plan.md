# Journalinator handoff plan

23 December 2026 · base: `funny-branch`

**Goal:** jump in, take or read a note, jump out. Good defaults beat customization. Each phase below is a separate handoff, done in order.

## Rules for every handoff

- Do only the phase you were given.
- Hide retired controls, keep their stored data and APIs, and record them in `docs/Retirement-home.md`.
- Check both shared and private desks.
- Run `npm test` and `npm run check`. Report the real counts, and say what was not tried in live Foundry.
- Add new strings to both `lang/en.json` and `lang/ru.json`.

## Phase 0: confirm the baseline

- Run the tests on a clean checkout with dependencies installed.
- A review run on Node 22 with one core saw 73 failures or cancellations in 11 files, mostly `direct-*`, many with “Promise resolution is still pending”. An earlier agent reported all passing. Find out which holds and why they differ.

**Done when:** results and Node version are written down.

## Phase 1: quick wins

1. **Search rows stretch.** A note with no title and a long body widens the result line. Each row gets one title line and one snippet line, both clipped with an ellipsis, at a fixed menu width.
2. **Jumping to a result does not zoom.** `focusNote` in `scripts/app/canvas.mjs` only centers. If zoom is below 100%, go to 100%; otherwise keep it. If the note does not fit on screen at that zoom, zoom out just enough to fit it. Animate with the existing camera travel.
3. **Pause blur.** With the world paused, adding an image from the Foundry file browser shows a large blur mid-screen, shaped like the pause label. Reproduce it first; the cause is unknown.
4. **External image links.** The code already converts a pasted direct image URL on an empty line. Verify it in Foundry, for player and GM. Fix only if broken. Player file uploads stay cut.

**Done when:** each item is checked in live Foundry, including a very long unbroken string in search.

## Phase 2: your Foundry color, done

- Pins and threads take the current Foundry color of whoever created them. Store the author, never the color.
- Pins mostly do this already. Threads currently default to a dark red with theme color slots.
- With no recorded creator, use the source note’s author, then a neutral color.
- Threads use a slightly muted version of the color; pins use it as is. Very dark and very light colors must stay visible on every desk surface.
- Hide all color controls for pins and threads, including saved swatches. Ignore old custom colors when drawing, but keep them stored.
- Keep thread thickness and hang.
- No new pin panel.

**Done when:** two players see each other’s colors, a color change in Foundry updates old pins and threads, and undo, copy, paste and Send keep the right author.

## Shared tool rules (ship with Phase 3)

These apply to the pin, link and note tools.

- Right-click is decided on release. Within the drag threshold (now 5 px) it is a click; past it, a camera pan that leaves the tool armed. No time limit. A drag stays a drag even if the pointer returns.
- Pressing the right button must not cancel a tool, as the Pin and Note tools do today.
- Right-click or Esc backs out one step: first an unfinished thread, then the tool.
- Pin and link tools stay armed until backed out.
- The Note tool stays armed after placing, and the new note opens for editing. The first content change (typing, pasting, adding an image) quietly disarms it.
- Until then, another click places another note. Blank notes already placed stay.
- With the Note tool armed and the new note still blank, the first Esc disarms and keeps the editor open.

## Phase 3: link tool

Today the tool makes one thread and switches off, and clicks on empty board add bends to the thread. New behavior:

1. The Link button arms the tool, like the Pin tool.
2. Click a note to start at its main pin, or click empty board to start at a new pin. The thread follows the cursor.
3. While a thread is unfinished, clicking empty board drops a middle pin and the thread continues.
4. Click a note to finish, or click the last free pin again to end the thread there.
5. The tool stays armed after every thread; the next click starts a new one.
6. Esc drops the unfinished thread; a second Esc exits. Right-click does the same. Right-drag still pans.
7. Clicking a starting note again does nothing. Locked notes refuse as they do now.
8. A chevron opens saved presets only, with a preview. No editing there. Presets carry no color.

Also:

- Existing threads stay as they are, and dragging a finished thread keeps working as it does now.
- New pins follow the current rules on where pins may be placed.
- A cancelled thread leaves no orphan pins. One undo removes a thread and the pins it created.

**Done when:** several threads can be placed in a row, and every exit path leaves nothing behind.

## Phase 4: search rework

Search does one job: find a particular note by its title or text, and jump to it.

- `Ctrl+K` or the button opens just a search bar.
- An empty query shows no list.
- Typing shows up to five matches, each with author color, title and a snippet around the matching text, then a “3 more” line if needed.
- Author names still match, as they do now.
- Non-matching notes on the board dim, as they do now.
- Arrows choose. Enter or a click jumps with the Phase 1 zoom rule and closes search.
- Esc closes search and leaves the camera where it was.
- It searches only the current desk.
- Retire the author chips and the layout filter.

**Done when:** a note can be found and reached from the keyboard alone, on both shared and private desks.

## Parked

Note effects, materials and textures, a pin appearance panel, and new preset or customization tools. Revisit after playtesting shows someone misses them.
