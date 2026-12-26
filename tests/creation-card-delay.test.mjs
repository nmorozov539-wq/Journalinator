import { test } from "node:test";
import assert from "node:assert/strict";
import { createCreationController, waitForCreationCard } from "../scripts/app/journal-app/creation.mjs";

const canvas = () => ({ cardEls: new Map(), root: { isConnected: true } });

test("auto-edit waits for a delayed layout card", async () => {
  const view = canvas();
  let ticks = 0;
  const pending = waitForCreationCard(view, "DelayedNote00001", {
    timeoutMs: 1000,
    schedule: fn => { ticks++; setTimeout(fn, 1); }
  });
  setTimeout(() => view.cardEls.set("DelayedNote00001", {}), 5);
  assert.equal(await pending, true);
  assert.ok(ticks >= 1);
});

test("card wait times out or stops when the board is gone", async () => {
  const view = canvas();
  let time = 0;
  const timedOut = await waitForCreationCard(view, "MissingCard000001", {
    timeoutMs: 3,
    now: () => time,
    schedule: fn => { time += 1; fn(); }
  });
  assert.equal(timedOut, false);

  const detached = canvas();
  detached.root.isConnected = false;
  assert.equal(await waitForCreationCard(detached, "MissingCard000002"), false);
});


test("aborting creation cancels the waiter before a late card can open the editor", async () => {
  const view = canvas();
  const intent = new AbortController();
  const pending = waitForCreationCard(view, "DelayedNote00001", { signal: intent.signal });
  intent.abort();
  view.cardEls.set("DelayedNote00001", {});
  assert.equal(await pending, false);
});

test("leaving the board during a delayed creation releases the unused lease", async () => {
  const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
  const gm = makeUser("DelayGM000000001", { isGM: true });
  await makeContainers(installFoundry({ user: gm, users: [gm] }));
  await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
  const { requestEditReply } = await import("../scripts/socket.mjs");
  const { leaseFor } = await import("../scripts/edit-session.mjs");
  const view = canvas();
  view.selection = { setSelection: (ids, selected) => { view.selectedNoteId = selected; } };
  let opens = 0;
  let board = "shared";
  const creation = createCreationController({
    _sharedCanvas: () => view,
    _currentView: () => board,
    _refreshBoard() {},
    _beginEditing: () => { opens++; return { ok: true }; }
  });
  const result = await requestEditReply({
    type: "createNote", body: "# Delayed board", requestEdit: true, x: 200, y: 200,
    layout: "plain", skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 }
  });
  assert.equal(result.type, "noteCreated");
  assert.equal(result.lease, undefined, "independent creation opens the editor via a separate local lease");
  const handedOff = creation.prepareCreationEdit()({ reply: result, note: { body: result.body } });
  board = "private";
  creation.cancelCreationEdit();
  view.cardEls.set(result.noteId, {});
  await handedOff;
  assert.equal(opens, 0);
  assert.equal(leaseFor(result.noteId), null);
});
