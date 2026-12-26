/**
 * Direct-mode trash/restore contract.
 *
 * These tests pin narrow soft deletion: the page marker is written before the card is removed,
 * restore writes the card before clearing the marker, and no step ever restores a broad snapshot.
 * They also cover the deliberate data-retention choices: layout labels/stamps/pins and stored
 * links/route waypoints are not rewritten by a reversible delete.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser, JournalEntryPage } from "./fake-foundry.mjs";
import {
  DOCUMENT_ID_RE, MODULE_ID, sanitizeSharedRouteAnchors
} from "../scripts/socket/core.mjs";
import {
  DIRECT_TRASH_UNSUPPORTED, handleDirectDeleteNote, handleDirectDeleteNotes,
  handleDirectRestoreNote, handleDirectRestoreNotes
} from "../scripts/socket/direct-notes.mjs";
import {
  handleDirectBegin, handleDirectEnd, handleDirectSave, resetDirectEditorForTests
} from "../scripts/socket/direct-editor.mjs";
import { handleDirectMoveCard } from "../scripts/socket/handlers/cards.mjs";

const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const ATTACHMENT = {
  mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
};
const ALICE_ID = "TrashAlice000001";
const GM_ID = "TrashGM000000001";

function defaultCard(authorId = ALICE_ID) {
  return {
    x: 40, y: 50,
    boardId: "default",
    sizing: { mode: "manual", width: 300, minHeight: 220 },
    autoSizeOrigin: { x: 190, y: 50 },
    rotation: 3,
    ports: ["left", "right"],
    anchors: {
      main: { kind: "main", x: 0.5, y: 0, createdBy: authorId },
      minor: { kind: "minor", x: 0.25, y: 0.75, createdBy: authorId }
    }
  };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

async function setup() {
  const gm = makeUser(GM_ID, { isGM: true, name: "GM" });
  const alice = makeUser(ALICE_ID, { name: "Alice" });
  const bob = makeUser("TrashBob000000001", { name: "Bob" });
  const env = installFoundry({ user: alice, users: [gm, alice, bob] });
  const containers = await makeContainers(env);
  const shared = containers.shared;
  const layout = shared.pages.get(containers.ids.layoutPage);
  resetDirectEditorForTests();
  return { env, containers, shared, layout, gm, alice, bob };
}

async function makeNote(shared, layout, {
  body = "base", x = 40, y = 50, card = null, authorId = ALICE_ID
} = {}) {
  const page = await JournalEntryPage.create({
    name: `trash-${body}`,
    type: `${MODULE_ID}.note`,
    system: {
      schemaVersion: 2,
      body,
      revision: 3,
      layout: "plain",
      skin: { ...SKIN },
      attachment: { ...ATTACHMENT },
      links: [],
      authorId,
      createdAt: 1,
      updatedAt: 2,
      deleted: null,
      lastSave: null,
      saveClaims: {}
    }
  }, { parent: shared });
  layout.system.cards[page.id] = card ? clone(card) : defaultCard(authorId);
  layout.system.cards[page.id].x = x;
  layout.system.cards[page.id].y = y;
  return page;
}

/** Fails the update that carries `path`, delegating every other write. */
function failOn(document, path) {
  const original = document.update.bind(document);
  document.update = async changes => {
    if (Object.hasOwn(changes, path)) throw new Error("not authorized to update this document");
    return original(changes);
  };
  return () => { document.update = original; };
}

function countWrites(document) {
  const original = document.update.bind(document);
  const state = { count: 0 };
  const reservationPrefix = `flags.${MODULE_ID}.boardGeometryReservations.`;
  document.update = async changes => {
    const metadataOnly = Object.keys(changes).length > 0
      && Object.keys(changes).every(key => key.startsWith(reservationPrefix));
    if (!metadataOnly) state.count += 1;
    return original(changes);
  };
  state.restore = () => { document.update = original; };
  return state;
}

test("delete then restore round-trips placement, sizing, anchors, labels and pins", async () => {
  const { shared, layout, alice } = await setup();
  const note = await makeNote(shared, layout, { body: "target" });
  const other = await makeNote(shared, layout, { body: "other", x: 600, y: 500 });
  const cardBefore = clone(layout.system.cards[note.id]);
  const otherBefore = clone(layout.system.cards[other.id]);
  layout.system.labels = {
    stamp1: { text: "", stamp: "flag", noteId: note.id, x: 4, y: 8, size: 16, color: "", corner: "tl" }
  };
  layout.system.pins = {
    pin1: { noteId: note.id, x: 0.5, y: 0.5, style: "default", createdBy: ALICE_ID }
  };
  const undoId = "UndoDeleteNote01";

  const outcome = await handleDirectDeleteNote(shared, { noteId: note.id, undoId }, alice.id);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.type, "noteDeleteApplied");
  assert.equal(outcome.partial, false);
  assert.deepEqual(outcome.applied, { page: true, card: true });

  const deleted = note.system.deleted;
  assert.equal(typeof deleted.at, "number");
  assert.equal(deleted.by, alice.id);
  assert.equal(deleted.undoId, undoId);
  assert.deepEqual(deleted.lastCard, cardBefore, "the complete card survives in trash metadata");
  assert.equal(layout.system.cards[note.id], undefined, "only this card is removed");
  assert.deepEqual(layout.system.cards[other.id], otherBefore, "another card is untouched");
  assert.ok(shared.pages.get(note.id), "soft delete keeps the page");
  assert.deepEqual(layout.system.labels.stamp1, {
    text: "", stamp: "flag", noteId: note.id, x: 4, y: 8, size: 16, color: "", corner: "tl"
  }, "an attached stamp is layout data and is left alone");
  assert.ok(layout.system.pins.pin1, "an attached pin is left alone");

  const restored = await handleDirectRestoreNote(shared, { noteId: note.id, undoId }, alice.id);
  assert.equal(restored.ok, true);
  assert.equal(restored.type, "noteRestoreApplied");
  assert.deepEqual(restored.applied, { card: true, page: true });
  assert.equal(note.system.deleted, null);
  assert.deepEqual(layout.system.cards[note.id], cardBefore,
    "position, sizing, rotation, ports and anchors all round-trip");
  assert.deepEqual(layout.system.cards[other.id], otherBefore);
  assert.ok(layout.system.labels.stamp1);
  assert.ok(layout.system.pins.pin1);
});

test("restore moves an occupied saved position to a free spot and keeps card details", async () => {
  const { shared, layout, alice } = await setup();
  const note = await makeNote(shared, layout, { body: "occupied", x: 40, y: 50 });
  const occupant = await makeNote(shared, layout, { body: "occupant", x: 700, y: 500 });
  const cardBefore = clone(layout.system.cards[note.id]);

  await handleDirectDeleteNote(shared, { noteId: note.id }, alice.id);
  // Another writer takes the exact saved spot while the note is trashed.
  layout.system.cards[occupant.id].x = cardBefore.x;
  layout.system.cards[occupant.id].y = cardBefore.y;

  const restored = await handleDirectRestoreNote(shared, { noteId: note.id }, alice.id);
  assert.equal(restored.ok, true);
  const card = layout.system.cards[note.id];
  assert.ok(card);
  assert.notEqual(`${card.x},${card.y}`, `${cardBefore.x},${cardBefore.y}`,
    "an occupied saved position is not overwritten");
  assert.deepEqual(card.sizing, cardBefore.sizing);
  assert.deepEqual(card.anchors, cardBefore.anchors);
  assert.equal(card.rotation, cardBefore.rotation);
  assert.deepEqual(card.ports, cardBefore.ports);
  const occupied = !(card.x + card.sizing.width + 16 < cardBefore.x
    || card.x > cardBefore.x + cardBefore.sizing.width + 16
    || card.y + card.sizing.minHeight + 16 < cardBefore.y
    || card.y > cardBefore.y + cardBefore.sizing.minHeight + 16);
  assert.equal(occupied, false, "the restored card is placed clear of the occupant");
});

test("duplicate restore and restore of a live note are no-ops", async () => {
  const { shared, layout, alice } = await setup();
  const note = await makeNote(shared, layout, { body: "duplicate restore" });
  const live = await makeNote(shared, layout, { body: "never trashed", x: 600, y: 500 });

  await handleDirectDeleteNote(shared, { noteId: note.id }, alice.id);
  const first = await handleDirectRestoreNote(shared, { noteId: note.id }, alice.id);
  assert.equal(first.ok, true);
  const cardAfterFirst = clone(layout.system.cards[note.id]);

  const layoutWrites = countWrites(layout);
  const pageWrites = countWrites(note);
  const livePageWrites = countWrites(live);
  try {
    const duplicate = await handleDirectRestoreNote(shared, { noteId: note.id }, alice.id);
    assert.equal(duplicate.ok, true);
    assert.equal(duplicate.noop, true);
    assert.equal(duplicate.reason, "notTrashed");
    assert.deepEqual(duplicate.applied, { card: false, page: false });

    const neverTrashed = await handleDirectRestoreNote(shared, { noteId: live.id }, alice.id);
    assert.equal(neverTrashed.ok, true);
    assert.equal(neverTrashed.noop, true);
    assert.equal(neverTrashed.reason, "notTrashed");
  } finally {
    layoutWrites.restore();
    pageWrites.restore();
    livePageWrites.restore();
  }
  assert.equal(layoutWrites.count, 0, "a no-op restore writes no layout");
  assert.equal(pageWrites.count, 0, "a duplicate restore does not rewrite the page");
  assert.equal(livePageWrites.count, 0, "a live note is not touched");
  assert.deepEqual(layout.system.cards[note.id], cardAfterFirst);
});

test("a failed page write trashes nothing and removes no card", async () => {
  const { shared, layout, alice } = await setup();
  const note = await makeNote(shared, layout, { body: "page failure" });
  const cardBefore = clone(layout.system.cards[note.id]);
  const restorePage = failOn(note, "system.deleted");
  const layoutWrites = countWrites(layout);
  let outcome;
  try {
    outcome = await handleDirectDeleteNote(shared, { noteId: note.id }, alice.id);
  } finally {
    restorePage();
    layoutWrites.restore();
  }

  assert.equal(outcome.ok, false);
  assert.equal(outcome.type, "noteDeleteRejected");
  assert.equal(outcome.partial, false);
  assert.deepEqual(outcome.applied, { page: false, card: false });
  assert.equal(outcome.failed.target, "page");
  assert.equal(outcome.failed.reason, "forbidden");
  assert.equal(note.system.deleted, null);
  assert.deepEqual(layout.system.cards[note.id], cardBefore);
  assert.equal(layoutWrites.count, 0, "the card is never touched before the page lands");
});

test("a failed card removal leaves the note trashed and is repaired by a retry", async () => {
  const { shared, layout, alice } = await setup();
  const note = await makeNote(shared, layout, { body: "card removal failure" });
  const restoreLayout = failOn(layout, `system.cards.-=${note.id}`);
  let outcome;
  try {
    outcome = await handleDirectDeleteNote(shared, { noteId: note.id }, alice.id);
  } finally {
    restoreLayout();
  }

  assert.equal(outcome.ok, false);
  assert.equal(outcome.type, "noteDeletePartial");
  assert.equal(outcome.partial, true);
  assert.deepEqual(outcome.applied, { page: true, card: false });
  assert.equal(outcome.failed.target, "layout");
  assert.ok(note.system.deleted, "the note stays trashed; it is never silently untrashed");
  assert.ok(layout.system.cards[note.id], "the card remains as the explicit repair target");
  const storedAt = note.system.deleted.at;

  const retry = await handleDirectDeleteNote(shared, { noteId: note.id }, alice.id);
  assert.equal(retry.ok, true);
  assert.equal(retry.type, "noteDeleteApplied");
  assert.equal(retry.repaired, true);
  assert.equal(layout.system.cards[note.id], undefined, "the retry removes only the stale card");
  assert.equal(note.system.deleted.at, storedAt, "trash metadata is not rewritten by the repair");
  assert.deepEqual(retry.applied, { page: true, card: true });
});

test("delete metadata keeps canonical null undoId and rejects actual marker mismatches", async () => {
  const { shared, layout, alice } = await setup();
  const normalizeDeleted = page => {
    const original = page.update.bind(page);
    page.update = async (changes, options) => {
      const result = await original(changes, options);
      if (result !== null && result !== false && page.system?.deleted
          && !Object.hasOwn(page.system.deleted, "undoId")) {
        page.system.deleted.undoId = null;
      }
      return result;
    };
    return () => { page.update = original; };
  };

  const withoutUndo = await makeNote(shared, layout, { body: "no undo id" });
  const restoreWithout = normalizeDeleted(withoutUndo);
  let noUndoOutcome;
  try {
    noUndoOutcome = await handleDirectDeleteNote(shared, { noteId: withoutUndo.id }, alice.id);
  } finally {
    restoreWithout();
  }
  assert.equal(noUndoOutcome.ok, true,
    "Foundry's canonical undoId:null must match an omitted request undoId on the first write");
  assert.equal(noUndoOutcome.type, "noteDeleteApplied");
  assert.equal(noUndoOutcome.partial, false);
  assert.deepEqual(noUndoOutcome.applied, { page: true, card: true });
  assert.equal(withoutUndo.system.deleted.undoId, null);
  assert.equal(layout.system.cards[withoutUndo.id], undefined);

  const withUndo = await makeNote(shared, layout, { body: "normal undo id", x: 420, y: 50 });
  const undoId = "UndoDeleteNote01";
  const restoreWith = normalizeDeleted(withUndo);
  let withUndoOutcome;
  try {
    withUndoOutcome = await handleDirectDeleteNote(
      shared, { noteId: withUndo.id, undoId }, alice.id
    );
  } finally {
    restoreWith();
  }
  assert.equal(withUndoOutcome.ok, true);
  assert.equal(withUndoOutcome.type, "noteDeleteApplied");
  assert.equal(withUndo.system.deleted.undoId, undoId);
  assert.equal(layout.system.cards[withUndo.id], undefined);

  const mismatch = await makeNote(shared, layout, { body: "marker mismatch", x: 760, y: 50 });
  const original = mismatch.update.bind(mismatch);
  let changed = false;
  mismatch.update = async changes => {
    const result = await original(changes);
    if (!changed && Object.hasOwn(changes, "system.deleted")) {
      changed = true;
      mismatch.system.deleted = { ...mismatch.system.deleted, undoId: "PeerUndo00000001" };
    }
    return result;
  };
  let mismatchOutcome;
  try {
    mismatchOutcome = await handleDirectDeleteNote(
      shared, { noteId: mismatch.id, undoId }, alice.id
    );
  } finally {
    mismatch.update = original;
  }
  assert.equal(changed, true);
  assert.equal(mismatchOutcome.ok, false);
  assert.equal(mismatchOutcome.type, "noteDeletePartial");
  assert.equal(mismatchOutcome.partial, true);
  assert.deepEqual(mismatchOutcome.applied, { page: true, card: false });
  assert.equal(mismatchOutcome.failed.reason, "conflict");
  assert.equal(mismatch.system.deleted.undoId, "PeerUndo00000001",
    "the mismatched stored marker is preserved");
  assert.ok(layout.system.cards[mismatch.id], "the card is retained for repair");
});

test("restore writes the card first; a failed card write keeps the metadata and trashed state", async () => {
  const { shared, layout, alice } = await setup();
  const note = await makeNote(shared, layout, { body: "restore card failure" });
  await handleDirectDeleteNote(shared, { noteId: note.id }, alice.id);
  assert.equal(layout.system.cards[note.id], undefined);
  const restoreLayout = failOn(layout, `system.cards.${note.id}`);
  let outcome;
  try {
    outcome = await handleDirectRestoreNote(shared, { noteId: note.id }, alice.id);
  } finally {
    restoreLayout();
  }

  assert.equal(outcome.ok, false);
  assert.equal(outcome.type, "noteRestoreRejected");
  assert.equal(outcome.partial, false);
  assert.deepEqual(outcome.applied, { card: false, page: false });
  assert.equal(outcome.failed.target, "layout");
  assert.ok(note.system.deleted, "the trash marker is untouched");
  assert.equal(layout.system.cards[note.id], undefined, "no card was written");

  const retry = await handleDirectRestoreNote(shared, { noteId: note.id }, alice.id);
  assert.equal(retry.ok, true);
  assert.equal(note.system.deleted, null);
  assert.ok(layout.system.cards[note.id]);
});

test("a failed marker clear is partial and retries without moving the restored card", async () => {
  const { shared, layout, alice } = await setup();
  const note = await makeNote(shared, layout, { body: "clear failure" });
  const undoId = "UndoClearFail001";
  await handleDirectDeleteNote(shared, { noteId: note.id, undoId }, alice.id);
  const restorePage = failOn(note, "system.deleted");
  let outcome;
  try {
    outcome = await handleDirectRestoreNote(shared, { noteId: note.id, undoId }, alice.id);
  } finally {
    restorePage();
  }

  assert.equal(outcome.ok, false);
  assert.equal(outcome.type, "noteRestorePartial");
  assert.equal(outcome.partial, true);
  assert.deepEqual(outcome.applied, { card: true, page: false });
  assert.ok(note.system.deleted, "the note still reads as trashed");
  assert.ok(layout.system.cards[note.id], "the card is durable");
  const cardBeforeRetry = clone(layout.system.cards[note.id]);

  const retry = await handleDirectRestoreNote(shared, { noteId: note.id, undoId }, alice.id);
  assert.equal(retry.ok, true);
  assert.equal(retry.type, "noteRestoreApplied");
  assert.equal(retry.cardReused, true, "the already-restored card is reused");
  assert.equal(note.system.deleted, null);
  assert.deepEqual(layout.system.cards[note.id], cardBeforeRetry,
    "the retry clears the marker without moving another writer's card");
});

test("a batch reports applied, failed and partial notes without rolling anything back", async () => {
  const { shared, layout, alice } = await setup();
  const first = await makeNote(shared, layout, { body: "first", x: 40, y: 50 });
  const failed = await makeNote(shared, layout, { body: "failed", x: 400, y: 50 });
  const partial = await makeNote(shared, layout, { body: "partial", x: 800, y: 50 });
  const unrelated = await makeNote(shared, layout, { body: "unrelated", x: 1200, y: 50 });
  const unrelatedBefore = clone(layout.system.cards[unrelated.id]);

  const restoreFailedPage = failOn(failed, "system.deleted");
  const restorePartialLayout = failOn(layout, `system.cards.-=${partial.id}`);
  let outcome;
  try {
    outcome = await handleDirectDeleteNotes(shared, {
      noteIds: [first.id, failed.id, partial.id, partial.id],
      undoId: "UndoBatchDelete1"
    }, alice.id);
  } finally {
    restoreFailedPage();
    restorePartialLayout();
  }

  assert.equal(outcome.ok, false);
  assert.equal(outcome.type, "noteDeletePartial");
  assert.equal(outcome.partial, true);
  assert.deepEqual(outcome.noteIds, [first.id, failed.id, partial.id], "duplicates collapse");
  assert.deepEqual(outcome.applied, [first.id]);
  assert.deepEqual(outcome.failed.map(entry => entry.noteId), [failed.id]);
  assert.equal(outcome.failed[0].reason, "forbidden");
  assert.deepEqual(outcome.partialNotes.map(entry => entry.noteId), [partial.id]);
  assert.equal(outcome.partialNotes[0].reason, "forbidden");

  assert.ok(first.system.deleted);
  assert.equal(layout.system.cards[first.id], undefined, "the successful note stays deleted");
  assert.equal(failed.system.deleted, null, "the failed page write leaves a live note");
  assert.ok(layout.system.cards[failed.id]);
  assert.ok(partial.system.deleted, "the half-deleted note stays trashed");
  assert.ok(layout.system.cards[partial.id], "its card remains for the retry");
  assert.deepEqual(layout.system.cards[unrelated.id], unrelatedBefore,
    "an unrelated note is never touched");

  const retry = await handleDirectDeleteNotes(shared, {
    noteIds: [failed.id, partial.id]
  }, alice.id);
  assert.equal(retry.ok, true);
  assert.deepEqual(retry.applied, [failed.id, partial.id]);
  assert.equal(layout.system.cards[failed.id], undefined);
  assert.equal(layout.system.cards[partial.id], undefined);
});

test("a batch restore reports one failure and still restores the other notes", async () => {
  const { shared, layout, alice } = await setup();
  const blocked = await makeNote(shared, layout, { body: "blocked", x: 40, y: 50 });
  const second = await makeNote(shared, layout, { body: "second", x: 500, y: 50 });
  const third = await makeNote(shared, layout, { body: "third", x: 900, y: 50 });
  await handleDirectDeleteNotes(shared, { noteIds: [blocked.id, second.id, third.id] }, alice.id);

  const restoreLayout = failOn(layout, `system.cards.${blocked.id}`);
  let outcome;
  try {
    outcome = await handleDirectRestoreNotes(shared, {
      noteIds: [blocked.id, second.id, third.id]
    }, alice.id);
  } finally {
    restoreLayout();
  }

  assert.equal(outcome.ok, false);
  assert.equal(outcome.type, "noteRestorePartial");
  assert.equal(outcome.partial, true);
  assert.deepEqual(outcome.applied, [second.id, third.id]);
  assert.deepEqual(outcome.failed.map(entry => entry.noteId), [blocked.id]);
  assert.ok(blocked.system.deleted, "the failed note stays trashed");
  assert.equal(second.system.deleted, null);
  assert.equal(third.system.deleted, null);

  const retry = await handleDirectRestoreNotes(shared, { noteIds: [blocked.id] }, alice.id);
  assert.equal(retry.ok, true);
  assert.equal(blocked.system.deleted, null);
});

test("a late save or move cannot revive a trashed note", async () => {
  const { shared, layout, alice } = await setup();
  const note = await makeNote(shared, layout, { body: "unsaved editor text" });
  const grant = await handleDirectBegin(shared, {
    noteId: note.id, clientSessionId: "trash-late-session"
  }, "trash-begin", alice.id);
  assert.equal(grant.type, "noteEditGranted");
  const revision = note.system.revision;

  const blocked = await handleDirectDeleteNote(shared, { noteId: note.id }, alice.id);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.failed.reason, "locked");
  assert.equal(note.system.deleted, null);
  await handleDirectEnd(shared, { noteId: note.id, lease: grant.lease }, "trash-end", alice.id);
  await handleDirectDeleteNote(shared, { noteId: note.id }, alice.id);

  const save = await handleDirectSave(shared, {
    noteId: note.id,
    lease: grant.lease,
    sequence: 1,
    baseRevision: revision,
    body: "late editor text",
    geometry: null,
    eventIds: []
  }, "trash-save", alice.id);
  assert.equal(save.type, "noteSaveRejected");
  assert.equal(save.reason, "leaseLost");
  assert.equal(note.system.body, "unsaved editor text",
    "the saved body is unchanged; the typed text remains a client draft");
  assert.equal(note.system.revision, revision);
  assert.ok(note.system.deleted);

  const moved = await handleDirectMoveCard(shared, { noteId: note.id, x: 500, y: 600 }, alice.id);
  assert.equal(moved, false);
  assert.equal(layout.system.cards[note.id], undefined, "a late move does not recreate the card");
});

test("links, route waypoints, labels and pins stay stored and return on restore", async () => {
  const { shared, layout, alice } = await setup();
  const source = await makeNote(shared, layout, { body: "source", x: 40, y: 50 });
  const target = await makeNote(shared, layout, { body: "target", x: 600, y: 50 });
  const link = {
    sourceId: source.id,
    targetId: target.id,
    label: "thread",
    direction: "two",
    color: "",
    lineStyle: "solid",
    origin: "drawn",
    edited: false,
    createdBy: ALICE_ID,
    routeAnchors: [{ noteId: target.id, anchorId: "main" }]
  };
  await source.update({ "system.links": [link] });
  layout.system.labels = {
    attached: { text: "", stamp: "flag", noteId: target.id, x: 1, y: 2, size: 16, color: "", corner: "tl" }
  };
  const linksBefore = clone(source.system.links);

  await handleDirectDeleteNote(shared, { noteId: target.id }, alice.id);

  assert.deepEqual(source.system.links, linksBefore,
    "direct delete never rewrites a whole links array");
  assert.deepEqual(sanitizeSharedRouteAnchors(shared, source.system.links[0].routeAnchors, source.id), [],
    "readers already hide a waypoint that names a trashed note");
  assert.ok(layout.system.labels.attached, "the attached stamp is not deleted");

  await handleDirectRestoreNote(shared, { noteId: target.id }, alice.id);
  assert.deepEqual(source.system.links, linksBefore);
  assert.deepEqual(sanitizeSharedRouteAnchors(shared, source.system.links[0].routeAnchors, source.id),
    [{ noteId: target.id, anchorId: "main" }],
    "the stored waypoint becomes visible again with the restored note");
  assert.ok(layout.system.labels.attached);
});

function board(x = 0, y = 0, width = 1200, height = 900, name = "Board") {
  return { x, y, width, height, name, createdBy: ALICE_ID };
}

function savedCard(x, y, boardId = "a", overrides = {}) {
  return {
    x, y, boardId,
    sizing: { mode: "manual", width: 240, minHeight: 140 },
    autoSizeOrigin: { x: x + 120, y },
    rotation: 0,
    ports: ["left", "right"],
    anchors: {
      main: { kind: "main", x: 0.5, y: 0, createdBy: ALICE_ID },
      minor: { kind: "minor", x: 0.25, y: 0.75, createdBy: ALICE_ID }
    },
    ...overrides
  };
}

function pinOnBoard(card, boardId, boards) {
  const origin = card.autoSizeOrigin ?? { x: card.x + 120, y: card.y };
  const boardValue = boards[boardId];
  if (!boardValue) return false;
  return origin.x >= boardValue.x && origin.x <= boardValue.x + boardValue.width
    && origin.y >= boardValue.y && origin.y <= boardValue.y + boardValue.height;
}

test("restore relocates on a moved board and refuses missing or foreign membership", async () => {
  const { shared, layout, alice } = await setup();
  layout.system.subBoards = { a: board(0, 0), b: board(1400, 0) };
  const note = await makeNote(shared, layout, { body: "moved board" });
  const other = await makeNote(shared, layout, { body: "stay put" });
  layout.system.cards[note.id] = savedCard(100, 100);
  layout.system.cards[other.id] = savedCard(1600, 100, "b");
  const otherBefore = clone(layout.system.cards[other.id]);
  await handleDirectDeleteNote(shared, { noteId: note.id }, alice.id);

  layout.system.subBoards.a = board(3000, 2000, 1200, 900, "A");
  const restored = await handleDirectRestoreNote(shared, { noteId: note.id }, alice.id);
  assert.equal(restored.ok, true);
  const placed = layout.system.cards[note.id];
  assert.equal(placed.boardId, "a");
  assert.equal(pinOnBoard(placed, "a", layout.system.subBoards), true);
  assert.equal(placed.autoSizeOrigin.x - placed.x, 120);
  assert.equal(placed.autoSizeOrigin.y - placed.y, 0);
  assert.deepEqual(layout.system.cards[other.id], otherBefore);

  // Missing original board never adopts the other local board, even with an explicit pin.
  await handleDirectDeleteNote(shared, { noteId: note.id }, alice.id);
  layout.system.subBoards = { b: board(0, 0, 1200, 900, "B") };
  const missing = await handleDirectRestoreNote(shared, { noteId: note.id }, alice.id);
  assert.equal(missing.ok, false);
  assert.equal(missing.type, "noteRestoreRejected");
  assert.equal(missing.failed.reason, "missingBoard");
  assert.ok(note.system.deleted, "trash remains recoverable");
  assert.equal(layout.system.cards[note.id], undefined);

  // Foreign membership is refused for the same reason and preserves the marker.
  layout.system.subBoards = { a: board(0, 0), b: board(1400, 0) };
  const foreign = await makeNote(shared, layout, { body: "foreign" });
  layout.system.cards[foreign.id] = savedCard(100, 100, "foreign");
  await handleDirectDeleteNote(shared, { noteId: foreign.id }, alice.id);
  const refused = await handleDirectRestoreNote(shared, { noteId: foreign.id }, alice.id);
  assert.equal(refused.ok, false);
  assert.equal(refused.failed.reason, "missingBoard");
  assert.ok(foreign.system.deleted);
  assert.equal(layout.system.cards[foreign.id], undefined);
});

test("restore handles wood, off-board, unassigned and explicit destinations", async () => {
  const { shared, layout, alice } = await setup();
  layout.system.subBoards = { a: board(0, 0), b: board(1400, 0) };
  const wood = await makeNote(shared, layout, { body: "wood" });
  layout.system.cards[wood.id] = savedCard(100, 0, "a", { autoSizeOrigin: { x: 220, y: 0 } });
  await handleDirectDeleteNote(shared, { noteId: wood.id }, alice.id);
  const woodRestore = await handleDirectRestoreNote(shared, { noteId: wood.id }, alice.id);
  assert.equal(woodRestore.ok, true);
  assert.equal(pinOnBoard(layout.system.cards[wood.id], "a", layout.system.subBoards), true);

  const unassigned = await makeNote(shared, layout, { body: "unassigned" });
  const { boardId: _savedBoard, ...withoutBoard } = savedCard(600, 400, "a");
  layout.system.cards[unassigned.id] = withoutBoard;
  await handleDirectDeleteNote(shared, { noteId: unassigned.id }, alice.id);
  const adopted = await handleDirectRestoreNote(shared, { noteId: unassigned.id }, alice.id);
  assert.equal(adopted.ok, true);
  assert.equal(layout.system.cards[unassigned.id].boardId, "a");
  assert.equal(layout.system.cards[unassigned.id].x, 600);
  assert.equal(layout.system.cards[unassigned.id].y, 400);

  const offBoard = await makeNote(shared, layout, { body: "off board" });
  layout.system.cards[offBoard.id] = savedCard(1300, 100, undefined, {
    autoSizeOrigin: { x: 1300, y: 100 }
  });
  delete layout.system.cards[offBoard.id].boardId;
  await handleDirectDeleteNote(shared, { noteId: offBoard.id }, alice.id);
  const layoutWrites = countWrites(layout);
  const offResult = await handleDirectRestoreNote(shared, { noteId: offBoard.id }, alice.id);
  layoutWrites.restore();
  assert.equal(offResult.ok, false);
  assert.equal(offResult.failed.reason, "offBoard");
  assert.ok(offBoard.system.deleted);
  assert.equal(layout.system.cards[offBoard.id], undefined);
  assert.equal(layoutWrites.count, 0, "refused placement writes no card");

  const explicit = await makeNote(shared, layout, { body: "explicit" });
  layout.system.cards[explicit.id] = savedCard(100, 100);
  const occupant = await makeNote(shared, layout, { body: "occupant" });
  layout.system.cards[occupant.id] = savedCard(1500, 220, "b");
  const occupantBefore = clone(layout.system.cards[occupant.id]);
  await handleDirectDeleteNote(shared, { noteId: explicit.id }, alice.id);
  const destination = { boardId: "b", point: { x: 1600, y: 220 } };
  const explicitResult = await handleDirectRestoreNote(shared, {
    noteId: explicit.id, destination
  }, alice.id);
  assert.equal(explicitResult.ok, true);
  const placed = layout.system.cards[explicit.id];
  assert.equal(placed.boardId, "b");
  assert.deepEqual(placed.anchors, savedCard(100, 100).anchors);
  assert.deepEqual(placed.sizing, savedCard(100, 100).sizing);
  assert.equal(pinOnBoard(placed, "b", layout.system.subBoards), true);
  assert.deepEqual(layout.system.cards[occupant.id], occupantBefore);

  // A point on another board's cork is rejected instead of implicitly switching.
  const wrongDestination = await makeNote(shared, layout, { body: "wrong destination" });
  layout.system.cards[wrongDestination.id] = savedCard(100, 100);
  await handleDirectDeleteNote(shared, { noteId: wrongDestination.id }, alice.id);
  const wrong = await handleDirectRestoreNote(shared, {
    noteId: wrongDestination.id, boardId: "b", point: { x: 220, y: 100 }
  }, alice.id);
  assert.equal(wrong.ok, false);
  assert.equal(wrong.failed.reason, "invalidDestination");
  assert.ok(wrongDestination.system.deleted);
  assert.equal(layout.system.cards[wrongDestination.id], undefined);
});

test("restore refuses damaged trash data without inventing a desk card", async () => {
  const { shared, layout, alice } = await setup();
  const note = await makeNote(shared, layout, { body: "damaged" });
  await handleDirectDeleteNote(shared, { noteId: note.id }, alice.id);
  await note.update({ "system.deleted.lastCard": null });
  const layoutWrites = countWrites(layout);
  const pageWrites = countWrites(note);
  let result;
  try {
    result = await handleDirectRestoreNote(shared, { noteId: note.id }, alice.id);
  } finally {
    layoutWrites.restore();
    pageWrites.restore();
  }
  assert.equal(result.ok, false);
  assert.equal(result.partial, false);
  assert.equal(result.failed.reason, "invalidCard");
  assert.ok(note.system.deleted);
  assert.equal(layout.system.cards[note.id], undefined);
  assert.equal(layoutWrites.count, 0);
  assert.equal(pageWrites.count, 0);
  assert.equal(layout.system.cards[note.id], undefined, "no arbitrary (0,0) fallback card");
});

test("restore rechecks board and marker after the card write, then retries safely", async () => {
  const { shared, layout, alice } = await setup();
  layout.system.subBoards = { a: board(0, 0) };
  const note = await makeNote(shared, layout, { body: "board moved during restore" });
  layout.system.cards[note.id] = savedCard(100, 100);
  await handleDirectDeleteNote(shared, { noteId: note.id }, alice.id);
  const originalUpdate = layout.update.bind(layout);
  let intervened = false;
  layout.update = async changes => {
    const result = await originalUpdate(changes);
    if (!intervened && Object.hasOwn(changes, `system.cards.${note.id}`)) {
      intervened = true;
      layout.system.subBoards.a = board(500, 0);
    }
    return result;
  };
  let first;
  try {
    first = await handleDirectRestoreNote(shared, { noteId: note.id }, alice.id);
  } finally {
    layout.update = originalUpdate;
  }
  assert.equal(intervened, true);
  assert.equal(first.ok, false);
  assert.equal(first.type, "noteRestorePartial");
  assert.equal(first.partial, true);
  assert.deepEqual(first.applied, { card: true, page: false });
  assert.equal(first.failed.target, "layout");
  assert.equal(first.failed.reason, "offBoard");
  assert.ok(note.system.deleted, "marker stays until the second write can land");
  assert.ok(layout.system.cards[note.id], "card write is durable for repair");

  const retry = await handleDirectRestoreNote(shared, { noteId: note.id }, alice.id);
  assert.equal(retry.ok, true);
  assert.equal(note.system.deleted, null);
  assert.equal(pinOnBoard(layout.system.cards[note.id], "a", layout.system.subBoards), true);
});

test("retry keeps a newer valid card and preserves it without moving it", async () => {
  const { shared, layout, alice } = await setup();
  layout.system.subBoards = { a: board(0, 0) };
  const note = await makeNote(shared, layout, { body: "newer valid card" });
  layout.system.cards[note.id] = savedCard(100, 100);
  await handleDirectDeleteNote(shared, { noteId: note.id }, alice.id);
  const restorePage = failOn(note, "system.deleted");
  let first;
  try {
    first = await handleDirectRestoreNote(shared, { noteId: note.id }, alice.id);
  } finally {
    restorePage();
  }
  assert.equal(first.type, "noteRestorePartial");
  await layout.update({
    [`system.cards.${note.id}`]: savedCard(420, 310)
  });
  const newer = clone(layout.system.cards[note.id]);
  const layoutWrites = countWrites(layout);
  let retry;
  try {
    retry = await handleDirectRestoreNote(shared, { noteId: note.id }, alice.id);
  } finally {
    layoutWrites.restore();
  }
  assert.equal(retry.ok, true);
  assert.equal(retry.cardReused, true);
  assert.equal(layoutWrites.count, 0, "a valid restored card is not rewritten on retry");
  assert.deepEqual(layout.system.cards[note.id], newer);
  assert.equal(note.system.deleted, null);
});

test("resolved writes that do not persist report failure and leave trash recoverable", async () => {
  const { shared, layout, alice } = await setup();
  layout.system.subBoards = { a: board(0, 0) };
  const note = await makeNote(shared, layout, { body: "ignored writes" });
  layout.system.cards[note.id] = savedCard(100, 100);
  await handleDirectDeleteNote(shared, { noteId: note.id }, alice.id);

  const originalLayoutUpdate = layout.update.bind(layout);
  layout.update = async changes => {
    if (Object.hasOwn(changes, `system.cards.${note.id}`)) return layout;
    return originalLayoutUpdate(changes);
  };
  let ignoredCard;
  try {
    ignoredCard = await handleDirectRestoreNote(shared, { noteId: note.id }, alice.id);
  } finally {
    layout.update = originalLayoutUpdate;
  }
  assert.equal(ignoredCard.ok, false);
  assert.equal(ignoredCard.type, "noteRestoreRejected");
  assert.equal(ignoredCard.partial, false);
  assert.deepEqual(ignoredCard.applied, { card: false, page: false });
  assert.equal(ignoredCard.failed.reason, "missing");
  assert.ok(note.system.deleted);
  assert.equal(layout.system.cards[note.id], undefined);

  const originalPageUpdate = note.update.bind(note);
  note.update = async changes => {
    if (Object.hasOwn(changes, "system.deleted")) return note;
    return originalPageUpdate(changes);
  };
  let ignoredClear;
  try {
    ignoredClear = await handleDirectRestoreNote(shared, { noteId: note.id }, alice.id);
  } finally {
    note.update = originalPageUpdate;
  }
  assert.equal(ignoredClear.ok, false);
  assert.equal(ignoredClear.type, "noteRestorePartial");
  assert.equal(ignoredClear.partial, true);
  assert.deepEqual(ignoredClear.applied, { card: true, page: false });
  assert.ok(note.system.deleted, "an ignored marker clear is not reported as success");
  assert.ok(layout.system.cards[note.id]);

  const retry = await handleDirectRestoreNote(shared, { noteId: note.id }, alice.id);
  assert.equal(retry.ok, true);
  assert.equal(note.system.deleted, null);
});

test("locked or concurrently changed trash markers refuse the second write", async () => {
  const { shared, layout, alice, bob } = await setup();
  const { receiveDirectEditSession } = await import("../scripts/socket/direct-editor.mjs");
  layout.system.subBoards = { a: board(0, 0) };
  const note = await makeNote(shared, layout, { body: "marker race" });
  layout.system.cards[note.id] = savedCard(100, 100);
  await handleDirectDeleteNote(shared, { noteId: note.id }, alice.id);
  const originalLayoutUpdate = layout.update.bind(layout);
  let markerChanged = false;
  layout.update = async changes => {
    const result = await originalLayoutUpdate(changes);
    if (!markerChanged && Object.hasOwn(changes, `system.cards.${note.id}`)) {
      // A peer changed the marker after validation but before the second write.
      markerChanged = true;
      note.system.deleted = { ...note.system.deleted, undoId: "DifferentUndo0001", by: ALICE_ID };
    }
    return result;
  };
  let raced;
  try {
    raced = await handleDirectRestoreNote(shared, { noteId: note.id }, alice.id);
  } finally {
    layout.update = originalLayoutUpdate;
  }
  assert.equal(markerChanged, true);
  assert.equal(raced.ok, false);
  assert.equal(raced.partial, true);
  assert.equal(raced.failed.reason, "conflict");
  assert.ok(note.system.deleted, "a changed marker is never cleared");
  assert.ok(layout.system.cards[note.id]);

  // Reset the note to a clean trashed state for the lock check.
  note.system.deleted = null;
  await handleDirectDeleteNote(shared, { noteId: note.id }, alice.id);
  const token = "a".repeat(32);
  receiveDirectEditSession({
    action: "intent", noteId: note.id, userId: bob.id,
    clientSessionId: "trash-lock-session", token
  }, bob.id);
  const locked = await handleDirectRestoreNote(shared, { noteId: note.id }, alice.id);
  assert.equal(locked.ok, false);
  assert.equal(locked.failed.reason, "locked");
  assert.ok(note.system.deleted);
  assert.equal(layout.system.cards[note.id], undefined);
  receiveDirectEditSession({
    action: "release", noteId: note.id, userId: bob.id,
    clientSessionId: "trash-lock-session", token
  }, bob.id);
});

test("restore validates through fresh read-only database snapshots and updates live pages", async () => {
  const { shared, layout, containers, alice } = await setup();
  layout.system.subBoards = { a: board(0, 0) };
  const note = await makeNote(shared, layout, { body: "fresh snapshot" });
  layout.system.cards[note.id] = savedCard(100, 100);
  await handleDirectDeleteNote(shared, { noteId: note.id }, alice.id);
  const originalDatabase = JournalEntryPage.database;
  JournalEntryPage.database = {
    async get(_DocumentClass, { query } = {}) {
      const id = query?._id;
      const all = [containers.shared, containers.history, containers.private]
        .flatMap(container => [...(container?.pages?.values?.() ?? [])]);
      const live = all.find(page => page.id === id);
      if (!live) return [];
      return [{
        id: live.id,
        _id: live._id,
        name: live.name,
        type: live.type,
        parent: live.parent,
        ownership: structuredClone(live.ownership),
        flags: structuredClone(live.flags),
        system: structuredClone(live.system ?? {}),
        async update() { throw new Error("detached snapshot must not be updated"); }
      }];
    }
  };
  try {
    const restored = await handleDirectRestoreNote(shared, { noteId: note.id }, alice.id);
    assert.equal(restored.ok, true);
    assert.equal(note.system.deleted, null);
    assert.ok(layout.system.cards[note.id]);
    assert.equal(pinOnBoard(layout.system.cards[note.id], "a", layout.system.subBoards), true);
  } finally {
    if (originalDatabase === undefined) delete JournalEntryPage.database;
    else JournalEntryPage.database = originalDatabase;
  }
});

test("permanent delete stays unsupported in direct mode", async () => {
  const module = await import("../scripts/socket/direct-notes.mjs");
  assert.equal(module.handleDirectEmptyTrash, undefined);
  assert.deepEqual(DIRECT_TRASH_UNSUPPORTED, ["emptyTrash"]);
  assert.equal(DOCUMENT_ID_RE.test(ALICE_ID), true);
});
