import { test } from "node:test";
import assert from "node:assert/strict";
import { createEventHub } from "../scripts/appearance/events.mjs";

const target = { kind: "viewer", userId: "u1" };
const other = { kind: "shared-background" };

test("same-microtask invalidations coalesce and target filters are honoured", async () => {
  const hub = createEventHub({ getRegistryRevision: () => 7, getPaletteRevision: () => 2 });
  const all = [];
  const filtered = [];
  hub.subscribe({}, event => all.push(event));
  hub.subscribe({ target }, event => filtered.push(event));
  hub.emit("definition", []);
  hub.emit("settings", [target]);
  await new Promise(resolve => queueMicrotask(resolve));
  assert.equal(all.length, 1);
  assert.equal(filtered.length, 1);
  assert.equal(all[0].types.length, 2);
  assert.equal(all[0].registryRevision, 7);
  assert.equal(all[0].paletteRevision, 2);
  assert.deepEqual(filtered[0].targets, [target]);
  hub.emit("settings", [other]);
  await new Promise(resolve => queueMicrotask(resolve));
  assert.equal(filtered.length, 1, "unrelated targets are filtered out");
  hub.dispose();
});

test("listener exceptions are isolated and unsubscribe/dispose stop delivery", async () => {
  const hub = createEventHub();
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args);
  const seen = [];
  const unsubscribe = hub.subscribe({}, () => { throw new Error("boom"); });
  hub.subscribe({}, event => seen.push(event));
  hub.emit("palette", []);
  await new Promise(resolve => queueMicrotask(resolve));
  assert.equal(seen.length, 1);
  assert.equal(errors.length, 1);
  unsubscribe();
  hub.emit("asset", []);
  await new Promise(resolve => queueMicrotask(resolve));
  assert.equal(seen.length, 2);
  hub.dispose();
  hub.emit("settings", []);
  await new Promise(resolve => queueMicrotask(resolve));
  assert.equal(seen.length, 2);
  assert.equal(hub.size, 0);
  console.error = original;
});

test("invalid targets and listeners are rejected", () => {
  const hub = createEventHub();
  assert.throws(() => hub.subscribe({ target: { kind: "poster" } }, () => {}));
  assert.throws(() => hub.subscribe({}, null));
  hub.dispose();
});
