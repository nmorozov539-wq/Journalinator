import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter", "getSelection"
]) {
  if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage = dom.window.sessionStorage;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const { reconcileDirectPermissions } = await import("../scripts/store/direct-permissions.mjs");
const {
  MODULE_ID, WRITE_MODE_DIRECT, WRITE_MODE_SETTING
} = await import("../scripts/store/write-mode.mjs");

const gm = makeUser("PinLinkInspGM0001", { isGM: true, name: "GM" });
const alice = makeUser("PinLinkInspAlice1", { name: "Alice" });
const bob = makeUser("PinLinkInspBob001", { name: "Bob" });
const env = installFoundry({ user: gm, users: [gm, alice, bob] });
foundry.applications = {
  api: {
    ApplicationV2: class {
      constructor() { this.element = null; }
      render() { return this; }
      close() { return this; }
    },
    DialogV2: { confirm: async () => true, prompt: async () => null, wait: async () => null }
  },
  apps: { FilePicker: class { render() {} } }
};
foundry.utils.cleanHTML = html => html;
const containers = await makeContainers(env);
await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
assert.equal((await reconcileDirectPermissions()).ok, true);
const socket = await import("../scripts/socket.mjs");
socket.registerSocket();
const { startAppearanceRuntime, disposeAppearanceRuntime } =
  await import("../scripts/appearance/runtime.mjs");
await startAppearanceRuntime();
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { createAppearanceBridge } = await import("../scripts/app/journal-app/appearance-bridge.mjs");
const { notesStore } = await import("../scripts/store/notes-store.mjs");
const { applyLeaseChanged, noteIsLocked } = await import("../scripts/edit-session.mjs");

test.after(() => disposeAppearanceRuntime());

globalThis.game.user = alice;
gm.active = false;

const layout = () => containers.shared.pages.get(containers.ids.layoutPage);
const notePage = noteId => notesStore.getNote(noteId);

async function createNote(body, x, y) {
  const reply = await socket.requestEditReply({
    type: "createNote",
    body,
    layout: "plain",
    skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
    x, y, requestEdit: false
  });
  assert.equal(reply.type, "noteCreated");
  return reply.noteId;
}

async function addSourcePinLink(linkId, source, target, extra = {}) {
  await layout().update({
    [`system.pinLinks.${linkId}`]: {
      source: `n:${source}:main`,
      target: `n:${target}:main`,
      appearance: null,
      ...extra
    }
  });
}

const fakeRect = (w, h) => ({
  left: 0, top: 0, width: w, height: h, right: w, bottom: h, x: 0, y: 0
});
const flush = async () => {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
};

test("inspector pin-link edit persists its keyed appearance for live source-note anchors", async () => {
  const source = await createNote("# Pinned source", 40, 60);
  const target = await createNote("# Pinned target", 300, 60);
  const linkId = "PinInspectorLink1";
  await layout().update({
    [`system.cards.${source}.sizing`]: { mode: "manual", width: 220, minHeight: 120 },
    [`system.cards.${target}.sizing`]: { mode: "manual", width: 220, minHeight: 120 }
  });
  await addSourcePinLink(linkId, source, target);
  const pinsBefore = structuredClone(layout().system.pins ?? {});
  const sourceLinksBefore = structuredClone(notePage(source).system.links ?? []);
  const targetLinksBefore = structuredClone(notePage(target).system.links ?? []);

  let bridge = null;
  const canvas = new JournalCanvas({
    onSelectNote() {},
    onBoardPinAction() {},
    resolveLinkAppearance: context => bridge.resolveLinkAppearance(context),
    onUpdateLinkAppearance: (context, fields) => bridge.updateLinkAppearance(context, fields)
  });
  const host = {
    _currentView: () => "shared",
    _sharedCanvas: () => canvas,
    _privateWorkspace: () => ({ canvas: null }),
    _sharedEditor: () => null,
    _noteRecord: noteId => notePage(noteId),
    _noteFor: noteId => notePage(noteId),
    _noteLocked: noteId => noteIsLocked(noteId),
    _warnIncompatible() {},
    _warnLocked() {}
  };
  bridge = createAppearanceBridge(host);
  canvas.setAppearance(game.journalinator.appearance, null);
  canvas.pinsEnabled = true;
  document.body.append(canvas.root);
  canvas.root.getBoundingClientRect = () => fakeRect(1200, 800);
  const layoutUpdates = [];
  const originalUpdate = layout().update;
  layout().update = async function (changes) {
    layoutUpdates.push(structuredClone(changes));
    return originalUpdate.call(this, changes);
  };
  const socketsBefore = env.socketLog.length;
  try {
    canvas.update(notesStore.getAllNotes(), notesStore.getLayout());
    const hit = canvas.pinLinkHits.querySelector(`[data-id="${linkId}"]`);
    assert.ok(hit, "the source-note pin link is selectable");
    hit.dispatchEvent(new MouseEvent("pointerdown", {
      bubbles: true, cancelable: true, button: 0, clientX: 250, clientY: 100
    }));
    hit.dispatchEvent(new MouseEvent("pointerup", {
      bubbles: true, cancelable: true, button: 0, clientX: 250, clientY: 100
    }));
    assert.equal(canvas.selectedLinkId, linkId);

    const button = canvas.floatingToolbar.querySelector('.jn-ft-btn[data-group="thread"]');
    assert.ok(button, "the canonical link inspector opened for the pin link");
    assert.equal(canvas.floatingToolbar.querySelector('.jn-ft-btn[data-group="material"]'), null);
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    const popover = canvas.floatingPopover;
    assert.equal(popover.hidden, false);
    const thickness = popover.querySelector(".jn-ft-thickness");
    assert.ok(thickness);
    thickness.value = "4.3";
    thickness.dispatchEvent(new Event("input", { bubbles: true }));
    thickness.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();

    const stored = layout().system.pinLinks[linkId].appearance;
    assert.ok(stored, "the inspector wrote the pin-link appearance envelope");
    assert.equal(stored.values.link.thickness, 4.3);
    assert.equal(stored.revision, 1);
    const writtenKeys = layoutUpdates.flatMap(changes => Object.keys(changes));
    assert.deepEqual(writtenKeys, [`system.pinLinks.${linkId}.appearance`],
      "only the one keyed pin-link path is written");
    assert.deepEqual(layout().system.pins ?? {}, pinsBefore,
      "no board pin or fallback path was modified");
    assert.deepEqual(notePage(source).system.links ?? [], sourceLinksBefore,
      "source note links are untouched");
    assert.deepEqual(notePage(target).system.links ?? [], targetLinksBefore,
      "target note links are untouched");
    assert.equal(env.socketLog.slice(socketsBefore)
      .filter(entry => entry.message?.type !== "directEditSession").length, 0,
    "the inspector write uses direct storage with no relay");
  } finally {
    layout().update = originalUpdate;
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("direct pin-link writes refuse locked, forbidden and deleted targets without fallback", async () => {
  const source = await createNote("# Locked source", 520, 60);
  const target = await createNote("# Locked target", 760, 60);
  const linkId = "PinLockedLink0001";
  await addSourcePinLink(linkId, source, target);
  const canvas = {
    rightInspector: { update() {}, ensureVisible() {} },
    isNoteLocked: noteId => noteIsLocked(noteId)
  };
  const host = {
    _currentView: () => "shared",
    _sharedCanvas: () => canvas,
    _privateWorkspace: () => null,
    _sharedEditor: () => null,
    _noteRecord: noteId => notePage(noteId),
    _noteFor: noteId => notePage(noteId),
    _noteLocked: noteId => noteIsLocked(noteId)
  };
  const bridge = createAppearanceBridge(host);
  const before = structuredClone(layout().system.pinLinks[linkId]);

  applyLeaseChanged({
    noteId: source,
    lease: {
      canvasId: "shared", noteId: source, userId: bob.id,
      clientSessionId: "peer-session", leaseToken: "peer-token", gmEpoch: "epoch"
    }
  });
  try {
    const locked = await bridge.updateLinkAppearance(
      { boardPin: true, linkId }, { thickness: 5.1 }
    );
    assert.equal(locked.ok, false);
    assert.equal(locked.error.code, "locked");
    assert.deepEqual(layout().system.pinLinks[linkId], before);
  } finally {
    applyLeaseChanged({ noteId: source, lease: null });
  }

  const sourcePage = notePage(source);
  const ownershipBefore = structuredClone(sourcePage.ownership);
  sourcePage.ownership = { default: 0 };
  try {
    const forbidden = await bridge.updateLinkAppearance(
      { boardPin: true, linkId }, { thickness: 5.2 }
    );
    assert.equal(forbidden.ok, false);
    assert.equal(forbidden.error.code, "forbidden");
    assert.deepEqual(layout().system.pinLinks[linkId], before);
  } finally {
    sourcePage.ownership = ownershipBefore;
  }

  const targetPage = notePage(target);
  const deletedBefore = structuredClone(targetPage.system.deleted ?? null);
  targetPage.system.deleted = { at: Date.now(), by: alice.id };
  try {
    const deleted = await bridge.updateLinkAppearance(
      { boardPin: true, linkId }, { thickness: 5.3 }
    );
    assert.equal(deleted.ok, false);
    assert.equal(deleted.error.code, "missing");
    assert.deepEqual(layout().system.pinLinks[linkId], before,
      "a trashed endpoint refuses instead of rewriting the pin link or a pin");
  } finally {
    targetPage.system.deleted = deletedBefore;
  }

  await layout().update({ [`system.pinLinks.-=${linkId}`]: null });
  const pinsBefore = structuredClone(layout().system.pins ?? {});
  const removed = await bridge.updateLinkAppearance(
    { boardPin: true, linkId }, { thickness: 5.4 }
  );
  assert.equal(removed.ok, false);
  assert.equal(removed.error.code, "missing");
  assert.equal(Object.hasOwn(layout().system.pinLinks, linkId), false,
    "a deleted pin link is not resurrected by an appearance write");
  assert.deepEqual(layout().system.pins ?? {}, pinsBefore);
});
