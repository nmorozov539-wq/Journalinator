import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { pinRef } from "../scripts/board-pins.mjs";
import { requestWrite } from "../scripts/socket.mjs";
import { isCollapsedPinThread } from "../scripts/board/pin-merge.mjs";

const gm = makeUser("GM00000000000001", { isGM: true });
const env = installFoundry({ user: gm, users: [gm] });
const containers = await makeContainers(env);
const main = { kind: "main", x: 0.5, y: 0 };
const minor = { kind: "minor", x: 0.25, y: 0 };
const card = x => ({ x, y: 0, width: 200, height: 100, anchors: { main, minor } });
const pin = (x, y) => ({ noteId: "", x, y, isDefault: false });

async function note() {
  return JournalEntryPage.create({
    name: "Test", type: "fvtt-journalinator.note", system: { body: "# Test", authorId: gm.id }
  }, { parent: containers.shared });
}

test("shared pin merge rewires graph, rejects main-to-main, and is reversible", async () => {
  const [a, b, c] = await Promise.all([note(), note(), note()]);
  const source = pinRef(a.id);
  const target = pinRef(b.id, "minor");
  const layout = containers.shared.pages.get(containers.ids.layoutPage);
  const destination = { ...minor, appearance: { token: "destination" } };
  const threads = {
    direct: { source, target, color: "red" },
    other: { source: "p:free", target: source, color: "blue" }
  };
  await layout.update({
    "system.cards": {
      [a.id]: card(0), [b.id]: { ...card(300), anchors: { main, minor: destination } },
      [c.id]: card(600)
    },
    "system.pins": { free: pin(900, 0) },
    "system.pinLinks": threads
  });
  const aLink = { id: "ab", targetId: b.id, sourceAnchorId: "main", targetAnchorId: "minor" };
  const cLink = {
    id: "cb", targetId: b.id, sourceAnchorId: "main", targetAnchorId: "main",
    routeAnchors: [{ noteId: a.id, anchorId: "main" }]
  };
  await a.update({ "system.links": [aLink] });
  await c.update({ "system.links": [cLink] });

  const beforeAttachment = structuredClone(a.system.attachment);
  const acks = [];
  const hook = Hooks.on("journalinatorWriteApplied", message => acks.push(message));
  const merge = (from, into, undoId) => requestWrite({
    type: "boardPinAction", action: { type: "merge", source: from, target: into, undoId }
  });
  try {
    await merge(source, pinRef(b.id), "rejectMain");
    assert.equal(acks.length, 0);
    assert.deepEqual(a.system.links, [aLink]);
    await merge(source, target, "mergeMain");
    assert.equal(acks.at(-1)?.undoId, "mergeMain");
    assert.equal(a.system.attachment.mainPinEnabled, false);
    assert.equal(layout.system.cards[a.id].x, 0);
    assert.deepEqual(layout.system.cards[b.id].anchors.minor, destination);
    assert.equal(a.system.links[0].targetId, b.id);
    assert.equal(a.system.links[0].sourcePinRef, target);
    assert.ok(isCollapsedPinThread(a.system.links[0], a.id));
    assert.deepEqual(c.system.links[0].routeAnchors[0], { noteId: a.id, anchorId: "main", pinRef: target });
    assert.equal(layout.system.pinLinks.direct, undefined);
    assert.deepEqual(layout.system.pinLinks.other, { ...threads.other, target });
    await requestWrite({ type: "boardPinAction", action: { type: "connect", source: "p:free", target: source } });
    assert.deepEqual(Object.keys(layout.system.pinLinks), ["other"], "a disabled main pin cannot receive new threads");

    await requestWrite({ type: "undoPinChange", undoId: "mergeMain" });
    assert.deepEqual(a.system.attachment, beforeAttachment);
    assert.deepEqual(a.system.links, [aLink]);
    assert.deepEqual(c.system.links, [cLink]);
    assert.deepEqual(layout.system.pinLinks, threads);

    // Repeated merges follow the physical pin, including a waypoint originally owned by A.
    await merge(source, target, "chainFirst");
    await merge(target, "p:free", "chainSecond");
    assert.equal(a.system.links[0].sourcePinRef, "p:free");
    assert.equal(a.system.links[0].targetPinRef, "p:free");
    assert.equal(c.system.links[0].routeAnchors[0].pinRef, "p:free");
    assert.equal(layout.system.cards[b.id].anchors.minor, undefined);

    const update = c.update;
    const logError = console.error;
    try {
      c.update = async function (changes) {
        c.update = update;
        throw new Error("simulated route owner write failure");
      };
      console.error = () => {};
      await requestWrite({ type: "undoPinChange", undoId: "chainSecond" });
      assert.equal(layout.system.cards[b.id].anchors.minor, undefined, "failed undo rolls back the restored pin");
      assert.equal(a.system.links[0].sourcePinRef, "p:free");
      assert.equal(c.system.links[0].routeAnchors[0].pinRef, "p:free");
    } finally {
      console.error = logError;
      c.update = update;
    }
    await requestWrite({ type: "undoPinChange", undoId: "chainSecond" });
    assert.equal(c.system.links[0].routeAnchors[0].pinRef, target);
    assert.deepEqual(layout.system.cards[b.id].anchors.minor, destination);
  } finally {
    Hooks.off("journalinatorWriteApplied", hook);
  }
});
