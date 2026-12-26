/**
 * Journalinator 12E.3 — permanent synthetic performance regression baseline for the current
 * direct shared dispatch (GM-less) with targeted raw page hydration and lease snapshot reuse.
 * Tests only.
 *
 * Run focused:
 *   node --test tests/direct-performance.test.mjs
 * Full checks:
 *   npm run check
 *   npm test
 *
 * Deterministic counters (reported through test diagnostics):
 * - reads: JournalEntryPage.database.get calls (one database operation each, whatever its result)
 * - hydrations: detached documents constructed locally by fromSource from those reads
 * - writes: confirmed document update/create calls (split into layout/page/create/other)
 *
 * The fixture mirrors Foundry v14.367 embedded-parent reads: every sibling is returned for the
 * parent regardless of query._id, the normal path hydrates all siblings, and an `index: true`
 * request returns raw plain source objects so targeted reads hydrate only requested pages with
 * fromSource.
 *
 * Timings are optional diagnostic information only. Assertions use deterministic operation-count
 * upper bounds (so later optimization may lower them), including per-requested-page hydration
 * bounds independent of the 500-note background, plus semantic success and no lingering
 * reservation/pending-receipt assertions. Do not add wall-clock CI thresholds here.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createDirectFixture, formatMetrics, MODULE_ID
} from "./perf/direct-fixture.mjs";
import { JournalEntryPage } from "./fake-foundry.mjs";
import { buildClipboardTransfer } from "../scripts/private-transfer.mjs";
import { sharedSourceExpectation } from "../scripts/clipboard-model.mjs";
import { readLinks } from "../scripts/board/link-store.mjs";
import { ownershipLevel } from "../scripts/store/write-mode.mjs";

const NOTE_TYPE = `${MODULE_ID}.note`;
const READS = Object.freeze({
  drag: 2,
  save: 0,
  paste: 6,
  replay: 1,
  move: 3,
  cutCleanup: 9
});
const WRITES = Object.freeze({
  drag: 2,
  save: 1,
  paste: 5,
  replay: 0,
  move: 2,
  cutCleanup: 6
});
const DRAG_NOTE_COUNTS = Object.freeze([10, 500]);
const PASTE_NOTE_COUNTS = Object.freeze([1, 8, 32]);

function clipboardReceipts(fx) {
  return fx.layout.flags?.[MODULE_ID]?.clipboardReceipts ?? {};
}

function reservations(fx) {
  return fx.layout.flags?.[MODULE_ID]?.boardGeometryReservations ?? {};
}

function assertNoLingeringClaims(fx) {
  assert.deepEqual(Object.keys(reservations(fx)), [],
    "no board/membership guard reservation may remain after a completed operation");
  for (const [key, receipt] of Object.entries(clipboardReceipts(fx))) {
    assert.notEqual(receipt?.type, "clipboardPastePending",
      `pending paste receipt ${key} must not linger`);
    assert.notEqual(receipt?.type, "clipboardSourcePending",
      `pending Cut receipt ${key} must not linger`);
  }
}

function assertReadBound(metrics, bound, label) {
  assert.ok(metrics.reads <= bound,
    `${label}: reads ${metrics.reads} exceeded baseline upper bound ${bound}`);
}

function assertWriteBound(metrics, bound, label) {
  assert.ok(metrics.writes <= bound,
    `${label}: writes ${metrics.writes} exceeded baseline upper bound ${bound}`);
}

function assertHydrationBound(metrics, bound, label) {
  assert.ok(metrics.hydrations <= bound,
    `${label}: hydrations ${metrics.hydrations} exceeded per-requested-page bound ${bound}`);
}

function report(t, label, metrics, elapsedMs, bounds) {
  t.diagnostic(`${label} ${formatMetrics(metrics, elapsedMs)} | ${bounds}`);
}

function sourceTransfer(fx, noteIds) {
  return buildClipboardTransfer({
    kind: "shared", pages: fx.shared.pages, layout: fx.layout.system
  }, { noteIds, freePinIds: [], fromUserId: fx.alice.id });
}

test("fixture mirrors v14.367 broad embedded reads, raw index path and targeted fromSource", async t => {
  const fx = await createDirectFixture({ noteCount: 10 });
  const siblings = fx.shared.pages.size;
  assert.equal(siblings, 12, "10 notes plus shared layout and activity pages");

  fx.resetCounters();
  const hydrated = await JournalEntryPage.database.get(JournalEntryPage, {
    parent: fx.shared, query: { _id: fx.ids.layoutPage }
  }, fx.alice);
  assert.equal(hydrated.length, siblings,
    "embedded-parent query returns every sibling even when query._id names one page");
  assert.ok(hydrated.every(page => page?.system?.toObject),
    "normal path returns hydrated document-like objects");
  await assert.rejects(() => hydrated[0].update({}), /detached/);
  const normal = fx.counters();
  assert.equal(normal.reads, 1, "one database operation");
  assert.equal(normal.hydrations, siblings, "every sibling is hydrated locally");
  assert.equal(normal.writes, 0);

  fx.resetCounters();
  const raw = await JournalEntryPage.database.get(JournalEntryPage, {
    parent: fx.shared, query: { _id: fx.ids.layoutPage }, index: true
  }, fx.alice);
  assert.equal(raw.length, siblings);
  assert.ok(raw.every(page => Object.getPrototypeOf(page) === Object.prototype
    || Object.getPrototypeOf(page) === null), "index path returns plain source objects");
  assert.ok(raw.every(page => !Object.hasOwn(page, "update") && !Object.hasOwn(page, "toObject")));
  const rawCounters = fx.counters();
  assert.equal(rawCounters.reads, 1);
  assert.equal(rawCounters.hydrations, 0, "index raw path performs no local hydration");

  const targetRaw = raw.find(page => (page.id ?? page._id) === fx.noteIds[0]);
  assert.ok(targetRaw);
  const target = JournalEntryPage.fromSource(targetRaw);
  assert.equal(target.id, fx.noteIds[0]);
  assert.equal(target.system.body, fx.shared.pages.get(fx.noteIds[0]).system.body);
  assert.equal(fx.counters().hydrations, 1, "targeted fromSource hydrates only that page");
  t.diagnostic(`fixture notes=10 siblings=${siblings}`
    + ` normalReads=${normal.reads} normalHydrations=${normal.hydrations}`
    + ` rawReads=${rawCounters.reads} rawHydrations=${rawCounters.hydrations}`
    + ` targetedHydrations=${fx.counters().hydrations}`);
});

for (const noteCount of DRAG_NOTE_COUNTS) {
  test(`uncontended layoutMotion drag baseline (${noteCount} notes)`, async t => {
    const fx = await createDirectFixture({ noteCount });
    const noteId = fx.noteIds[0];
    const card = fx.layout.system.cards[noteId];
    const from = {
      x: card.x, y: card.y, boardId: card.boardId,
      origin: { ...card.autoSizeOrigin }
    };
    const dx = 60;
    const dy = 40;
    const request = {
      type: "layoutMotion",
      motions: [{
        kind: "cards", id: noteId, x: card.x + dx, y: card.y + dy, expected: from
      }]
    };
    const { result, metrics, elapsedMs } = await fx.measure(() => fx.editReply(request));
    assert.equal(result?.type, "writeApplied");
    assert.equal(result?.applied, true);
    const moved = fx.layout.system.cards[noteId];
    assert.equal(moved.x, from.x + dx);
    assert.equal(moved.y, from.y + dy);
    assert.equal(moved.boardId, from.boardId);
    assert.deepEqual(moved.autoSizeOrigin,
      { x: from.origin.x + dx, y: from.origin.y + dy });
    assertNoLingeringClaims(fx);

    assertReadBound(metrics, READS.drag, "drag");
    assertWriteBound(metrics, WRITES.drag, "drag");
    assert.ok(metrics.layoutWrites <= WRITES.drag, "drag layout writes within baseline");
    assertHydrationBound(metrics, 2, "drag");
    report(t, `drag notes=${noteCount}`, metrics, elapsedMs,
      `reads<=${READS.drag} writes<=${WRITES.drag}`);
  });
}

for (const noteCount of DRAG_NOTE_COUNTS) {
  test(`ordinary editor save baseline (${noteCount} notes)`, async t => {
    const fx = await createDirectFixture({ noteCount });
    const noteId = fx.noteIds[0];
    const session = `perfsave${noteCount}`;
    const grant = await fx.editReply({
      type: "beginNoteEdit", noteId, clientSessionId: session
    });
    assert.equal(grant.type, "noteEditGranted");
    try {
      const body = `edited synthetic body ${noteCount}`;
      const request = {
        type: "saveNoteBody",
        noteId,
        lease: grant.lease,
        sequence: 1,
        baseRevision: grant.revision,
        body,
        geometry: null,
        eventIds: []
      };
      const { result, metrics, elapsedMs } = await fx.measure(() => fx.editReply(request));
      assert.equal(result?.type, "noteSaveAck");
      assert.equal(result?.revision, 1);
      const page = fx.shared.pages.get(noteId);
      assert.equal(page.system.body, body);
      assert.equal(page.system.revision, 1);
      assert.equal(page.system.lastSave?.sequence, 1);
      const claims = Object.values(page.system.saveClaims ?? {});
      assert.ok(claims.some(claim => claim?.clientSessionId === session
        && claim?.routine === true && claim?.unresolved === false && claim?.body === body),
      "the routine save claim is durable and resolved");
      assert.equal(claims.filter(claim => claim?.unresolved === true).length, 0,
        "no unresolved save claim lingers after a successful save");
      assertNoLingeringClaims(fx);

      // The real handler uses the live embedded page/layout directly: no database read, one page
      // write for an ordinary body-only save from the editor (geometry: null).
      assert.ok(metrics.reads <= READS.save,
        `save: reads ${metrics.reads} expected no database reads`);
      assert.ok(metrics.pageWrites <= WRITES.save, "save writes one page update");
      assertWriteBound(metrics, WRITES.save, "save");
      assertHydrationBound(metrics, 0, "save");
      report(t, `save notes=${noteCount}`, metrics, elapsedMs,
        `reads<=${READS.save} writes<=${WRITES.save}`);
    } finally {
      await fx.editReply({ type: "endNoteEdit", noteId, lease: grant.lease });
    }
  });
}

for (const pasteCount of PASTE_NOTE_COUNTS) {
  test(`multi-note clipboard paste and replay baseline (${pasteCount} notes)`, async t => {
    // Keep a large journal backing the clipboard variation so quadratic per-note reads would
    // exceed the fixed guard bounds as the selection grows.
    const fx = await createDirectFixture({ noteCount: 500 });
    const sourceIds = fx.noteIds.slice(0, pasteCount);
    const sourceBodies = sourceIds.map(id => fx.shared.pages.get(id).system.body);
    const transfer = sourceTransfer(fx, sourceIds);
    const operationId = `PerfPaste${String(pasteCount).padStart(8, "0")}`;
    const request = {
      type: "clipboardPasteShared",
      operationId,
      transfer,
      placement: { x: 320, y: 300 },
      offset: { x: 0, y: 0 }
    };
    const pagesBefore = fx.shared.pages.size;
    const { result: pasted, metrics, elapsedMs } = await fx.measure(() => fx.editReply(request));
    assert.equal(pasted?.type, "clipboardPasteApplied");
    assert.equal(pasted.noteIds?.length, pasteCount);
    assert.equal(fx.shared.pages.size, pagesBefore + pasteCount);
    assert.deepEqual(
      pasted.noteIds.map(id => fx.shared.pages.get(id)?.system.body),
      sourceBodies
    );
    for (const id of pasted.noteIds) {
      const page = fx.shared.pages.get(id);
      assert.ok(page, "pasted page exists");
      assert.equal(page.type, NOTE_TYPE);
      assert.equal(ownershipLevel(page.ownership, fx.alice.id), 3);
      const card = fx.layout.system.cards[id];
      assert.ok(card?.boardId, "pasted card is assigned to a board");
      assert.equal(card.boardId, "default");
    }
    const receipt = clipboardReceipts(fx)[`${fx.alice.id}_${operationId}`];
    assert.equal(receipt?.type, "clipboardPasteApplied");
    assert.equal(receipt?.verified, true);
    assertNoLingeringClaims(fx);

    assertReadBound(metrics, READS.paste, "paste");
    assertWriteBound(metrics, WRITES.paste, "paste");
    assert.ok(metrics.layoutWrites <= WRITES.paste - 1,
      "paste layout writes within baseline plus one creation round-trip");
    assert.ok(metrics.createWrites <= 1,
      `paste used ${metrics.createWrites} creation writes; multi-note creation must stay batched`);
    assertHydrationBound(metrics, 3 * pasteCount + READS.paste, "paste");
    report(t, `paste notes=${pasteCount}`, metrics, elapsedMs,
      `reads<=${READS.paste} hydrations<=${3 * pasteCount + READS.paste}`
      + ` writes<=${WRITES.paste}`);

    const { result: replayed, metrics: replayMetrics, elapsedMs: replayMs } =
      await fx.measure(() => fx.editReply(request));
    assert.equal(replayed?.type, "clipboardPasteApplied");
    assert.equal(replayed?.replayed, true);
    assert.deepEqual(replayed.noteIds, pasted.noteIds);
    assert.equal(fx.shared.pages.size, pagesBefore + pasteCount,
      "replay creates no duplicate pages");
    assert.equal(clipboardReceipts(fx)[`${fx.alice.id}_${operationId}`]?.verified, true);
    assertNoLingeringClaims(fx);
    assertReadBound(replayMetrics, READS.replay, "paste replay");
    assert.equal(replayMetrics.writes, 0, "replay must not perform any document write");
    assertHydrationBound(replayMetrics, pasteCount + READS.replay, "paste replay");
    report(t, `replay notes=${pasteCount}`, replayMetrics, replayMs,
      `reads<=${READS.replay} writes=0`);
  });
}

test("same-canvas clipboardMoveShared baseline (16 notes)", async t => {
  const fx = await createDirectFixture({ noteCount: 500 });
  const movedIds = fx.noteIds.slice(0, 16);
  const before = new Map(movedIds.map(id =>
    [id, structuredClone(fx.layout.system.cards[id])]));
  const expectation = sharedSourceExpectation(
    fx.shared.pages, fx.layout.system, movedIds, []
  );
  assert.ok(expectation);
  const operationId = "PerfMove00000001";
  const dx = 120;
  const dy = 35;
  const request = {
    type: "clipboardMoveShared",
    operationId,
    noteIds: movedIds,
    freePinIds: [],
    expectation,
    dx,
    dy
  };
  const { result, metrics, elapsedMs } = await fx.measure(() => fx.editReply(request));
  assert.equal(result?.type, "clipboardMoveApplied");
  for (const id of movedIds) {
    const source = before.get(id);
    const card = fx.layout.system.cards[id];
    assert.equal(card.x, source.x + dx);
    assert.equal(card.y, source.y + dy);
    assert.equal(card.boardId, source.boardId);
    assert.deepEqual(card.autoSizeOrigin, {
      x: source.autoSizeOrigin.x + dx, y: source.autoSizeOrigin.y + dy
    });
  }
  const receipt = clipboardReceipts(fx)[`${fx.alice.id}_${operationId}`];
  assert.equal(receipt?.type, "clipboardMoveApplied");
  assertNoLingeringClaims(fx);

  assertReadBound(metrics, READS.move, "clipboard move");
  assertWriteBound(metrics, WRITES.move, "clipboard move");
  assert.ok(metrics.layoutWrites <= WRITES.move, "clipboard move layout writes within baseline");
  assertHydrationBound(metrics, movedIds.length + READS.move, "clipboard move");
  report(t, "move notes=16", metrics, elapsedMs,
    `reads<=${READS.move} writes<=${WRITES.move}`);
});

test("simple shared Cut cleanup baseline", async t => {
  const fx = await createDirectFixture({ noteCount: 500 });
  const sourceId = fx.noteIds[0];
  const sourceBody = fx.shared.pages.get(sourceId).system.body;
  const expectation = sharedSourceExpectation(fx.shared.pages, fx.layout.system, [sourceId], []);
  assert.ok(expectation);
  const transfer = sourceTransfer(fx, [sourceId]);
  const destinationOperationId = "PerfCutPaste0001";
  const pasted = await fx.editReply({
    type: "clipboardPasteShared",
    operationId: destinationOperationId,
    transfer,
    placement: { x: 320, y: 300 },
    offset: { x: 0, y: 0 },
    sourceExpectation: expectation,
    sourceNoteIds: [sourceId],
    sourceFreePinIds: []
  });
  assert.equal(pasted.type, "clipboardPasteApplied");
  assert.ok(fx.layout.system.cards[sourceId], "source card remains before cleanup");

  const removeRequest = {
    type: "clipboardRemoveShared",
    operationId: "PerfCutRemove0001",
    destinationOperationId,
    noteIds: [sourceId],
    freePinIds: [],
    expectation
  };
  const { result: removed, metrics, elapsedMs } = await fx.measure(() => fx.editReply(removeRequest));
  assert.equal(removed?.type, "clipboardSourceRemoved");
  const sourcePage = fx.shared.pages.get(sourceId);
  assert.ok(sourcePage?.system?.deleted, "simple Cut soft-trashes its source note");
  assert.equal(sourcePage.system.deleted.undoId, removeRequest.operationId.slice(0, 16));
  assert.equal(fx.layout.system.cards[sourceId], undefined,
    "cleanup removes only the source card");
  const destinationPage = fx.shared.pages.get(pasted.noteIds[0]);
  assert.ok(destinationPage, "Cut destination survives");
  assert.equal(destinationPage.system.body, sourceBody);
  assert.equal(clipboardReceipts(fx)[`${fx.alice.id}_${removeRequest.operationId}`]?.type,
    "clipboardSourceRemoved");
  assert.equal(clipboardReceipts(fx)[`${fx.alice.id}_${destinationOperationId}`]?.verified, true);
  assertNoLingeringClaims(fx);

  assertReadBound(metrics, READS.cutCleanup, "Cut cleanup");
  assertWriteBound(metrics, WRITES.cutCleanup, "Cut cleanup");
  const notePageCount = [...fx.shared.pages.values()]
    .filter(page => page.type === NOTE_TYPE).length;
  assert.ok(notePageCount >= 500, "Cut fixture keeps a large unrelated note background");
  // Layout hydrations follow the registered reads; the remaining bounded hydrations cover only
  // the selected source, destination and affected graph documents across the six Cut scans.
  // The 500 unrelated note pages are never hydrated just because their link fields are empty.
  const cutHydrationBound = READS.cutCleanup + 2 * 6 + 1;
  assertHydrationBound(metrics, cutHydrationBound, "Cut cleanup");
  report(t, "cutCleanup notes=1", metrics, elapsedMs,
    `reads<=${READS.cutCleanup} hydrations<=${cutHydrationBound}`
    + ` writes<=${WRITES.cutCleanup} fixtureNotes=${notePageCount}`);
});

test("raw Cut link scan hydrates affected legacy and keyed link owners on a large fixture", async t => {
  const fx = await createDirectFixture({ noteCount: 20 });
  const sourceId = fx.noteIds[0];
  const legacyId = fx.noteIds[1];
  const keyedId = fx.noteIds[2];
  const tombstoneId = fx.noteIds[3];
  const link = id => ({
    id, targetId: sourceId, sourceAnchorId: "main", targetAnchorId: "main",
    label: "", direction: "none", color: "", lineStyle: "solid", origin: "drawn",
    edited: false, createdBy: fx.alice.id,
    routeAnchors: [{ noteId: sourceId, anchorId: "main" }]
  });
  await fx.shared.pages.get(legacyId).update({
    "system.links": [link("PerfLegacyLink001")]
  });
  await fx.shared.pages.get(keyedId).update({
    "system.linkStorageVersion": 1,
    "system.linkMap": { PerfKeyedLink0001: link("PerfKeyedLink0001") }
  });
  await fx.shared.pages.get(tombstoneId).update({
    "system.linkTombstones": {
      PerfTombstone001: { at: 1, by: fx.alice.id, reason: "cut" }
    }
  });
  const expectation = sharedSourceExpectation(fx.shared.pages, fx.layout.system, [sourceId], []);
  assert.ok(expectation);
  const transfer = sourceTransfer(fx, [sourceId]);
  const destinationOperationId = "PerfLinkCutPaste1";
  const pasted = await fx.editReply({
    type: "clipboardPasteShared",
    operationId: destinationOperationId,
    transfer,
    placement: { x: 320, y: 300 },
    offset: { x: 0, y: 0 },
    sourceExpectation: expectation,
    sourceNoteIds: [sourceId],
    sourceFreePinIds: []
  });
  assert.equal(pasted.type, "clipboardPasteApplied");
  const { result: removed, metrics, elapsedMs } = await fx.measure(() => fx.editReply({
    type: "clipboardRemoveShared",
    operationId: "PerfLinkCutRemove1",
    destinationOperationId,
    noteIds: [sourceId],
    freePinIds: [],
    expectation
  }));
  assert.equal(removed.type, "clipboardSourceRemoved");
  assert.equal(fx.shared.pages.get(sourceId).system.deleted.undoId,
    "PerfLinkCutRemove1".slice(0, 16));
  assert.deepEqual(readLinks(fx.shared.pages.get(legacyId))[0].routeAnchors, [],
    "a legacy link owner with raw indexed data is hydrated and cleaned");
  assert.deepEqual(readLinks(fx.shared.pages.get(keyedId))[0].routeAnchors, [],
    "a keyed link-map owner with raw indexed data is hydrated and cleaned");
  assert.equal(fx.shared.pages.get(keyedId).system.linkMap.PerfKeyedLink0001.routeAnchors.length, 0);
  assert.ok(fx.shared.pages.get(tombstoneId).system.linkTombstones.PerfTombstone001,
    "an unrelated tombstone-only page remains untouched");
  assertNoLingeringClaims(fx);
  report(t, "cutLinks notes=20", metrics, elapsedMs,
    `affectedLegacy=1 affectedKeyed=1 hydrations=${metrics.hydrations}`);
});
