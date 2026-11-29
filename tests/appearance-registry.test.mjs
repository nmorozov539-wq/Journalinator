/**
 * Stage 1 registry contracts: built-in protection, immutable defensive copies,
 * deterministic listing, unregister/register restoration and runtime-only
 * note-renderer callbacks.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { createRegistry } from "../scripts/appearance/registry.mjs";
import { installGeneratedBuiltins } from "../scripts/appearance/builtins.mjs";
import { makeRegistry } from "./appearance/fixtures.mjs";

const swatch = (id, color = "#112233", overrides = {}) => ({
  schemaVersion: 1,
  id,
  provider: id.slice(0, id.indexOf(":")),
  kind: "swatch",
  label: id,
  labelKey: null,
  preview: null,
  defaults: { color },
  ...overrides
});

const rendererDefinition = (id, callbacks) => ({
  schemaVersion: 1,
  id,
  provider: id.slice(0, id.indexOf(":")),
  kind: "note-renderer",
  label: id,
  labelKey: null,
  preview: null,
  defaults: { sizing: { widths: [220, 300], minHeight: 120, padding: 20 } },
  renderer: callbacks
});

test("built-in definitions cannot be unregistered and install idempotently", () => {
  const { registry, installed } = makeRegistry();
  assert.ok(installed > 20, `expected a complete built-in inventory, got ${installed}`);
  assert.equal(registry.isBuiltin("background", "journalinator:background-stylized"), true);
  assert.equal(registry.isBuiltin("texture", "journalinator:texture-cork"), true);
  assert.equal(registry.isBuiltin("pin", "journalinator:pin-enamel"), true);

  assert.equal(registry.unregister("background", "journalinator:background-stylized"), false);
  assert.equal(registry.unregister("swatch", "journalinator:swatch-red"), false);
  assert.equal(registry.get("background", "journalinator:background-stylized").id,
    "journalinator:background-stylized");

  const revision = registry.revision;
  assert.equal(installGeneratedBuiltins(registry), 0);
  assert.equal(registry.revision, revision, "idempotent install must not bump the revision");

  const ids = registry.listBuiltinIds("stamp");
  assert.ok(ids.includes("journalinator:stamp-compass"));
  assert.deepEqual([...ids].sort(), ids);
});

test("duplicate (kind,id) registration is rejected", () => {
  const registry = createRegistry();
  registry.register(swatch("test:red"));
  assert.throws(
    () => registry.register(swatch("test:red", "#445566")),
    error => error.code === "invalid" && /already registered/.test(error.message)
  );
  assert.equal(registry.get("swatch", "test:red").defaults.color, "#112233");
});

test("register returns a deeply frozen defensive copy", () => {
  const registry = createRegistry();
  const returned = registry.register(swatch("test:red", "#123456"));
  assert.equal(Object.isFrozen(returned), true);
  assert.equal(Object.isFrozen(returned.defaults), true);

  assert.throws(() => {
    returned.defaults.color = "#000000";
  });
  assert.throws(() => {
    returned.label = "changed";
  });

  const stored = registry.get("swatch", "test:red");
  assert.notEqual(stored, null);
  assert.equal(stored.defaults.color, "#123456");
  assert.equal(registry.snapshot().find(entry => entry.id === "test:red").defaults.color, "#123456");
});

test("list is deterministically sorted and filters by kind and domain", () => {
  const { registry } = makeRegistry();
  registry.register(swatch("test:zeta", "#000001"));
  registry.register(swatch("test:alpha", "#000002"));
  registry.register(swatch("test:middle", "#000003"));

  const allIds = registry.list().map(entry => entry.id);
  assert.deepEqual([...allIds].sort(), allIds);
  const swatchIds = registry.list({ kind: "swatch" }).map(entry => entry.id);
  assert.deepEqual([...swatchIds].sort(), swatchIds);
  assert.deepEqual(
    swatchIds.filter(id => id.startsWith("test:")),
    ["test:alpha", "test:middle", "test:zeta"]
  );

  const noteDomain = registry.list({ domain: "notes" });
  assert.ok(noteDomain.length > 0);
  assert.ok(noteDomain.every(entry =>
    ["texture", "note-renderer", "note-material", "note-effect", "swatch"].includes(entry.kind)
  ));
  const interfaceDomain = registry.list({ domain: "interface" });
  assert.ok(interfaceDomain.every(entry => ["interface", "swatch"].includes(entry.kind)));
  assert.ok(interfaceDomain.some(entry => entry.kind === "interface"));

  const backgroundsOnly = registry.list({ kind: "background", domain: "interface" });
  assert.deepEqual(backgroundsOnly, []);
  assert.deepEqual(registry.list({ kind: "poster" }), []);
  assert.deepEqual(registry.list({ domain: "poster" }), []);
});

test("unregister removes a session definition and register restores it", () => {
  const registry = createRegistry();
  const first = registry.register(swatch("test:red", "#123456"));
  assert.equal(registry.has("swatch", "test:red"), true);

  assert.equal(registry.unregister("swatch", "test:red"), true);
  assert.equal(registry.get("swatch", "test:red"), null);
  assert.equal(registry.has("swatch", "test:red"), false);
  assert.equal(registry.unregister("swatch", "test:red"), false, "second unregister is a no-op");

  const restored = registry.register(swatch("test:red", "#123456"));
  assert.deepEqual(restored, first);
  assert.notEqual(registry.get("swatch", "test:red"), null);
  assert.equal(registry.get("swatch", "test:red").defaults.color, "#123456");
});

test("note-renderer callbacks stay runtime-only and out of serializable snapshots", () => {
  const registry = createRegistry();
  const supports = () => true;
  const detect = () => false;
  const render = () => ({ html: "<p>body</p>" });
  registry.register(rendererDefinition("test:renderer", {
    apiVersion: 1, supports, detect, render
  }));

  const stored = registry.get("note-renderer", "test:renderer");
  assert.equal("renderer" in stored, false);
  assert.equal(JSON.stringify(stored).includes("supports"), false);
  assert.equal(JSON.stringify(registry.snapshot()).includes("supports"), false);
  assert.equal(JSON.stringify(registry.snapshot()).includes("measureKey"), false);

  const runtime = registry.getRenderer("test:renderer");
  assert.ok(runtime);
  assert.equal(runtime.supports, supports, "callback identity must be retained");
  assert.equal(runtime.detect, detect);
  assert.equal(runtime.render, render);
  assert.equal(Object.isFrozen(runtime), true);

  assert.equal(registry.unregister("note-renderer", "test:renderer"), true);
  assert.equal(registry.getRenderer("test:renderer"), null);

  registry.register(rendererDefinition("test:renderer", {
    apiVersion: 1, supports, detect, render
  }));
  assert.equal(registry.getRenderer("test:renderer").supports, supports,
    "re-registering restores the runtime callback reference");
});

test("note-renderer without a valid runtime supports callback has no runtime entry", () => {
  const registry = createRegistry();
  registry.register(rendererDefinition("test:no-supports", { apiVersion: 1, render: () => null }));
  const stored = registry.get("note-renderer", "test:no-supports");
  assert.ok(stored);
  assert.equal(stored.defaults.sizing.minHeight, 120);
  assert.equal(registry.getRenderer("test:no-supports"), null);
});
