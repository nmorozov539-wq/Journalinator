/* Real-browser checks for the Round 3 direct clipboard, history and pin changes. */
import assert from "node:assert/strict";

const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };

async function createNote(client, body, x) {
  return client.page.evaluate(async ({ body, x, skin }) => {
    const { requestEditReply } = await import("/modules/fvtt-journalinator/scripts/socket.mjs");
    return requestEditReply({ type: "createNote", body, layout: "plain", skin, x, y: 7600 });
  }, { body, x, skin: SKIN });
}

async function waitForNote(client, noteId) {
  await client.page.waitForFunction(id => {
    const ids = game.settings.get("fvtt-journalinator", "containerIds");
    return !!game.journal.get(ids.shared)?.pages?.get(id);
  }, noteId, { timeout: 20000 });
}

export async function runRound3Scenario({ lab, check }) {
  const alice = await lab.join("Lab Alice", { app: true });
  const bob = await lab.join("Lab Bob", { app: true });
  await lab.waitNoGM(alice);
  await lab.waitNoGM(bob);
  const marker = lab.marker("round3");

  const source = await createNote(alice, `# ${marker} source`, 7600);
  assert.equal(source.type, "noteCreated");
  await waitForNote(bob, source.noteId);

  await check("round3", "same-canvas-cut-move-and-replay", async () => {
    const result = await alice.page.evaluate(async noteId => {
      const { requestEditReply } = await import("/modules/fvtt-journalinator/scripts/socket.mjs");
      const { sharedSourceExpectation } = await import("/modules/fvtt-journalinator/scripts/clipboard-model.mjs");
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const shared = game.journal.get(ids.shared);
      const layout = shared.pages.get(ids.layoutPage);
      const expectation = sharedSourceExpectation(shared.pages, layout.system, [noteId], []);
      const x = layout.system.cards[noteId].x;
      const operationId = foundry.utils.randomID() + foundry.utils.randomID();
      const request = { type: "clipboardMoveShared", operationId,
        noteIds: [noteId], freePinIds: [], expectation, dx: 120, dy: 35 };
      const first = await requestEditReply(request);
      const status = await requestEditReply({ type: "clipboardStatus", operationId });
      const replay = await requestEditReply(request);
      return { first, status, replay, xBefore: x, xAfter: layout.system.cards[noteId].x };
    }, source.noteId);
    assert.equal(result.first.type, "clipboardMoveApplied");
    assert.equal(result.status.found, true);
    assert.equal(result.replay.replayed, true);
    assert.equal(result.xAfter, result.xBefore + 120);
    await bob.page.waitForFunction(({ id, x }) => {
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      return game.journal.get(ids.shared).pages.get(ids.layoutPage).system.cards[id]?.x === x;
    }, { id: source.noteId, x: result.xAfter }, { timeout: 20000 });
    return { xBefore: result.xBefore, xAfter: result.xAfter, peerObserved: true };
  });

  await check("round3", "shared-cut-requires-confirmed-destination", async () => {
    const result = await alice.page.evaluate(async noteId => {
      const { requestEditReply } = await import("/modules/fvtt-journalinator/scripts/socket.mjs");
      const { buildClipboardTransfer } = await import("/modules/fvtt-journalinator/scripts/private-transfer.mjs");
      const { sharedSourceExpectation } = await import("/modules/fvtt-journalinator/scripts/clipboard-model.mjs");
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const shared = game.journal.get(ids.shared);
      const layout = shared.pages.get(ids.layoutPage);
      const expectation = sharedSourceExpectation(shared.pages, layout.system, [noteId], []);
      const transfer = buildClipboardTransfer({ kind: "shared", pages: shared.pages,
        layout: layout.system }, { noteIds: [noteId], freePinIds: [], fromUserId: game.user.id });
      const destinationOperationId = foundry.utils.randomID() + foundry.utils.randomID();
      const removal = { type: "clipboardRemoveShared",
        operationId: foundry.utils.randomID() + foundry.utils.randomID(),
        destinationOperationId, noteIds: [noteId], freePinIds: [], expectation };
      const premature = await requestEditReply(removal);
      const pasted = await requestEditReply({ type: "clipboardPasteShared",
        operationId: destinationOperationId, transfer,
        placement: { x: 8100, y: 7600 }, offset: { x: 0, y: 0 },
        sourceExpectation: expectation, sourceNoteIds: [noteId], sourceFreePinIds: [] });
      const removed = await requestEditReply(removal);
      return { premature, pasted, removed,
        sourceDeleted: !!shared.pages.get(noteId)?.system?.deleted,
        destinationBody: shared.pages.get(pasted.noteIds?.[0])?.system?.body ?? null };
    }, source.noteId);
    assert.equal(result.premature.reason, "destination-unconfirmed");
    assert.equal(result.pasted.type, "clipboardPasteApplied");
    assert.equal(result.removed.type, "clipboardSourceRemoved");
    assert.equal(result.sourceDeleted, true);
    assert.match(result.destinationBody, /source/);
    await waitForNote(bob, result.pasted.noteIds[0]);
    return { sourceId: source.noteId, destinationId: result.pasted.noteIds[0] };
  });

  await check("round3", "shared-to-private-cut-keeps-private-isolation", async () => {
    const gm = await lab.join("Gamemaster");
    try {
      await gm.page.waitForFunction(() => !!game.users.activeGM, null, { timeout: 20000 });
      const provisioned = await gm.page.evaluate(async () => {
      const { privateStore } = await import(
        "/modules/fvtt-journalinator/scripts/store/private-store.mjs");
      const user = [...game.users].find(entry => entry.name === "Lab Alice");
      if (!user) throw new Error("Lab Alice missing");
      for (const page of privateStore.pages().filter(page =>
        privateStore.ownerId(page) === user.id && privateStore.state(page) === "active")) {
        await privateStore.detach(page);
      }
      const page = await privateStore.createFor(user);
      return { id: page.id, owner: privateStore.ownerId(page),
        problem: privateStore.assignmentProblem(page, user.id) };
      });
      assert.equal(provisioned.problem, null, JSON.stringify(provisioned));
      await alice.page.waitForFunction(async () => {
      const { privateStore } = await import(
        "/modules/fvtt-journalinator/scripts/store/private-store.mjs");
      try { return !!privateStore.activeFor(game.user.id); } catch { return false; }
      }, null, { timeout: 20000 });
    } finally {
      await lab.close("Gamemaster");
    }
    await lab.waitNoGM(alice);
    const note = await createNote(alice, `# ${marker} private transfer`, 8250);
    assert.equal(note.type, "noteCreated");
    const result = await alice.page.evaluate(async noteId => {
      const { requestEditReply } = await import("/modules/fvtt-journalinator/scripts/socket.mjs");
      const { buildClipboardTransfer, importPrivateTransfer } = await import(
        "/modules/fvtt-journalinator/scripts/private-transfer.mjs");
      const { sharedSourceExpectation, stableHash } = await import(
        "/modules/fvtt-journalinator/scripts/clipboard-model.mjs");
      const { privateStore, emptyWorkspace } = await import(
        "/modules/fvtt-journalinator/scripts/store/private-store.mjs");
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const shared = game.journal.get(ids.shared);
      const layout = shared.pages.get(ids.layoutPage);
      const expectation = sharedSourceExpectation(shared.pages, layout.system, [noteId], []);
      const transfer = buildClipboardTransfer({ kind: "shared", pages: shared.pages,
        layout: layout.system }, { noteIds: [noteId], freePinIds: [], fromUserId: game.user.id });
      const privatePage = privateStore.findActive(game.user.id);
      if (!privatePage) throw new Error("owner private workspace missing after GM setup");
      const inspected = privateStore.inspectWorkspace(privatePage);
      const imported = importPrivateTransfer(inspected.ok ? inspected.workspace : emptyWorkspace(),
        transfer, game.user.id);
      await privateStore.save(privatePage, imported.workspace, inspected.rev, { origin: "client" });
      const destinationOperationId = foundry.utils.randomID() + foundry.utils.randomID();
      await privatePage.update({
        [`flags.fvtt-journalinator.clipboardReceipts.${destinationOperationId}`]: {
          userId: game.user.id, sourceHash: stableHash(expectation),
          noteIds: imported.imported, freePinRefs: [], at: Date.now()
        }
      });
      const removed = await requestEditReply({ type: "clipboardRemoveShared",
        operationId: foundry.utils.randomID() + foundry.utils.randomID(),
        destinationOperationId, destinationPrivatePageId: privatePage.id,
        noteIds: [noteId], freePinIds: [], expectation });
      return { removed, pageId: privatePage.id, importedId: imported.imported[0],
        sourceDeleted: !!shared.pages.get(noteId)?.system?.deleted,
        privateBody: privateStore.inspectWorkspace(privatePage).workspace.notes?.[imported.imported[0]]?.body };
    }, note.noteId);
    assert.equal(result.removed.type, "clipboardSourceRemoved");
    assert.equal(result.sourceDeleted, true);
    assert.match(result.privateBody, /private transfer/);
    const bobPrivacy = await bob.page.evaluate(async ({ pageId, marker }) => {
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const page = game.journal.get(ids.private)?.pages?.get(pageId);
      if (!page) return { pageVisible: false, leaked: false, updateAllowed: false };
      const workspace = page.flags?.["fvtt-journalinator"]?.private?.workspace ?? "";
      let updateAllowed = false;
      try {
        const written = await page.update({
          "flags.fvtt-journalinator.private.isolationProbe": marker
        });
        updateAllowed = written !== null && written !== false;
      } catch { /* Denied by Foundry page ownership. */ }
      return { pageVisible: true, isOwner: page.isOwner,
        leaked: typeof workspace === "string" && workspace.includes(marker),
        workspaceBytes: typeof workspace === "string" ? workspace.length : 0,
        updateAllowed };
    }, { pageId: result.pageId, marker });
    assert.equal(bobPrivacy.leaked, false, JSON.stringify(bobPrivacy));
    assert.equal(bobPrivacy.updateAllowed, false, JSON.stringify(bobPrivacy));
    return { pageId: result.pageId, privateIsolation: true, bobPrivacy };
  });

  await check("round3", "markdown-history-dialog-and-restore", async () => {
    const note = await createNote(alice, `# ${marker} version one`, 8500);
    assert.equal(note.type, "noteCreated");
    const saved = await alice.page.evaluate(async ({ noteId, body }) => {
      const { requestEditReply } = await import("/modules/fvtt-journalinator/scripts/socket.mjs");
      const grant = await requestEditReply({ type: "beginNoteEdit", noteId,
        clientSessionId: foundry.utils.randomID() });
      if (grant.type !== "noteEditGranted") return { grant };
      const save = await requestEditReply({ type: "saveNoteBody", noteId, lease: grant.lease,
        sequence: 1, baseRevision: grant.revision, body, geometry: null, eventIds: [] });
      await requestEditReply({ type: "endNoteEdit", noteId, lease: grant.lease });
      const { listDirectHistory } = await import("/modules/fvtt-journalinator/scripts/direct-note-history.mjs");
      return { grant, save, history: listDirectHistory(noteId) };
    }, { noteId: note.noteId, body: `# ${marker} version two` });
    assert.equal(saved.save.type, "noteSaveAck");
    assert.equal(saved.history[0].body, `# ${marker} version one`);
    await alice.page.evaluate(id => { labApp._undo.openHistory(id); return true; }, note.noteId);
    await alice.page.locator(".jn-history-overlay .jn-history-entry[data-index='1']").click();
    await alice.page.locator(".jn-history-overlay .jn-history-restore").click();
    await alice.page.locator(".jn-history-overlay .jn-history-confirm-restore").click();
    await alice.page.waitForFunction(({ id, body }) => {
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      return game.journal.get(ids.shared).pages.get(id)?.system?.body === body;
    }, { id: note.noteId, body: `# ${marker} version one` }, { timeout: 20000 });
    await waitForNote(bob, note.noteId);
    return { noteId: note.noteId, restored: true, snapshotCount: saved.history.length };
  });

  await check("round3", "pin-toggle-and-conflict-safe-undo", async () => {
    const note = await createNote(alice, `# ${marker} pin`, 8900);
    assert.equal(note.type, "noteCreated");
    const result = await alice.page.evaluate(async noteId => {
      const { requestEditReply } = await import("/modules/fvtt-journalinator/scripts/socket.mjs");
      const { clearDirectHistory, replayDirectHistory } = await import("/modules/fvtt-journalinator/scripts/direct-history.mjs");
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const shared = game.journal.get(ids.shared);
      clearDirectHistory({ userId: game.user.id, shared });
      const disabled = await requestEditReply({ type: "setMainPinEnabled", noteId, enabled: false });
      const undone = await replayDirectHistory("undo", { userId: game.user.id, shared });
      const afterUndo = shared.pages.get(noteId).system.attachment.mainPinEnabled;
      const redone = await replayDirectHistory("redo", { userId: game.user.id, shared });
      const afterRedo = shared.pages.get(noteId).system.attachment.mainPinEnabled;
      return { disabled, undone, redone, afterUndo, afterRedo };
    }, note.noteId);
    assert.equal(result.disabled.ok, true);
    assert.equal(result.undone, true);
    assert.equal(result.afterUndo, true);
    assert.equal(result.redone, true);
    assert.equal(result.afterRedo, false);
    return { noteId: note.noteId, ...result };
  });
}
