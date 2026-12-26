/**
 * Round 46 extraction checks for pure provisioning validation, clipboard planning
 * and confirmed workspace snapshot adoption.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeUser } from "./fake-foundry.mjs";

const gm = makeUser("Round46ExtractGM1", { isGM: true, name: "GM" });
const alice = makeUser("Round46ExtractA01", { name: "Alice" });
const bob = makeUser("Round46ExtractB01", { name: "Bob" });
installFoundry({ user: gm, users: [gm, alice, bob], worldId: "round46-extract" });

const {
  pageKindProblem, pendingGrantProblem, pendingProvision, provisionError,
  registryBinding, registryEntry, relatedProvisionPage, releaseRecord,
  removalEvidenceUsers, matchingReleaseUsers, WORKSPACE_RELEASE_FIELD
} = await import("../scripts/store/private-store/provisioning.mjs");
const {
  buildMoveMotions, cutScanNoteIds, expectationFields, normalizedIds,
  normalizedPinIds, pastePageValue, plannedIdAllocator, sameCutValue, validCutPlan
} = await import("../scripts/socket/handlers/clipboard-plan.mjs");
const {
  adoptWorkspaceSnapshot, clearWorkspaceSnapshot, workspaceSnapshotState
} = await import("../scripts/app/private-workspace/snapshot.mjs");

const MODULE_ID = "fvtt-journalinator";

test("provisioning validation helpers accept narrow records and reject damaged ones", () => {
  assert.ok(provisionError(alice) instanceof Error);
  const entry = {
    workspacePageId: "DeskPage00000001",
    workspaceProvision: { kind: "workspace", pageId: "DeskPage00000002", userId: alice.id },
    [WORKSPACE_RELEASE_FIELD]: { action: "detach", pageId: "DeskPage00000001", userId: alice.id }
  };
  const container = {
    flags: { [MODULE_ID]: { privateProvisioning: { entries: {
      [alice.id]: entry,
      [bob.id]: { [WORKSPACE_RELEASE_FIELD]: {
        action: "remove", pageId: "DeskPage00000001", userId: bob.id
      } }
    } } } }
  };
  assert.equal(registryEntry(container, alice), entry);
  assert.equal(registryBinding(entry, "workspacePageId", alice), "DeskPage00000001");
  assert.equal(registryBinding({}, "workspacePageId", alice), null);
  const invalidBinding = { workspacePageId: 3 };
  assert.throws(() => registryBinding(invalidBinding, "workspacePageId", alice));
  assert.equal(pendingProvision(entry, "workspaceProvision", alice, "workspace"), "DeskPage00000002");
  assert.throws(() => pendingProvision(entry, "workspaceProvision", alice, "outbox"));
  assert.equal(releaseRecord(entry, alice).action, "detach");
  assert.equal(matchingReleaseUsers(container, "DeskPage00000001").sort().join(","),
    [alice.id, bob.id].sort().join(","));
  assert.deepEqual(removalEvidenceUsers(container, "DeskPage00000001"), [bob.id]);

  assert.throws(() => registryEntry({ flags: { [MODULE_ID]: { privateProvisioning: {
    entries: []
  } } } }, alice));
  assert.throws(() => releaseRecord({
    [WORKSPACE_RELEASE_FIELD]: { action: "steal", pageId: "DeskPage00000001", userId: alice.id }
  }, alice));
  assert.throws(() => removalEvidenceUsers({
    flags: { [MODULE_ID]: { privateProvisioning: { entries: null } } }
  }, "DeskPage00000001"));
});

test("page kind, pending grant and related provision validation keep GM ownership explicit", () => {
  const flags = { [MODULE_ID]: { private: {
    ownerUserId: alice.id, pendingOwnerUserId: null, state: "active",
    provisioningState: "ready", workspace: "{}"
  } } };
  const workspacePage = { id: "DeskPage00000003", type: "text", flags, ownership: {} };
  assert.equal(pageKindProblem(workspacePage, alice.id, "workspace"), null);
  assert.equal(pageKindProblem(workspacePage, bob.id, "workspace"), "kind");
  assert.equal(pageKindProblem(workspacePage, alice.id, "outbox"), "kind");
  const outboxPage = {
    id: "OutboxPage000001", type: "text",
    flags: { [MODULE_ID]: { privateOutbox: {
      ownerUserId: alice.id, version: 1, ready: true
    } } }
  };
  assert.equal(pageKindProblem(outboxPage, alice.id, "outbox"), null);
  assert.equal(pageKindProblem(outboxPage, alice.id, "workspace"), "kind");

  const levels = CONST.DOCUMENT_OWNERSHIP_LEVELS;
  const grants = { default: levels.NONE, [alice.id]: levels.OWNER, [gm.id]: levels.OWNER };
  assert.equal(pendingGrantProblem({ ownership: grants }, alice.id, {
    users: game.users, currentUser: gm
  }), null);
  assert.equal(pendingGrantProblem({
    ownership: { ...grants, [bob.id]: levels.OWNER }
  }, alice.id, { users: game.users, currentUser: gm }), "permission");
  assert.equal(relatedProvisionPage(workspacePage, alice.id, "workspace"), true);
  assert.equal(relatedProvisionPage(workspacePage, bob.id, "workspace"), false);
  assert.equal(relatedProvisionPage(outboxPage, alice.id, "outbox"), true);
  assert.equal(relatedProvisionPage(outboxPage, bob.id, "outbox"), false);
});

test("clipboard planning helpers validate boundaries without writing or allocating receipts", () => {
  assert.deepEqual(normalizedIds(["AbcDef1234567890"], 1), ["AbcDef1234567890"]);
  assert.equal(normalizedIds(["../bad"], 1), null);
  assert.equal(normalizedIds(["AbcDef1234567890", "AbcDef1234567890"], 2), null);
  assert.deepEqual(normalizedPinIds(["pin_one", "pin-two"]), ["pin_one", "pin-two"]);
  assert.equal(normalizedPinIds(["pin_one", "pin_one"]), null);

  const noteId = "Note000000000001";
  const expectation = expectationFields({
    notes: [{
      id: noteId, revision: 2, bodyHash: "b", linksHash: "l",
      cardHash: "c", pinsHash: "p"
    }],
    freePins: [{ id: "pin_one", hash: "h" }]
  });
  assert.equal(expectation.notes[0].appearanceHash, "");
  assert.equal(expectation.freePins[0].pinLinksHash, "");
  assert.equal(expectationFields({ notes: "bad", freePins: [] }), null);

  assert.equal(validCutPlan({ pins: [], pinLinks: [], links: [] }), true);
  assert.equal(validCutPlan({
    pins: [], pinLinks: [],
    links: [{ ownerId: noteId, id: "link_1", before: {}, after: {} }]
  }), false, "a link rewrite cannot change its id");
  assert.equal(validCutPlan({
    pins: [{ id: "../bad", before: {} }], pinLinks: [], links: []
  }), false);
  assert.deepEqual(cutScanNoteIds([noteId], { links: [{ ownerId: "Note000000000002" }, { ownerId: "" }] }),
    [noteId, "Note000000000002"]);
  assert.deepEqual(pastePageValue({ body: "b", revision: 1 }), {
    body: "b", layout: undefined, skin: undefined, template: undefined,
    creationTypeId: "", attachment: undefined, links: undefined,
    appearance: null, authorId: undefined, revision: 1, deleted: null
  });
  assert.equal(sameCutValue({ a: 1 }, { a: 1 }), true);
  assert.equal(sameCutValue({ a: 1 }, { a: 2 }), false);

  const taken = new Set();
  const allocA = plannedIdAllocator("seed");
  const first = allocA(taken);
  const second = allocA(taken);
  assert.notEqual(first, second, "the allocator yields a fresh id per note");
  assert.throws(() => plannedIdAllocator("seed")(new Set([first])),
    /clipboard destination id conflict/);
  assert.deepEqual(buildMoveMotions({ cards: {}, pins: {} }, [noteId], [], 1, 2), {
    error: "invalid"
  });
});

test("snapshot adoption keeps the newest confirmed revision per mounted workspace", () => {
  const ws = { page: null, workspace: null };
  const pageA = { id: "DeskPage00000004", flags: { [MODULE_ID]: { private: { rev: 2 } } } };
  const pageB = { id: "DeskPage00000005", flags: { [MODULE_ID]: { private: { rev: 1 } } } };
  assert.equal(adoptWorkspaceSnapshot(ws, pageA, { format: 3, rev: 2 }, { rev: 2 }), true);
  assert.deepEqual(workspaceSnapshotState(ws), { pageId: pageA.id, rev: 2 });
  assert.equal(adoptWorkspaceSnapshot(ws, pageA, { format: 3, rev: 1 }, { rev: 1 }), false,
    "an older same-page snapshot is refused");
  assert.equal(ws.workspace.rev, 2);
  assert.equal(adoptWorkspaceSnapshot(ws, pageB, { format: 3, rev: 1 }, { rev: 1 }), true);
  assert.deepEqual(workspaceSnapshotState(ws), { pageId: pageB.id, rev: 1 });
  assert.equal(clearWorkspaceSnapshot(ws), true);
  assert.equal(ws.page, null);
  assert.equal(ws.workspace, null);
  assert.deepEqual(workspaceSnapshotState(ws), { pageId: null, rev: null });
});
