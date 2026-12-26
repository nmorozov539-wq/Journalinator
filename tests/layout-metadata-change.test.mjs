import test from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { isSharedLayoutMetadataChange } from "../scripts/layout-metadata-change.mjs";

const MODULE_ID = "fvtt-journalinator";
const RESERVATION = `flags.${MODULE_ID}.boardGeometryReservations`;
const RECEIPTS = `flags.${MODULE_ID}.clipboardReceipts`;
const PIN_OPERATIONS = `flags.${MODULE_ID}.directPinOperations`;

const gm = makeUser("MetadataGM000001", { isGM: true });
const player = makeUser("MetadataPlayer001");
const env = installFoundry({ user: gm, users: [gm, player] });
const containers = await makeContainers(env);
const layout = containers.shared.pages.get(containers.ids.layoutPage);
const reservationRecord = {
  kind: "geometry", by: player.id, at: 100, expires: 12100,
  members: [{ kind: "cards", id: "note_1" }]
};

function pageOf(overrides = {}) {
  return {
    id: layout.id,
    _id: layout._id,
    type: "fvtt-journalinator.layout",
    parent: { id: containers.shared.id },
    ...overrides
  };
}

test("accepts observed flattened shared-layout reservation and receipt metadata updates", () => {
  const changes = {
    _id: layout.id,
    "_stats.modifiedTime": 123,
    "_stats.lastModifiedBy": player.id,
    [`${RESERVATION}.claim_1.kind`]: "membership",
    [`${RESERVATION}.claim_1.by`]: player.id,
    [`${RESERVATION}.claim_1.at`]: 100,
    [`${RESERVATION}.claim_1.expires`]: 12100,
    [`${RESERVATION}.claim_1.members`]: reservationRecord.members,
    [`${RESERVATION}.claim_1.operation`]: "paste-operation"
  };
  assert.equal(isSharedLayoutMetadataChange(layout, changes), true);
  assert.equal(isSharedLayoutMetadataChange(layout, {
    [`${RECEIPTS}.${player.id}_operation1`]: { type: "clipboardPasteApplied", verified: true },
    [`${PIN_OPERATIONS}.${player.id}_pinop1`]: { status: "applied" },
    _stats: { modifiedTime: 456, lastModifiedBy: gm.id },
    _id: layout.id
  }), true);
  assert.equal(isSharedLayoutMetadataChange(
    { id: layout.id, type: layout.type, entry: { id: containers.shared.id } },
    { [`${RESERVATION}.claim_2`]: reservationRecord }
  ), true, "entry fallback identifies the configured shared parent");
});

test("accepts exact record additions/removals in dotted, nested and mixed shapes", () => {
  assert.equal(isSharedLayoutMetadataChange(layout, {
    flags: {
      "fvtt-journalinator": {
        boardGeometryReservations: { claim_1: reservationRecord }
      }
    }
  }), true, "nested record addition");
  assert.equal(isSharedLayoutMetadataChange(layout, {
    "flags.fvtt-journalinator.boardGeometryReservations": { claim_1: reservationRecord }
  }), true, "nested map under a flattened container path");
  assert.equal(isSharedLayoutMetadataChange(layout, {
    flags: { "fvtt-journalinator.boardGeometryReservations.claim_1": reservationRecord }
  }), true, "mixed flattened key inside nested flags");
  assert.equal(isSharedLayoutMetadataChange(layout, {
    [`${RECEIPTS}.${player.id}_operation1`]: { type: "clipboardPasteApplied" },
    flags: { "fvtt-journalinator": { directPinOperations: { key_1: { status: "applied" } } } }
  }), true, "mixed flattened and nested metadata");
  assert.equal(isSharedLayoutMetadataChange(layout, {
    _id: layout.id,
    [`${RESERVATION}.-=claim_1`]: null,
    _stats: { modifiedTime: 789, lastModifiedBy: player.id }
  }), true, "flattened exact record removal");
  assert.equal(isSharedLayoutMetadataChange(layout, {
    flags: { "fvtt-journalinator": { clipboardReceipts: { "-=receipt_1": null } } }
  }), true, "nested exact record removal");
  assert.equal(isSharedLayoutMetadataChange(layout, {
    [`${PIN_OPERATIONS}.${player.id}_pinop1.members.0.id`]: "note_1"
  }), true);
});

test("does not walk large or opaque receipt records", () => {
  let touched = false;
  const receipt = { type: "clipboardPasteApplied" };
  Object.defineProperty(receipt, "payload", {
    enumerable: true,
    get() { touched = true; return { notes: ["never-read"] }; }
  });
  const nested = { flags: { "fvtt-journalinator": { clipboardReceipts: { key_1: receipt } } } };
  assert.equal(isSharedLayoutMetadataChange(layout, nested), true);
  assert.equal(isSharedLayoutMetadataChange(layout, {
    [`${RECEIPTS}.key_1`]: receipt
  }), true);
  assert.equal(touched, false, "record contents stay opaque");
});

test("rejects non-update kinds, wrong documents, parents and scopes", () => {
  const metadata = { [`${RESERVATION}.claim_1`]: reservationRecord };
  assert.equal(isSharedLayoutMetadataChange(layout, metadata, "create"), false);
  assert.equal(isSharedLayoutMetadataChange(layout, metadata, "delete"), false);
  assert.equal(isSharedLayoutMetadataChange(pageOf({ type: "fvtt-journalinator.note" }), metadata), false);
  assert.equal(isSharedLayoutMetadataChange(pageOf({ type: "fvtt-journalinator.activity" }), metadata), false);
  assert.equal(isSharedLayoutMetadataChange(pageOf({ parent: { id: containers.private.id } }), metadata), false);
  assert.equal(isSharedLayoutMetadataChange(pageOf({ parent: { id: containers.shared.id }, entry: { id: containers.history.id } }), metadata), false);
  assert.equal(isSharedLayoutMetadataChange(pageOf({ id: "OtherLayoutPage01", _id: "OtherLayoutPage01" }), metadata), false);
  assert.equal(isSharedLayoutMetadataChange({ ...pageOf(), _id: "MismatchedPage001" }, metadata), false);
  assert.equal(isSharedLayoutMetadataChange({
    id: layout.id, type: "fvtt-journalinator.layout", parent: { id: containers.private.id }
  }, metadata), false, "private pages are not the configured shared layout");
  assert.equal(isSharedLayoutMetadataChange(layout, { ...metadata, _id: "WrongDocument001" }), false);
  assert.equal(isSharedLayoutMetadataChange(layout, {
    "flags.other-module.boardGeometryReservations.claim_1": reservationRecord
  }), false);
  assert.equal(isSharedLayoutMetadataChange(layout, {
    "flags.fvtt-journalinator.otherMetadata": { claim_1: reservationRecord }
  }), false);
});

test("rejects mixed system updates, schema/content changes and unrelated flags", () => {
  const metadata = { [`${RESERVATION}.claim_1`]: reservationRecord };
  assert.equal(isSharedLayoutMetadataChange(layout, {
    [`${RESERVATION}.-=claim_1`]: null,
    "system.cards.note_1.x": 100
  }), false, "mixed claim release and system commit must take the normal path");
  assert.equal(isSharedLayoutMetadataChange(layout, {
    ...metadata,
    "system.schemaVersion": 1
  }), false);
  assert.equal(isSharedLayoutMetadataChange(layout, {
    ...metadata,
    "system.body": "# changed"
  }), false);
  assert.equal(isSharedLayoutMetadataChange(layout, {
    ...metadata,
    name: "Renamed layout"
  }), false);
  assert.equal(isSharedLayoutMetadataChange(layout, {
    ...metadata,
    "flags.fvtt-journalinator.visualFlag": true
  }), false);
  assert.equal(isSharedLayoutMetadataChange(layout, {
    flags: {
      "fvtt-journalinator": { boardGeometryReservations: { claim_1: reservationRecord } },
      "other-module": { flag: true }
    }
  }), false);
  assert.equal(isSharedLayoutMetadataChange(layout, {
    [`${RECEIPTS}.key_1`]: { type: "x" },
    [`${RESERVATION}.claim_1.unexpected`]: true
  }), false, "unknown reservation fields are not confirmed metadata");
});

test("rejects empty, ambiguous, unrelated-deletion and malformed shapes", () => {
  assert.equal(isSharedLayoutMetadataChange(layout, null), false);
  assert.equal(isSharedLayoutMetadataChange(layout, {}), false);
  assert.equal(isSharedLayoutMetadataChange(layout, { _id: layout.id }), false);
  assert.equal(isSharedLayoutMetadataChange(layout, {
    _stats: { modifiedTime: 123, lastModifiedBy: gm.id }
  }), false);
  assert.equal(isSharedLayoutMetadataChange(layout, { "flags.fvtt-journalinator": null }), false);
  assert.equal(isSharedLayoutMetadataChange(layout, { flags: [] }), false);
  assert.equal(isSharedLayoutMetadataChange(layout, { flags: {} }), false);
  assert.equal(isSharedLayoutMetadataChange(layout, { [`${RESERVATION}`]: {} }), false);
  assert.equal(isSharedLayoutMetadataChange(layout, {
    flags: { "fvtt-journalinator": { boardGeometryReservations: {} } }
  }), false);
  assert.equal(isSharedLayoutMetadataChange(layout, { [`${RECEIPTS}.key_1`]: null }), false);
  assert.equal(isSharedLayoutMetadataChange(layout, { [`${RECEIPTS}.-=`]: null }), false);
  assert.equal(isSharedLayoutMetadataChange(layout, { [`${RECEIPTS}.-=key_1`]: {} }), false);
  assert.equal(isSharedLayoutMetadataChange(layout, {
    [`${RECEIPTS}.key_1.field.-=part`]: null
  }), false);
  assert.equal(isSharedLayoutMetadataChange(layout, {
    [`${RECEIPTS}.key_1`]: {},
    _stats: { modifiedTime: 1, createdTime: 2 }
  }), false);
  assert.equal(isSharedLayoutMetadataChange(layout, {
    [`${RECEIPTS}.key_1`]: { type: "x" },
    "_stats.modifiedTime.extra": 1
  }), false);
  assert.equal(isSharedLayoutMetadataChange(layout, {
    [`${RECEIPTS}.__proto__`]: { type: "x" }
  }), false);
});
