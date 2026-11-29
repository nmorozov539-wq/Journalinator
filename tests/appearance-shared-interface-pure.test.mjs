/**
 * Stage 0 contracts for the shared-interface target, viewer Follow-GM flag,
 * follower resolution and pure snapshot publication.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { SETTINGS, TARGET_CATEGORIES } from "../scripts/appearance/types.mjs";
import {
  validatePatch, validateTarget, validateViewerValues
} from "../scripts/appearance/schema.mjs";
import { INTERFACE_DEFAULTS, defaultsForTarget } from "../scripts/appearance/defaults.mjs";
import {
  allowedCategoriesForTarget, planAppearancePatch, readSettingsSnapshot, rootsForTarget,
  selectTargetValues
} from "../scripts/appearance/storage.mjs";
import { resolveAppearance } from "../scripts/appearance/resolve.mjs";
import { CORE_TOKENS } from "../scripts/appearance/interface.mjs";
import {
  SHARED_INTERFACE_SNAPSHOT_VERSION, createSharedInterfacePublisher, hashInterfaceKey,
  readPublishedInterface
} from "../scripts/appearance/shared-interface.mjs";
import { makeRegistry } from "./appearance/fixtures.mjs";

const literal = value => ({ type: "literal", value });
const viewerTarget = { kind: "viewer", userId: "user-1" };
const sharedInterfaceTarget = { kind: "shared-interface" };

function accepted(result) {
  assert.equal(result.ok, true, result.error?.message);
  return result.value;
}

function rejected(result) {
  assert.equal(result.ok, false);
  return result.error;
}

function resolve(options) {
  return resolveAppearance(options);
}

function sharedInterfaceSnapshot(registry, roles) {
  return resolve({
    target: sharedInterfaceTarget,
    settings: { interface: { mode: "light", roles } },
    registry
  }).value;
}

const { registry: sharedRegistry } = makeRegistry();
const completeInterface = (roles = { base: literal("#111111") }) =>
  sharedInterfaceSnapshot(sharedRegistry, roles);

function publisherHarness({ active = true, initial = null } = {}) {
  let snapshot = initial;
  let writes = 0;
  const publisher = createSharedInterfacePublisher({
    isActiveGM: () => active,
    getPublisherId: () => "gm-1",
    getAuthorityEpoch: () => 7,
    readSnapshot: () => snapshot,
    writeSnapshot: async value => {
      writes += 1;
      snapshot = value;
    }
  });
  return {
    publisher,
    get snapshot() { return snapshot; },
    get writes() { return writes; }
  };
}

test("shared-interface target is interface-only and accepts no extra keys", () => {
  assert.deepEqual(TARGET_CATEGORIES["shared-interface"], ["interface"]);
  assert.deepEqual(rootsForTarget(sharedInterfaceTarget), ["interface"]);
  assert.deepEqual(allowedCategoriesForTarget(sharedInterfaceTarget), ["interface"]);
  assert.equal(defaultsForTarget(sharedInterfaceTarget), INTERFACE_DEFAULTS);
  assert.equal(SETTINGS.sharedInterface, "appearanceSharedInterface");
  assert.equal(SETTINGS.interfaceSnapshot, "appearanceInterfaceSnapshot");

  accepted(validateTarget(sharedInterfaceTarget));
  rejected(validateTarget({ kind: "shared-interface", workspaceId: "ws-1" }));

  accepted(validatePatch({
    set: { interface: { mode: "light" } }, unset: []
  }, { allowedRoots: rootsForTarget(sharedInterfaceTarget) }));
  rejected(validatePatch({
    set: { background: { color: literal("#123456") } }, unset: []
  }, { allowedRoots: rootsForTarget(sharedInterfaceTarget) }));

  const read = readSettingsSnapshot({
    target: sharedInterfaceTarget,
    rawEnvelope: {
      version: 1,
      revision: 2,
      values: {
        interface: { mode: "light" },
        background: { color: literal("#000000") }
      },
      lastWrite: null
    }
  });
  assert.equal(read.revision, 2);
  assert.deepEqual(read.stored, { interface: { mode: "light" } });
  assert.deepEqual(read.effectiveInput, { interface: { mode: "light" } });
});

test("viewer followGM is a boolean-only viewer value and patch root", () => {
  accepted(validateViewerValues({ followGM: true }));
  accepted(validateViewerValues({ followGM: false }));
  rejected(validateViewerValues({ followGM: null }));
  rejected(validateViewerValues({ followGM: "true" }));
  rejected(validateViewerValues({ followGM: 1 }));

  const roots = rootsForTarget(viewerTarget);
  assert.ok(roots.includes("followGM"));
  assert.ok(allowedCategoriesForTarget(viewerTarget).includes("followGM"));
  assert.equal(selectTargetValues(viewerTarget, {
    followGM: false, backgroundMode: "personal", interface: { mode: "dark" }
  }).followGM, false);

  const patch = accepted(validatePatch({
    set: { followGM: true }, unset: []
  }, { allowedRoots: roots }));
  assert.deepEqual(patch.set, { followGM: true });

  const plan = planAppearancePatch({
    target: viewerTarget,
    rawEnvelope: null,
    patch: { set: { followGM: true }, unset: [] }
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.afterValues.followGM, true);
  assert.equal(plan.changed, true);
  assert.equal(plan.nextRevision, 1);
});

test("shared-interface target resolves its stored interface values", () => {
  const { registry } = makeRegistry();
  const nested = resolve({
    target: sharedInterfaceTarget,
    settings: { interface: { mode: "light", roles: { base: literal("#123456") } } },
    registry
  });
  assert.equal(nested.domain, "interface");
  assert.equal(nested.value.mode, "light");
  assert.equal(nested.value.roles.base, "#123456");
  assert.equal(typeof nested.value.tokens.base, "string");

  const direct = resolve({
    target: sharedInterfaceTarget,
    settings: { mode: "dark", roles: { accent: literal("#654321") } },
    registry
  });
  assert.equal(direct.value.mode, "dark");
  assert.equal(direct.value.roles.accent, "#654321");
});

test("followGM true takes both background and interface from the GM", () => {
  const { registry } = makeRegistry();
  const shared = sharedInterfaceSnapshot(registry, { base: literal("#aabbcc") });
  const personalBackground = { color: literal("#040506") };
  const personalInterface = { mode: "dark", roles: { base: literal("#010203") } };
  const settings = {
    backgroundMode: "personal",
    followGM: true,
    personalBackground,
    interface: personalInterface,
    placement: {}
  };

  const result = resolve({
    target: viewerTarget,
    settings,
    registry,
    context: {
      sharedBackground: { color: literal("#0a0b0c") },
      sharedInterface: shared,
      sharedInterfaceKey: "shared-key-1",
      sharedInterfaceRevision: 2,
      sharedInterfaceDiagnostics: []
    }
  });

  assert.equal(result.value.background.color, "#0a0b0c");
  assert.deepEqual(result.value.interface, shared);
  assert.equal(result.value.interface.mode, "light");
  assert.deepEqual(settings.personalBackground, personalBackground,
    "following must not rewrite the personal background");
  assert.deepEqual(settings.interface, personalInterface,
    "following must not rewrite the personal interface");
  assert.ok(result.dependencies.definitions.some(entry =>
    entry.kind === "interface" && entry.id === shared.definitionId));
});

test("followGM false uses personal background and interface regardless of backgroundMode", () => {
  const { registry } = makeRegistry();
  const shared = sharedInterfaceSnapshot(registry, { base: literal("#aabbcc") });
  const settings = {
    backgroundMode: "follow-shared",
    followGM: false,
    personalBackground: { color: literal("#112233") },
    interface: { roles: { base: literal("#445566") } },
    placement: {}
  };

  const result = resolve({
    target: viewerTarget,
    settings,
    registry,
    context: {
      sharedBackground: { color: literal("#999999") },
      sharedInterface: shared,
      sharedInterfaceKey: "shared-key-1",
      sharedInterfaceRevision: 2,
      sharedInterfaceDiagnostics: []
    }
  });

  assert.equal(result.value.background.color, "#112233");
  assert.equal(result.value.interface.roles.base, "#445566");
  assert.notDeepEqual(result.value.interface, shared);
  assert.equal(settings.backgroundMode, "follow-shared",
    "resolution must not erase the stored background mode");
});

test("absent followGM preserves the existing backgroundMode behavior", () => {
  const { registry } = makeRegistry();
  const shared = sharedInterfaceSnapshot(registry, { base: literal("#aabbcc") });
  const result = resolve({
    target: viewerTarget,
    settings: {
      backgroundMode: "follow-shared",
      personalBackground: { color: literal("#112233") },
      interface: { roles: { base: literal("#445566") } },
      placement: {}
    },
    registry,
    context: {
      sharedBackground: { color: literal("#999999") },
      sharedInterface: shared,
      sharedInterfaceKey: "shared-key-1",
      sharedInterfaceRevision: 2,
      sharedInterfaceDiagnostics: []
    }
  });

  assert.equal(result.value.background.color, "#999999");
  assert.equal(result.value.interface.roles.base, "#445566");
});

test("following without a snapshot falls back to interface defaults with a diagnostic", () => {
  const { registry } = makeRegistry();
  const expected = resolve({
    target: sharedInterfaceTarget,
    settings: { interface: {} },
    registry
  });
  const result = resolve({
    target: viewerTarget,
    settings: {
      followGM: true,
      backgroundMode: "personal",
      interface: { roles: { base: literal("#010203") } },
      placement: {}
    },
    registry,
    context: { sharedBackground: { color: literal("#111213") } }
  });

  assert.deepEqual(result.value.interface, expected.value);
  assert.notEqual(result.value.interface.roles.base, "#010203",
    "a follower without a snapshot must not silently use the personal interface");
  assert.ok(result.diagnostics.some(diagnostic =>
    diagnostic.code === "live-fallback"
    && diagnostic.path === "/interface"
    && diagnostic.message === "no shared interface snapshot; using fallback"));
});

test("shared interface snapshot identity invalidates the key but unrelated context does not", () => {
  const { registry } = makeRegistry();
  const shared = sharedInterfaceSnapshot(registry, { base: literal("#aabbcc") });
  const settings = { followGM: true, placement: {} };
  const context = {
    sharedBackground: { color: literal("#111111") },
    sharedInterface: shared,
    sharedInterfaceKey: "key-a",
    sharedInterfaceRevision: 1,
    sharedInterfaceDiagnostics: []
  };
  const first = resolve({ target: viewerTarget, settings, registry, context });
  const changedKey = resolve({
    target: viewerTarget, settings, registry,
    context: { ...context, sharedInterfaceKey: "key-b" }
  });
  const unrelated = resolve({
    target: viewerTarget, settings, registry,
    context: { ...context, unrelated: "ignored" }
  });

  assert.notEqual(first.key, changedKey.key);
  assert.equal(first.key, unrelated.key);
});

test("shared interface diagnostic signature changes the viewer key without a snapshot", () => {
  const { registry } = makeRegistry();
  const settings = { followGM: true, placement: {} };
  const context = {
    sharedBackground: { color: literal("#111111") },
    sharedInterface: null,
    sharedInterfaceKey: null,
    sharedInterfaceRevision: null,
    sharedInterfaceDiagnostics: [{ code: "live-fallback", path: "/interface" }],
    sharedInterfaceDiagnosticsKey: "none"
  };
  const first = resolve({ target: viewerTarget, settings, registry, context });
  const changed = resolve({
    target: viewerTarget, settings, registry,
    context: { ...context, sharedInterfaceDiagnosticsKey: "invalid-input" }
  });

  assert.notEqual(first.key, changed.key);
});

test("active GM publishes monotonic revisions with the exact snapshot shape", async () => {
  const harness = publisherHarness();
  const interfaceValue = completeInterface({ base: literal("#111111") });
  const rawKey = "raw-shared-key-1";

  const first = await harness.publisher.publish({
    interface: interfaceValue,
    interfaceKey: rawKey,
    verify: () => true
  });
  assert.equal(first.version, SHARED_INTERFACE_SNAPSHOT_VERSION);
  assert.equal(first.revision, 1);
  assert.deepEqual(first.source, { kind: "shared-interface" });
  assert.equal(first.publisherId, "gm-1");
  assert.equal(first.authorityEpoch, 7);
  assert.equal(first.status, "ready");
  assert.equal(first.interfaceKey, hashInterfaceKey(rawKey));
  assert.match(first.interfaceKey, /^[0-9a-f]{16}$/);
  assert.deepEqual(first.interface, interfaceValue);
  assert.notEqual(first.interface, interfaceValue, "the published value is a plain clone");

  const second = await harness.publisher.publish({
    interface: completeInterface({ base: literal("#222222") }),
    interfaceKey: "raw-shared-key-2",
    verify: () => true
  });
  assert.equal(second.revision, 2);
  assert.notDeepEqual(second.interface, interfaceValue);
  assert.equal(second.interfaceKey, hashInterfaceKey("raw-shared-key-2"));
  assert.equal(harness.writes, 2);
});

test("concurrent publishes serialize through the promise tail", async () => {
  const harness = publisherHarness();
  const results = await Promise.all([
    harness.publisher.publish({
      interface: completeInterface({ base: literal("#111111") }),
      interfaceKey: "a", verify: () => true
    }),
    harness.publisher.publish({
      interface: completeInterface({ base: literal("#222222") }),
      interfaceKey: "b", verify: () => true
    })
  ]);
  assert.deepEqual(results.map(result => result.revision), [1, 2]);
  assert.equal(harness.writes, 2);
  assert.equal(harness.snapshot.revision, 2);
});

test("inactive GM and failed verification write nothing", async () => {
  const inactive = publisherHarness({ active: false });
  const inactiveResult = await inactive.publisher.publish({
    interface: completeInterface(), interfaceKey: "k", verify: () => true
  });
  assert.equal(inactiveResult, null);
  assert.equal(inactive.writes, 0);
  assert.equal(inactive.snapshot, null);

  const unverified = publisherHarness();
  const unverifiedResult = await unverified.publisher.publish({
    interface: completeInterface(), interfaceKey: "k", verify: () => false
  });
  assert.equal(unverifiedResult, null);
  assert.equal(unverified.writes, 0);
  assert.equal(unverified.snapshot, null);
});

test("idempotence compares the resolved interface, not the context key", async () => {
  const harness = publisherHarness();
  const interfaceValue = completeInterface({ base: literal("#222222") });

  const first = await harness.publisher.publish({
    interface: interfaceValue,
    interfaceKey: "first-context-key",
    verify: () => true
  });
  const sameInterface = await harness.publisher.publish({
    interface: JSON.parse(JSON.stringify(interfaceValue)),
    interfaceKey: "unrelated-context-key-that-changed",
    verify: () => true
  });

  assert.deepEqual(sameInterface, first);
  assert.equal(sameInterface.revision, 1);
  assert.equal(sameInterface.interfaceKey, hashInterfaceKey("first-context-key"),
    "the prior stored key is retained when the resolved interface is unchanged");
  assert.equal(harness.writes, 1);

  const changed = await harness.publisher.publish({
    interface: completeInterface({ base: literal("#333333") }),
    interfaceKey: "changed-interface-key",
    verify: () => true
  });
  assert.equal(changed.revision, 2);
  assert.equal(changed.interfaceKey, hashInterfaceKey("changed-interface-key"));
  assert.notEqual(changed.interfaceKey, sameInterface.interfaceKey);
  assert.equal(harness.writes, 2);
});

test("publishing repairs a malformed current snapshot with the same interface", async () => {
  const interfaceValue = completeInterface({ base: literal("#515151") });
  const malformed = {
    version: SHARED_INTERFACE_SNAPSHOT_VERSION,
    revision: 5,
    source: { kind: "shared-interface" },
    publisherId: "gm-1",
    authorityEpoch: 7,
    status: "ready",
    interface: interfaceValue,
    interfaceKey: "raw-current-key"
  };
  assert.equal(readPublishedInterface(malformed).status, "fallback",
    "the raw key makes the current snapshot unusable");

  const harness = publisherHarness({ initial: malformed });
  const repaired = await harness.publisher.publish({
    interface: JSON.parse(JSON.stringify(interfaceValue)),
    interfaceKey: "repaired-context-key",
    verify: () => true
  });

  assert.equal(harness.writes, 1);
  assert.equal(repaired.revision, 6);
  assert.equal(repaired.interfaceKey, hashInterfaceKey("repaired-context-key"));
  assert.match(repaired.interfaceKey, /^[0-9a-f]{16}$/);
  assert.equal(readPublishedInterface(repaired).status, "ready");
});

test("interface keys are stored as deterministic hashes, never raw text", async () => {
  const rawKey = "RAW-SHARED-SETTINGS-KEY-palette-secret-42";
  const hashed = hashInterfaceKey(rawKey);
  assert.equal(hashed, hashInterfaceKey(rawKey));
  assert.match(hashed, /^[0-9a-f]{16}$/);
  assert.notEqual(hashed, rawKey);
  assert.equal(hashed.includes(rawKey), false);
  assert.equal(hashInterfaceKey(null), null);
  assert.equal(hashInterfaceKey(undefined), null);
  assert.equal(hashInterfaceKey(42), null);
  assert.equal(hashInterfaceKey(""), null);

  const harness = publisherHarness();
  const snapshot = await harness.publisher.publish({
    interface: completeInterface(), interfaceKey: rawKey, verify: () => true
  });
  assert.equal(snapshot.interfaceKey, hashed);
  assert.equal(JSON.stringify(snapshot).includes(rawKey), false);

  const read = readPublishedInterface(snapshot);
  assert.equal(read.key, hashed);
});

test("fallback snapshots and invalid inputs do not expose interface values", async () => {
  const harness = publisherHarness();
  const fallback = await harness.publisher.publish({
    interface: null, interfaceKey: null, verify: () => true
  });
  assert.equal(fallback.status, "fallback");
  assert.equal(fallback.interface, null);
  assert.equal(fallback.interfaceKey, null);

  const read = readPublishedInterface(fallback);
  assert.equal(read.status, "fallback");
  assert.equal(read.value, null);
  assert.equal(read.key, null);
  assert.ok(read.diagnostics.some(diagnostic =>
    diagnostic.code === "live-fallback" && diagnostic.path === "/interface"));

  assert.equal(readPublishedInterface(null), null);
  assert.equal(readPublishedInterface(undefined), null);
  assert.equal(readPublishedInterface("snapshot"), null);
  assert.equal(readPublishedInterface([]), null);
  assert.equal(readPublishedInterface({ ...fallback, version: 2 }), null);
});

test("partial or corrupt ready snapshots fall back without exposing values", () => {
  const complete = completeInterface();
  const baseSource = {
    version: SHARED_INTERFACE_SNAPSHOT_VERSION,
    revision: 4,
    source: { kind: "shared-interface" },
    publisherId: "gm-1",
    authorityEpoch: 3,
    status: "ready",
    interfaceKey: hashInterfaceKey("key-4")
  };
  const invalidInterfaces = [
    { foo: "bar" },
    { ...complete, roles: { ...complete.roles, base: undefined } },
    { ...complete, semantic: { ...complete.semantic, danger: "red" } },
    { ...complete, tokens: { ...complete.tokens, onBase: "not-a-color" } },
    { ...complete, tokens: { ...complete.tokens, shadow: { color: "#000000", alpha: 2 } } },
    { ...complete, live: "viewer" },
    { ...complete, live: { source: "viewer", surfaceRole: "surface", accentRole: "accent", extra: true } }
  ];

  for (const interfaceValue of invalidInterfaces) {
    const read = readPublishedInterface({ ...baseSource, interface: interfaceValue });
    assert.equal(read.status, "fallback");
    assert.equal(read.value, null);
    assert.ok(read.diagnostics.some(diagnostic =>
      diagnostic.code === "invalid-input"
      && diagnostic.path === "/interface"
      && diagnostic.message === "published shared interface snapshot is invalid"));
    assert.ok(read.diagnostics.some(diagnostic =>
      diagnostic.code === "live-fallback" && diagnostic.path === "/interface"));
  }
});

test("13-token and incomplete surface/alpha snapshots fall back", () => {
  const complete = completeInterface();
  const baseSource = {
    version: SHARED_INTERFACE_SNAPSHOT_VERSION,
    revision: 4,
    source: { kind: "shared-interface" },
    publisherId: "gm-1",
    authorityEpoch: 3,
    status: "ready",
    interfaceKey: hashInterfaceKey("contract-key")
  };
  const thirteenTokens = Object.fromEntries(
    CORE_TOKENS.slice(0, 13).map(key => [key, complete.tokens[key]])
  );
  const cases = [
    ["13-token", { ...complete, tokens: thirteenTokens }],
    ["missing core token", {
      ...complete, tokens: { ...complete.tokens, onSuccess: undefined }
    }],
    ["missing surface token", {
      ...complete,
      tokens: {
        ...complete.tokens,
        surfaceText: { ...complete.tokens.surfaceText, base: undefined }
      }
    }],
    ["invalid surface token", {
      ...complete,
      tokens: {
        ...complete.tokens,
        surfaceFocus: { ...complete.tokens.surfaceFocus, base: "blue" }
      }
    }],
    ["missing alpha token", {
      ...complete,
      tokens: { ...complete.tokens, alpha: { ...complete.tokens.alpha, hover: undefined } }
    }]
  ];

  for (const [name, interfaceValue] of cases) {
    const read = readPublishedInterface({ ...baseSource, interface: interfaceValue });
    assert.equal(read.status, "fallback", name);
    assert.equal(read.value, null, name);
    assert.ok(read.diagnostics.some(diagnostic =>
      diagnostic.code === "invalid-input" && diagnostic.path === "/interface"), name);
  }
});

test("ready snapshots with invalid metadata fall back", () => {
  const complete = completeInterface();
  const baseSource = {
    version: SHARED_INTERFACE_SNAPSHOT_VERSION,
    revision: 4,
    source: { kind: "shared-interface" },
    publisherId: "gm-1",
    authorityEpoch: 3,
    status: "ready",
    interface: complete,
    interfaceKey: hashInterfaceKey("metadata-key")
  };
  const missingRevision = { ...baseSource };
  delete missingRevision.revision;
  const cases = [
    ["raw key", { ...baseSource, interfaceKey: "raw-context-key" }],
    ["null key", { ...baseSource, interfaceKey: null }],
    ["missing revision", missingRevision],
    ["missing publisher", { ...baseSource, publisherId: "" }],
    ["bad epoch", { ...baseSource, authorityEpoch: {} }],
    ["wrong source", { ...baseSource, source: { kind: "other" } }]
  ];

  for (const [name, source] of cases) {
    const read = readPublishedInterface(source);
    assert.equal(read.status, "fallback", name);
    assert.equal(read.value, null, name);
    assert.ok(read.diagnostics.some(diagnostic =>
      diagnostic.code === "invalid-input" && diagnostic.path === "/interface"), name);
    assert.ok(read.diagnostics.some(diagnostic =>
      diagnostic.code === "live-fallback" && diagnostic.path === "/interface"), name);
  }

  const nullKey = readPublishedInterface({ ...baseSource, interfaceKey: null });
  assert.equal(nullKey.status, "fallback");
  assert.ok(nullKey.diagnostics.some(diagnostic => diagnostic.code === "invalid-input"));
  assert.equal(readPublishedInterface({
    ...baseSource, interfaceKey: "raw-context-key"
  }).key, null, "raw keys must not leak through the reader");
  assert.equal(readPublishedInterface(missingRevision).revision, null);
});

test("readPublishedInterface returns a defensive copy of a valid ready snapshot", () => {
  const interfaceValue = completeInterface({ base: literal("#123456") });
  const source = {
    version: SHARED_INTERFACE_SNAPSHOT_VERSION,
    revision: 4,
    source: { kind: "shared-interface" },
    publisherId: "gm-1",
    authorityEpoch: 3,
    status: "ready",
    interface: interfaceValue,
    interfaceKey: hashInterfaceKey("key-4")
  };
  const read = readPublishedInterface(source);

  assert.equal(read.status, "ready");
  assert.equal(read.revision, 4);
  assert.equal(read.key, hashInterfaceKey("key-4"));
  assert.deepEqual(read.diagnostics, []);
  assert.deepEqual(read.value, source.interface);
  assert.notEqual(read.value, source.interface);
  assert.throws(() => { read.value.roles.base = "#000000"; });
  assert.equal(source.interface.roles.base, "#123456");
});
