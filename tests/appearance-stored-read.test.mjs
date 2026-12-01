import { test } from "node:test";
import assert from "node:assert/strict";
import { readSettingsSnapshot } from "../scripts/appearance/storage.mjs";
import { ENVELOPE_VERSION } from "../scripts/appearance/types.mjs";

const TARGET = { kind: "note", board: "shared", noteId: "note-1" };
const literal = value => ({ type: "literal", value });
const base = values => ({ version: ENVELOPE_VERSION, revision: 2, values, lastWrite: null });

test("valid stored envelopes still read with their revision", () => {
  const read = readSettingsSnapshot({
    target: TARGET,
    rawEnvelope: base({ note: { rendererId: "journalinator:plain" } })
  });
  assert.deepEqual(read.stored, { note: { rendererId: "journalinator:plain" } });
  assert.equal(read.revision, 2);
  assert.equal(read.diagnostics.length, 0);
});

test("future envelope versions are ignored for rendering without being rewritten", () => {
  const raw = {
    version: ENVELOPE_VERSION + 1,
    revision: 7,
    values: { note: { rendererId: "journalinator:profile" } },
    future: true
  };
  const snapshot = structuredClone(raw);
  const read = readSettingsSnapshot({ target: TARGET, rawEnvelope: raw });
  assert.equal(read.stored, null);
  assert.deepEqual(read.effectiveInput, {});
  assert.equal(read.revision, 0);
  assert.ok(read.diagnostics.some(item => item.code === "unsupported-version"));
  assert.deepEqual(raw, snapshot, "a read never rewrites the stored envelope");
});

test("corrupt stored categories are ignored and legacy values still render", () => {
  const read = readSettingsSnapshot({
    target: TARGET,
    rawEnvelope: base({ note: null, stamp: { enabled: "yes" } }),
    legacy: { note: { rendererId: "journalinator:plain" } }
  });
  assert.equal(read.stored, null);
  assert.deepEqual(read.effectiveInput, { note: { rendererId: "journalinator:plain" } },
    "the readable legacy projection is used instead of corrupt values");
  assert.equal(read.revision, 0);
  assert.ok(read.diagnostics.some(item => item.code === "invalid-input"));
});

test("corrupt background values and malformed envelopes do not throw", () => {
  const background = { kind: "shared-background" };
  const corrupt = readSettingsSnapshot({
    target: background,
    rawEnvelope: base({ background: { color: literal("not-a-colour") } })
  });
  assert.equal(corrupt.stored, null);
  assert.ok(corrupt.diagnostics.some(item => item.code === "invalid-input"));

  const malformed = readSettingsSnapshot({
    target: background,
    rawEnvelope: { version: ENVELOPE_VERSION, revision: 1, values: null }
  });
  assert.equal(malformed.stored, null);
  assert.ok(malformed.diagnostics.some(item => item.code === "invalid-input"));
});
