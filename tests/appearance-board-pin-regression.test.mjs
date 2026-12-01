import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";

const gm = makeUser("BoardPinGM000001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
const containers = await makeContainers(env);
const socket = await import("../scripts/socket.mjs");
const edit = await import("../scripts/edit-session.mjs");
socket.registerSocket();
edit.startEditResync();
const layoutPage = containers.shared.pages.get(containers.ids.layoutPage);

const literal = value => ({ type: "literal", value });

async function gmRequest(message) {
  game.user = gm;
  return socket.requestEditReply(message, { timeoutMs: 2000 });
}

async function createNote() {
  return gmRequest({
    type: "createNote", body: "", layout: "plain",
    skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
    x: 10, y: 20
  });
}

test("free board pins are valid appearance targets while attached pins still respect locks", async () => {
  layoutPage.system.pins.freepin = { noteId: "", x: 100, y: 100, isDefault: false };
  const free = await gmRequest({
    type: "applyAppearance",
    target: { kind: "board-pin", board: "shared", pinId: "freepin" },
    expectedRevision: 0,
    patch: { set: { pin: { definitionId: "journalinator:pin-brass" } }, unset: [] }
  });
  assert.equal(free.type, "appearanceApplied");
  assert.equal(free.changed, true);
  assert.equal(layoutPage.system.pins.freepin.appearance.revision, 1);

  const created = await createNote();
  assert.equal(created.type, "noteCreated");
  layoutPage.system.pins.attached = { noteId: created.noteId, x: 0, y: 0, isDefault: false };
  const leaseReply = await gmRequest({
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "pin-lock-tab"
  });
  assert.equal(leaseReply.type, "noteEditGranted");
  const locked = await gmRequest({
    type: "applyAppearance",
    target: { kind: "board-pin", board: "shared", pinId: "attached" },
    expectedRevision: 0,
    patch: { set: { pin: { definitionId: "journalinator:pin-iron" } }, unset: [] }
  });
  assert.equal(locked.type, "appearanceRejected");
  assert.equal(locked.reason, "locked");
  assert.equal(layoutPage.system.pins.attached.appearance, undefined);

  const missing = await gmRequest({
    type: "applyAppearance",
    target: { kind: "board-pin", board: "shared", pinId: "missingpin" },
    expectedRevision: 0,
    patch: { set: { pin: { definitionId: "journalinator:pin-brass" } }, unset: [] }
  });
  assert.equal(missing.type, "appearanceRejected");
  assert.equal(missing.reason, "missing");
  void literal;
});

test("appearance targets cannot resolve inherited object names into stored maps", async () => {
  const created = await createNote();
  assert.equal(created.type, "noteCreated");
  const beforePins = structuredClone(layoutPage.system.pins ?? {});
  const beforeLinks = structuredClone(layoutPage.system.pinLinks ?? {});
  const beforeCards = structuredClone(layoutPage.system.cards ?? {});
  const patch = { set: { pin: { definitionId: "journalinator:pin-brass" } }, unset: [] };

  const targets = [
    { kind: "board-pin", board: "shared", pinId: "toString" },
    { kind: "pin-link", board: "shared", linkId: "hasOwnProperty" },
    { kind: "anchor-pin", board: "shared", noteId: created.noteId, anchorId: "valueOf" },
    { kind: "note-link", board: "shared", noteId: created.noteId, linkId: "constructor" }
  ];
  for (const target of targets) {
    const reply = await gmRequest({
      type: "applyAppearance", target, expectedRevision: 0, patch
    });
    if (target.kind === "note-link" && target.linkId === "constructor") {
      assert.equal(reply.type, "appearanceRejected", "prototype names are rejected as invalid");
      continue;
    }
    assert.equal(reply.type, "appearanceRejected", `${target.kind} is missing`);
    assert.equal(reply.reason, "missing");
  }
  assert.deepEqual(layoutPage.system.pins ?? {}, beforePins, "no inherited pin key was created");
  assert.deepEqual(layoutPage.system.pinLinks ?? {}, beforeLinks, "no inherited pin-link key was created");
  assert.deepEqual(layoutPage.system.cards ?? {}, beforeCards, "no inherited card or anchor key was created");
  assert.equal(Object.hasOwn(layoutPage.system.pins ?? {}, "toString"), false);
  assert.equal(Object.hasOwn(layoutPage.system.pinLinks ?? {}, "hasOwnProperty"), false);
});
