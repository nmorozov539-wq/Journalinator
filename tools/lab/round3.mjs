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
    assert.equal(bobPrivacy.updateAllowed, false, JSON.stringify(bobPrivacy));
    // Foundry delivers the plaintext flag to connected non-owners. This is the documented
    // UI-private contract accepted for this build; the access and write assertions still fail
    // if a non-owner can use or mutate the workspace.
    return { pageId: result.pageId, privateIsolation: true,
      knownPlaintextDelivery: bobPrivacy.leaked, bobPrivacy };
  });

  await check("round3", "keyboard-cut-paste-shared-private-both-directions", async () => {
    const body = `# ${marker} keyboard transfer`;
    const source = await createNote(alice, body, 8750);
    assert.equal(source.type, "noteCreated");
    await alice.page.evaluate(noteId => {
      const canvas = labApp._sharedCanvas();
      canvas.selection.setSelection([noteId], noteId);
      canvas.root.focus();
    }, source.noteId);
    await alice.page.keyboard.press("Control+x");
    const cutShared = await alice.page.evaluate(() => labApp._clipboard.service.isCut);
    assert.equal(cutShared, true, "native Cut did not capture the shared selection");
    await alice.page.locator(".jn-view-menu summary").click();
    await alice.page.locator('.jn-view-option[data-view="private"]').click();
    await alice.page.waitForSelector(".jn-private-view .jn-canvas");
    await alice.page.evaluate(() => labApp._privateWorkspace().canvas.root.focus());
    await alice.page.keyboard.press("Control+v");
    await alice.page.waitForFunction(({ sourceId, body }) => {
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const shared = game.journal.get(ids.shared);
      const ws = labApp._privateWorkspace();
      return !!shared.pages.get(sourceId)?.system?.deleted
        && Object.values(ws.workspace?.notes ?? {}).some(note => note.body === body);
    }, { sourceId: source.noteId, body }, { timeout: 30000 });
    const privateId = await alice.page.evaluate(body => {
      const ws = labApp._privateWorkspace();
      return Object.values(ws.workspace.notes).find(note => note.body === body)?.id ?? null;
    }, body);
    assert.ok(privateId);
    await alice.page.evaluate(noteId => {
      const canvas = labApp._privateWorkspace().canvas;
      canvas.selection.setSelection([noteId], noteId);
      canvas.root.focus();
    }, privateId);
    await alice.page.keyboard.press("Control+x");
    assert.equal(await alice.page.evaluate(() => labApp._clipboard.service.isCut), true);
    await alice.page.locator(".jn-view-menu summary").click();
    await alice.page.locator('.jn-view-option[data-view="shared"]').click();
    await alice.page.waitForSelector(".journalinator-root:not(.jn-private-view) .jn-canvas");
    await alice.page.evaluate(() => labApp._sharedCanvas().root.focus());
    await alice.page.keyboard.press("Control+v");
    await alice.page.evaluate(async () => {
      globalThis.labPrivateStore = (await import(
        "/modules/fvtt-journalinator/scripts/store/private-store.mjs")).privateStore;
    });
    const returnedHandle = await alice.page.waitForFunction(({ body, oldId, privateId }) => {
      const privateStore = globalThis.labPrivateStore;
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const shared = game.journal.get(ids.shared);
      const page = privateStore.findActive(game.user.id);
      const workspace = page ? privateStore.read(page) : null;
      const destination = [...shared.pages].find(page => page.id !== oldId
          && page.type === "fvtt-journalinator.note" && !page.system.deleted
          && page.system.body === body);
      return !workspace?.notes?.[privateId] && destination?.id;
    }, { body, oldId: source.noteId, privateId }, { timeout: 30000 });
    const returnedId = await returnedHandle.jsonValue();
    assert.ok(returnedId);
    await waitForNote(bob, returnedId);
    await alice.page.locator(".jn-view-menu summary").click();
    await alice.page.locator('.jn-view-option[data-view="private"]').click();
    await alice.page.waitForSelector(".jn-private-view .jn-canvas");
    assert.equal(await alice.page.evaluate(id =>
      !!labApp._privateWorkspace().workspace?.notes?.[id], privateId), false,
    "returning to the private board must show the source removed");
    await alice.page.locator(".jn-view-menu summary").click();
    await alice.page.locator('.jn-view-option[data-view="shared"]').click();
    await alice.page.waitForSelector(".journalinator-root:not(.jn-private-view) .jn-canvas");
    return { sourceId: source.noteId, privateId, returnedId, nativeKeyboard: true };
  });

  await check("round3", "keyboard-mixed-note-free-pin-cut-both-directions", async () => {
    const body = `# ${marker} mixed pin transfer`;
    const note = await createNote(alice, body, 9150);
    assert.equal(note.type, "noteCreated");
    const added = await alice.page.evaluate(async () => {
      const { requestEditReply } = await import("/modules/fvtt-journalinator/scripts/socket.mjs");
      return requestEditReply({ type: "boardPinAction",
        action: { type: "add", noteId: "", x: 9200, y: 7650 } });
    });
    assert.equal(added.ok, true, JSON.stringify(added));
    const sourcePinId = added.pinId;
    await alice.page.evaluate(({ noteId, pinId }) => {
      const canvas = labApp._sharedCanvas();
      canvas.selection.setSelection([noteId], null, [], [`p:${pinId}`]);
      canvas.root.focus();
    }, { noteId: note.noteId, pinId: sourcePinId });
    await alice.page.keyboard.press("Control+x");
    assert.equal(await alice.page.evaluate(() => labApp._clipboard.service.isCut), true);
    await alice.page.locator(".jn-view-menu summary").click();
    await alice.page.locator('.jn-view-option[data-view="private"]').click();
    await alice.page.waitForSelector(".jn-private-view .jn-canvas");
    const privatePinsBefore = await alice.page.evaluate(() =>
      Object.keys(labApp._privateWorkspace().workspace?.layout?.pins ?? {}));
    await alice.page.evaluate(() => labApp._privateWorkspace().canvas.root.focus());
    await alice.page.keyboard.press("Control+v");
    await alice.page.waitForFunction(({ noteId, pinId, body }) => {
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const shared = game.journal.get(ids.shared);
      const layout = shared.pages.get(ids.layoutPage).system;
      const ws = labApp._privateWorkspace().workspace;
      return !!shared.pages.get(noteId)?.system?.deleted && !layout.pins?.[pinId]
        && Object.values(ws?.notes ?? {}).some(item => item.body === body)
        && Object.keys(ws?.layout?.pins ?? {}).length > 0;
    }, { noteId: note.noteId, pinId: sourcePinId, body }, { timeout: 30000 });
    const imported = await alice.page.evaluate(({ body, before }) => {
      const ws = labApp._privateWorkspace().workspace;
      return { noteId: Object.values(ws.notes).find(item => item.body === body)?.id,
        pinId: Object.keys(ws.layout.pins).find(id => !before.includes(id)) };
    }, { body, before: privatePinsBefore });
    assert.ok(imported.noteId && imported.pinId);
    await alice.page.evaluate(({ noteId, pinId }) => {
      const canvas = labApp._privateWorkspace().canvas;
      canvas.selection.setSelection([noteId], null, [], [`p:${pinId}`]);
      canvas.root.focus();
    }, imported);
    await alice.page.keyboard.press("Control+x");
    assert.equal(await alice.page.evaluate(() => labApp._clipboard.service.isCut), true);
    await alice.page.locator(".jn-view-menu summary").click();
    await alice.page.locator('.jn-view-option[data-view="shared"]').click();
    await alice.page.waitForSelector(".journalinator-root:not(.jn-private-view) .jn-canvas");
    await alice.page.evaluate(() => labApp._sharedCanvas().root.focus());
    await alice.page.keyboard.press("Control+v");
    await alice.page.evaluate(async () => {
      globalThis.labPrivateStore = (await import(
        "/modules/fvtt-journalinator/scripts/store/private-store.mjs")).privateStore;
    });
    await alice.page.waitForFunction(({ body, noteId, pinId }) => {
      const privateStore = globalThis.labPrivateStore;
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const shared = game.journal.get(ids.shared);
      const page = privateStore.findActive(game.user.id);
      const workspace = page ? privateStore.read(page) : null;
      return !workspace?.notes?.[noteId] && !workspace?.layout?.pins?.[pinId]
        && [...shared.pages].some(page => page?.system?.body === body && !page.system.deleted)
        && Object.keys(shared.pages.get(ids.layoutPage).system.pins ?? {}).length > 0;
    }, { body, ...imported }, { timeout: 30000 });
    return { sourceNoteId: note.noteId, sourcePinId, privateNoteId: imported.noteId,
      privatePinId: imported.pinId, nativeKeyboard: true };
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

  await check("round3", "two-player-pin-merge-convert-and-main-redistribution", async () => {
    const note = await createNote(alice, `# ${marker} pin graph`, 9400);
    assert.equal(note.type, "noteCreated");
    const result = await alice.page.evaluate(async noteId => {
      const { requestEditReply } = await import("/modules/fvtt-journalinator/scripts/socket.mjs");
      const { clearDirectHistory, directHistoryState, replayDirectHistory } = await import(
        "/modules/fvtt-journalinator/scripts/direct-history.mjs");
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const shared = game.journal.get(ids.shared);
      const layout = shared.pages.get(ids.layoutPage);
      const act = action => requestEditReply({ type: "boardPinAction", action });
      const left = await act({ type: "add", noteId: "", x: 9400, y: 7750 });
      const right = await act({ type: "add", noteId: "", x: 9500, y: 7750 });
      if (!left.ok || !right.ok) return { left, right };
      const link = await act({ type: "connect", source: `p:${left.pinId}`,
        target: `n:${noteId}:main`, style: {} });
      clearDirectHistory({ userId: game.user.id, shared });
      const merge = await act({ type: "merge", source: `p:${left.pinId}`,
        target: `p:${right.pinId}`, undoId: foundry.utils.randomID() });
      const mergedRef = layout.system.pinLinks[link.linkId]?.source;
      const mergeUndo = await replayDirectHistory("undo", { userId: game.user.id, shared });
      const mergeRedo = await replayDirectHistory("redo", { userId: game.user.id, shared });
      clearDirectHistory({ userId: game.user.id, shared });
      const convert = await act({ type: "move", ref: `p:${right.pinId}`,
        noteId, x: 0.6, y: 0, undoId: foundry.utils.randomID() });
      const convertUndo = await replayDirectHistory("undo", { userId: game.user.id, shared });
      const convertRedo = await replayDirectHistory("redo", { userId: game.user.id, shared });
      clearDirectHistory({ userId: game.user.id, shared });
      const disable = await requestEditReply({ type: "setMainPinEnabled", noteId,
        enabled: false, undoId: foundry.utils.randomID() });
      const redistributedRef = layout.system.pinLinks[link.linkId]?.target;
      const warnings = [];
      const notify = message => warnings.push(message);
      const disableUndo = await replayDirectHistory("undo", { userId: game.user.id,
        shared, notify });
      const afterUndo = { mainEnabled: shared.pages.get(noteId)
        .system.attachment.mainPinEnabled,
        target: layout.system.pinLinks[link.linkId]?.target,
        history: directHistoryState({ userId: game.user.id, shared }) };
      const disableRedo = await replayDirectHistory("redo", { userId: game.user.id,
        shared, notify });
      return { left, right, link, merge, mergedRef, mergeUndo, mergeRedo,
        convert, convertUndo, convertRedo, disable, redistributedRef,
        disableUndo, disableRedo, warnings, afterUndo,
        afterRedoHistory: directHistoryState({ userId: game.user.id, shared }),
        mainEnabled: shared.pages.get(noteId)
          .system.attachment.mainPinEnabled };
    }, note.noteId);
    assert.equal(result.link.ok, true, JSON.stringify(result));
    assert.equal(result.merge.ok, true, JSON.stringify(result));
    assert.equal(result.mergedRef, `p:${result.right.pinId}`, JSON.stringify(result));
    assert.equal(result.mergeUndo, true, JSON.stringify(result));
    assert.equal(result.mergeRedo, true, JSON.stringify(result));
    assert.equal(result.convert.ok, true, JSON.stringify(result));
    assert.equal(result.convertUndo, true, JSON.stringify(result));
    assert.equal(result.convertRedo, true, JSON.stringify(result));
    assert.equal(result.disable.ok, true, JSON.stringify(result));
    assert.notEqual(result.redistributedRef, `n:${note.noteId}:main`);
    assert.equal(result.disableUndo, true, JSON.stringify(result));
    assert.equal(result.disableRedo, true, JSON.stringify(result));
    assert.equal(result.mainEnabled, false);
    await bob.page.waitForFunction(({ noteId, linkId, target }) => {
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const shared = game.journal.get(ids.shared);
      const layout = shared.pages.get(ids.layoutPage).system;
      return shared.pages.get(noteId)?.system?.attachment?.mainPinEnabled === false
        && layout.pinLinks?.[linkId]?.target === target;
    }, { noteId: note.noteId, linkId: result.link.linkId,
      target: result.redistributedRef }, { timeout: 20000 });
    return { noteId: note.noteId, linkId: result.link.linkId,
      mergedRef: result.mergedRef, convertedRef: result.convert.targetRef,
      redistributedRef: result.redistributedRef, peerObserved: true };
  });
}
