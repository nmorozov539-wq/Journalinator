import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeUser } from "./fake-foundry.mjs";

const user = makeUser("ClipboardSession1", { name: "Player" });
installFoundry({ user, users: [user] });
const values = new Map();
globalThis.sessionStorage = {
  getItem: key => values.get(key) ?? null,
  setItem: (key, value) => values.set(key, value),
  removeItem: key => values.delete(key)
};

test("clipboard retry intent and transfer survive a page module reload", async () => {
  const firstModule = await import("../scripts/clipboard-service.mjs?first-session");
  const first = firstModule.clipboardService;
  first.clear();
  const source = { kind: "private", worldId: game.world.id, userId: user.id,
    pageId: "PrivateSource01", noteIds: ["SourceNote01"], freePinIds: [] };
  const snapshot = first.setCut({ origin: "private", source,
    transfer: { clipboardVersion: 1, notes: [{ note: { id: "SourceNote01", body: "private text" } }] } });
  const destination = { kind: "shared", worldId: game.world.id };
  const pending = first.beginPaste(destination, {
    operationId: "SessionPaste001", cleanupOperationId: "SessionCleanup01",
    placement: { x: 120, y: 180 }, offset: { x: 0, y: 0 }
  });
  assert.ok(pending);
  const secondModule = await import("../scripts/clipboard-service.mjs?second-session");
  const restored = secondModule.clipboardService;
  assert.equal(restored.current.intentId, snapshot.intentId);
  assert.equal(restored.current.transfer.notes[0].note.body, "private text");
  assert.equal(restored.pendingPaste(destination).operationId, "SessionPaste001");
  assert.equal(restored.beginPaste(destination, { operationId: "different" }).operationId,
    "SessionPaste001");
  assert.equal(restored.beginPaste({ kind: "private", pageId: "elsewhere" },
    { operationId: "different" }), null);
  restored.clear();
  assert.equal(values.size, 0);
});
