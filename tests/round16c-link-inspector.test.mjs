import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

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
globalThis.showdown = showdown;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const { reconcileDirectPermissions } = await import("../scripts/store/direct-permissions.mjs");
const {
  MODULE_ID, WRITE_MODE_DIRECT, WRITE_MODE_SETTING
} = await import("../scripts/store/write-mode.mjs");

const gm = makeUser("Round16cLinkGM01", { isGM: true, name: "GM" });
const alice = makeUser("Round16cLinkAlice", { name: "Alice" });
const bob = makeUser("Round16cLinkBob001", { name: "Bob" });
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
const { readLinks } = await import("../scripts/board/link-store.mjs");

test.after(() => disposeAppearanceRuntime());

globalThis.game.user = alice;
gm.active = false;

const layout = () => containers.shared.pages.get(containers.ids.layoutPage);
const notePage = noteId => notesStore.getNote(noteId);
const fakeRect = (w, h) => ({
  left: 0, top: 0, width: w, height: h, right: w, bottom: h, x: 0, y: 0
});
const flush = async () => {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
  await new Promise(resolve => setTimeout(resolve, 0));
};
const waitFor = async (check, timeout = 2000) => {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (check()) return true;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return false;
};
const click = node => node.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
const input = (node, value) => {
  node.value = String(value);
  node.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
};
const change = (node, value) => {
  node.value = String(value);
  node.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
};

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

function linkFixture(id, targetId, extra = {}) {
  return {
    id,
    targetId,
    sourceSide: null,
    targetSide: null,
    sourcePoint: null,
    targetPoint: null,
    pins: [],
    sourceAnchorId: "",
    targetAnchorId: "",
    sourcePinRef: "",
    targetPinRef: "",
    routeAnchors: [],
    material: "double",
    thickness: 4,
    slack: 0.2,
    pattern: "alternating",
    ends: "loose",
    secondaryColor: "link1",
    label: "",
    direction: "none",
    color: "link2",
    lineStyle: "solid",
    origin: "drawn",
    edited: false,
    createdBy: "",
    ...extra
  };
}

function setupCanvas() {
  let bridge = null;
  const canvas = new JournalCanvas({
    onSelectNote() {},
    onBoardPinAction() {},
    resolveLinkAppearance: context => bridge.resolveLinkAppearance(context),
    onUpdateLinkAppearance: (context, fields) => bridge.updateLinkAppearance(context, fields),
    onUpdateNoteAppearance: (ids, patch, context) =>
      bridge.updateNoteAppearance(ids, patch, context),
    resolveNoteAppearance: id => bridge.resolveNoteAppearance(id)
  });
  const host = {
    _currentView: () => "shared",
    _sharedCanvas: () => canvas,
    _privateWorkspace: () => ({ canvas: null }),
    _sharedEditor: () => null,
    _sharedWritable: () => true,
    _selectionNoteLocked: id => noteIsLocked(id),
    _noteRecord: id => notePage(id),
    _noteFor: id => notePage(id),
    _noteLocked: id => noteIsLocked(id),
    _warnIncompatible() {},
    _warnLocked() {},
    _refreshBoard: () => {
      if (canvas.root.isConnected) canvas.update(notesStore.getAllNotes(), notesStore.getLayout());
    },
    _syncSelectionControls() {}
  };
  bridge = createAppearanceBridge(host);
  bridge.subscribeChanges();
  canvas.setAppearance(game.journalinator.appearance, null);
  canvas.pinsEnabled = true;
  document.body.append(canvas.root);
  canvas.root.getBoundingClientRect = () => fakeRect(1200, 800);
  return { canvas, bridge };
}

function selectLink(canvas, linkId, pin = false) {
  const hit = (pin ? canvas.pinLinkHits : canvas.linkHits)
    .querySelector(`[data-id="${linkId}"]`);
  assert.ok(hit, `${pin ? "pin" : "note"} link hit ${linkId}`);
  hit.dispatchEvent(new MouseEvent("pointerdown", {
    bubbles: true, cancelable: true, button: 0, clientX: 250, clientY: 100
  }));
  hit.dispatchEvent(new MouseEvent("pointerup", {
    bubbles: true, cancelable: true, button: 0, clientX: 250, clientY: 100
  }));
  assert.equal(canvas.selectedLinkId, linkId);
}

function openGroup(canvas, group) {
  const button = canvas.floatingToolbar.querySelector(`.jn-ft-btn[data-group="${group}"]`);
  assert.ok(button, `floating group ${group}`);
  click(button);
  assert.equal(canvas.floatingPopover.hidden, false);
  return canvas.floatingPopover;
}

function assertCompleteLinkPayload(stored, expected) {
  assert.ok(stored, "stored link envelope exists");
  assert.equal(stored.version, 1);
  assert.deepEqual(Object.keys(stored.values.link).sort(), [
    "color", "ends", "hang", "materialId", "pattern", "secondaryColor", "thickness"
  ]);
  assert.deepEqual(stored.values.link, expected);
}

test("ordinary source-link inspector writes complete payloads across rapid controls and rerenders", async () => {
  const source = await createNote("# Inspector source", 40, 60);
  const target = await createNote("# Inspector target", 330, 60);
  const linkId = "Round16cSourceLink1";
  await layout().update({
    [`system.cards.${source}.sizing`]: { mode: "manual", width: 220, minHeight: 140 },
    [`system.cards.${target}.sizing`]: { mode: "manual", width: 220, minHeight: 140 }
  });
  const sourcePage = notePage(source);
  const fixture = linkFixture(linkId, target);
  await sourcePage.update({ "system.links": [fixture] });
  assert.equal(readLinks(sourcePage)[0].id, linkId);

  const { canvas } = setupCanvas();
  try {
    canvas.update(notesStore.getAllNotes(), notesStore.getLayout());
    selectLink(canvas, linkId);

    let popover = openGroup(canvas, "thread");
    const thickness = popover.querySelector(".jn-ft-thickness");
    input(thickness, "4.2");
    change(thickness, "4.2");
    assert.equal(await waitFor(() => readLinks(sourcePage)[0]?.appearance?.revision === 1), true,
      "first source-link edit persists");
    await flush();
    const first = readLinks(sourcePage)[0].appearance;
    assertCompleteLinkPayload(first, {
      materialId: "journalinator:link-double",
      thickness: 4.2,
      hang: 0.2,
      color: { type: "literal", value: "#c7a45e" },
      secondaryColor: { type: "literal", value: "#b85d4d" },
      pattern: "alternating",
      ends: "loose"
    });
    assert.ok(sourcePage.system.links[0].appearance === undefined,
      "the legacy array is not rewritten after migration");

    // Rapid slider input events coalesce to the final complete snapshot.
    input(thickness, "5.1");
    input(thickness, "6.2");
    input(thickness, "7.3");
    change(thickness, "7.3");
    assert.equal(await waitFor(() =>
      readLinks(sourcePage)[0]?.appearance?.values?.link?.thickness === 7.3), true);
    await flush();
    const afterRapid = readLinks(sourcePage)[0].appearance;
    const rapidRevision = afterRapid.revision;
    assertCompleteLinkPayload(afterRapid, {
      materialId: "journalinator:link-double",
      thickness: 7.3,
      hang: 0.2,
      color: { type: "literal", value: "#c7a45e" },
      secondaryColor: { type: "literal", value: "#b85d4d" },
      pattern: "alternating",
      ends: "loose"
    });

    click(popover.querySelector("[data-jn-link-color-open]"));
    const colorHex = popover.querySelector(
      '[data-jn-link-color-field="color"] [data-jn-link-color-hex]');
    assert.ok(colorHex);
    change(colorHex, "#111111");
    change(colorHex, "#222222");
    assert.equal(await waitFor(() =>
      readLinks(sourcePage)[0]?.appearance?.values?.link?.color?.value === "#222222"), true);
    await flush();
    const afterColor = readLinks(sourcePage)[0].appearance;
    assertCompleteLinkPayload(afterColor, {
      materialId: "journalinator:link-double",
      thickness: 7.3,
      hang: 0.2,
      color: { type: "literal", value: "#222222" },
      secondaryColor: { type: "literal", value: "#b85d4d" },
      pattern: "alternating",
      ends: "loose"
    });
    assert.ok(afterColor.revision > rapidRevision);

    // Close, reopen and check both control state and canonical rendered strokes.
    click(canvas.floatingToolbar.querySelector('.jn-ft-btn[data-group="thread"]'));
    assert.equal(canvas.floatingPopover.hidden, true);
    popover = openGroup(canvas, "thread");
    assert.equal(popover.querySelector(".jn-ft-thickness").value, "7.3",
      "reopened thickness control shows the stored value");
    click(popover.querySelector("[data-jn-link-color-open]"));
    assert.equal(popover.querySelector(
      '[data-jn-link-color-field="color"] [data-jn-link-color-hex]').value, "#222222");
    const rendered = canvas.svg.querySelector(`g[data-id="${linkId}"] .jn-ap-link`);
    assert.ok(rendered, "the source link rendered through the canonical link renderer");
    assert.equal(rendered.dataset.jnAppearanceLink, "journalinator:link-double");
    assert.equal(rendered.style.getPropertyValue("--jn-ap-link-width"), "7.3");
    assert.equal(rendered.style.getPropertyValue("--jn-ap-link-primary"), "#222222");
    assert.ok(canvas.svg.querySelector(`g[data-id="${linkId}"]`).classList.contains("jn-link-selected"));
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("source-link inspector refuses locked endpoint notes and writes after release", async () => {
  const source = await createNote("# Locked source link", 20, 300);
  const target = await createNote("# Locked target link", 330, 300);
  const linkId = "Round16cLockedLink1";
  await layout().update({
    [`system.cards.${source}.sizing`]: { mode: "manual", width: 220, minHeight: 140 },
    [`system.cards.${target}.sizing`]: { mode: "manual", width: 220, minHeight: 140 }
  });
  const sourcePage = notePage(source);
  await sourcePage.update({ "system.links": [linkFixture(linkId, target)] });
  const { canvas } = setupCanvas();
  try {
    canvas.update(notesStore.getAllNotes(), notesStore.getLayout());
    selectLink(canvas, linkId);
    const popover = openGroup(canvas, "thread");
    const thickness = popover.querySelector(".jn-ft-thickness");
    applyLeaseChanged({
      noteId: target,
      lease: {
        canvasId: "shared", noteId: target, userId: bob.id,
        clientSessionId: "peer-session", leaseToken: "peer-token", gmEpoch: "epoch"
      }
    });
    input(thickness, "9.9");
    change(thickness, "9.9");
    await flush();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(readLinks(sourcePage).find(link => link.id === linkId).appearance, undefined,
      "a locked endpoint note refuses the source-link appearance write");

    applyLeaseChanged({ noteId: target, lease: null });
    input(thickness, "5.5");
    change(thickness, "5.5");
    assert.equal(await waitFor(() =>
      readLinks(sourcePage).find(link => link.id === linkId)?.appearance?.values?.link?.thickness === 5.5), true,
    "the same control writes after the peer lease is released");

    const targetPage = notePage(target);
    targetPage.system.deleted = { at: Date.now(), by: alice.id };
    input(thickness, "6.6");
    change(thickness, "6.6");
    await flush();
    await new Promise(resolve => setTimeout(resolve, 20));
    const afterDelete = readLinks(sourcePage).find(link => link.id === linkId).appearance;
    assert.equal(afterDelete.values.link.thickness, 5.5,
      "a trashed target note refuses the source-link appearance write");
    assert.equal(afterDelete.revision, 1);
    targetPage.system.deleted = null;
  } finally {
    applyLeaseChanged({ noteId: target, lease: null });
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("pin-link inspector writes complete payloads across rapid controls and rerenders", async () => {
  const source = await createNote("# Pin inspector source", 120, 140);
  const target = await createNote("# Pin inspector target", 430, 140);
  const linkId = "Round16cPinLink0001";
  await layout().update({
    [`system.cards.${source}.sizing`]: { mode: "manual", width: 220, minHeight: 140 },
    [`system.cards.${target}.sizing`]: { mode: "manual", width: 220, minHeight: 140 },
    [`system.pinLinks.${linkId}`]: {
      source: `n:${source}:main`,
      target: `n:${target}:main`,
      appearance: null,
      color: "link2",
      secondaryColor: "link1",
      material: "double",
      thickness: 4,
      slack: 0.2,
      pattern: "alternating",
      ends: "loose"
    }
  });
  const sourceLinksBefore = structuredClone(notePage(source).system.links ?? []);
  const targetLinksBefore = structuredClone(notePage(target).system.links ?? []);
  const pinsBefore = structuredClone(layout().system.pins ?? {});

  const { canvas } = setupCanvas();
  try {
    canvas.update(notesStore.getAllNotes(), notesStore.getLayout());
    selectLink(canvas, linkId, true);

    let popover = openGroup(canvas, "thread");
    const thickness = popover.querySelector(".jn-ft-thickness");
    input(thickness, "4.4");
    change(thickness, "4.4");
    assert.equal(await waitFor(() =>
      layout().system.pinLinks[linkId]?.appearance?.revision === 1), true);
    await flush();
    const first = layout().system.pinLinks[linkId].appearance;
    assertCompleteLinkPayload(first, {
      materialId: "journalinator:link-double",
      thickness: 4.4,
      hang: 0.2,
      color: { type: "literal", value: "#c7a45e" },
      secondaryColor: { type: "literal", value: "#b85d4d" },
      pattern: "alternating",
      ends: "loose"
    });

    input(thickness, "5.6");
    input(thickness, "6.8");
    input(thickness, "7.6");
    change(thickness, "7.6");
    assert.equal(await waitFor(() =>
      layout().system.pinLinks[linkId]?.appearance?.values?.link?.thickness === 7.6), true);
    await flush();
    const afterRapid = layout().system.pinLinks[linkId].appearance;
    const rapidRevision = afterRapid.revision;
    assertCompleteLinkPayload(afterRapid, {
      materialId: "journalinator:link-double",
      thickness: 7.6,
      hang: 0.2,
      color: { type: "literal", value: "#c7a45e" },
      secondaryColor: { type: "literal", value: "#b85d4d" },
      pattern: "alternating",
      ends: "loose"
    });

    click(popover.querySelector("[data-jn-link-color-open]"));
    const colorHex = popover.querySelector(
      '[data-jn-link-color-field="color"] [data-jn-link-color-hex]');
    assert.ok(colorHex);
    change(colorHex, "#333333");
    change(colorHex, "#444444");
    assert.equal(await waitFor(() =>
      layout().system.pinLinks[linkId]?.appearance?.values?.link?.color?.value === "#444444"), true);
    await flush();
    const afterColor = layout().system.pinLinks[linkId].appearance;
    assertCompleteLinkPayload(afterColor, {
      materialId: "journalinator:link-double",
      thickness: 7.6,
      hang: 0.2,
      color: { type: "literal", value: "#444444" },
      secondaryColor: { type: "literal", value: "#b85d4d" },
      pattern: "alternating",
      ends: "loose"
    });
    assert.ok(afterColor.revision > rapidRevision);
    assert.deepEqual(notePage(source).system.links ?? [], sourceLinksBefore,
      "pin-link styling does not touch source note links");
    assert.deepEqual(notePage(target).system.links ?? [], targetLinksBefore,
      "pin-link styling does not touch target note links");
    assert.deepEqual(layout().system.pins ?? {}, pinsBefore,
      "pin-link styling never writes a board pin fallback");

    click(canvas.floatingToolbar.querySelector('.jn-ft-btn[data-group="thread"]'));
    assert.equal(canvas.floatingPopover.hidden, true);
    popover = openGroup(canvas, "thread");
    assert.equal(popover.querySelector(".jn-ft-thickness").value, "7.6");
    click(popover.querySelector("[data-jn-link-color-open]"));
    assert.equal(popover.querySelector(
      '[data-jn-link-color-field="color"] [data-jn-link-color-hex]').value, "#444444");
    const rendered = canvas.pinLinksSvg.querySelector(
      `g[data-pin-link="${linkId}"] .jn-ap-link`);
    assert.ok(rendered, "the pin link rendered through the canonical link renderer");
    assert.equal(rendered.dataset.jnAppearanceLink, "journalinator:link-double");
    assert.equal(rendered.style.getPropertyValue("--jn-ap-link-width"), "7.6");
    assert.equal(rendered.style.getPropertyValue("--jn-ap-link-primary"), "#444444");
    assert.ok(canvas.pinLinksSvg.querySelector(
      `g[data-pin-link="${linkId}"]`).classList.contains("jn-link-selected"));
    assert.equal(env.socketLog.slice(-1)[0]?.message?.type === "directEditSession"
      || env.socketLog.every(entry => entry.message?.type !== "updateLink"), true);
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});
