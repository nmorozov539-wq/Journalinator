import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
for (const key of ["document", "HTMLElement", "Node", "Event", "KeyboardEvent", "MouseEvent"]) {
  globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.showdown = showdown;
const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const user = makeUser("PinDeleteGM000001", { isGM: true, name: "GM" });
const env = installFoundry({ user, users: [user] });
await makeContainers(env);
await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
foundry.applications = { api: { DialogV2: { confirm: async () => true,
  prompt: async () => null, wait: async () => null } } };
const { registerSocket, requestWrite } = await import("../scripts/socket.mjs");
const { notesStore } = await import("../scripts/store/notes-store.mjs");
const { readLinks } = await import("../scripts/board/link-store.mjs");
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
registerSocket();
const pendingWrites = new Set();
const trackWrite = promise => {
  const tracked = Promise.resolve(promise);
  pendingWrites.add(tracked);
  tracked.finally(() => pendingWrites.delete(tracked)).catch(() => {});
  return tracked;
};
const waitFor = async (check, timeout = 2000) => {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeout) return false;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return true;
};
const tick = async () => {
  await new Promise(resolve => setTimeout(resolve, 50));
  while (pendingWrites.size) {
    await Promise.allSettled([...pendingWrites]);
  }
};
const event = (target, type, x = 0, y = 0, button = 0) => target.dispatchEvent(
  new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button })
);
const press = (canvas, key) => canvas.root.dispatchEvent(
  new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key })
);
const selectPin = pin => {
  event(pin, "pointerdown", 50, 50);
  event(pin, "pointerup", 50, 50);
};
const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const noteId = async title => {
  const reply = await requestWrite({
    type: "createNote", body: `# ${title}`, layout: "plain", skin: SKIN, x: 10, y: 20
  });
  await tick();
  assert.equal(reply?.type, "noteCreated");
  return reply.noteId;
};
const canvasFor = actions => {
  const canvas = new JournalCanvas({ onSelectNote() {},
    onBoardPinAction: action => {
      actions.push(action);
      return trackWrite(requestWrite({ type: "boardPinAction", action }));
    } });
  document.body.append(canvas.root);
  canvas.pinsEnabled = true;
  return canvas;
};

test("Delete removes a minor note pin and its attached link", async () => {
  const a = await noteId("Delete Minor A");
  const b = await noteId("Delete Minor B");
  await requestWrite({ type: "addCardAnchor", noteId: a, kind: "minor", x: 0.35, y: 0.5 });
  await tick();
  const anchorId = Object.keys(notesStore.getLayout().cards[a].anchors)
    .find(id => id !== "main");
  assert.ok(anchorId);
  await requestWrite({ type: "createLink", sourceId: a, targetId: b,
    sourceAnchorId: anchorId, targetAnchorId: "main" });
  await tick();
  const actions = [];
  const canvas = canvasFor(actions);
  canvas.update(notesStore.getAllNotes(), notesStore.getLayout());
  const pin = canvas.root.querySelector(`[data-pin-ref="n:${a}:${anchorId}"]`);
  assert.ok(pin, "minor pin renders");

  selectPin(pin);
  const input = document.createElement("textarea");
  canvas.root.append(input);
  input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Delete" }));
  assert.equal(actions.length, 0, "Delete inside a textarea is ignored");
  assert.ok(notesStore.getLayout().cards[a].anchors[anchorId], "textarea Delete leaves the pin");
  input.remove();

  press(canvas, "Delete");
  await tick();
  assert.deepEqual(actions.at(-1), { type: "delete", ref: `n:${a}:${anchorId}` });
  assert.equal(canvas.selectedPinRef, null, "successful delete clears the selection");
  const layout = notesStore.getLayout();
  assert.equal(layout.cards[a].anchors[anchorId], undefined);
  assert.equal(readLinks(notesStore.getNote(a)).some(link => link.targetId === b), false,
    "the link attached to the deleted anchor is removed through the board-pin action");
  canvas.update(notesStore.getAllNotes(), notesStore.getLayout());
  assert.equal(canvas.root.querySelector(`[data-pin-ref="n:${a}:${anchorId}"]`), null);
  canvas.disconnectGeometry();
  canvas.root.remove();
});

test("Delete and Backspace remove board pins and their pin links", async () => {
  const a = await noteId("Delete Board A");
  const b = await noteId("Delete Board B");
  await requestWrite({ type: "boardPinAction", action: { type: "add", noteId: "", x: 850, y: 450 } });
  await requestWrite({ type: "boardPinAction", action: { type: "add", noteId: "", x: 900, y: 500 } });
  await requestWrite({ type: "boardPinAction", action: { type: "add", noteId: "", x: 950, y: 550 } });
  await tick();
  let layout = notesStore.getLayout();
  const [owned, freeA, freeB] = Object.entries(layout.pins)
    .filter(([, pin]) => !pin.noteId).map(([id]) => id);
  assert.ok(owned && freeA && freeB);
  await requestWrite({ type: "boardPinAction", action: { type: "connect",
    source: `p:${owned}`, target: `p:${freeA}` } });
  await requestWrite({ type: "boardPinAction", action: { type: "connect",
    source: `p:${freeB}`, target: `n:${b}:main` } });
  await tick();
  layout = notesStore.getLayout();
  const ownedLink = Object.entries(layout.pinLinks)
    .find(([, link]) => link.source === `p:${owned}` || link.target === `p:${owned}`)[0];
  const freeBLink = Object.entries(layout.pinLinks)
    .find(([, link]) => link.source === `p:${freeB}` || link.target === `p:${freeB}`)[0];
  assert.ok(ownedLink && freeBLink);

  const actions = [];
  const canvas = canvasFor(actions);
  canvas.update(notesStore.getAllNotes(), layout);

  selectPin(canvas.root.querySelector(`[data-pin-ref="p:${owned}"]`));
  press(canvas, "Delete");
  await tick();
  assert.deepEqual(actions.at(-1), { type: "delete", ref: `p:${owned}` });
  assert.equal(notesStore.getLayout().pins[owned], undefined);
  assert.equal(notesStore.getLayout().pinLinks[ownedLink], undefined,
    "Delete removes pin links attached to the board pin");

  canvas.update(notesStore.getAllNotes(), notesStore.getLayout());
  selectPin(canvas.root.querySelector(`[data-pin-ref="p:${freeB}"]`));
  press(canvas, "Backspace");
  await tick();
  assert.deepEqual(actions.at(-1), { type: "delete", ref: `p:${freeB}` });
  assert.equal(notesStore.getLayout().pins[freeB], undefined);
  assert.equal(notesStore.getLayout().pinLinks[freeBLink], undefined,
    "Backspace still deletes a selected movable pin");
  assert.ok(notesStore.getLayout().pins[freeA]);
  canvas.disconnectGeometry();
  canvas.root.remove();
});

test("Delete on a main pin is a no-op that cannot fall through to link deletion", async () => {
  const a = await noteId("Delete Main A");
  const b = await noteId("Delete Main B");
  await requestWrite({ type: "createLink", sourceId: a, targetId: b });
  await tick();
  const link = readLinks(notesStore.getNote(a))[0];
  assert.ok(link);
  const actions = [];
  let deletedLinks = 0;
  let deletedNotes = 0;
  const canvas = new JournalCanvas({ onSelectNote() {},
    onBoardPinAction: action => { actions.push(action); },
    onDeleteLink: () => { deletedLinks += 1; },
    onDeleteNote: () => { deletedNotes += 1; } });
  document.body.append(canvas.root);
  canvas.pinsEnabled = true;
  canvas.update(notesStore.getAllNotes(), notesStore.getLayout());
  const main = canvas.root.querySelector(`[data-pin-ref="n:${a}:main"]`);
  assert.ok(main);

  selectPin(main);
  canvas.selectedLinkId = link.id;
  press(canvas, "Delete");
  press(canvas, "Backspace");
  await tick();

  assert.deepEqual(actions, [], "main pin sends no board-pin delete or disable request");
  assert.equal(deletedLinks, 0, "Delete does not fall through to the selected link");
  assert.equal(deletedNotes, 0);
  const layout = notesStore.getLayout();
  assert.ok(layout.cards[a].anchors.main, "the main pin anchor is still present");
  assert.ok(notesStore.getNote(a), "the note is intact");
  assert.ok(readLinks(notesStore.getNote(a)).some(item => item.id === link.id),
    "the note link is intact");
  assert.equal(canvas.root.querySelector(`[data-pin-ref="n:${a}:main"]`) !== null, true);
  canvas.disconnectGeometry();
  canvas.root.remove();
});

test("deleting a board pin and its links persists on a fresh read without removing unrelated pins", async () => {
  const a = await noteId("Persisted Pin Delete A");
  const b = await noteId("Persisted Pin Delete B");
  await requestWrite({ type: "boardPinAction", action: { type: "add", noteId: "", x: 820, y: 430 } });
  await requestWrite({ type: "boardPinAction", action: { type: "add", noteId: "", x: 910, y: 510 } });
  await requestWrite({ type: "boardPinAction", action: { type: "add", noteId: "", x: 1000, y: 590 } });
  await tick();
  let layout = notesStore.getLayout();
  const [owned, keepPin, dropPin] = Object.entries(layout.pins)
    .filter(([, pin]) => !pin.noteId).map(([id]) => id);
  assert.ok(owned && keepPin && dropPin);
  await requestWrite({ type: "boardPinAction", action: { type: "connect",
    source: `p:${owned}`, target: `p:${dropPin}` } });
  await requestWrite({ type: "boardPinAction", action: { type: "connect",
    source: `p:${owned}`, target: `p:${keepPin}` } });
  await requestWrite({ type: "boardPinAction", action: { type: "connect",
    source: `p:${keepPin}`, target: `n:${b}:main` } });
  await tick();
  layout = notesStore.getLayout();
  const ownedLinks = Object.entries(layout.pinLinks)
    .filter(([, link]) => link.source === `p:${owned}` || link.target === `p:${owned}`)
    .map(([id]) => id);
  const unrelatedLink = Object.entries(layout.pinLinks)
    .find(([, link]) => link.source === `p:${keepPin}` && link.target === `n:${b}:main`)?.[0];
  assert.equal(ownedLinks.length, 2);
  assert.ok(unrelatedLink);

  await requestWrite({ type: "boardPinAction", action: { type: "delete", ref: `p:${owned}` } });
  await tick();

  // Re-read the persisted document instead of trusting the write callback or a cached object.
  const persisted = JSON.parse(JSON.stringify(notesStore.getSharedLayout()));
  assert.equal(persisted.pins[owned], undefined, "the deleted pin stays deleted");
  for (const id of ownedLinks) {
    assert.equal(persisted.pinLinks[id], undefined, "every link attached to the deleted pin is gone");
  }
  assert.ok(persisted.pins[keepPin], "an unrelated pin survives");
  assert.ok(persisted.pins[dropPin], "another unrelated pin survives");
  assert.ok(persisted.pinLinks[unrelatedLink], "an unrelated pin link survives");

  const reopened = canvasFor([]);
  reopened.update(notesStore.getAllNotes(), persisted);
  assert.equal(reopened.root.querySelector(`[data-pin-ref="p:${owned}"]`), null);
  assert.equal(reopened.pinLinksSvg.querySelector(`[data-pin-link="${ownedLinks[0]}"]`), null);
  assert.equal(reopened.pinLinksSvg.querySelector(`[data-pin-link="${ownedLinks[1]}"]`), null);
  assert.ok(reopened.root.querySelector(`[data-pin-ref="p:${keepPin}"]`));
  assert.ok(reopened.pinLinksSvg.querySelector(`[data-pin-link="${unrelatedLink}"]`));

  // The explicit deleteLink action must persist too, without taking its endpoint pins with it.
  await requestWrite({ type: "boardPinAction", action: { type: "deleteLink", linkId: unrelatedLink } });
  await tick();
  const afterDeleteLink = JSON.parse(JSON.stringify(notesStore.getSharedLayout()));
  assert.equal(afterDeleteLink.pinLinks[unrelatedLink], undefined);
  assert.ok(afterDeleteLink.pins[keepPin], "deleting a link leaves its first pin");
  assert.ok(afterDeleteLink.pins[dropPin], "deleting a link leaves its second pin");
  reopened.update(notesStore.getAllNotes(), afterDeleteLink);
  assert.equal(reopened.pinLinksSvg.querySelector(`[data-pin-link="${unrelatedLink}"]`), null);
  reopened.disconnectGeometry();
  reopened.root.remove();
});

test("a protected main pin does not block the next free board pin delete", async () => {
  const a = await noteId("Blocked Main A");
  await requestWrite({ type: "boardPinAction", action: { type: "add", noteId: "", x: 850, y: 450 } });
  await tick();
  const layout = notesStore.getLayout();
  const free = Object.entries(layout.pins).find(([, pin]) => !pin.noteId)[0];
  assert.ok(free);
  const actions = [];
  const canvas = canvasFor(actions);
  canvas.update(notesStore.getAllNotes(), layout);

  selectPin(canvas.root.querySelector(`[data-pin-ref="n:${a}:main"]`));
  press(canvas, "Delete");
  await tick();
  assert.deepEqual(actions, [], "the permanent main pin stays a no-op");
  assert.ok(notesStore.getLayout().pins[free], "a no-op Delete never touches another pin");

  selectPin(canvas.root.querySelector(`[data-pin-ref="p:${free}"]`));
  press(canvas, "Delete");
  await tick();
  assert.deepEqual(actions.at(-1), { type: "delete", ref: `p:${free}` },
    "the free pin deletes with one press after the protected main pin");
  assert.equal(notesStore.getLayout().pins[free], undefined);
  assert.ok(notesStore.getLayout().cards[a].anchors.main, "the main anchor is still present");
  canvas.disconnectGeometry();
  canvas.root.remove();
});

test("selecting a free pin after main selects the clicked pin for delete", async () => {
  const a = await noteId("Click Target A");
  await requestWrite({ type: "addCardAnchor", noteId: a, kind: "minor", x: 0.7, y: 0.3 });
  await requestWrite({ type: "boardPinAction", action: { type: "add", noteId: "", x: 850, y: 450 } });
  await tick();
  const layout = notesStore.getLayout();
  const free = Object.entries(layout.pins).find(([, pin]) => !pin.noteId)[0];
  assert.ok(free);
  const actions = [];
  const canvas = canvasFor(actions);
  canvas.update(notesStore.getAllNotes(), layout);

  selectPin(canvas.root.querySelector(`[data-pin-ref="n:${a}:main"]`));
  selectPin(canvas.root.querySelector(`[data-pin-ref="p:${free}"]`));
  assert.equal(canvas.selectedPinRef, `p:${free}`,
    "the clicked free pin wins over the previously selected main pin");
  await tick();
  press(canvas, "Delete");
  await tick();
  assert.deepEqual(actions.at(-1), { type: "delete", ref: `p:${free}` });
  assert.equal(await waitFor(() => notesStore.getLayout().pins[free] === undefined), true,
    "the clicked free pin write settles");
  assert.ok(notesStore.getLayout().cards[a].anchors.main, "the main anchor stays protected");
  canvas.disconnectGeometry();
  canvas.root.remove();
});

test("consecutive free board pins delete without touching a note pin", async () => {
  const a = await noteId("Consecutive Free A");
  await requestWrite({ type: "boardPinAction", action: { type: "add", noteId: "", x: 850, y: 450 } });
  await requestWrite({ type: "boardPinAction", action: { type: "add", noteId: "", x: 900, y: 500 } });
  await tick();
  let layout = notesStore.getLayout();
  const [first, second] = Object.entries(layout.pins)
    .filter(([, pin]) => !pin.noteId).map(([id]) => id);
  assert.ok(first && second);
  const actions = [];
  const canvas = canvasFor(actions);
  canvas.update(notesStore.getAllNotes(), layout);

  selectPin(canvas.root.querySelector(`[data-pin-ref="p:${first}"]`));
  press(canvas, "Delete");
  await tick();
  assert.deepEqual(actions.at(-1), { type: "delete", ref: `p:${first}` });
  assert.equal(notesStore.getLayout().pins[first], undefined);
  assert.ok(notesStore.getLayout().pins[second], "the second free pin survives the first delete");

  canvas.update(notesStore.getAllNotes(), notesStore.getLayout());
  selectPin(canvas.root.querySelector(`[data-pin-ref="p:${second}"]`));
  press(canvas, "Delete");
  await tick();
  assert.deepEqual(actions.at(-1), { type: "delete", ref: `p:${second}` },
    "the second free pin deletes without selecting a note pin first");
  assert.equal(notesStore.getLayout().pins[second], undefined);
  assert.ok(notesStore.getLayout().cards[a].anchors.main, "note pins are untouched");
  canvas.disconnectGeometry();
  canvas.root.remove();
});

test("a note-owned minor pin deletes after a main pin was selected", async () => {
  const a = await noteId("Blocked Minor A");
  await requestWrite({ type: "addCardAnchor", noteId: a, kind: "minor", x: 0.35, y: 0.5 });
  await tick();
  const layout = notesStore.getLayout();
  const anchorId = Object.keys(layout.cards[a].anchors).find(id => id !== "main");
  assert.ok(anchorId);
  const actions = [];
  const canvas = canvasFor(actions);
  canvas.update(notesStore.getAllNotes(), layout);

  selectPin(canvas.root.querySelector(`[data-pin-ref="n:${a}:main"]`));
  press(canvas, "Delete");
  await tick();
  assert.deepEqual(actions, [], "the main pin is still protected");
  assert.ok(notesStore.getLayout().cards[a].anchors[anchorId], "the minor pin survives the main no-op");

  selectPin(canvas.root.querySelector(`[data-pin-ref="n:${a}:${anchorId}"]`));
  press(canvas, "Delete");
  await tick();
  assert.deepEqual(actions.at(-1), { type: "delete", ref: `n:${a}:${anchorId}` },
    "the clicked minor pin is the delete target");
  assert.equal(notesStore.getLayout().cards[a].anchors[anchorId], undefined);
  assert.ok(notesStore.getLayout().cards[a].anchors.main, "the main anchor remains protected");
  canvas.disconnectGeometry();
  canvas.root.remove();
});

test("a deleted or re-rendered hover does not keep owning Delete", async () => {
  await requestWrite({ type: "boardPinAction", action: { type: "add", noteId: "", x: 850, y: 450 } });
  await requestWrite({ type: "boardPinAction", action: { type: "add", noteId: "", x: 900, y: 500 } });
  await tick();
  const layout = notesStore.getLayout();
  const [first, second] = Object.entries(layout.pins)
    .filter(([, pin]) => !pin.noteId).map(([id]) => id);
  assert.ok(first && second);
  const actions = [];
  const canvas = canvasFor(actions);
  canvas.update(notesStore.getAllNotes(), layout);

  event(canvas.root.querySelector(`[data-pin-ref="p:${first}"]`), "pointermove", 850, 450);
  assert.equal(canvas.hoverPinRef, `p:${first}`);
  press(canvas, "Delete");
  await tick();
  assert.deepEqual(actions.at(-1), { type: "delete", ref: `p:${first}` });
  assert.equal(canvas.hoverPinRef, null, "a deleted hovered pin stops owning Delete immediately");

  canvas.update(notesStore.getAllNotes(), notesStore.getLayout());
  assert.equal(canvas.hoverPinRef, null, "the render also drops the removed hover ref");

  const remaining = canvas.root.querySelector(`[data-pin-ref="p:${second}"]`);
  event(remaining, "pointermove", 900, 500);
  assert.equal(canvas.hoverPinRef, `p:${second}`);
  press(canvas, "Delete");
  await tick();
  assert.deepEqual(actions.at(-1), { type: "delete", ref: `p:${second}` },
    "hover deletion still works after the previous delete and render");
  assert.equal(notesStore.getLayout().pins[second], undefined);
  canvas.disconnectGeometry();
  canvas.root.remove();
});

test("pointerdown alone makes the clicked pin the delete target", async () => {
  const a = await noteId("Pointer Target A");
  await requestWrite({ type: "boardPinAction", action: { type: "add", noteId: "", x: 850, y: 450 } });
  await tick();
  const layout = notesStore.getLayout();
  const free = Object.entries(layout.pins).find(([, pin]) => !pin.noteId)[0];
  assert.ok(free);
  const actions = [];
  const canvas = canvasFor(actions);
  canvas.update(notesStore.getAllNotes(), layout);

  selectPin(canvas.root.querySelector(`[data-pin-ref="n:${a}:main"]`));
  press(canvas, "Delete");
  await tick();
  assert.deepEqual(actions, []);

  // No pointermove and no pointerup: the press itself must retarget the delete.
  event(canvas.root.querySelector(`[data-pin-ref="p:${free}"]`), "pointerdown", 850, 450);
  assert.equal(canvas.selectedPinRef, `p:${free}`);
  assert.equal(canvas.hoverPinRef, `p:${free}`);
  press(canvas, "Delete");
  await tick();
  assert.deepEqual(actions.at(-1), { type: "delete", ref: `p:${free}` });
  assert.equal(notesStore.getLayout().pins[free], undefined);
  canvas.disconnectGeometry();
  canvas.root.remove();
});

test("selected pins get feedback and clear on Escape, outside click and removal", async () => {
  const a = await noteId("Delete Feedback A");
  await requestWrite({ type: "addCardAnchor", noteId: a, kind: "minor", x: 0.3, y: 0.4 });
  await requestWrite({ type: "boardPinAction", action: { type: "add", noteId: "", x: 850, y: 450 } });
  await tick();
  const layout = notesStore.getLayout();
  const anchorId = Object.keys(layout.cards[a].anchors).find(id => id !== "main");
  const boardId = Object.keys(layout.pins).find(id => !layout.pins[id].noteId);
  assert.ok(boardId);
  const actions = [];
  const canvas = canvasFor(actions);
  canvas.update(notesStore.getAllNotes(), layout);
  const minor = () => canvas.root.querySelector(`[data-pin-ref="n:${a}:${anchorId}"]`);
  const main = () => canvas.root.querySelector(`[data-pin-ref="n:${a}:main"]`);
  const board = () => canvas.root.querySelector(`[data-pin-ref="p:${boardId}"]`);
  const minorLabel = canvas.pinLayer.querySelector(`[data-pin-ref="n:${a}:${anchorId}"]`);
  const baseLabel = minorLabel.getAttribute("aria-label");

  selectPin(minor());
  assert.equal(minor().classList.contains("jn-pin-selected"), true);
  assert.equal(canvas.selectedPinRef, `n:${a}:${anchorId}`);
  assert.equal(minor().getAttribute("aria-label"),
    game.i18n.localize("JN.Pin.SelectedMinor"));
  assert.equal(minor().getAttribute("title"), game.i18n.localize("JN.Pin.SelectedMinor"));
  assert.match(minor().getAttribute("aria-label"), /Delete.*Backspace/);

  press(canvas, "Escape");
  assert.equal(canvas.selectedPinRef, null);
  assert.equal(minor().classList.contains("jn-pin-selected"), false);
  assert.equal(minor().getAttribute("aria-label"), baseLabel);
  assert.equal(minor().getAttribute("title"), null);

  selectPin(board());
  assert.equal(board().classList.contains("jn-pin-selected"), true);
  event(canvas.root, "pointerdown", 640, 420);
  event(canvas.root, "pointerup", 640, 420);
  assert.equal(canvas.selectedPinRef, null, "outside click clears the selected pin");
  assert.equal(board().classList.contains("jn-pin-selected"), false);

  selectPin(main());
  assert.equal(main().classList.contains("jn-pin-selected"), true);
  assert.equal(main().getAttribute("aria-label"), game.i18n.localize("JN.Pin.SelectedMain"));
  assert.match(main().getAttribute("aria-label"), /permanent/);
  press(canvas, "Escape");
  assert.equal(canvas.selectedPinRef, null);

  selectPin(board());
  assert.equal(canvas.selectedPinRef, `p:${boardId}`,
    "a board pin becomes the selected pin after the previous one is dismissed");
  const withoutPin = structuredClone(notesStore.getLayout());
  delete withoutPin.pins[boardId];
  canvas.update(notesStore.getAllNotes(), withoutPin);
  assert.equal(canvas.selectedPinRef, null, "a disappearing pin clears the selection");
  assert.equal(canvas.root.querySelector(`[data-pin-ref="p:${boardId}"]`), null);

  canvas.update(notesStore.getAllNotes(), notesStore.getLayout());
  press(canvas, "Escape");
  selectPin(board());
  assert.equal(canvas.selectedPinRef, `p:${boardId}`, "board pin selected before the final delete");
  press(canvas, "Delete");
  press(canvas, "Delete");
  assert.equal(canvas.selectedPinRef, null);
  assert.equal(board().classList.contains("jn-pin-selected"), false,
    "successful delete removes the selected feedback immediately");
  await tick();
  assert.equal(notesStore.getLayout().pins[boardId], undefined);
  canvas.disconnectGeometry();
  canvas.root.remove();
});
