import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { makeNoteOnTestBoard } from "./board-fixtures.mjs";

const user = makeUser("PrivateClipReceipt1", { name: "Player" });
const env = installFoundry({ user, users: [user] });
await makeContainers(env);
foundry.applications = { api: { DialogV2: {} } };
const { privateStore } = await import("../scripts/store/private-store.mjs");
const { buildClipboardTransfer } = await import("../scripts/private-transfer.mjs");
const { privateSourceExpectation } = await import("../scripts/clipboard-model.mjs");
const { importClipboardTransfer, removeClipboardSelection } =
  await import("../scripts/app/private-workspace/notes.mjs");

test("private import receipt survives an uncertain revisioned save and retries once", async () => {
  const source = await privateStore.createFor(user);
  const sourceStatus = privateStore.inspectWorkspace(source);
  const { note, card } = makeNoteOnTestBoard(privateStore, {
    body: "private receipt body", layout: "plain", x: 100, y: 100,
    cards: sourceStatus.workspace.layout.cards, notes: sourceStatus.workspace.notes,
    subBoards: sourceStatus.workspace.layout.subBoards
  });
  sourceStatus.workspace.notes[note.id] = note;
  sourceStatus.workspace.layout.cards[note.id] = card;
  await privateStore.save(source, sourceStatus.workspace, sourceStatus.rev);
  const transfer = buildClipboardTransfer({ kind: "private", workspace: privateStore.read(source) },
    { noteIds: [note.id], freePinIds: [], fromUserId: user.id });
  const destination = await privateStore.createFor(user);
  let late = true;
  const ws = {
    page: destination,
    canvas: { selection: { setSelection() {} }, clearSelection() {} },
    onSelectionChange() {}, onChange() {}, getSelectedNoteIds() { return []; },
    reloadWorkspace() { this.workspace = privateStore.read(destination); },
    async persistWorkspace(mutator) {
      const inspected = privateStore.inspectWorkspace(destination);
      const data = structuredClone(inspected.workspace);
      if (mutator(data) === false) return { ok: false, reason: "rejected" };
      const saved = await privateStore.save(destination, data, inspected.rev);
      if (late) { late = false; return { ok: false, reason: "uncertain" }; }
      return { ok: true, workspace: saved.workspace, rev: saved.rev };
    }
  };
  const operationId = "PrivateReceipt001";
  const first = await importClipboardTransfer(ws, transfer, { x: 480, y: 420 },
    { x: 0, y: 0 }, operationId);
  assert.equal(first.ok, true);
  assert.equal(first.replayed, true);
  const retry = await importClipboardTransfer(ws, transfer, { x: 480, y: 420 },
    { x: 0, y: 0 }, operationId);
  assert.equal(retry.ok, true);
  assert.deepEqual(retry.noteIds, first.noteIds);
  const inspected = privateStore.inspectWorkspace(destination);
  assert.equal(Object.keys(inspected.workspace.notes).length, 2);
  assert.equal(inspected.workspace.notes[first.noteIds[0]].body, "private receipt body");
  assert.ok(inspected.workspace.layout.cards[first.noteIds[0]].boardId);
  const conflict = await importClipboardTransfer(ws, transfer, { x: 520, y: 420 },
    { x: 0, y: 0 }, operationId);
  assert.equal(conflict.reason, "operation-conflict");
  assert.equal(Object.keys(privateStore.inspectWorkspace(destination).workspace.notes).length, 2);

  ws.workspace = privateStore.read(destination);
  late = true;
  const expectation = privateSourceExpectation(ws.workspace, [note.id], []);
  const cleanup = await removeClipboardSelection(ws, { noteIds: [note.id],
    freePinIds: [], expectation, operationId: "PrivateCleanup001",
    destinationId: operationId });
  assert.equal(cleanup.ok, true);
  assert.equal(cleanup.replayed, true);
  const cleanupRetry = await removeClipboardSelection(ws, { noteIds: [note.id],
    freePinIds: [], expectation, operationId: "PrivateCleanup001",
    destinationId: operationId });
  assert.equal(cleanupRetry.ok, true);
  assert.ok(!privateStore.inspectWorkspace(destination).workspace.notes[note.id]);
  assert.equal(Object.keys(privateStore.inspectWorkspace(destination).workspace.notes).length, 1);
});
