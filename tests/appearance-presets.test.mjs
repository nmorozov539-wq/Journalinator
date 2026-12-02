import test from "node:test";
import assert from "node:assert/strict";

import { createPresets, personalPresetId, validatePreset } from "../scripts/appearance/presets.mjs";
import { createPreferencesAdapter } from "../scripts/appearance/adapters/preferences.mjs";
import { SETTINGS, mutationError } from "../scripts/appearance/types.mjs";
import {
  applyPatchToValues, canonicalTarget, deepEqual, literalColor
} from "../scripts/appearance/schema.mjs";
import { CATEGORY_DEFAULTS } from "../scripts/appearance/defaults.mjs";

const VIEWER = Object.freeze({ kind: "viewer", userId: "u1" });
const SHARED_BACKGROUND = Object.freeze({ kind: "shared-background" });
const SHARED_NOTE = Object.freeze({ kind: "note", board: "shared", noteId: "n1" });

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function preset(values, { id = "example-module:desk", label = "Desk", unset = [] } = {}) {
  return { version: 1, id, label, values, unset };
}

test("only a personal note creation preset may store bounded note text", () => {
  const personal = {
    ...preset({ note: { material: { font: "default" } } }, { id: "user-u1:session" }),
    creationTypeId: "blank", content: "# Session"
  };
  assert.equal(validatePreset(personal).value.content, "# Session");
  assert.equal(validatePreset({ ...personal, id: "example-module:session" }).ok, false);
  assert.equal(validatePreset({ ...personal, content: "x".repeat(65537) }).ok, false);
});

function createHarness({
  userId = "u1", preferences, library, builtins = [], isCreationType, creationEntries
} = {}) {
  const state = {
    preferences: clone(preferences),
    library: clone(library)
  };
  const settingWrites = [];
  let sequence = 0;
  const adapter = createPreferencesAdapter({
    getSetting(name) {
      return clone(name === SETTINGS.preferences ? state.preferences : state.library);
    },
    setSetting(name, value) {
      settingWrites.push(name);
      if (name === SETTINGS.preferences) state.preferences = clone(value);
      else state.library = clone(value);
    },
    currentUserId: () => userId,
    randomID: () => `adapter-${++sequence}`
  });

  const records = new Map();
  const groupWrites = [];
  const control = { failAt: 0, denied: new Set() };

  function planFake(request) {
    const key = canonicalTarget(request.target);
    if (control.denied.has(key)) {
      return { ok: false, target: request.target, error: mutationError("forbidden", "target", "denied by fixture") };
    }
    const record = records.get(key) ?? { revision: 0, values: {} };
    if (request.expectedRevision !== null && request.expectedRevision !== undefined
        && request.expectedRevision !== record.revision) {
      return {
        ok: false, target: request.target,
        error: mutationError("staleRevision", "revision", "fixture revision mismatch")
      };
    }
    const after = applyPatchToValues(record.values, request.patch);
    const changed = !deepEqual(after, record.values);
    return {
      ok: true,
      target: request.target,
      changed,
      revision: record.revision,
      nextRevision: changed ? record.revision + 1 : record.revision,
      changes: changed ? [{ path: "/", before: null, after: null }] : []
    };
  }

  function applyFake(request) {
    const key = canonicalTarget(request.target);
    if (control.denied.has(key)) {
      return { ok: false, changed: false, error: mutationError("forbidden", "target", "denied by fixture") };
    }
    const record = records.get(key) ?? { revision: 0, values: {} };
    if (request.expectedRevision !== null && request.expectedRevision !== undefined
        && request.expectedRevision !== record.revision) {
      return { ok: false, changed: false, error: mutationError("staleRevision", "revision", "fixture revision mismatch") };
    }
    const after = applyPatchToValues(record.values, request.patch);
    const changed = !deepEqual(after, record.values);
    const revision = changed ? record.revision + 1 : record.revision;
    records.set(key, { revision, values: after });
    return { ok: true, changed, revision };
  }

  const transport = {
    plan(request) {
      if (request.target.kind === "viewer") return adapter.plan(request);
      return planFake(request);
    },
    async applyGroup(group, { requestId } = {}) {
      groupWrites.push({ group, requestId });
      if (control.failAt && groupWrites.length === control.failAt) {
        throw new Error("injected group write failure");
      }
      if (group.aggregate === "viewer") return adapter.applyGroup(group, { requestId });
      let revision = null;
      for (const write of group.writes) {
        const result = applyFake(write);
        if (!result.ok) return result;
        revision = result.revision;
      }
      return { ok: true, changed: true, revision };
    }
  };

  const presets = createPresets({
    builtins,
    library: adapter,
    currentUserId: () => userId,
    randomID: () => `preset-${++sequence}`,
    isCreationType,
    creationEntries,
    transport
  });

  return { presets, adapter, state, settingWrites, records, groupWrites, control };
}

test("applying background only preserves an existing interface override", async () => {
  const harness = createHarness();
  const seeded = await harness.adapter.apply({
    target: VIEWER,
    expectedRevision: 0,
    patch: { set: { interface: clone(CATEGORY_DEFAULTS.interface) }, unset: [] }
  });
  assert.equal(seeded.ok, true);
  assert.equal(seeded.revision, 1);

  const receipt = await harness.presets.apply({
    preset: preset({ background: { color: literalColor("#314a46") } }),
    destinations: { background: { target: VIEWER } },
    expectedRevisions: [{ target: VIEWER, revision: 1 }]
  });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.applied.length, 1);

  const stored = harness.state.preferences.users.u1.values;
  assert.equal(stored.backgroundMode, "personal");
  assert.equal(stored.followGM, false, "applying a viewer preset stops following the GM");
  assert.deepEqual(stored.personalBackground.color, literalColor("#314a46"));
  assert.deepEqual(stored.interface, clone(CATEGORY_DEFAULTS.interface));
});

test("later preset edits do not change already-applied values", async () => {
  const harness = createHarness();
  const source = preset({ background: { color: literalColor("#aa1122") } }, { id: "example-module:red" });
  await harness.presets.register(source);

  const registered = harness.presets.get("example-module:red");
  assert.equal(Object.isFrozen(registered), true);
  source.values.background.color = literalColor("#000000");

  const first = await harness.presets.apply({
    id: "example-module:red",
    destinations: { background: { target: VIEWER } },
    expectedRevisions: [{ target: VIEWER, revision: 0 }]
  });
  assert.equal(first.ok, true);
  assert.deepEqual(
    harness.state.preferences.users.u1.values.personalBackground.color,
    literalColor("#aa1122")
  );

  assert.equal(await harness.presets.remove("example-module:red"), true);
  await harness.presets.register(preset(
    { background: { color: literalColor("#0000ff") } },
    { id: "example-module:red" }
  ));
  assert.deepEqual(
    harness.state.preferences.users.u1.values.personalBackground.color,
    literalColor("#aa1122")
  );
});

test("named destinations are required and category/target mismatches reject", async () => {
  const harness = createHarness();
  const body = preset({ background: { color: literalColor("#314a46") } });

  const missing = harness.presets.plan({
    preset: body,
    destinations: {},
    expectedRevisions: [{ target: VIEWER, revision: 0 }]
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "missing-target");
  assert.equal(missing.skipped.length, 0);

  const receipt = await harness.presets.apply({
    preset: body,
    destinations: {},
    expectedRevisions: [{ target: VIEWER, revision: 0 }]
  });
  assert.equal(receipt.ok, false);
  assert.equal(harness.groupWrites.length, 0);
  assert.equal(harness.settingWrites.length, 0);

  const mismatch = harness.presets.plan({
    preset: preset({ note: { material: { font: "serif" } } }),
    destinations: { note: { target: SHARED_BACKGROUND } }
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, "invalid");
  assert.match(mismatch.error.path, /destination\.target\.kind/);

  const implicitPlacement = harness.presets.plan({
    preset: preset({ note: { material: { font: "serif" } } }),
    destinations: { note: { target: VIEWER } }
  });
  assert.equal(implicitPlacement.ok, false);
  assert.equal(implicitPlacement.error.code, "invalid");
  assert.match(implicitPlacement.error.path, /placement/);
});

test("viewer background and interface are one aggregate and one write", async () => {
  const harness = createHarness();
  const body = preset({
    background: { color: literalColor("#203040") },
    interface: { roles: { accent: literalColor("#dba95a") } }
  });
  const request = {
    preset: body,
    destinations: {
      background: { target: VIEWER },
      interface: { target: VIEWER }
    },
    expectedRevisions: [{ target: VIEWER, revision: 0 }]
  };
  const planned = harness.presets.plan(request);
  assert.equal(planned.ok, true);
  assert.equal(planned.groups.length, 1);
  assert.equal(planned.groups[0].key, "viewer:u1");
  assert.equal(planned.groups[0].writes.length, 1);
  assert.equal(planned.capability.atomic, true);

  const receipt = await harness.presets.apply(request);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.applied.length, 1);
  assert.equal(harness.groupWrites.length, 1);
  assert.equal(harness.settingWrites.length, 1);
  const stored = harness.state.preferences.users.u1.values;
  assert.equal(stored.backgroundMode, "personal");
  assert.deepEqual(stored.interface.roles.accent, literalColor("#dba95a"));
});

test("note and stamp on one shared note form one document group", async () => {
  const harness = createHarness();
  const body = preset({
    note: { material: { font: "serif" } },
    stamp: { enabled: true, definitionId: "journalinator:stamp-approved", ink: literalColor("#111111"), size: 108 }
  });
  const request = {
    preset: body,
    destinations: {
      note: { target: SHARED_NOTE },
      stamp: { target: SHARED_NOTE }
    },
    expectedRevisions: [{ target: SHARED_NOTE, revision: 0 }]
  };
  const planned = harness.presets.plan(request);
  assert.equal(planned.ok, true);
  assert.equal(planned.groups.length, 1);
  assert.equal(planned.groups[0].key, "note:shared:n1");
  assert.equal(planned.groups[0].writes.length, 1);
  assert.deepEqual(planned.groups[0].categories.sort(), ["note", "stamp"]);

  const receipt = await harness.presets.apply(request);
  assert.equal(receipt.ok, true);
  assert.equal(harness.groupWrites.length, 1);
  const record = harness.records.get(canonicalTarget(SHARED_NOTE));
  assert.equal(record.revision, 1);
  assert.equal(record.values.note.material.font, "serif");
  assert.equal(record.values.stamp.enabled, true);
});

test("targets inside one private workspace coalesce into one aggregate group", async () => {
  const harness = createHarness();
  const privateBackground = { kind: "private-background", workspaceId: "w1" };
  const privateNote = { kind: "note", board: "private", workspaceId: "w1", noteId: "pn1" };
  const body = preset({
    background: { color: literalColor("#203040") },
    note: { material: { font: "serif" } }
  });
  const request = {
    preset: body,
    destinations: {
      background: { target: privateBackground },
      note: { target: privateNote }
    },
    expectedWorkspaceRevisions: [{ workspaceId: "w1", revision: 0 }]
  };
  const planned = harness.presets.plan(request);
  assert.equal(planned.ok, true);
  assert.equal(planned.groups.length, 1);
  assert.equal(planned.groups[0].key, "private:w1");
  assert.equal(planned.groups[0].writes.length, 2);

  const receipt = await harness.presets.apply(request);
  assert.equal(receipt.ok, true);
  assert.equal(harness.groupWrites.length, 1);
  assert.equal(harness.records.size, 2);
});

test("cross-aggregate plans reject unless allowNonAtomic is set", async () => {
  const harness = createHarness();
  const body = preset({
    background: { color: literalColor("#203040") },
    interface: { roles: { accent: literalColor("#dba95a") } }
  });
  const destinations = {
    background: { target: SHARED_BACKGROUND },
    interface: { target: VIEWER }
  };

  const atomic = harness.presets.plan({ preset: body, destinations });
  assert.equal(atomic.ok, false);
  assert.equal(atomic.error.code, "atomic-scope");
  assert.equal(atomic.groups.length, 2);
  assert.equal(atomic.capability.atomic, false);

  const deniedApply = await harness.presets.apply({ preset: body, destinations });
  assert.equal(deniedApply.ok, false);
  assert.equal(harness.groupWrites.length, 0);
  assert.equal(harness.settingWrites.length, 0);
  assert.equal(harness.records.size, 0);

  const allowed = harness.presets.plan({ preset: body, destinations, allowNonAtomic: true });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.groups.length, 2);
  assert.equal(allowed.capability.atomic, false);

  const receipt = await harness.presets.apply({ preset: body, destinations, allowNonAtomic: true });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.applied.length, 2);
  assert.equal(harness.groupWrites.length, 2);
  assert.deepEqual(
    harness.records.get(canonicalTarget(SHARED_BACKGROUND)).values.background.color,
    literalColor("#203040")
  );
  assert.deepEqual(
    harness.state.preferences.users.u1.values.interface.roles.accent,
    literalColor("#dba95a")
  );
});

test("allowPartial reports explicit skipped targets instead of failing the plan", async () => {
  const harness = createHarness();
  const body = preset({
    background: { color: literalColor("#203040") },
    interface: { roles: { accent: literalColor("#dba95a") } }
  });
  const request = {
    preset: body,
    destinations: { background: { target: VIEWER } },
    expectedRevisions: [{ target: VIEWER, revision: 0 }],
    allowPartial: true
  };
  const planned = harness.presets.plan(request);
  assert.equal(planned.ok, true);
  assert.equal(planned.groups.length, 1);
  assert.equal(planned.skipped.length, 1);
  assert.equal(planned.skipped[0].category, "interface");
  assert.equal(planned.skipped[0].reason, "missing-target");

  const receipt = await harness.presets.apply(request);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.applied.length, 1);
  assert.equal(receipt.skipped.length, 1);
  assert.equal(receipt.skipped[0].category, "interface");
  assert.equal(harness.groupWrites.length, 1);
  const stored = harness.state.preferences.users.u1.values;
  assert.equal(stored.backgroundMode, "personal");
  assert.equal(stored.interface, undefined);
});

test("allowPartial reports a denied target and writes nothing for it", async () => {
  const harness = createHarness();
  harness.control.denied.add(canonicalTarget(SHARED_NOTE));
  const request = {
    preset: preset({ note: { material: { font: "serif" } } }),
    destinations: { note: { target: SHARED_NOTE } },
    expectedRevisions: [{ target: SHARED_NOTE, revision: 0 }],
    allowPartial: true
  };
  const planned = harness.presets.plan(request);
  assert.equal(planned.ok, true);
  assert.equal(planned.groups.length, 0);
  assert.equal(planned.skipped.length, 1);
  assert.equal(planned.skipped[0].reason, "forbidden");

  const receipt = await harness.presets.apply(request);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.applied.length, 0);
  assert.equal(receipt.skipped[0].reason, "forbidden");
  assert.equal(harness.groupWrites.length, 0);
  assert.equal(harness.records.size, 0);
});

test("stale and duplicate expected revisions reject before any write", async () => {
  const harness = createHarness();
  harness.records.set(canonicalTarget(SHARED_NOTE), {
    revision: 2,
    values: { note: { material: { font: "default" } } }
  });
  const body = preset({ note: { material: { font: "serif" } } });
  const stale = harness.presets.plan({
    preset: body,
    destinations: { note: { target: SHARED_NOTE } },
    expectedRevisions: [{ target: SHARED_NOTE, revision: 1 }]
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, "staleRevision");
  const receipt = await harness.presets.apply({
    preset: body,
    destinations: { note: { target: SHARED_NOTE } },
    expectedRevisions: [{ target: SHARED_NOTE, revision: 1 }]
  });
  assert.equal(receipt.ok, false);
  assert.equal(harness.groupWrites.length, 0);
  assert.equal(harness.records.get(canonicalTarget(SHARED_NOTE)).revision, 2);

  const duplicate = harness.presets.plan({
    preset: body,
    destinations: { note: { target: SHARED_NOTE } },
    expectedRevisions: [
      { target: SHARED_NOTE, revision: 2 },
      { target: SHARED_NOTE, revision: 2 }
    ]
  });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.error.code, "invalid");
});

test("preflight denial writes zero times", async () => {
  const harness = createHarness();
  harness.control.denied.add(canonicalTarget(SHARED_NOTE));
  const request = {
    preset: preset({ note: { material: { font: "serif" } } }),
    destinations: { note: { target: SHARED_NOTE } },
    expectedRevisions: [{ target: SHARED_NOTE, revision: 0 }]
  };
  const planned = harness.presets.plan(request);
  assert.equal(planned.ok, false);
  assert.equal(planned.error.code, "forbidden");
  assert.equal(planned.denied.length, 1);

  const receipt = await harness.presets.apply(request);
  assert.equal(receipt.ok, false);
  assert.equal(receipt.error.code, "forbidden");
  assert.equal(harness.groupWrites.length, 0);
  assert.equal(harness.records.size, 0);
});

test("a second group failure reports applied, failed and notAttempted accurately", async () => {
  const harness = createHarness();
  harness.control.failAt = 2;
  const body = preset({
    background: { color: literalColor("#203040") },
    interface: { roles: { accent: literalColor("#dba95a") } },
    note: { material: { font: "serif" } }
  });
  const request = {
    preset: body,
    destinations: {
      background: { target: SHARED_BACKGROUND },
      interface: { target: VIEWER },
      note: { target: SHARED_NOTE }
    },
    expectedRevisions: [
      { target: SHARED_BACKGROUND, revision: 0 },
      { target: VIEWER, revision: 0 },
      { target: SHARED_NOTE, revision: 0 }
    ],
    allowNonAtomic: true
  };
  const planned = harness.presets.plan(request);
  assert.equal(planned.ok, true);
  assert.deepEqual(
    planned.groups.map(group => group.key),
    ["note:shared:n1", "shared-background", "viewer:u1"]
  );

  const receipt = await harness.presets.apply(request);
  assert.equal(receipt.ok, false);
  assert.deepEqual(receipt.applied.map(entry => entry.key), ["note:shared:n1"]);
  assert.deepEqual(receipt.failed.map(entry => entry.key), ["shared-background"]);
  assert.deepEqual(receipt.notAttempted.map(entry => entry.key), ["viewer:u1"]);
  assert.equal(receipt.failed[0].error.code, "storage-failed");
  assert.equal(harness.groupWrites.length, 2);
  assert.equal(
    harness.records.get(canonicalTarget(SHARED_NOTE)).values.note.material.font,
    "serif"
  );
  assert.equal(harness.records.has(canonicalTarget(SHARED_BACKGROUND)), false);
  assert.equal(harness.state.preferences?.users?.u1, undefined);
});

test("unset pointers reset only the destination category", async () => {
  const harness = createHarness();
  harness.records.set(canonicalTarget(SHARED_NOTE), {
    revision: 2,
    values: { note: { rendererId: "journalinator:plain", material: { font: "default" } } }
  });
  const receipt = await harness.presets.apply({
    preset: preset(
      { note: { material: { font: "serif" } } },
      { unset: ["/note/rendererId"] }
    ),
    destinations: { note: { target: SHARED_NOTE } },
    expectedRevisions: [{ target: SHARED_NOTE, revision: 2 }]
  });
  assert.equal(receipt.ok, true);
  const record = harness.records.get(canonicalTarget(SHARED_NOTE));
  assert.equal(record.revision, 3);
  assert.deepEqual(record.values.note, { material: { font: "serif" } });
});

test("placement categories use explicit viewer placement destinations", async () => {
  const harness = createHarness();
  const body = preset({ note: { material: { ink: literalColor("#111111") } } });
  const receipt = await harness.presets.apply({
    preset: body,
    destinations: { note: { target: VIEWER, placement: true } },
    expectedRevisions: [{ target: VIEWER, revision: 0 }]
  });
  assert.equal(receipt.ok, true);
  const stored = harness.state.preferences.users.u1.values;
  assert.deepEqual(stored.placement.note.material.ink, literalColor("#111111"));
  assert.equal(stored.backgroundMode, undefined);
  assert.equal(stored.interface, undefined);
});

test("built-ins are protected and personal registration uses the current user's namespace", async () => {
  const builtin = preset({ background: { color: literalColor("#101010") } }, {
    id: "journalinator:quiet", label: "Quiet"
  });
  const harness = createHarness({ builtins: [builtin], userId: "UserABC" });

  assert.equal(harness.presets.get("journalinator:quiet").label, "Quiet");
  assert.equal(await harness.presets.remove("journalinator:quiet"), false);
  await assert.rejects(
    harness.presets.register({ ...builtin, label: "Replaced" }),
    error => error.code === "forbidden"
  );

  const personalId = personalPresetId("UserABC", "desk");
  assert.equal(personalId, "user-userabc:desk");
  await harness.presets.register(preset(
    { background: { color: literalColor("#202020") } },
    { id: personalId, label: "Personal" }
  ), { persist: true });
  let library = harness.adapter.readLibrary();
  assert.equal(library.revision, 1);
  assert.equal(library.presets.length, 1);
  assert.equal(library.presets[0].id, personalId);
  assert.equal(harness.presets.get(personalId).label, "Personal");

  await harness.presets.register(preset(
    { background: { color: literalColor("#303030") } },
    { id: personalId, label: "Personal updated" }
  ), { persist: true });
  library = harness.adapter.readLibrary();
  assert.equal(library.revision, 2);
  assert.equal(library.presets.length, 1);
  assert.equal(library.presets[0].label, "Personal updated");

  await assert.rejects(
    harness.presets.register(preset({}, { id: "example-module:provider" }), { persist: true }),
    error => error.code === "forbidden"
  );
  await assert.rejects(
    harness.presets.register(preset({}, { id: "user-someoneelse:desk" }), { persist: true }),
    error => error.code === "forbidden"
  );
});

test("duplicate session registration rejects until explicitly removed", async () => {
  const harness = createHarness();
  const body = preset({ background: { color: literalColor("#202020") } }, { id: "example-module:once" });
  await harness.presets.register(body);
  await assert.rejects(
    harness.presets.register(body),
    error => error.code === "invalid"
  );
  assert.equal(await harness.presets.remove("example-module:once"), true);
  const reRegistered = await harness.presets.register(body);
  assert.deepEqual(reRegistered, harness.presets.get("example-module:once"));
});

test("note presets persist a validated top-level creationTypeId and read it back", async () => {
  const harness = createHarness({ isCreationType: id => id === "document" });
  const id = personalPresetId("u1", "desk-doc");
  const body = {
    ...preset({ note: { material: { font: "serif" } } }, { id, label: "Desk document" }),
    creationTypeId: "document"
  };

  const registered = await harness.presets.register(body, { persist: true });
  assert.equal(registered.creationTypeId, "document");
  assert.equal(Object.hasOwn(registered.values.note, "creationTypeId"), false,
    "creation metadata never enters appearance values");

  const library = harness.adapter.readLibrary();
  assert.equal(library.presets.length, 1);
  assert.equal(library.presets[0].creationTypeId, "document");
  assert.equal(harness.presets.get(id).creationTypeId, "document");
  assert.equal(harness.presets.list().find(entry => entry.id === id).creationTypeId, "document");
});

test("invalid creationTypeId values and missing note values reject", async () => {
  for (const creationTypeId of [
    "Document", "bad id", "bad/id", "../bad", "<script>", "a".repeat(81), 42, null
  ]) {
    const harness = createHarness();
    await assert.rejects(
      harness.presets.register({
        ...preset({ note: { material: { font: "serif" } } }, { id: "example-module:bad" }),
        creationTypeId
      }),
      error => error.code === "invalid" && error.path === "preset.creationTypeId",
      String(creationTypeId)
    );
  }

  const harness = createHarness();
  await assert.rejects(
    harness.presets.register({
      ...preset({ background: { color: literalColor("#202020") } }, { id: "example-module:no-note" }),
      creationTypeId: "document"
    }),
    error => error.code === "invalid" && error.path === "preset.creationTypeId"
  );
  await assert.rejects(
    harness.presets.register({
      ...preset({}, { id: "example-module:empty" }),
      creationTypeId: "document"
    }),
    error => error.code === "invalid" && error.path === "preset.creationTypeId"
  );
});

test("older presets without creationTypeId remain valid and unchanged", async () => {
  const harness = createHarness();
  const raw = preset({ note: { material: { font: "serif" } } }, { id: "example-module:old" });
  const registered = await harness.presets.register(raw);
  assert.equal(Object.hasOwn(registered, "creationTypeId"), false);
  assert.deepEqual(registered, raw);
  assert.equal(Object.hasOwn(harness.presets.get("example-module:old"), "creationTypeId"), false);
});

test("creation type gating applies only to new registrations, not older library reads", async () => {
  const legacy = {
    ...preset({ note: { material: { font: "serif" } } }, { id: "user-u1:legacy", label: "Legacy" }),
    creationTypeId: "retired-provider"
  };
  const harness = createHarness({
    isCreationType: id => id === "document",
    library: { version: 1, users: { u1: { revision: 1, presets: [legacy], palettes: [] } } }
  });

  assert.equal(harness.presets.get("user-u1:legacy").creationTypeId, "retired-provider");
  assert.equal(
    harness.presets.list().find(entry => entry.id === "user-u1:legacy").creationTypeId,
    "retired-provider"
  );

  await assert.rejects(
    harness.presets.register({
      ...preset({ note: { material: { font: "serif" } } }, { id: "example-module:new" }),
      creationTypeId: "retired-provider"
    }),
    error => error.code === "invalid" && error.path === "preset.creationTypeId"
  );

  const accepted = await harness.presets.register({
    ...preset({ note: { material: { font: "serif" } } }, { id: "example-module:new" }),
    creationTypeId: "document"
  });
  assert.equal(accepted.creationTypeId, "document");
});

test("creationEntries.has() can gate new registrations", async () => {
  const harness = createHarness({
    creationEntries: { has: id => id === "blank" }
  });
  await assert.rejects(
    harness.presets.register({
      ...preset({ note: { material: { font: "serif" } } }, { id: "example-module:profile" }),
      creationTypeId: "profile"
    }),
    error => error.code === "invalid" && error.path === "preset.creationTypeId"
  );
  const accepted = await harness.presets.register({
    ...preset({ note: { material: { font: "serif" } } }, { id: "example-module:blank" }),
    creationTypeId: "blank"
  });
  assert.equal(accepted.creationTypeId, "blank");
});

test("applying a preset ignores creationTypeId metadata", async () => {
  const harness = createHarness();
  const body = {
    ...preset({ note: { material: { font: "serif" } } }, { id: "example-module:meta" }),
    creationTypeId: "document"
  };
  const receipt = await harness.presets.apply({
    preset: body,
    destinations: { note: { target: SHARED_NOTE } },
    expectedRevisions: [{ target: SHARED_NOTE, revision: 0 }]
  });
  assert.equal(receipt.ok, true);
  const record = harness.records.get(canonicalTarget(SHARED_NOTE));
  assert.deepEqual(record.values.note, { material: { font: "serif" } });
  assert.equal(Object.hasOwn(record.values, "creationTypeId"), false);
  assert.equal(Object.hasOwn(record.values.note, "creationTypeId"), false);
});

test("a preset with no expected revision applies again without a stale precondition", async () => {
  const harness = createHarness();
  const source = preset({ background: { color: literalColor("#334455") } });
  const first = await harness.presets.apply({
    preset: source, destinations: { background: { target: VIEWER } }
  });
  assert.equal(first.ok, true);
  const second = await harness.presets.apply({
    preset: preset({ background: { color: literalColor("#556677") } }),
    destinations: { background: { target: VIEWER } }
  });
  assert.equal(second.ok, true, second.error?.message);
  assert.equal(harness.state.preferences.users.u1.values.personalBackground.color.value,
    "#556677");
});

test("an interface-only viewer preset also stops following the GM", async () => {
  const harness = createHarness({
    preferences: {
      version: 1,
      users: {
        u1: {
          version: 1, revision: 1,
          values: { followGM: true },
          lastWrite: null
        }
      }
    }
  });
  const receipt = await harness.presets.apply({
    preset: preset({ interface: { mode: "dark" } }),
    destinations: { interface: { target: VIEWER } }
  });
  assert.equal(receipt.ok, true, receipt.error?.message);
  assert.equal(harness.state.preferences.users.u1.values.followGM, false);
  assert.equal(harness.state.preferences.users.u1.values.interface.mode, "dark");
});
