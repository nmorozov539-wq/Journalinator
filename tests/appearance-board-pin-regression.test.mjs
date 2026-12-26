import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { applyDirectSharedAppearance } from "../scripts/appearance/direct-shared.mjs";

const gm = makeUser("BoardPinGM000001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
const containers = await makeContainers(env);
await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
const socket = await import("../scripts/socket.mjs");
const edit = await import("../scripts/edit-session.mjs");
socket.registerSocket();
edit.startEditResync();
const layoutPage = containers.shared.pages.get(containers.ids.layoutPage);

async function createNote() {
  game.user = gm;
  return socket.requestEditReply({
    type: "createNote", body: "", layout: "plain",
    skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
    x: 10, y: 20
  });
}

function pinPatch(definitionId) {
  return { set: { pin: { definitionId } }, unset: [] };
}

test("free board pins are valid appearance targets while attached pins still respect locks", async () => {
  layoutPage.system.pins.freepin = { noteId: "", x: 100, y: 100, isDefault: false };
  const free = await applyDirectSharedAppearance(layoutPage, {
    target: { kind: "board-pin", board: "shared", pinId: "freepin" },
    expectedRevision: 0,
    patch: pinPatch("journalinator:pin-brass"),
    actorId: gm.id,
    requestId: "BoardPinFree00001"
  });
  assert.equal(free.ok, true);
  assert.equal(free.changed, true);
  assert.equal(layoutPage.system.pins.freepin.appearance.revision, 1);

  const created = await createNote();
  assert.equal(created.type, "noteCreated");
  layoutPage.system.pins.attached = { noteId: created.noteId, x: 0, y: 0, isDefault: false };
  const locked = await applyDirectSharedAppearance(layoutPage, {
    target: { kind: "board-pin", board: "shared", pinId: "attached" },
    expectedRevision: 0,
    patch: pinPatch("journalinator:pin-iron"),
    actorId: gm.id,
    requestId: "BoardPinLocked0001",
    isNoteLocked: noteId => noteId === created.noteId
  });
  assert.equal(locked.ok, false);
  assert.equal(locked.reason, "locked");
  assert.equal(layoutPage.system.pins.attached.appearance, undefined);

  const missing = await applyDirectSharedAppearance(layoutPage, {
    target: { kind: "board-pin", board: "shared", pinId: "missingpin" },
    expectedRevision: 0,
    patch: pinPatch("journalinator:pin-brass"),
    actorId: gm.id,
    requestId: "BoardPinMissing001"
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "missing");
});

test("appearance targets cannot resolve inherited object names into stored maps", async () => {
  const created = await createNote();
  assert.equal(created.type, "noteCreated");
  const beforePins = structuredClone(layoutPage.system.pins ?? {});
  const beforeLinks = structuredClone(layoutPage.system.pinLinks ?? {});
  const beforeCards = structuredClone(layoutPage.system.cards ?? {});
  const patch = pinPatch("journalinator:pin-brass");

  const targets = [
    { kind: "board-pin", board: "shared", pinId: "toString" },
    { kind: "pin-link", board: "shared", linkId: "hasOwnProperty" },
    { kind: "anchor-pin", board: "shared", noteId: created.noteId, anchorId: "valueOf" },
    { kind: "note-link", board: "shared", noteId: created.noteId, linkId: "constructor" }
  ];
  for (const target of targets) {
    const result = await applyDirectSharedAppearance(layoutPage, {
      target,
      expectedRevision: 0,
      patch,
      actorId: gm.id,
      requestId: `BoardPinInherit${target.pinId ?? target.linkId ?? target.anchorId}`
    });
    assert.equal(result.ok, false, `${target.kind} does not resolve an inherited name`);
    assert.ok(["invalid", "missing"].includes(result.reason), `${target.kind}: ${result.reason}`);
  }
  assert.deepEqual(layoutPage.system.pins ?? {}, beforePins, "no inherited pin key was created");
  assert.deepEqual(layoutPage.system.pinLinks ?? {}, beforeLinks, "no inherited pin-link key was created");
  assert.deepEqual(layoutPage.system.cards ?? {}, beforeCards, "no inherited card or anchor key was created");
  assert.equal(Object.hasOwn(layoutPage.system.pins ?? {}, "toString"), false);
  assert.equal(Object.hasOwn(layoutPage.system.pinLinks ?? {}, "hasOwnProperty"), false);
});
