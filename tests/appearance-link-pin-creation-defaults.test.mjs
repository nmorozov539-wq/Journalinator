import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of ["document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter"]) globalThis[key] = dom.window[key];
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.showdown = showdown;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("CreateLinkPinGM001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
const containers = await makeContainers(env);
foundry.utils.cleanHTML = html => html;
foundry.applications = { api: { DialogV2: { confirm: async () => true, prompt: async () => null } } };
const socket = await import("../scripts/socket.mjs");
const edit = await import("../scripts/edit-session.mjs");
const { privateStore } = await import("../scripts/store/private-store.mjs");
const { default: PrivateWorkspace } = await import("../scripts/app/private-workspace.mjs");
const {
  linkCreationEnvelopeFromPen, persistLinkPenDefault, ensureLinkPenDefault,
  waitForLinkPenDefault, clearLinkPenDefaultQueue
} = await import("../scripts/appearance/link-creation.mjs");
socket.registerSocket();
edit.startEditResync();

const skin = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const envelope = (category, values) => ({
  version: 1, revision: 0, values: { [category]: structuredClone(values) }, lastWrite: null
});
const link = envelope("link", {
  materialId: "journalinator:link-double", thickness: 3.2,
  color: { type: "literal", value: "#aabbcc" }
});
const pin = envelope("pin", { definitionId: "journalinator:pin-brass", playerId: gm.id });
const layout = containers.shared.pages.get(containers.ids.layoutPage);

async function sharedNote(body) {
  const reply = await socket.requestEditReply({ type: "createNote", body,
    layout: "plain", skin, x: 10, y: 20 });
  assert.equal(reply.type, "noteCreated");
  return reply.noteId;
}

test("shared fresh links and every fresh pin form copy valid defaults once", async () => {
  game.user = gm;
  const sourceId = await sharedNote("source default link");
  const targetId = await sharedNote("target default link");
  const originalLink = structuredClone(link);
  const originalPin = structuredClone(pin);
  await socket.requestWrite({ type: "createLink", sourceId, targetId,
    sourceAnchor: { kind: "minor", x: 0, y: 0.4 },
    targetAnchor: { kind: "minor", x: 1, y: 0.6 },
    appearance: link, pinAppearance: pin });
  const stored = containers.shared.pages.get(sourceId).system.links[0];
  assert.deepEqual(stored.appearance, originalLink);
  const sourceAnchor = Object.values(layout.system.cards[sourceId].anchors)
    .find(anchor => anchor.kind === "minor");
  const targetAnchor = Object.values(layout.system.cards[targetId].anchors)
    .find(anchor => anchor.kind === "minor");
  assert.deepEqual(sourceAnchor.appearance, originalPin);
  assert.deepEqual(targetAnchor.appearance, originalPin);

  const before = new Set(Object.keys(layout.system.pins));
  await socket.requestWrite({ type: "boardPinAction", action: {
    type: "add", noteId: "", x: 500, y: 600, appearance: pin
  } });
  const id = Object.keys(layout.system.pins).find(candidate => !before.has(candidate));
  assert.ok(id);
  assert.deepEqual(layout.system.pins[id].appearance, originalPin);
  await socket.requestWrite({ type: "boardPinAction", action: {
    type: "connect", source: `p:${id}`, target: `n:${sourceId}:main`, appearance: link
  } });
  const connected = Object.values(layout.system.pinLinks).find(item => item.source === `p:${id}`);
  assert.deepEqual(connected.appearance, originalLink);

  await socket.requestWrite({ type: "addCardAnchor", noteId: sourceId,
    kind: "minor", x: 0, y: 0.8, appearance: pin });
  const explicit = Object.values(layout.system.cards[sourceId].anchors)
    .find(anchor => anchor.kind === "minor" && anchor.y === 0.8);
  assert.deepEqual(explicit.appearance, originalPin);
  link.values.link.thickness = 4;
  pin.values.pin.definitionId = "journalinator:pin-iron";
  assert.deepEqual(stored.appearance, originalLink);
  assert.deepEqual(layout.system.pins[id].appearance, originalPin);
});

test("invalid shared creation envelopes abort with zero new objects", async () => {
  game.user = gm;
  const sourceId = await sharedNote("invalid source");
  const targetId = await sharedNote("invalid target");
  const beforeLinks = containers.shared.pages.get(sourceId).system.links.length;
  const beforePins = Object.keys(layout.system.pins).length;
  const bad = envelope("pin", { definitionId: "journalinator:pin-brass" });
  await socket.requestWrite({ type: "createLink", sourceId, targetId, appearance: bad });
  await socket.requestWrite({ type: "boardPinAction", action: {
    type: "add", noteId: "", x: 700, y: 700, appearance: link
  } });
  assert.equal(containers.shared.pages.get(sourceId).system.links.length, beforeLinks);
  assert.equal(Object.keys(layout.system.pins).length, beforePins);
});

test("private creation copies defaults into one workspace save and leaves older objects alone", async () => {
  game.user = gm;
  const page = await privateStore.createFor(gm);
  const data = privateStore.read(page);
  const first = privateStore.makeNote({ body: "first", layout: "plain", skin,
    x: 0, y: 0, cards: data.layout.cards, notes: data.notes });
  data.notes[first.note.id] = first.note;
  data.layout.cards[first.note.id] = first.card;
  const second = privateStore.makeNote({ body: "second", layout: "plain", skin,
    x: 400, y: 0, cards: data.layout.cards, notes: data.notes });
  data.notes[second.note.id] = second.note;
  data.layout.cards[second.note.id] = second.card;
  await privateStore.save(page, data, privateStore.flags(page).rev);
  const defaults = { link: structuredClone(link), pin: structuredClone(pin) };
  const workspace = new PrivateWorkspace({
    resolveCreationAppearance: async category => defaults[category]
  });
  workspace.setPage(page);
  try {
    assert.equal(await workspace.createLink(first.note.id, second.note.id, {
      sourceAnchor: { kind: "minor", x: 0, y: 0.3 },
      targetAnchor: { kind: "minor", x: 1, y: 0.6 }
    }), true);
    const afterLink = privateStore.read(page);
    assert.deepEqual(afterLink.notes[first.note.id].links[0].appearance, link);
    assert.deepEqual(Object.values(afterLink.layout.cards[first.note.id].anchors)
      .find(anchor => anchor.kind === "minor").appearance, pin);
    defaults.link = envelope("link", { materialId: "journalinator:link-linen" });
    defaults.pin = envelope("pin", { definitionId: "journalinator:pin-iron" });
    assert.equal(await workspace.boardPinAction({ type: "add", noteId: "", x: 500, y: 500 }), true);
    const afterPin = privateStore.read(page);
    const newPinId = Object.keys(afterPin.layout.pins)[0];
    assert.deepEqual(afterPin.layout.pins[newPinId].appearance, defaults.pin);
    assert.deepEqual(afterPin.notes[first.note.id].links[0].appearance, link);
    assert.equal(await workspace.boardPinAction({ type: "connect", source: `p:${newPinId}`,
      target: `n:${first.note.id}:main` }), true);
    const afterConnect = privateStore.read(page);
    assert.deepEqual(Object.values(afterConnect.layout.pinLinks)[0].appearance, defaults.link);
    assert.equal(await workspace.addCardAnchor(first.note.id, { kind: "minor", x: 0, y: 0.8 }) !== null, true);
    const afterAnchor = privateStore.read(page);
    assert.deepEqual(Object.values(afterAnchor.layout.cards[first.note.id].anchors)
      .find(anchor => anchor.kind === "minor" && anchor.y === 0.8).appearance, defaults.pin);
    assert.deepEqual(afterAnchor.layout.cards[second.note.id].anchors.main.appearance, undefined);
    defaults.pin = structuredClone(link);
    const pinCount = Object.keys(afterAnchor.layout.pins).length;
    assert.equal(await workspace.boardPinAction({ type: "add", noteId: "", x: 800, y: 800 }), false);
    assert.equal(Object.keys(privateStore.read(page).layout.pins).length, pinCount,
      "an invalid async default aborts before the private save");
  } finally {
    workspace.destroy();
  }
});

test("pen projection is immediate while background placement writes serialize", async () => {
  const userId = "PenCreationUser001";
  clearLinkPenDefaultQueue(userId);
  let revision = 0;
  let stored = null;
  const writes = [];
  const appearance = { settings: {
    read: () => ({ revision, stored: { placement: { link: stored } } }),
    apply: async ({ expectedRevision, patch }) => {
      assert.equal(expectedRevision, revision);
      await new Promise(resolve => setTimeout(resolve, 2));
      stored = structuredClone(patch.set.placement.link);
      revision += 1;
      writes.push(stored.thickness);
      return { ok: true, revision };
    }
  } };
  const colors = { link1: "#112233", link2: "#445566", link3: "#778899" };
  const pen = current => ({ current });
  await ensureLinkPenDefault(appearance, userId, pen({}), colors);
  assert.equal(stored.color.value, "#112233");
  assert.equal(stored.secondaryColor.value, "#445566");
  const first = persistLinkPenDefault(appearance, userId,
    pen({ thickness: 3.1, material: "double", color: "link3" }), colors);
  const second = persistLinkPenDefault(appearance, userId,
    pen({ thickness: 4.2, material: "double", color: "link3" }), colors);
  assert.equal(linkCreationEnvelopeFromPen(
    pen({ thickness: 4.2, material: "double", color: "link3" }), colors)
    .values.link.thickness, 4.2, "creation does not wait for the settings write");
  await waitForLinkPenDefault(userId);
  await Promise.all([first, second]);
  assert.deepEqual(writes, [2.6, 3.1, 4.2]);
  assert.equal(stored.materialId, "journalinator:link-double");
  assert.equal(stored.color.value, "#778899");
  assert.equal(stored.thickness, 4.2);
  await ensureLinkPenDefault(appearance, userId, pen({ thickness: 1 }), colors);
  assert.equal(writes.length, 3, "existing canonical placement is not reseeded");
  clearLinkPenDefaultQueue(userId);
  assert.deepEqual(linkCreationEnvelopeFromPen(
    pen({ material: "double", color: "link3" }), colors).values.link.color,
    { type: "literal", value: "#778899" });
});

test("a rejected pen write is retried on the next creation attempt", async () => {
  const userId = "PenCreationRetry001";
  clearLinkPenDefaultQueue(userId);
  let revision = 0;
  let stored = { thickness: 1.5 };
  let attempts = 0;
  const appearance = { settings: {
    read: () => ({ revision, stored: { placement: { link: stored } } }),
    apply: async ({ expectedRevision, patch }) => {
      attempts += 1;
      assert.equal(expectedRevision, revision);
      if (attempts === 1) return { ok: false, reason: "temporarily-unavailable" };
      stored = structuredClone(patch.set.placement.link);
      revision += 1;
      return { ok: true, revision };
    }
  } };
  const current = { current: { thickness: 4.4 } };
  await assert.rejects(persistLinkPenDefault(appearance, userId, current),
    /temporarily-unavailable/);
  assert.equal(stored.thickness, 1.5);
  await ensureLinkPenDefault(appearance, userId, current);
  await waitForLinkPenDefault(userId);
  assert.equal(attempts, 2);
  assert.equal(stored.thickness, 4.4);
  clearLinkPenDefaultQueue(userId);
});
