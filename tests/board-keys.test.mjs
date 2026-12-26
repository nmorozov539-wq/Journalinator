import { TEST_SUB_BOARDS } from "./board-fixtures.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import {
  hasOwnEntry, isSafeAnchorId, isSafeLabelId, isSafeObjectKey, isSafeTargetId, own
} from "../scripts/board/keys.mjs";
import { validateTarget } from "../scripts/appearance/schema.mjs";
import { createPrivateAdapter } from "../scripts/appearance/adapters/private.mjs";
import { createSharedAdapter } from "../scripts/appearance/adapters/shared.mjs";

const gm = makeUser("GMuser0000000001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
const containers = await makeContainers(env, { boards: TEST_SUB_BOARDS });
await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
const socket = await import("../scripts/socket.mjs");
socket.registerSocket();

const DANGEROUS = ["__proto__", "prototype", "constructor", "note.1", "note/1", "note%2e1", "note 1"];
const NORMAL = ["note-1", "Note_1", "AbCdEf0123456789", "main", "minor-a"];

test("safe keys accept stored id shapes and reject prototype or path syntax", () => {
  for (const value of NORMAL) {
    assert.equal(isSafeObjectKey(value), true, `${value} is a valid stored key`);
    assert.equal(isSafeTargetId(value), true);
  }
  for (const value of DANGEROUS) {
    assert.equal(isSafeObjectKey(value), false, `${value} is rejected`);
    assert.equal(isSafeTargetId(value), false);
    assert.equal(isSafeLabelId(value), false);
  }
  assert.equal(isSafeObjectKey(""), false);
  assert.equal(isSafeObjectKey("x".repeat(201)), false);
  assert.equal(isSafeAnchorId("x".repeat(101)), false);
  assert.equal(isSafeAnchorId("main"), true);
  assert.equal(isSafeObjectKey(null), false);
});

test("own-property helpers ignore inherited and prototype keys", () => {
  const stored = { constructor: { text: "stored" }, normal: { text: "ok" } };
  assert.equal(own(stored, "constructor")?.text, "stored", "an own constructor key is readable");
  assert.equal(own(stored, "normal")?.text, "ok");
  assert.equal(own(stored, "toString"), undefined, "inherited Object.prototype is not a stored entry");
  assert.equal(own(stored, "__proto__"), undefined);
  assert.equal(hasOwnEntry(stored, "constructor"), true);
  assert.equal(hasOwnEntry(stored, "toString"), false);
  assert.equal(hasOwnEntry(null, "normal"), false);
});

test("appearance targets reject dangerous ids before any lookup", () => {
  for (const value of DANGEROUS) {
    for (const target of [
      { kind: "note", board: "shared", noteId: value },
      { kind: "note-link", board: "shared", noteId: "note-1", linkId: value },
      { kind: "pin-link", board: "shared", linkId: value },
      { kind: "anchor-pin", board: "shared", noteId: "note-1", anchorId: value },
      { kind: "board-pin", board: "shared", pinId: value },
      { kind: "private-background", workspaceId: value }
    ]) {
      const result = validateTarget(target);
      assert.equal(result.ok, false, `${target.kind} rejects ${value}`);
    }
  }
  assert.equal(validateTarget({ kind: "note", board: "shared", noteId: "note-1" }).ok, true);
  assert.equal(validateTarget({ kind: "anchor-pin", board: "shared", noteId: "note-1", anchorId: "main" }).ok, true);
  assert.equal(validateTarget({ kind: "board-pin", board: "shared", pinId: "pin-1" }).ok, true);
});

test("shared and private adapters fail closed on prototype appearance targets", () => {
  let reads = 0;
  const shared = createSharedAdapter({
    getLayoutPage: () => ({ system: { pins: { "__proto__": { appearance: { version: 1 } } } } }),
    getNotePage: () => null,
    getTheme: () => null,
    legacyThemeId: () => "classic",
    requestEditReply: async () => null,
    currentUserId: () => gm.id,
    isGM: () => true,
    hasActiveGM: () => true,
    randomID: () => "request"
  });
  const sharedRead = shared.read({ kind: "board-pin", board: "shared", pinId: "__proto__" });
  assert.equal(sharedRead.stored, null);
  assert.equal(sharedRead.revision, 0);
  assert.ok(sharedRead.diagnostics.some(item => item.code === "invalid-input"));

  const privateAdapter = createPrivateAdapter({
    getWorkspacePage: () => {
      reads++;
      return { id: "page", flags: {}, ownership: { [gm.id]: 3 } };
    },
    getWorkspace: () => { reads++; return {}; },
    currentUserId: gm.id,
    isGM: () => true,
    randomID: () => "request",
    privateStore: { inspectWorkspace: () => { reads++; return { ok: true, workspace: {}, rev: 0 }; } }
  });
  const privateRead = privateAdapter.read({
    kind: "note", board: "private", workspaceId: "page", noteId: "__proto__"
  });
  assert.equal(privateRead.stored, null);
  assert.ok(privateRead.diagnostics.some(item => item.code === "invalid-input"));
  assert.equal(reads, 0, "an invalid target never reaches the workspace or store");
});

function waitFor(check, timeoutMs = 1000) {
  return new Promise(resolve => {
    const started = Date.now();
    const tick = () => {
      if (check()) return resolve(true);
      if (Date.now() - started > timeoutMs) return resolve(false);
      setTimeout(tick, 5);
    };
    tick();
  });
}

test("label ids with prototype or path syntax cannot update, remove or create entries", async () => {
  const layoutPage = containers.shared.pages.get(containers.ids.layoutPage);
  const beforeKeys = Object.keys(layoutPage.system.labels ?? {}).sort();
  env.socketLog.length = 0;
  socket.requestWrite({
    type: "addLabel", text: "free label", x: 10, y: 10, size: 14, color: "#333333"
  });
  assert.ok(await waitFor(() => Object.keys(layoutPage.system.labels ?? {}).length > beforeKeys.length));
  const labelId = Object.keys(layoutPage.system.labels)
    .find(id => layoutPage.system.labels[id].text === "free label");
  assert.ok(labelId);
  const before = structuredClone(layoutPage.system.labels);
  const protoBefore = Object.getOwnPropertyNames(Object.prototype).sort();

  for (const dangerous of DANGEROUS) {
    socket.requestWrite({ type: "updateLabel", labelId: dangerous, text: "pwned" });
    socket.requestWrite({ type: "removeLabel", labelId: dangerous });
  }
  // Inherited-but-safe-shaped names pass the key pattern, so the own-property guard is what
  // prevents them from resolving Object.prototype.
  for (const inherited of ["toString", "hasOwnProperty", "valueOf"]) {
    socket.requestWrite({ type: "updateLabel", labelId: inherited, text: "pwned" });
    socket.requestWrite({ type: "removeLabel", labelId: inherited });
  }
  await new Promise(resolve => setTimeout(resolve, 30));

  assert.deepEqual(layoutPage.system.labels, before, "no label entry changed or appeared");
  assert.deepEqual(Object.getOwnPropertyNames(Object.prototype).sort(), protoBefore,
    "Object.prototype was not polluted");
  assert.equal(Object.hasOwn(layoutPage.system.labels, "constructor"), false);
  assert.equal(Object.hasOwn(layoutPage.system.labels, "__proto__"), false);
  assert.equal(typeof Object.prototype.text, "undefined");
});
