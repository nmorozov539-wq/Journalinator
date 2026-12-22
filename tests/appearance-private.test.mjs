import { makeNoteOnTestBoard } from "./board-fixtures.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";

const owner = makeUser("AppearanceOwner01", { name: "Owner" });
const gm = makeUser("AppearanceGM000001", { isGM: true, name: "GM" });
const env = installFoundry({ user: owner, users: [owner, gm] });

const { createPrivateAdapter } = await import("../scripts/appearance/adapters/private.mjs");
const { PrivateEditCoordinator, LEASE_MS, persistPrivateWorkspace } =
  await import("../scripts/private/private-session.mjs");

let requestSeq = 0;

function clone(value) {
  return structuredClone(value);
}

class MemoryStorage {
  constructor() {
    this.map = new Map();
  }
  getItem(key) {
    return this.map.has(key) ? this.map.get(key) : null;
  }
  setItem(key, value) {
    this.map.set(key, String(value));
  }
  removeItem(key) {
    this.map.delete(key);
  }
  get length() {
    return this.map.size;
  }
  key(index) {
    return [...this.map.keys()][index] ?? null;
  }
}

function makeNote(id, body, overrides = {}) {
  return {
    id,
    body,
    revision: 7,
    layout: "plain",
    skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 42 },
    template: null,
    attachment: {
      mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "brass"
    },
    links: [],
    authorId: owner.id,
    createdAt: 1000,
    updatedAt: 2000,
    schemaVersion: 2,
    deleted: null,
    lastSave: {
      requestId: "save-1", clientSessionId: "client", sequence: 1,
      revision: 7, bodyHash: "body-hash-7", at: 1500, eventIds: ["event-1"]
    },
    appearance: null,
    ...overrides
  };
}

function makeWorkspace() {
  const source = makeNote("note-1", "# UltraSecretBody\n\nPrivate body text");
  const target = makeNote("note-2", "# Target note\n\nOther private body", {
    revision: 3, createdAt: 1100, updatedAt: 1200, lastSave: null
  });
  source.links = [{
    id: "link-1",
    targetId: target.id,
    label: "",
    direction: "one",
    color: "link1",
    lineStyle: "solid",
    origin: "drawn",
    edited: false,
    createdBy: owner.id,
    sourceAnchorId: "main",
    targetAnchorId: "main",
    sourcePinRef: "",
    targetPinRef: "",
    routeAnchors: [{ noteId: target.id, anchorId: "main" }],
    material: "linen",
    thickness: 2.6,
    slack: 0.09,
    pattern: "continuous",
    ends: "standard",
    secondaryColor: "link2",
    sourceSide: "right",
    targetSide: "left",
    sourcePoint: { x: 1, y: 0.5 },
    targetPoint: { x: 0, y: 0.5 },
    appearance: null
  }];
  const card = (x, y) => ({
    x,
    y,
    sizing: { mode: "auto", width: null, minHeight: null },
    autoSizeOrigin: { x, y },
    rotation: 2,
    ports: ["right"],
    anchors: {
      main: { kind: "main", x: 0.5, y: 0, createdBy: owner.id },
      "minor-a": { kind: "minor", x: 0.2, y: 0.4, createdBy: owner.id, appearance: null }
    }
  });
  return {
    format: 3,
    notes: { [source.id]: source, [target.id]: target },
    layout: {
      appearance: null,
      cards: { [source.id]: card(10, 20), [target.id]: card(400, 20) },
      labels: {},
      pins: { "pin-1": { noteId: "", x: 700, y: 300, isDefault: false, appearance: null } },
      pinLinks: {
        "pin-link-1": {
          source: "n:note-1:main",
          target: "p:pin-1",
          style: "thread",
          color: "link1",
          appearance: null
        }
      },
      viewport: null
    },
    trash: [],
    history: { "note-1": [{ id: "snapshot-1", body: "# Old body", revision: 6, at: 900, authorId: owner.id }] }
  };
}

function makePage({
  id = "workspace-page-1",
  workspace = makeWorkspace(),
  ownerUserId = owner.id,
  state = "active",
  ownership
} = {}) {
  const privateFlags = {
    ownerUserId,
    pendingOwnerUserId: null,
    state,
    rev: 0,
    workspace: JSON.stringify(workspace)
  };
  return {
    id,
    type: "text",
    flags: { "fvtt-journalinator": { private: privateFlags } },
    privateFlags,
    ownership: ownership ?? (ownerUserId ? { [ownerUserId]: 3 } : {})
  };
}

function makeStore() {
  const store = {
    saves: [],
    flags(page) {
      return page?.privateFlags ?? {};
    },
    inspectWorkspace(page) {
      const flags = page?.privateFlags;
      if (!flags || typeof flags.workspace !== "string") {
        return { ok: false, reason: "invalid-workspace", format: null, rev: 0, workspace: null };
      }
      let workspace;
      try {
        workspace = JSON.parse(flags.workspace);
      } catch {
        return { ok: false, reason: "invalid-workspace", format: null, rev: flags.rev ?? 0, workspace: null };
      }
      if (workspace?.format !== 3) {
        return { ok: false, reason: "legacy-format", format: workspace?.format ?? null, rev: flags.rev ?? 0, workspace: null };
      }
      return { ok: true, workspace: clone(workspace), rev: flags.rev ?? 0, format: 3 };
    },
    async save(page, workspace, expectedRev) {
      if (!Number.isInteger(expectedRev) || expectedRev < 0) {
        throw new TypeError("privateStore.save received an unguarded expectedRev");
      }
      store.saves.push({ pageId: page.id, expectedRev });
      if (expectedRev !== (page.privateFlags.rev ?? 0)) {
        throw new Error("another session changed this private workspace");
      }
      page.privateFlags.workspace = JSON.stringify(workspace);
      page.privateFlags.rev = expectedRev + 1;
      return { workspace: clone(workspace), rev: page.privateFlags.rev };
    }
  };
  return store;
}

function workspaceOf(page) {
  return JSON.parse(page.privateFlags.workspace);
}

/** Structural snapshot that ignores only optional appearance envelopes. */
function withoutAppearance(value) {
  if (Array.isArray(value)) return value.map(withoutAppearance);
  if (value && typeof value === "object") {
    const clean = {};
    for (const [key, child] of Object.entries(value)) {
      if (key === "appearance") continue;
      clean[key] = withoutAppearance(child);
    }
    return clean;
  }
  return value;
}

function makeCoordinator(page, {
  userId = owner.id, noteId = "note-1", storage = new MemoryStorage()
} = {}) {
  let now = 10_000;
  const timers = {
    setTimeout() { return 1; },
    clearTimeout() {}
  };
  const coordinator = new PrivateEditCoordinator({
    worldId: "test-world",
    userId,
    workspacePageId: page.id,
    noteId,
    storage,
    now: () => now,
    timers,
    sessionId: `appearance-session-${noteId}`,
    broadcast: { postMessage() {}, addEventListener() {}, removeEventListener() {}, close() {} }
  });
  return { coordinator, storage, setNow: value => { now = value; } };
}

function makeAdapter({
  page, store, actorId = owner.id, isGM = false, coordinator = null, workspaceProvider = null
} = {}) {
  return createPrivateAdapter({
    getWorkspacePage: id => (id === page.id ? page : null),
    getWorkspace: id => {
      if (id !== page.id) return null;
      if (typeof workspaceProvider === "function") return workspaceProvider();
      return workspaceOf(page);
    },
    currentUserId: () => actorId,
    isGM: () => isGM,
    randomID: () => `appearance-request-${++requestSeq}`,
    privateStore: store,
    coordinator
  });
}

function backgroundPatch(color = "#112233") {
  return {
    set: {
      background: {
        definitionId: "journalinator:background-stylized",
        color: { type: "literal", value: color }
      }
    },
    unset: []
  };
}

function notePatch(font = "serif") {
  return { set: { note: { material: { font } } }, unset: [] };
}

const backgroundTarget = workspaceId => ({ kind: "private-background", workspaceId });

test("unchanged stored workspace strings reuse one normalized read while ownership and revisions recheck", () => {
  const store = makeStore();
  let inspections = 0;
  const originalInspect = store.inspectWorkspace;
  store.inspectWorkspace = function inspected(...args) {
    inspections += 1;
    return originalInspect.apply(this, args);
  };
  const page = makePage();
  const adapter = makeAdapter({ page, store });
  const target = backgroundTarget(page.id);

  const first = adapter.read(target);
  const second = adapter.read(target);
  assert.deepEqual(second, first);
  assert.equal(inspections, 1, "the unchanged stored workspace string is normalized once");

  const plan = adapter.plan(target, {
    expectedWorkspaceRevision: 0, expectedRevision: 0, patch: backgroundPatch()
  });
  assert.equal(plan.ok, true);
  assert.equal(inspections, 1, "planning reuses the same unchanged normalized workspace");

  const denied = makeAdapter({ page, store, actorId: gm.id }).read(target);
  assert.equal(denied.stored, null);
  assert.equal(denied.revision, 0);
  assert.ok(denied.diagnostics.length > 0);
  assert.equal(inspections, 1, "ownership is rechecked before a cached normalized read is exposed");

  const changed = workspaceOf(page);
  changed.layout.appearance = {
    version: 1, revision: 2,
    values: { background: { color: { type: "literal", value: "#abcdef" } } },
    lastWrite: null
  };
  page.privateFlags.workspace = JSON.stringify(changed);
  page.privateFlags.rev = 1;
  const after = adapter.read(target);
  assert.equal(after.revision, 2);
  assert.equal(after.workspaceRevision, 1);
  assert.equal(inspections, 2, "a changed stored string or revision misses the normalized cache");
});

test("mutable stored workspace objects are inspected fresh instead of cached by reference", () => {
  const page = makePage();
  const workspace = workspaceOf(page);
  page.privateFlags.workspace = workspace;
  let inspections = 0;
  const store = {
    saves: [],
    flags: current => current.privateFlags,
    inspectWorkspace(current) {
      inspections += 1;
      return {
        ok: true, workspace: structuredClone(current.privateFlags.workspace),
        rev: current.privateFlags.rev ?? 0, format: 3
      };
    }
  };
  const adapter = makeAdapter({ page, store });
  const target = backgroundTarget(page.id);
  const first = adapter.read(target);
  assert.equal(first.revision, 0);

  workspace.layout.appearance = {
    version: 1, revision: 3,
    values: { background: { color: { type: "literal", value: "#654321" } } },
    lastWrite: null
  };
  const second = adapter.read(target);
  assert.equal(second.revision, 3, "an in-place raw workspace mutation is observed");
  assert.equal(inspections, 2, "raw workspace objects are never cached by reference");
});

test("private adapter requires the active owner even when the actor is a GM", async () => {
  const store = makeStore();
  const page = makePage();
  const target = backgroundTarget(page.id);
  const adapter = makeAdapter({ page, store, actorId: gm.id, isGM: true });

  const read = adapter.read(target);
  assert.equal(read.stored, null);
  assert.equal(read.revision, 0);
  assert.equal(JSON.stringify(read).includes("UltraSecretBody"), false);

  const plan = adapter.plan(target, {
    expectedWorkspaceRevision: 0, expectedRevision: 0, patch: backgroundPatch()
  });
  assert.equal(plan.ok, false);
  assert.equal(plan.error.code, "forbidden");

  const applied = await adapter.apply(target, {
    expectedWorkspaceRevision: 0, expectedRevision: 0, patch: backgroundPatch()
  });
  assert.equal(applied.ok, false);
  assert.equal(applied.error.code, "forbidden");
  assert.equal(store.saves.length, 0);
  assert.equal(JSON.stringify(applied).includes("UltraSecretBody"), false);

  const pending = makePage({ id: "pending-page", state: "pending" });
  const pendingAdapter = makeAdapter({ page: pending, store });
  const pendingApply = await pendingAdapter.apply(backgroundTarget(pending.id), {
    expectedWorkspaceRevision: 0, expectedRevision: 0, patch: backgroundPatch()
  });
  assert.equal(pendingApply.error.code, "forbidden");
  assert.equal(store.saves.length, 0);

  const noAccess = makePage({ id: "no-access-page", ownership: {} });
  const noAccessAdapter = makeAdapter({ page: noAccess, store });
  const noAccessApply = await noAccessAdapter.apply(backgroundTarget(noAccess.id), {
    expectedWorkspaceRevision: 0, expectedRevision: 0, patch: backgroundPatch()
  });
  assert.equal(noAccessApply.error.code, "forbidden");
  assert.equal(store.saves.length, 0);
});

test("private background writes increment only the appearance envelope and workspace rev", async () => {
  const store = makeStore();
  const page = makePage();
  const before = workspaceOf(page);
  const adapter = makeAdapter({ page, store });
  const target = backgroundTarget(page.id);

  const plan = adapter.plan(target, {
    expectedWorkspaceRevision: 0, expectedRevision: 0, patch: backgroundPatch()
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.noop, false);
  assert.equal(plan.expectedWorkspaceRevision, 0);
  assert.ok(plan.changes.some(change => change.path === "/background/color/value"));

  const applied = await adapter.apply(target, {
    expectedWorkspaceRevision: 0, expectedRevision: 0, patch: backgroundPatch()
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.changed, true);
  assert.equal(applied.revision, 1);
  assert.equal(page.privateFlags.rev, 1);
  assert.equal(store.saves[0].expectedRev, 0);

  const after = workspaceOf(page);
  assert.deepEqual(after.layout.appearance.values.background.color, {
    type: "literal", value: "#112233"
  });
  assert.equal(after.layout.appearance.revision, 1);
  assert.equal(after.notes["note-1"].body, before.notes["note-1"].body);
  assert.equal(after.notes["note-1"].revision, before.notes["note-1"].revision);
  assert.deepEqual(after.notes["note-1"].lastSave, before.notes["note-1"].lastSave);
  assert.deepEqual(after.notes["note-1"].links, before.notes["note-1"].links);
  assert.deepEqual(after.layout.cards, before.layout.cards);
  assert.deepEqual(after.layout.pins, before.layout.pins);
  assert.deepEqual(after.layout.pinLinks, before.layout.pinLinks);
  assert.deepEqual(after.history, before.history);

  const read = adapter.read(target);
  assert.equal(read.revision, 1);
  assert.equal(read.stored.background.color.value, "#112233");
});

test("private note appearance requires a local lease and never edits body identity", async () => {
  const store = makeStore();
  const page = makePage();
  const before = workspaceOf(page);
  const { coordinator, storage } = makeCoordinator(page);
  assert.equal(coordinator.acquire().ok, true);
  const adapter = makeAdapter({ page, store, coordinator });
  const target = { kind: "note", board: "private", workspaceId: page.id, noteId: "note-1" };

  const plan = adapter.plan(target, {
    expectedWorkspaceRevision: 0, expectedRevision: 0, patch: notePatch("serif")
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.noop, false);

  const applied = await adapter.apply(target, {
    expectedWorkspaceRevision: 0, expectedRevision: 0, patch: notePatch("serif")
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.changed, true);
  assert.equal(applied.revision, 1);
  assert.equal(page.privateFlags.rev, 1);
  assert.equal(store.saves[0].expectedRev, 0);

  const after = workspaceOf(page);
  const note = after.notes["note-1"];
  assert.equal(note.appearance.values.note.material.font, "serif");
  assert.equal(note.appearance.revision, 1);
  assert.equal(note.body, before.notes["note-1"].body);
  assert.equal(note.revision, before.notes["note-1"].revision);
  assert.equal(note.lastSave.bodyHash, before.notes["note-1"].lastSave.bodyHash);
  assert.deepEqual(note.lastSave, before.notes["note-1"].lastSave);
  assert.notEqual(note.updatedAt, before.notes["note-1"].updatedAt);
  assert.deepEqual(after.history, before.history);
  assert.deepEqual(after.layout.cards, before.layout.cards);
  assert.deepEqual(note.links, before.notes["note-1"].links);

  const noop = await adapter.apply(target, {
    expectedWorkspaceRevision: 1, expectedRevision: 1, patch: notePatch("serif")
  });
  assert.equal(noop.ok, true);
  assert.equal(noop.changed, false);
  assert.equal(page.privateFlags.rev, 1);
  assert.equal(store.saves.length, 1);
  assert.equal(workspaceOf(page).notes["note-1"].updatedAt, note.updatedAt);

  coordinator.release();
  assert.ok(storage.length >= 0);
  const rejected = await adapter.apply(target, {
    expectedWorkspaceRevision: 1, expectedRevision: 1, patch: notePatch("display")
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, "leaseLost");
  assert.equal(store.saves.length, 1);
});

test("coordinator applyAppearance rejects a deleted note without writing", async () => {
  const store = makeStore();
  const page = makePage();
  const workspace = workspaceOf(page);
  workspace.notes["note-1"].deleted = { at: 5000, by: owner.id, undoId: "undo-1" };
  page.privateFlags.workspace = JSON.stringify(workspace);
  const { coordinator } = makeCoordinator(page);
  assert.equal(coordinator.acquire().ok, true);
  const target = { kind: "note", board: "private", workspaceId: page.id, noteId: "note-1" };

  const reply = await coordinator.applyAppearance({
    target,
    page,
    privateStore: store,
    patch: notePatch(),
    expectedRevision: 0,
    expectedWorkspaceRevision: 0
  });
  assert.equal(reply.type, "appearanceRejected");
  assert.equal(reply.reason, "trashed");
  assert.equal(store.saves.length, 0);
  coordinator.release();
});

test("stale workspace revision and missing expectedWorkspaceRevision never write", async () => {
  const store = makeStore();
  const page = makePage();
  const adapter = makeAdapter({ page, store });
  const target = backgroundTarget(page.id);

  const stale = await adapter.apply(target, {
    expectedWorkspaceRevision: 9, expectedRevision: 0, patch: backgroundPatch()
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, "staleRevision");
  assert.equal(store.saves.length, 0);

  const missing = await adapter.apply(target, {
    expectedRevision: 0, patch: backgroundPatch()
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "invalid");
  assert.equal(missing.error.path, "expectedWorkspaceRevision");
  assert.equal(store.saves.length, 0);

  await assert.rejects(
    persistPrivateWorkspace({
      page,
      workspace: workspaceOf(page),
      privateStore: store,
      expectedRev: null,
      mutator() {}
    }),
    /expectedRev/
  );
  assert.equal(store.saves.length, 0);
});

test("simultaneous local API applies for one workspace serialize and conflict", async () => {
  const store = makeStore();
  const page = makePage();
  const adapter = makeAdapter({ page, store });
  const target = backgroundTarget(page.id);

  const results = await Promise.all([
    adapter.apply(target, {
      expectedWorkspaceRevision: 0, expectedRevision: 0, patch: backgroundPatch("#224466")
    }),
    adapter.apply(target, {
      expectedWorkspaceRevision: 0, expectedRevision: 0, patch: backgroundPatch("#446688")
    })
  ]);

  assert.equal(results.filter(result => result.ok).length, 1);
  assert.equal(results.filter(result => result.error?.code === "staleRevision").length, 1);
  assert.equal(store.saves.length, 1);
  assert.equal(store.saves[0].expectedRev, 0);
  assert.equal(page.privateFlags.rev, 1);
  assert.equal(workspaceOf(page).layout.appearance.values.background.color.value,
    results.find(result => result.ok) ? "#224466" : "#446688");
});

test("repeating the most recent confirmed request is acknowledged without a second write", async () => {
  const backgroundStore = makeStore();
  const backgroundPage = makePage({ id: "retry-background-page" });
  const backgroundAdapter = makeAdapter({ page: backgroundPage, store: backgroundStore });
  const background = backgroundTarget(backgroundPage.id);
  const backgroundRequest = {
    requestId: "background-retry-1",
    expectedWorkspaceRevision: 0,
    expectedRevision: 0,
    patch: backgroundPatch()
  };
  const firstBackground = await backgroundAdapter.apply(background, backgroundRequest);
  assert.equal(firstBackground.ok, true);
  assert.equal(firstBackground.changed, true);
  const retriedBackground = await backgroundAdapter.apply(background, backgroundRequest);
  assert.equal(retriedBackground.ok, true);
  assert.equal(retriedBackground.changed, false);
  assert.equal(retriedBackground.revision, 1);
  assert.equal(backgroundStore.saves.length, 1);
  assert.equal(backgroundPage.privateFlags.rev, 1);

  const noteStore = makeStore();
  const notePage = makePage({ id: "retry-note-page" });
  const { coordinator } = makeCoordinator(notePage);
  assert.equal(coordinator.acquire().ok, true);
  const noteAdapter = makeAdapter({ page: notePage, store: noteStore, coordinator });
  const noteTarget = {
    kind: "note", board: "private", workspaceId: notePage.id, noteId: "note-1"
  };
  const noteRequest = {
    requestId: "note-retry-1",
    expectedWorkspaceRevision: 0,
    expectedRevision: 0,
    patch: notePatch()
  };
  const firstNote = await noteAdapter.apply(noteTarget, noteRequest);
  assert.equal(firstNote.ok, true);
  assert.equal(firstNote.changed, true);
  const retriedNote = await noteAdapter.apply(noteTarget, noteRequest);
  assert.equal(retriedNote.ok, true);
  assert.equal(retriedNote.changed, false);
  assert.equal(retriedNote.revision, 1);
  assert.equal(noteStore.saves.length, 1);
  assert.equal(notePage.privateFlags.rev, 1);
  coordinator.release();
});

test("unknown envelope versions are preserved but appearance edits are rejected", async () => {
  const store = makeStore();
  const page = makePage();
  const workspace = workspaceOf(page);
  workspace.layout.appearance = {
    version: 99,
    revision: 4,
    values: { background: { color: { type: "literal", value: "#abcdef" } } },
    futureField: { keep: true }
  };
  page.privateFlags.workspace = JSON.stringify(workspace);
  const adapter = makeAdapter({ page, store });
  const target = backgroundTarget(page.id);
  const original = page.privateFlags.workspace;

  const read = adapter.read(target);
  assert.equal(read.diagnostics.some(item => item.code === "unsupported-version"), true);

  const applied = await adapter.apply(target, {
    expectedWorkspaceRevision: 0, expectedRevision: 4, patch: backgroundPatch()
  });
  assert.equal(applied.ok, false);
  assert.equal(applied.error.code, "unsupported-version");
  assert.equal(store.saves.length, 0);
  assert.equal(page.privateFlags.workspace, original);
  assert.deepEqual(workspaceOf(page).layout.appearance.futureField, { keep: true });
});

test("all other private targets write their own envelope and keep geometry/endpoints", async () => {
  const cases = [
    {
      target: { kind: "note-link", board: "private", workspaceId: "page", noteId: "note-1", linkId: "link-1" },
      patch: { set: { link: { thickness: 3.4 } }, unset: [] },
      readEnvelope: workspace => workspace.notes["note-1"].links[0].appearance,
      category: "link"
    },
    {
      target: { kind: "pin-link", board: "private", workspaceId: "page", linkId: "pin-link-1" },
      patch: { set: { link: { pattern: "interrupted" } }, unset: [] },
      readEnvelope: workspace => workspace.layout.pinLinks["pin-link-1"].appearance,
      category: "link"
    },
    {
      target: { kind: "anchor-pin", board: "private", workspaceId: "page", noteId: "note-1", anchorId: "minor-a" },
      patch: { set: { pin: { definitionId: "journalinator:pin-brass" } }, unset: [] },
      readEnvelope: workspace => workspace.layout.cards["note-1"].anchors["minor-a"].appearance,
      category: "pin"
    },
    {
      target: { kind: "board-pin", board: "private", workspaceId: "page", pinId: "pin-1" },
      patch: { set: { pin: { definitionId: "journalinator:pin-enamel" } }, unset: [] },
      readEnvelope: workspace => workspace.layout.pins["pin-1"].appearance,
      category: "pin"
    }
  ];

  for (const [index, item] of cases.entries()) {
    const store = makeStore();
    const page = makePage({ id: `target-page-${index}` });
    const before = workspaceOf(page);
    const target = { ...item.target, workspaceId: page.id };
    const adapter = makeAdapter({ page, store });

    const applied = await adapter.apply(target, {
      expectedWorkspaceRevision: 0, expectedRevision: 0, patch: item.patch
    });
    assert.equal(applied.ok, true, `${target.kind} applied`);
    assert.equal(applied.changed, true, `${target.kind} changed`);
    assert.equal(applied.revision, 1, `${target.kind} envelope revision`);

    const after = workspaceOf(page);
    const envelope = item.readEnvelope(after);
    assert.equal(envelope.version, 1, `${target.kind} envelope version`);
    assert.equal(envelope.revision, 1, `${target.kind} stored revision`);
    assert.ok(envelope.values[item.category], `${target.kind} category value`);
    assert.deepEqual(withoutAppearance(after), withoutAppearance(before),
      `${target.kind} leaves body, revision, geometry and endpoints unchanged`);
    assert.equal(store.saves[0].expectedRev, 0);
  }
});

test("shared targets and missing private targets are denied without writing", async () => {
  const store = makeStore();
  const page = makePage();
  const adapter = makeAdapter({ page, store });

  const shared = await adapter.apply(
    { kind: "note", board: "shared", noteId: "note-1" },
    { expectedWorkspaceRevision: 0, expectedRevision: 0, patch: notePatch() }
  );
  assert.equal(shared.ok, false);
  assert.equal(shared.error.code, "invalid");

  const missing = await adapter.apply(
    backgroundTarget("no-such-workspace"),
    { expectedWorkspaceRevision: 0, expectedRevision: 0, patch: backgroundPatch() }
  );
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "missing-target");

  const missingNote = await adapter.apply(
    { kind: "note", board: "private", workspaceId: page.id, noteId: "absent" },
    { expectedWorkspaceRevision: 0, expectedRevision: 0, patch: notePatch() }
  );
  assert.equal(missingNote.ok, false);
  assert.equal(missingNote.error.code, "missing-target");
  assert.equal(store.saves.length, 0);
});

test("private reads and failures never publish private bodies or socket traffic", async () => {
  const store = makeStore();
  const page = makePage();
  const wrongUser = makeAdapter({ page, store, actorId: gm.id, isGM: true });
  const target = { kind: "note", board: "private", workspaceId: page.id, noteId: "note-1" };

  const read = wrongUser.read(target);
  const denied = await wrongUser.apply(target, {
    expectedWorkspaceRevision: 0, expectedRevision: 0, patch: notePatch()
  });

  for (const value of [read, denied]) {
    const text = JSON.stringify(value);
    assert.equal(text.includes("UltraSecretBody"), false);
    assert.equal(text.includes("Private body text"), false);
  }
  assert.equal(env.socketLog.length, 0);
  assert.equal(store.saves.length, 0);
});

test("applyGroup coalesces two note targets into one save and one workspace revision", async () => {
  const store = makeStore();
  const page = makePage({ id: "group-page-1" });
  const before = workspaceOf(page);
  const first = makeCoordinator(page, { noteId: "note-1" });
  const second = makeCoordinator(page, { noteId: "note-2" });
  assert.equal(first.coordinator.acquire().ok, true);
  assert.equal(second.coordinator.acquire().ok, true);
  const coordinators = new Map([
    ["note-1", first.coordinator],
    ["note-2", second.coordinator]
  ]);
  const adapter = makeAdapter({
    page,
    store,
    coordinator: (workspaceId, noteId) => (workspaceId === page.id ? coordinators.get(noteId) : null)
  });
  const group = {
    key: `private:${page.id}`,
    aggregate: "private-workspace",
    writes: [
      {
        target: { kind: "note", board: "private", workspaceId: page.id, noteId: "note-1" },
        patch: notePatch("serif"),
        expectedRevision: 0,
        expectedWorkspaceRevision: 0
      },
      {
        target: { kind: "note", board: "private", workspaceId: page.id, noteId: "note-2" },
        patch: { set: { note: { material: { font: "display" } } }, unset: [] },
        expectedRevision: 0,
        expectedWorkspaceRevision: 0
      }
    ]
  };

  const result = await adapter.applyGroup(group, { requestId: "group-request-1" });
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.equal(result.workspaceRev, 1);
  assert.equal(store.saves.length, 1);
  assert.equal(store.saves[0].expectedRev, 0);
  assert.equal(page.privateFlags.rev, 1);

  const after = workspaceOf(page);
  assert.equal(after.notes["note-1"].appearance.version, 1);
  assert.equal(after.notes["note-1"].appearance.revision, 1);
  assert.equal(after.notes["note-1"].appearance.values.note.material.font, "serif");
  assert.equal(after.notes["note-2"].appearance.version, 1);
  assert.equal(after.notes["note-2"].appearance.revision, 1);
  assert.equal(after.notes["note-2"].appearance.values.note.material.font, "display");
  for (const noteId of ["note-1", "note-2"]) {
    assert.equal(after.notes[noteId].body, before.notes[noteId].body);
    assert.equal(after.notes[noteId].revision, before.notes[noteId].revision);
    assert.deepEqual(after.notes[noteId].lastSave, before.notes[noteId].lastSave);
    assert.notEqual(after.notes[noteId].updatedAt, before.notes[noteId].updatedAt);
  }
  assert.deepEqual(after.layout.cards, before.layout.cards);
  assert.deepEqual(after.notes["note-1"].links, before.notes["note-1"].links);
  assert.deepEqual(after.history, before.history);
  first.coordinator.release();
  second.coordinator.release();
});

test("applyGroup writes nothing when a later target is stale or forbidden", async () => {
  // Stale second envelope: the whole group must abort before one save.
  {
    const store = makeStore();
    const page = makePage({ id: "group-stale-page" });
    const workspace = workspaceOf(page);
    workspace.notes["note-2"].appearance = {
      version: 1,
      revision: 3,
      values: { note: { material: { font: "serif" } } },
      lastWrite: null
    };
    page.privateFlags.workspace = JSON.stringify(workspace);
    const before = workspaceOf(page);
    const first = makeCoordinator(page, { noteId: "note-1" });
    const second = makeCoordinator(page, { noteId: "note-2" });
    assert.equal(first.coordinator.acquire().ok, true);
    assert.equal(second.coordinator.acquire().ok, true);
    const coordinators = new Map([
      ["note-1", first.coordinator],
      ["note-2", second.coordinator]
    ]);
    const adapter = makeAdapter({
      page,
      store,
      coordinator: (workspaceId, noteId) => (workspaceId === page.id ? coordinators.get(noteId) : null)
    });
    const group = {
      key: `private:${page.id}`,
      aggregate: "private-workspace",
      writes: [
        {
          target: { kind: "note", board: "private", workspaceId: page.id, noteId: "note-1" },
          patch: notePatch("serif"),
          expectedRevision: 0,
          expectedWorkspaceRevision: 0
        },
        {
          target: { kind: "note", board: "private", workspaceId: page.id, noteId: "note-2" },
          patch: { set: { note: { material: { font: "display" } } }, unset: [] },
          expectedRevision: 0,
          expectedWorkspaceRevision: 0
        }
      ]
    };

    const result = await adapter.applyGroup(group);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "staleRevision");
    assert.equal(store.saves.length, 0);
    assert.equal(page.privateFlags.rev, 0);
    assert.deepEqual(workspaceOf(page), before);
    first.coordinator.release();
    second.coordinator.release();
  }

  // Forbidden second lease: a coordinator belonging to another user also writes nothing.
  {
    const store = makeStore();
    const page = makePage({ id: "group-forbidden-page" });
    const before = workspaceOf(page);
    const first = makeCoordinator(page, { noteId: "note-1" });
    const second = makeCoordinator(page, { noteId: "note-2", userId: gm.id });
    assert.equal(first.coordinator.acquire().ok, true);
    assert.equal(second.coordinator.acquire().ok, true);
    const coordinators = new Map([
      ["note-1", first.coordinator],
      ["note-2", second.coordinator]
    ]);
    const adapter = makeAdapter({
      page,
      store,
      coordinator: (workspaceId, noteId) => (workspaceId === page.id ? coordinators.get(noteId) : null)
    });
    const group = {
      key: `private:${page.id}`,
      aggregate: "private-workspace",
      writes: [
        {
          target: { kind: "note", board: "private", workspaceId: page.id, noteId: "note-1" },
          patch: notePatch("serif"),
          expectedRevision: 0,
          expectedWorkspaceRevision: 0
        },
        {
          target: { kind: "note", board: "private", workspaceId: page.id, noteId: "note-2" },
          patch: { set: { note: { material: { font: "display" } } }, unset: [] },
          expectedRevision: 0,
          expectedWorkspaceRevision: 0
        }
      ]
    };

    const result = await adapter.applyGroup(group);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "forbidden");
    assert.equal(store.saves.length, 0);
    assert.equal(page.privateFlags.rev, 0);
    assert.deepEqual(workspaceOf(page), before);
    first.coordinator.release();
    second.coordinator.release();
  }
});

test("real privateStore round-trip preserves the appearance envelope and body identity", async () => {
  await makeContainers(env);
  const { privateStore } = await import("../scripts/store/private-store.mjs");
  const user = makeUser("RealStoreOwner01", { name: "Real owner" });
  game.user = user;
  const page = await privateStore.createFor(user);
  const workspace = privateStore.read(page);
  const made = makeNoteOnTestBoard(privateStore, {
    body: "# Real body\n\nReal private text",
    noteId: "RealPrivateNote01",
    cards: {}
  });
  workspace.notes[made.note.id] = made.note;
  workspace.layout.cards[made.note.id] = made.card;
  await privateStore.save(page, workspace, 0);

  const { coordinator } = makeCoordinator(page, { userId: user.id, noteId: made.note.id });
  assert.equal(coordinator.acquire().ok, true);
  const adapter = makeAdapter({
    page,
    store: privateStore,
    actorId: user.id,
    coordinator,
    workspaceProvider: () => privateStore.read(page)
  });
  const target = {
    kind: "note", board: "private", workspaceId: page.id, noteId: made.note.id
  };

  const applied = await adapter.apply(target, {
    expectedWorkspaceRevision: 1, expectedRevision: 0, patch: notePatch("serif")
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.changed, true);
  assert.equal(applied.revision, 1);

  const stored = privateStore.read(page).notes[made.note.id];
  assert.equal(stored.appearance.version, 1);
  assert.equal(stored.appearance.revision, 1);
  assert.equal(stored.appearance.values.note.material.font, "serif");
  assert.equal(stored.body, "# Real body\n\nReal private text");
  assert.equal(stored.revision, 0);
  assert.equal(stored.lastSave, null);
  assert.deepEqual(privateStore.read(page).history, {});
  coordinator.release();
});

test("lease expiry is a loss for coordinator appearance writes", async () => {
  const store = makeStore();
  const page = makePage();
  const { coordinator, setNow } = makeCoordinator(page);
  assert.equal(coordinator.acquire().ok, true);
  const adapter = makeAdapter({ page, store, coordinator });
  const target = { kind: "note", board: "private", workspaceId: page.id, noteId: "note-1" };

  setNow(10_000 + LEASE_MS + 1);
  const result = await adapter.apply(target, {
    expectedWorkspaceRevision: 0, expectedRevision: 0, patch: notePatch()
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "leaseLost");
  assert.equal(store.saves.length, 0);
});

test("private coordinator applyAppearance treats a null expected revision as unconditional", async () => {
  const store = makeStore();
  const page = makePage();
  const workspace = workspaceOf(page);
  workspace.notes["note-1"].appearance = {
    version: 1,
    revision: 3,
    values: { note: { rendererId: "journalinator:plain" } },
    lastWrite: null
  };
  page.privateFlags.workspace = JSON.stringify(workspace);
  const { coordinator } = makeCoordinator(page);
  assert.equal(coordinator.acquire().ok, true);
  const reply = await coordinator.applyAppearance({
    target: { kind: "note", board: "private", workspaceId: page.id, noteId: "note-1" },
    page,
    privateStore: store,
    patch: notePatch("display"),
    expectedRevision: null,
    expectedWorkspaceRevision: 0
  });
  assert.equal(reply.type, "appearanceApplied", reply.reason);
  assert.equal(reply.revision, 4);
  coordinator.release();
  coordinator.dispose();
});
