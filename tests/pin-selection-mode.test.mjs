import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

const dom = new JSDOM("<!doctype html><body></body>", {
  pretendToBeVisual: true, url: "http://localhost/"
});
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter"
]) {
  if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.showdown = showdown;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("PinModeGM0000001", { isGM: true, name: "GM" });
const editorUser = makeUser("PinModePlayer001", { name: "Alex" });
const env = installFoundry({ user: gm, users: [gm, editorUser] });
await makeContainers(env);
const STRINGS = {
  "JN.Pin.Main": "Main pin",
  "JN.Pin.Minor": "Pin",
  "JN.Pin.SelectedMain": "Main pin selected. It is permanent and cannot be deleted.",
  "JN.Pin.SelectedMinor": "Pin selected. Press Delete or Backspace to remove it.",
  "JN.Pin.SelectionCount": "{count} pins selected",
  "JN.Pin.DeleteConfirmTitle": "Delete pins",
  "JN.Pin.DeleteConfirmMixed": "Delete {removable} removable pins? {main} main pins will stay. {links} connected links will also be removed.",
  "JN.Pin.DeleteConfirm": "Delete {removable} removable pins? {links} connected links will also be removed.",
  "JN.Pin.MainUndeletable": "Main pins are permanent and cannot be deleted. Select removable pins instead.",
  "JN.Pin.MoveRejected": "Nothing was moved: a note in this selection is locked or changed.",
  "JN.Pin.DeleteRejected": "Nothing was deleted: a pin is locked or no longer available.",
  "JN.Lock.LockedAction": "Someone else is editing this note.",
  "JN.TopBar.Offline": "A GM must be connected to edit shared notes."
};
const localize = game.i18n.localize;
game.i18n.localize = (key, data) => {
  const value = STRINGS[key] ?? localize(key, data);
  return data ? String(value).replace(/\{(\w+)\}/g, (_, name) => String(data[name] ?? "")) : value;
};
const warnings = [];
ui.notifications.warn = message => warnings.push(String(message));
const dialogs = [];
foundry.applications = { api: {
  ApplicationV2: class {
    constructor() { this.element = null; }
    render() { return this; }
    close() { this.closed = true; return this; }
  },
  DialogV2: {
    confirm: async options => { dialogs.push(options); return confirmAnswer; },
    prompt: async () => null,
    wait: async () => null
  }
} };
let confirmAnswer = true;
foundry.utils.cleanHTML = html => html;

const { registerSocket, requestWrite } = await import("../scripts/socket.mjs");
const { notesStore } = await import("../scripts/store/notes-store.mjs");
const { readLinks } = await import("../scripts/board/link-store.mjs");
const editSession = await import("../scripts/edit-session.mjs");
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { default: JournalApp } = await import("../scripts/app/journal-app.mjs");
const { pinRef, boardPinRef } = await import("../scripts/board-pins.mjs");
const { default: PrivateWorkspace } = await import("../scripts/app/private-workspace.mjs");
const { privateStore } = await import("../scripts/store/private-store.mjs");
registerSocket();
const tick = () => new Promise(resolve => setTimeout(resolve, 50));
const waitFor = async (check, timeout = 2000) => {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (check()) return true;
    await tick();
  }
  return check();
};
const frame = () => new Promise(resolve => dom.window.requestAnimationFrame(() => resolve()));
const event = (target, type, x = 0, y = 0, options = {}) => target.dispatchEvent(
  new MouseEvent(type, {
    bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, ...options
  }));
const click = (target, x = 0, y = 0, options = {}) => {
  event(target, "pointerdown", x, y, options);
  event(target, "pointerup", x, y, options);
};
const press = (canvas, key) => canvas.root.dispatchEvent(
  new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key }));

const NOTE_SKIN = { style: "sticky", authorId: gm.id, blocks: [], links: [], attachment: {} };
const makeNote = (id, links = [], attachment = {}) => ({
  _id: id,
  name: id,
  system: {
    ...structuredClone(NOTE_SKIN),
    links: structuredClone(links),
    attachment: { mainPinEnabled: true, pinStyle: "enamel", ...attachment }
  }
});
const manualCard = (id, x, y, anchors) => ({
  x, y, rotation: 0,
  sizing: { mode: "manual", width: 200, minHeight: 100 },
  anchors
});
const mainAnchor = () => ({ kind: "main", x: 0.5, y: 0, createdBy: gm.id });
const mount = (callbacks = {}) => {
  const canvas = new JournalCanvas({ onSelectNote() {}, ...callbacks });
  document.body.append(canvas.root);
  canvas.pinsEnabled = true;
  return canvas;
};
const cleanup = canvas => {
  canvas.disconnectGeometry();
  canvas.root.remove();
};
const lockNote = (noteId) => {
  const grant = editSession.grantLease({
    noteId, userId: editorUser.id, userName: "Alex", clientSessionId: "pin-mode-lock"
  });
  editSession.applyLeaseChanged({
    type: "noteEditLeaseChanged",
    noteId,
    lease: { ...grant.lease, userName: "Alex" },
    gmEpoch: editSession.authorityEpoch()
  });
};

test("Pins only click selection uses attached refs, additive rules and clears incompatible kinds", () => {
  const a = makeNote("pinmodeA00000001");
  const b = makeNote("pinmodeB00000001");
  const layout = {
    cards: {
      [a._id]: manualCard(a._id, 100, 100, {
        main: mainAnchor(),
        left: { kind: "minor", x: 0, y: 0.5, createdBy: gm.id }
      }),
      [b._id]: manualCard(b._id, 400, 100, { main: mainAnchor() })
    },
    labels: {}, pinLinks: {},
    pins: {
      owned: { noteId: a._id, x: 0.8, y: 0.2, isDefault: false },
      free: { noteId: "", x: 900, y: 400, isDefault: false }
    }
  };
  const selectedNotes = [];
  const edits = [];
  const canvas = mount({
    onSelectNote: id => selectedNotes.push(id),
    onEditNote: (...args) => edits.push(args)
  });
  try {
    canvas.update([a, b], layout);
    canvas.setSelectionMode({ mode: "pins", excludeMainPins: false });
    const minor = canvas.pinLayer.querySelector(`[data-pin-ref="${pinRef(a._id, "left")}"]`);
    const main = canvas.pinLayer.querySelector(`[data-pin-ref="${pinRef(a._id, "main")}"]`);
    const owned = canvas.pinLayer.querySelector(`[data-pin-ref="${boardPinRef("owned")}"]`);
    const free = canvas.pinLayer.querySelector(`[data-pin-ref="${boardPinRef("free")}"]`);
    assert.ok(minor && main && owned && free);

    click(minor, 0, 150);
    assert.deepEqual(canvas.getSelectedPinRefs(), [pinRef(a._id, "left")]);
    assert.deepEqual(canvas.getSelectedNoteIds(), [], "clicking an attached pin never selects its owner");
    assert.equal(selectedNotes.at(-1), null);
    assert.equal(edits.length, 0, "clicking a pin never opens the note editor");
    assert.equal(canvas.pinPopoverElement.hidden, true, "tapping a pin never opens the on-pin popover");
    assert.equal(canvas.pinSelectionStatus.textContent, "1 pins selected");

    click(main, 200, 100, { ctrlKey: true });
    assert.deepEqual(canvas.getSelectedPinRefs().sort(), [pinRef(a._id, "left"), pinRef(a._id, "main")].sort(),
      "Ctrl-click adds a main pin to the same selection");
    click(minor, 0, 150, { metaKey: true });
    assert.deepEqual(canvas.getSelectedPinRefs(), [pinRef(a._id, "main")],
      "Cmd-click removes an already-selected ref");

    click(owned, 500, 150, { ctrlKey: true });
    click(free, 900, 400, { ctrlKey: true });
    assert.equal(canvas.getSelectedPinRefs().length, 3,
      "note-owned and free board pins are selectable pin refs in Pins only");

    click(canvas.root, 700, 500);
    assert.deepEqual(canvas.getSelectedPinRefs(), [], "empty canvas clears the pin selection");
    click(canvas.cardEls.get(a._id), 200, 150);
    assert.deepEqual(canvas.getSelectedPinRefs(), [], "a card click clears without selecting the card");
    assert.deepEqual(canvas.getSelectedNoteIds(), []);
  } finally {
    cleanup(canvas);
  }
});

test("Pins only box selection includes attached and free refs and Exclude main pins filters both paths", () => {
  const a = makeNote("pinboxA000000001");
  const b = makeNote("pinboxB000000001");
  const layout = {
    cards: {
      [a._id]: manualCard(a._id, 100, 100, {
        main: mainAnchor(),
        inner: { kind: "minor", x: 0.5, y: 0.5, createdBy: gm.id }
      }),
      [b._id]: manualCard(b._id, 500, 100, { main: mainAnchor() })
    },
    labels: {}, pinLinks: {},
    pins: { free: { noteId: "", x: 900, y: 400, isDefault: false } }
  };
  const canvas = mount();
  try {
    canvas.update([a, b], layout);
    const boxSelect = () => {
      event(canvas.root, "pointerdown", 0, 0);
      event(canvas.root, "pointermove", 1200, 700);
      event(canvas.root, "pointerup", 1200, 700);
    };
    canvas.setSelectionMode({ mode: "pins", excludeMainPins: false });
    boxSelect();
    assert.deepEqual(canvas.getSelectedPinRefs().sort(), [
      pinRef(a._id, "inner"), pinRef(a._id, "main"), pinRef(b._id, "main"), boardPinRef("free")
    ].sort(), "box selection adds attached and free pin refs, never owner notes");
    assert.deepEqual(canvas.getSelectedNoteIds(), []);

    canvas.setSelectionMode({ mode: "pins", excludeMainPins: true });
    assert.deepEqual(canvas.getSelectedPinRefs().sort(), [
      pinRef(a._id, "inner"), boardPinRef("free")
    ].sort(), "turning on Exclude drops selected mains");
    boxSelect();
    assert.deepEqual(canvas.getSelectedPinRefs().sort(), [
      pinRef(a._id, "inner"), boardPinRef("free")
    ].sort(), "Exclude main pins filters box selection but keeps attached minors");

    click(canvas.pinLayer.querySelector(`[data-pin-ref="${pinRef(a._id, "main")}"]`), 200, 100);
    assert.deepEqual(canvas.getSelectedPinRefs().sort(), [
      pinRef(a._id, "inner"), boardPinRef("free")
    ].sort(), "Exclude main pins also filters click selection");
  } finally {
    cleanup(canvas);
  }
});

test("placement and Pins only have explicit precedence and a click never both selects and links", () => {
  const a = makeNote("pinplaceA0000001");
  const layout = {
    cards: { [a._id]: manualCard(a._id, 100, 100, { main: mainAnchor() }) },
    labels: {}, pins: {}, pinLinks: {}
  };
  const modes = [];
  const actions = [];
  const canvas = mount({
    onSelectionModeChange: mode => modes.push(mode),
    onBoardPinAction: action => actions.push(action)
  });
  try {
    canvas.update([a], layout);
    const main = () => canvas.pinLayer.querySelector(`[data-pin-ref="${pinRef(a._id, "main")}"]`);
    canvas.setSelectionMode({ mode: "pins", excludeMainPins: false });
    canvas.togglePinTool();
    assert.equal(canvas.selectionMode, "all", "arming the Pin tool ends Pins only");
    assert.equal(canvas.pinTool, true);
    assert.deepEqual(modes, ["all"], "the host sees the mode change for its toolbar radio");

    canvas.setSelectionMode({ mode: "pins", excludeMainPins: false });
    assert.equal(canvas.pinTool, false, "selecting Pins only disarms placement");
    assert.equal(canvas.root.classList.contains("jn-placing-pin"), false);

    canvas.toggleLinkTool();
    assert.equal(canvas.linkPlacement !== null, true);
    canvas.setSelectionMode({ mode: "pins", excludeMainPins: false });
    assert.equal(canvas.linkPlacement, null, "Pins only cancels the link tool");
    assert.equal(canvas.root.dataset.placingLink, undefined);
    assert.equal(canvas.root.querySelector(".jn-link-preview"), null);

    click(main(), 200, 100);
    assert.equal(canvas.pinInteraction, null, "a Pins-only pin click does not arm a thread gesture");
    assert.equal(canvas.root.querySelector(".jn-link-preview"), null, "no link preview appears");
    click(main(), 200, 100);
    assert.equal(actions.some(action => action.type === "connect"), false,
      "two pin clicks never complete a link while Pins only is active");
    assert.deepEqual(canvas.getSelectedPinRefs(), [pinRef(a._id, "main")]);
  } finally {
    cleanup(canvas);
  }
});

test("attached main and minor handles drag owners once and free pins by the same delta", async () => {
  const a = makeNote("pindragA00000001");
  const b = makeNote("pindragB00000001");
  const link = {
    id: "pinDragLink", targetId: b._id, targetAnchorId: "main",
    sourceAnchorId: "inner", sourcePoint: { x: 0.5, y: 0.5 }, targetPoint: { x: 0.5, y: 0 },
    sourceSide: "right", targetSide: "left", color: "", label: ""
  };
  const withLink = makeNote(a._id, [link]);
  const layout = {
    cards: {
      [a._id]: manualCard(a._id, 100, 100, {
        main: mainAnchor(),
        inner: { kind: "minor", x: 0.5, y: 0.5, createdBy: gm.id }
      }),
      [b._id]: manualCard(b._id, 600, 100, { main: mainAnchor() })
    },
    labels: {}, pinLinks: {},
    pins: {
      owned: { noteId: a._id, x: 0.25, y: 0.75, isDefault: false },
      free: { noteId: "", x: 1000, y: 300, isDefault: false }
    }
  };
  const moves = [];
  const pinActions = [];
  const canvas = mount({
    onMoveCard: (noteId, x, y) => { moves.push([{ noteId, x, y }]); return true; },
    onBoardPinAction: action => { pinActions.push(action); return true; }
  });
  try {
    canvas.update([withLink, b], layout);
    canvas.setSelectionMode({ mode: "pins", excludeMainPins: false });
    const main = canvas.pinLayer.querySelector(`[data-pin-ref="${pinRef(a._id, "main")}"]`);
    const inner = canvas.pinLayer.querySelector(`[data-pin-ref="${pinRef(a._id, "inner")}"]`);
    const owned = canvas.pinLayer.querySelector(`[data-pin-ref="${boardPinRef("owned")}"]`);
    const free = canvas.pinLayer.querySelector(`[data-pin-ref="${boardPinRef("free")}"]`);
    click(main, 200, 100);
    click(inner, 200, 150, { ctrlKey: true });
    click(owned, 150, 175, { ctrlKey: true });
    click(free, 1000, 300, { ctrlKey: true });
    assert.equal(canvas.getSelectedPinRefs().length, 4);
    const beforeInner = { left: inner.style.left, top: inner.style.top };
    const beforeCardLeft = Number.parseFloat(canvas.cardEls.get(a._id).style.left);
    const path = canvas.svg.querySelector(`g[data-id="${link.id}"] .jn-thread-layer`);
    const beforePath = path?.getAttribute("d");
    assert.ok(beforePath);

    event(main, "pointerdown", 200, 100);
    event(canvas.root, "pointermove", 250, 140);
    event(canvas.root, "pointerup", 250, 140);
    await tick();
    await frame();

    assert.equal(moves.length, 1, "all selected pins on one note move that note once");
    assert.deepEqual(moves[0].map(move => move.noteId), [a._id]);
    assert.ok(Math.abs(moves[0][0].x - 150) < 1e-9 && Math.abs(moves[0][0].y - 140) < 1e-9);
    assert.equal(pinActions.filter(action => action.noteId).length, 0,
      "the attached board pin never converts to a free pin");
    assert.deepEqual(pinActions.at(-1), {
      type: "move", ref: boardPinRef("free"), noteId: "", x: 1050, y: 340
    }, "selected free pins move independently by the same world delta");
    assert.equal(canvas.getSelectedPinRefs().length, 4, "a drag keeps the pin selection");

    canvas.refreshGeometry();
    assert.ok(Math.abs(
      (Number.parseFloat(inner.style.left) - Number.parseFloat(beforeInner.left))
      - (Number.parseFloat(canvas.cardEls.get(a._id).style.left) - beforeCardLeft)
    ) < 1e-6, "the attached pin keeps its normalized position on the moved owner");
    assert.notEqual(path.getAttribute("d"), beforePath, "connected links follow the moved owner");
  } finally {
    cleanup(canvas);
  }
});

test("a locked owner rejects the entire pin group before any write", async () => {
  const a = makeNote("pinlockA00000001");
  const b = makeNote("pinlockB00000001");
  const layout = {
    cards: {
      [a._id]: manualCard(a._id, 100, 100, {
        main: mainAnchor(), inner: { kind: "minor", x: 0.5, y: 0.5, createdBy: gm.id }
      }),
      [b._id]: manualCard(b._id, 600, 100, { main: mainAnchor() })
    },
    labels: {}, pinLinks: {},
    pins: { free: { noteId: "", x: 1000, y: 300, isDefault: false } }
  };
  const moves = [];
  const pinActions = [];
  const canvas = mount({
    onMoveCards: list => { moves.push(list); return true; },
    onBoardPinAction: action => { pinActions.push(action); return true; }
  });
  try {
    lockNote(a._id);
    canvas.update([a, b], layout);
    canvas.setSelectionMode({ mode: "pins", excludeMainPins: false });
    const main = canvas.pinLayer.querySelector(`[data-pin-ref="${pinRef(a._id, "main")}"]`);
    const free = canvas.pinLayer.querySelector(`[data-pin-ref="${boardPinRef("free")}"]`);
    click(main, 200, 100);
    click(free, 1000, 300, { ctrlKey: true });
    const before = canvas.cardEls.get(a._id).style.left;

    event(main, "pointerdown", 200, 100);
    event(canvas.root, "pointermove", 300, 200);
    event(canvas.root, "pointerup", 300, 200);
    await tick();

    assert.equal(moves.length, 0, "no owner is moved when one selected owner is locked");
    assert.equal(pinActions.length, 0, "free pins are not moved as an allowed subset");
    assert.equal(warnings.at(-1), STRINGS["JN.Lock.LockedAction"]);
    assert.equal(canvas.cardEls.get(a._id).style.left, before, "the preview is restored");
  } finally {
    editSession.clearEditorState?.("test");
    cleanup(canvas);
  }
});

test("a rejected card move restores every preview and skips the free-pin subset", async () => {
  const a = makeNote("pinrejectA0000001");
  const layout = {
    cards: { [a._id]: manualCard(a._id, 100, 100, { main: mainAnchor() }) },
    labels: {}, pinLinks: {},
    pins: { free: { noteId: "", x: 1000, y: 300, isDefault: false } }
  };
  const pinActions = [];
  const canvas = mount({
    onMoveCard: () => false,
    onBoardPinAction: action => { pinActions.push(action); return true; }
  });
  try {
    canvas.update([a], layout);
    canvas.setSelectionMode({ mode: "pins", excludeMainPins: false });
    const main = canvas.pinLayer.querySelector(`[data-pin-ref="${pinRef(a._id, "main")}"]`);
    const free = canvas.pinLayer.querySelector(`[data-pin-ref="${boardPinRef("free")}"]`);
    click(main, 200, 100);
    click(free, 1000, 300, { ctrlKey: true });
    const before = canvas.cardEls.get(a._id).style.left;
    event(main, "pointerdown", 200, 100);
    event(canvas.root, "pointermove", 260, 150);
    event(canvas.root, "pointerup", 260, 150);
    await tick();
    assert.equal(canvas.cardEls.get(a._id).style.left, before, "the card preview is restored");
    assert.equal(pinActions.length, 0, "free pins are not written after a rejected owner move");
    assert.equal(warnings.at(-1), STRINGS["JN.Pin.MoveRejected"]);
  } finally {
    cleanup(canvas);
  }
});

test("the pin delete plan counts removables, mains and unique links once", async () => {
  const a = makeNote("pindelA000000001", [
    {
      id: "noteLink1", targetId: "pindelB000000001", sourceAnchorId: "minor1",
      targetAnchorId: "main", sourcePoint: { x: 0.2, y: 0.5 }, targetPoint: { x: 0.5, y: 0 },
      color: "", label: ""
    },
    {
      id: "noteLink2", targetId: "pindelB000000001", sourcePinRef: boardPinRef("owned"),
      targetAnchorId: "main", sourcePoint: { x: 0.8, y: 0.2 }, targetPoint: { x: 0.5, y: 0 },
      color: "", label: ""
    }
  ]);
  const b = makeNote("pindelB000000001");
  const layout = {
    cards: {
      [a._id]: manualCard(a._id, 100, 100, {
        main: mainAnchor(),
        minor1: { kind: "minor", x: 0.2, y: 0.5, createdBy: gm.id },
        minor2: { kind: "minor", x: 0.5, y: 1, createdBy: gm.id }
      }),
      [b._id]: manualCard(b._id, 600, 100, { main: mainAnchor() })
    },
    labels: {},
    pins: {
      owned: { noteId: a._id, x: 0.8, y: 0.2, isDefault: false },
      free: { noteId: "", x: 1000, y: 300, isDefault: false }
    },
    pinLinks: {
      l1: { source: pinRef(a._id, "minor1"), target: pinRef(b._id, "main") },
      l2: { source: boardPinRef("free"), target: pinRef(a._id, "minor2") },
      l3: { source: pinRef(b._id, "main"), target: boardPinRef("owned") },
      keep: { source: pinRef(b._id, "main"), target: pinRef(a._id, "main") }
    }
  };
  const plans = [];
  const batches = [];
  const canvas = mount({
    onDeletePins: plan => plans.push(plan),
    onDeletePinsBatch: refs => { batches.push(refs); return true; }
  });
  try {
    canvas.update([a, b], layout);
    canvas.setSelectionMode({ mode: "pins", excludeMainPins: false });
    const refs = [
      pinRef(a._id, "minor1"), pinRef(a._id, "main"), pinRef(a._id, "minor2"),
      boardPinRef("owned"), boardPinRef("free")
    ];
    canvas.selectedPinRefs = new Set(refs);
    press(canvas, "Delete");
    assert.equal(plans.length, 1, "Delete asks the host to confirm the selection");
    const plan = plans[0];
    assert.deepEqual(plan.removable.sort(), [
      pinRef(a._id, "minor1"), pinRef(a._id, "minor2"), boardPinRef("owned"), boardPinRef("free")
    ].sort());
    assert.deepEqual(plan.main, [pinRef(a._id, "main")]);
    assert.equal(plan.connectedLinks, 5,
      "l1, l2, l3 and both note-link endpoints count once each; the untouched main link stays out");
    assert.equal(batches.length, 0, "the prompt callback writes nothing by itself");

    await canvas.deletePins(plan.removable);
    assert.equal(batches.length, 1, "one grouped write contains every removable ref");
    assert.deepEqual(batches[0].sort(), plan.removable.sort());
    assert.deepEqual(canvas.getSelectedPinRefs(), [pinRef(a._id, "main")],
      "the main pin that was not deleted stays selected");
  } finally {
    cleanup(canvas);
  }
});

test("main-only Delete is a clear no-op and never falls through to notes or links", () => {
  const a = makeNote("pinmainA00000001");
  const b = makeNote("pinmainB00000001", [{
    id: "mainNoteLink", targetId: "pinmainA00000001", color: "", label: ""
  }]);
  const layout = {
    cards: {
      [a._id]: manualCard(a._id, 100, 100, { main: mainAnchor() }),
      [b._id]: manualCard(b._id, 600, 100, { main: mainAnchor() })
    },
    labels: {}, pins: {}, pinLinks: {}
  };
  const plans = [];
  let deletedNotes = 0;
  let deletedLinks = 0;
  const canvas = mount({
    onDeletePins: plan => plans.push(plan),
    onDeleteNotes: () => { deletedNotes += 1; },
    onDeleteLink: () => { deletedLinks += 1; }
  });
  try {
    canvas.update([a, b], layout);
    canvas.setSelectionMode({ mode: "pins", excludeMainPins: false });
    click(canvas.pinLayer.querySelector(`[data-pin-ref="${pinRef(a._id, "main")}"]`), 200, 100);
    canvas.selectedLinkId = "mainNoteLink";
    press(canvas, "Delete");
    press(canvas, "Backspace");
    assert.equal(plans.length, 0);
    assert.equal(deletedNotes, 0, "the owning note is never deleted");
    assert.equal(deletedLinks, 0, "a selected link is never a fallback delete target");
    assert.equal(warnings.at(-1), STRINGS["JN.Pin.MainUndeletable"]);
  } finally {
    cleanup(canvas);
  }
});

test("shared deletePins removes all removable pins and links once and writes nothing on conflict", async () => {
  const a = (await requestWrite({
    type: "createNote", body: "# Batch Delete A", layout: "plain",
    skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
    x: 10, y: 20
  })).noteId;
  const b = (await requestWrite({
    type: "createNote", body: "# Batch Delete B", layout: "plain",
    skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
    x: 400, y: 20
  })).noteId;
  await requestWrite({ type: "addCardAnchor", noteId: a, kind: "minor", x: 0.2, y: 0.5 });
  await requestWrite({ type: "addCardAnchor", noteId: a, kind: "minor", x: 0.8, y: 0.5 });
  await requestWrite({ type: "boardPinAction", action: { type: "add", noteId: a, x: 0.5, y: 0.8 } });
  await requestWrite({ type: "boardPinAction", action: { type: "add", noteId: "", x: 900, y: 400 } });
  await tick();
  let layout = notesStore.getLayout();
  const minors = Object.keys(layout.cards[a].anchors).filter(id => id !== "main");
  const owned = Object.entries(layout.pins).find(([, pin]) => pin.noteId === a)[0];
  const free = Object.entries(layout.pins).find(([, pin]) => !pin.noteId)[0];
  await requestWrite({ type: "createLink", sourceId: a, targetId: b,
    sourceAnchorId: minors[0], targetAnchorId: "main" });
  await requestWrite({ type: "boardPinAction", action: { type: "connect",
    source: `p:${owned}`, target: `p:${free}` } });
  await tick();
  layout = notesStore.getLayout();
  const noteLinkId = readLinks(notesStore.getNote(a))[0].id;
  const pinLinkId = Object.keys(layout.pinLinks)[0];
  const refs = [`n:${a}:${minors[0]}`, `n:${a}:${minors[1]}`, `p:${owned}`, `p:${free}`];

  await requestWrite({ type: "deletePins", refs: [...refs, `n:${a}:main`] });
  await tick();
  layout = notesStore.getLayout();
  assert.ok(minors.every(id => layout.cards[a].anchors[id]), "an invalid main ref rejects the whole batch");
  for (const id of minors) assert.ok(layout.cards[a].anchors[id]);
  assert.ok(layout.pins[owned] && layout.pins[free]);
  assert.ok(layout.pinLinks[pinLinkId]);
  assert.ok(readLinks(notesStore.getNote(a)).some(link => link.id === noteLinkId));

  await requestWrite({ type: "deletePins", refs });
  await tick();
  layout = notesStore.getLayout();
  for (const id of minors) assert.equal(layout.cards[a].anchors[id], undefined);
  assert.equal(layout.pins[owned], undefined);
  assert.equal(layout.pins[free], undefined);
  assert.equal(layout.pinLinks[pinLinkId], undefined, "every connected pin link is removed once");
  assert.equal(readLinks(notesStore.getNote(a)).some(link => link.id === noteLinkId), false,
    "the note-link endpoint that referenced a removable pin is removed");
  assert.ok(notesStore.getNote(a), "the owning note is never deleted");
  assert.ok(layout.cards[a].anchors.main, "the main pin survives");
});

test("legacy mainPinEnabled:false keeps reading safely without rendering or deleting the main pin", () => {
  const a = makeNote("pinlegacyA0000001", [], { mainPinEnabled: false });
  const layout = {
    cards: { [a._id]: manualCard(a._id, 100, 100, { main: mainAnchor() }) },
    labels: {}, pins: { free: { noteId: "", x: 500, y: 300, isDefault: false } }, pinLinks: {}
  };
  const canvas = mount();
  try {
    canvas.update([a], layout);
    assert.equal(canvas.pinLayer.querySelector(`[data-pin-ref="${pinRef(a._id, "main")}"]`), null,
      "a saved disabled main pin is projected non-destructively as not rendered");
    assert.ok(canvas.pinLayer.querySelector(`[data-pin-ref="${boardPinRef("free")}"]`));
    assert.deepEqual(canvas.getPinDeletionPlan().removable, []);
    canvas.setSelectionMode({ mode: "pins", excludeMainPins: false });
    event(canvas.root, "pointerdown", 0, 0);
    event(canvas.root, "pointermove", 700, 500);
    event(canvas.root, "pointerup", 700, 500);
    assert.deepEqual(canvas.getSelectedPinRefs(), [boardPinRef("free")]);
    assert.equal(canvas.pinLayer.querySelector(`[data-pin-ref="${boardPinRef("free")}"]`).classList
      .contains("jn-pin-selected"), true);
  } finally {
    cleanup(canvas);
  }
});

test("JournalApp deletes a mixed pin selection once without a confirmation", async () => {
  const a = (await requestWrite({
    type: "createNote", body: "# Prompt Delete A", layout: "plain",
    skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
    x: 30, y: 30
  })).noteId;
  const b = (await requestWrite({
    type: "createNote", body: "# Prompt Delete B", layout: "plain",
    skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
    x: 500, y: 30
  })).noteId;
  await requestWrite({ type: "addCardAnchor", noteId: a, kind: "minor", x: 0.2, y: 0.5 });
  await requestWrite({ type: "boardPinAction", action: { type: "add", noteId: "", x: 900, y: 400 } });
  await tick();
  const layout = notesStore.getLayout();
  const minor = Object.keys(layout.cards[a].anchors).find(id => id !== "main");
  const free = Object.entries(layout.pins).find(([, pin]) => !pin.noteId)[0];
  await requestWrite({ type: "createLink", sourceId: a, targetId: b,
    sourceAnchorId: minor, targetAnchorId: "main" });
  await requestWrite({ type: "boardPinAction", action: { type: "connect",
    source: `n:${a}:${minor}`, target: `p:${free}` } });
  await tick();

  const app = new JournalApp();
  const host = document.createElement("div");
  document.body.append(host);
  app.element = host;
  app._onFirstRender?.();
  const context = await app._prepareContext();
  app._replaceHTML(await app._renderHTML(context), host);
  app._onRender?.();
  try {
    const canvasRoot = host.querySelector(".jn-canvas");
    assert.ok(canvasRoot);
    const pins = host.querySelector('input[data-selection-mode="pins"]');
    pins.checked = true;
    pins.dispatchEvent(new Event("change", { bubbles: true }));
    const main = canvasRoot.querySelector(`[data-pin-ref="${pinRef(a, "main")}"]`);
    const minorPin = canvasRoot.querySelector(`[data-pin-ref="${pinRef(a, minor)}"]`);
    const freePin = canvasRoot.querySelector(`[data-pin-ref="${boardPinRef(free)}"]`);
    assert.ok(main && minorPin && freePin);
    click(main, 200, 100);
    click(minorPin, 100, 150, { ctrlKey: true });
    click(freePin, 900, 400, { ctrlKey: true });

    const beforeDialogs = dialogs.length;
    canvasRoot.dispatchEvent(new KeyboardEvent("keydown", {
      bubbles: true, cancelable: true, key: "Delete"
    }));
    assert.equal(await waitFor(() => notesStore.getLayout().cards[a].anchors[minor] === undefined), true);
    assert.equal(dialogs.length, beforeDialogs, "a mixed selection deletes without asking");
    const after = notesStore.getLayout();
    assert.equal(after.pins[free], undefined, "the free pin is removed in the same action");
    assert.ok(after.cards[a].anchors.main, "the main pin stays");
    assert.ok(notesStore.getNote(a), "the owning note is never deleted");
    assert.equal(Object.values(after.pinLinks).some(link =>
      link.source === `n:${a}:${minor}` || link.target === `n:${a}:${minor}`), false);
  } finally {
    confirmAnswer = true;
    app._onClose?.();
    host.remove();
  }
});

test("one Delete removes selected notes, pins and links together without confirmation", async () => {
  const skin = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
  const a = (await requestWrite({
    type: "createNote", body: "# Mixed A", layout: "plain", skin, x: 30, y: 30
  })).noteId;
  const b = (await requestWrite({
    type: "createNote", body: "# Mixed B", layout: "plain", skin, x: 500, y: 30
  })).noteId;
  const c = (await requestWrite({
    type: "createNote", body: "# Mixed C", layout: "plain", skin, x: 900, y: 30
  })).noteId;
  await requestWrite({ type: "boardPinAction", action: { type: "add", noteId: "", x: 900, y: 500 } });
  await requestWrite({ type: "createLink", sourceId: a, targetId: b, sourceAnchorId: "main", targetAnchorId: "main" });
  await tick();
  const layout = notesStore.getLayout();
  const free = Object.entries(layout.pins).find(([, pin]) => !pin.noteId)[0];
  const link = readLinks(notesStore.getSharedPage(a))[0];
  assert.ok(free && link);

  const app = new JournalApp();
  const host = document.createElement("div");
  document.body.append(host);
  app.element = host;
  app._onFirstRender?.();
  const context = await app._prepareContext();
  app._replaceHTML(await app._renderHTML(context), host);
  app._onRender?.();
  try {
    const canvas = app._sharedCanvas();
    canvas.selection.setSelection([c], c, [], [boardPinRef(free)], [link.id]);
    assert.equal(new Set(canvas.getSelectedNoteIds()).has(c), true);
    assert.equal(canvas.getSelectedPinRefs().includes(boardPinRef(free)), true);
    assert.equal(canvas.selectedLinkIds.has(link.id), true);

    const beforeDialogs = dialogs.length;
    const canvasRoot = host.querySelector(".jn-canvas");
    canvasRoot.dispatchEvent(new KeyboardEvent("keydown", {
      bubbles: true, cancelable: true, key: "Delete"
    }));

    assert.equal(await waitFor(() => Boolean(notesStore.getSharedPage(c)?.system.deleted)), true);
    assert.equal(await waitFor(() => notesStore.getLayout().pins[free] === undefined), true);
    assert.equal(await waitFor(() =>
      !readLinks(notesStore.getSharedPage(a)).some(item => item.id === link.id)), true);
    assert.equal(dialogs.length, beforeDialogs, "no confirmation is shown");
    assert.equal(notesStore.getSharedPage(a).system.deleted ?? null, null,
      "the unrelated link source note stays live");
    assert.equal(notesStore.getSharedPage(b).system.deleted ?? null, null,
      "the unrelated link target note stays live");
    assert.equal(await app._undo.undoLatest(), true);
    assert.equal(notesStore.getSharedPage(c).system.deleted, null, "one Undo restores the selected note");
    assert.ok(notesStore.getLayout().pins[free], "the same Undo restores the free pin");
    assert.ok(readLinks(notesStore.getSharedPage(a)).some(item => item.id === link.id),
      "the same Undo restores the independently selected link");
    assert.equal(await app._undo.redoLatest(), true);
    assert.ok(notesStore.getSharedPage(c).system.deleted);
    assert.equal(notesStore.getLayout().pins[free], undefined);
    assert.equal(readLinks(notesStore.getSharedPage(a)).some(item => item.id === link.id), false);

  } finally {
    app._onClose?.();
    host.remove();
  }
});

test("private attached-pin drag moves the owner through the private move path", async () => {
  const page = await privateStore.createFor(gm);
  const workspace = new PrivateWorkspace();
  workspace.setPage(page);
  const { note: a, card: cardA } = privateStore.makeNote({
    body: "# Private Drag A", layout: "plain", x: 20, y: 20,
    cards: workspace.layout().cards, notes: workspace.workspace.notes
  });
  workspace.workspace.notes[a.id] = a;
  workspace.workspace.layout.cards[a.id] = cardA;
  cardA.anchors = {
    main: mainAnchor(),
    minor: { kind: "minor", x: 0.2, y: 0.5, createdBy: gm.id }
  };
  workspace.workspace.layout.pins = {
    owned: { noteId: a.id, x: 0.8, y: 0.2, isDefault: false }
  };
  await privateStore.save(page, workspace.workspace, privateStore.flags(page).rev);
  const canvas = workspace.canvas;
  document.body.append(canvas.root);
  canvas.pinsEnabled = true;
  try {
    canvas.update(workspace.notes(), workspace.layout());
    canvas.setSelectionMode({ mode: "pins", excludeMainPins: false });
    const pin = canvas.pinLayer.querySelector(`[data-pin-ref="${pinRef(a.id, "minor")}"]`);
    assert.ok(pin);
    const startCard = { ...privateStore.read(page).layout.cards[a.id] };
    click(pin, 100, 150);
    event(pin, "pointerdown", 100, 150);
    event(canvas.root, "pointermove", 150, 190);
    event(canvas.root, "pointerup", 150, 190);
    await tick();
    const after = privateStore.read(page);
    assert.ok(Math.abs(after.layout.cards[a.id].x - (startCard.x + 50)) < 1e-6,
      "the private workspace moves the owning card once");
    assert.ok(Math.abs(after.layout.cards[a.id].y - (startCard.y + 40)) < 1e-6);
    assert.deepEqual([after.layout.pins.owned.noteId, after.layout.pins.owned.x,
      after.layout.pins.owned.y], [a.id, 0.8, 0.2],
    "the attached pin keeps its owner and normalized position");
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
    workspace.destroy?.();
  }
});

test("private deletePins uses one workspace save and removes the same refs and links", async () => {
  const page = await privateStore.createFor(gm);
  const workspace = new PrivateWorkspace();
  workspace.setPage(page);
  const { note: a, card: cardA } = privateStore.makeNote({
    body: "# Private Batch A", layout: "plain", x: 20, y: 20,
    cards: workspace.layout().cards, notes: workspace.workspace.notes
  });
  const { note: b, card: cardB } = privateStore.makeNote({
    body: "# Private Batch B", layout: "plain", x: 420, y: 20,
    cards: workspace.layout().cards, notes: workspace.workspace.notes
  });
  workspace.workspace.notes[a.id] = a;
  workspace.workspace.layout.cards[a.id] = cardA;
  workspace.workspace.notes[b.id] = b;
  workspace.workspace.layout.cards[b.id] = cardB;
  cardA.anchors = {
    main: mainAnchor(),
    minor1: { kind: "minor", x: 0.2, y: 0.5, createdBy: gm.id },
    minor2: { kind: "minor", x: 0.8, y: 0.5, createdBy: gm.id }
  };
  workspace.workspace.layout.pins = {
    owned: { noteId: a.id, x: 0.5, y: 0.8, isDefault: false },
    free: { noteId: "", x: 900, y: 400, isDefault: false }
  };
  workspace.workspace.layout.pinLinks = {
    wire: { source: "p:owned", target: "p:free" }
  };
  a.links = [{
    id: "privateWire", targetId: b.id, sourceAnchorId: "minor1", targetAnchorId: "main",
    sourcePoint: { x: 0.2, y: 0.5 }, targetPoint: { x: 0.5, y: 0 }, color: "", label: ""
  }];
  await privateStore.save(page, workspace.workspace, privateStore.flags(page).rev);
  const before = privateStore.read(page);
  const refs = [`n:${a.id}:minor1`, `n:${a.id}:minor2`, "p:owned", "p:free"];
  const ok = await workspace.deletePins(refs);
  assert.equal(ok, true);
  const after = privateStore.read(page);
  assert.ok(after.notes[a.id], "private owner notes survive");
  assert.equal(after.layout.cards[a.id].anchors.minor1, undefined);
  assert.equal(after.layout.cards[a.id].anchors.minor2, undefined);
  assert.ok(after.layout.cards[a.id].anchors.main);
  assert.equal(after.layout.pins.owned, undefined);
  assert.equal(after.layout.pins.free, undefined);
  assert.equal(after.layout.pinLinks.wire, undefined);
  assert.equal((after.notes[a.id].links ?? []).some(link => link.id === "privateWire"), false);
  assert.ok(before.layout.cards[a.id].anchors.minor1, "the previous revision is untouched");
});

test("dragging one pin snaps to a destination, with a reversible private merge", async () => {
  const page = await privateStore.createFor(gm);
  const workspace = new PrivateWorkspace();
  workspace.setPage(page);
  const { note, card } = privateStore.makeNote({
    body: "# Pin merge", layout: "plain", x: 25, y: 25,
    cards: workspace.layout().cards, notes: workspace.workspace.notes
  });
  const { note: second, card: secondCard } = privateStore.makeNote({
    body: "# Pin destination", layout: "plain", x: 400, y: 25,
    cards: workspace.layout().cards, notes: workspace.workspace.notes
  });
  workspace.workspace.notes[note.id] = note;
  workspace.workspace.notes[second.id] = second;
  workspace.workspace.layout.cards[note.id] = card;
  workspace.workspace.layout.cards[second.id] = secondCard;
  const source = pinRef(note.id);
  const otherMain = pinRef(second.id);
  const target = "p:destination";
  const free = { noteId: "", x: 350, y: 240, isDefault: false };
  workspace.workspace.layout.pins = { destination: free };
  note.links = [{
    id: "wire", targetId: second.id, sourceAnchorId: "main", targetAnchorId: "main",
    routeAnchors: [], color: "", label: ""
  }];
  await privateStore.save(page, workspace.workspace, privateStore.flags(page).rev);
  const before = privateStore.read(page);
  const canvas = workspace.canvas;
  document.body.append(canvas.root);
  canvas.pinsEnabled = true;
  try {
    assert.equal(await workspace.boardPinAction({ type: "merge", source, target: otherMain }), true);
    assert.equal(privateStore.read(page).notes[note.id].attachment.mainPinEnabled,false);
    assert.equal(await workspace.undo(),true);
    assert.deepEqual(privateStore.read(page),before);
    canvas.update(workspace.notes(), workspace.layout());
    canvas.setSelectionMode({ mode: "pins", excludeMainPins: false });
    canvas.view = { x: 0, y: 0, k: 1 };
    const sourceEl = canvas.pinLayer.querySelector(`[data-pin-ref="${source}"]`);
    const mainEl = canvas.pinLayer.querySelector(`[data-pin-ref="${otherMain}"]`);
    const targetEl = canvas.pinLayer.querySelector(`[data-pin-ref="${target}"]`);
    const start = canvas.pins.point(source);
    const banned = canvas.pins.point(otherMain);
    event(sourceEl, "pointerdown", start.x, start.y);
    event(canvas.root, "pointermove", banned.x, banned.y);
    assert.equal(mainEl.classList.contains("jn-pin-merge-target"), true);
    event(canvas.root, "pointermove", free.x, free.y);
    assert.ok(targetEl.classList.contains("jn-pin-merge-target"));
    canvas.root.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(targetEl.classList.contains("jn-pin-merge-target"), false);
    event(canvas.root, "pointerup", free.x, free.y);
    await workspace.writeTail;
    assert.deepEqual(privateStore.read(page), before, "cancelling the preview does not move or merge a pin");

    event(sourceEl, "pointerdown", start.x, start.y);
    event(canvas.root, "pointermove", free.x, free.y);
    event(canvas.root, "pointerup", free.x, free.y);
    await workspace.writeTail;
    const merged = privateStore.read(page);
    assert.deepEqual(merged.layout.cards[note.id], before.layout.cards[note.id]);
    assert.deepEqual(merged.layout.pins.destination, before.layout.pins.destination);
    assert.equal(merged.notes[note.id].attachment.mainPinEnabled, false);
    assert.equal(merged.notes[note.id].links[0].sourcePinRef, target);
    canvas.update(workspace.notes(), workspace.layout());
    assert.equal(canvas.threads.get("wire")?.start.x, free.x);
    assert.equal(canvas.threads.get("wire")?.start.y, free.y);
    assert.equal(await workspace.undo(), true);
    assert.deepEqual(privateStore.read(page), before);
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
    await workspace.destroy();
  }
});

test('private main-pin merge transfers incoming and outgoing links to the destination note and undoes exactly',async()=>{
  const page=await privateStore.createFor(gm),workspace=new PrivateWorkspace();
  workspace.setPage(page);
  const data=privateStore.read(page),made=[];
  for (let i=0;i<3;i++) {
    const item=privateStore.makeNote({body:`# Transfer ${i}`,x:i*400,y:600,cards:data.layout.cards,notes:data.notes});
    data.notes[item.note.id]=item.note;data.layout.cards[item.note.id]=item.card;made.push(item.note);
  }
  const [a,b,c]=made;
  a.links=[{id:'outgoing',targetId:c.id,sourceAnchorId:'main',targetAnchorId:'main',label:'keep'}];
  b.links=[];
  c.links=[{id:'incoming',targetId:a.id,sourceAnchorId:'main',targetAnchorId:'main'}];
  await privateStore.save(page,data,privateStore.flags(page).rev);workspace.reloadWorkspace();
  const before=privateStore.read(page);
  try {
    assert.equal(await workspace.boardPinAction({type:'merge',source:pinRef(a.id),target:pinRef(b.id)}),true);
    const after=privateStore.read(page);
    assert.deepEqual(after.notes[a.id].links,[]);
    assert.equal(after.notes[b.id].links[0].sourcePinRef,pinRef(b.id));
    assert.equal(after.notes[b.id].links[0].targetId,c.id);
    assert.equal(after.notes[c.id].links[0].targetId,b.id);
    assert.equal(after.notes[c.id].links[0].targetPinRef,pinRef(b.id));
    assert.equal(after.notes[a.id].attachment.mainPinEnabled,false);
    assert.ok(after.notes[a.id] && after.notes[b.id]);
    assert.equal(await workspace.undo(),true);
    assert.deepEqual(privateStore.read(page),before);
  } finally {await workspace.destroy();}
});
