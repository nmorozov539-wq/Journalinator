import { test } from "node:test";
import assert from "node:assert/strict";
import {
  installFoundry, makeUser, JournalEntryPage, FakePage
} from "./fake-foundry.mjs";
import { MODULE_ID } from "../scripts/store/write-mode.mjs";
import {
  readDirectSharedPages, resolveDirectPageFromRead
} from "../scripts/socket/direct-page-read.mjs";
import { readFreshLayoutSnapshot } from "../scripts/socket/direct-board-guard.mjs";
import { readFreshClipboardSnapshot } from "../scripts/socket/direct-clipboard-guard.mjs";
import { clearDirectHistory, replayDirectHistory } from "../scripts/direct-history.mjs";
import { createDirectFixture } from "./perf/direct-fixture.mjs";

const NOTE_TYPE = `${MODULE_ID}.note`;
const LAYOUT_TYPE = `${MODULE_ID}.layout`;
const ACTIVITY_TYPE = `${MODULE_ID}.activity`;

function makeSharedWorld() {
  const gm = makeUser("ReadGM0000000001", { isGM: true, name: "GM" });
  const alice = makeUser("ReadAlice0000001", { name: "Alice" });
  const env = installFoundry({ user: alice, users: [gm, alice] });
  return {
    env, gm, alice,
    shared: { id: "ReadShared000001", pages: new Map() }
  };
}

function pageSource(id, type, {
  name = `page-${id}`, flags = {}, ownership = {}, system = {}
} = {}) {
  return { _id: id, name, type, ownership, flags, system };
}

function livePage(shared, source) {
  const page = new FakePage(structuredClone(source), shared);
  shared.pages.set(page.id, page);
  return page;
}

function detachedSnapshotOf(source) {
  const id = source._id ?? source.id;
  return {
    id, _id: id, name: source.name, type: source.type, parent: null,
    ownership: structuredClone(source.ownership ?? {}),
    flags: structuredClone(source.flags ?? {}),
    system: structuredClone(source.system ?? {}),
    async update() { throw new Error("detached database snapshot is not writable"); },
    async delete() { throw new Error("detached database snapshot is not deletable"); }
  };
}

function installPageReader({
  entries = [], mode = "raw", hasFromSource = true, onGet = null, fromSource = null
} = {}) {
  const hadFromSource = Object.hasOwn(JournalEntryPage, "fromSource");
  const originalFromSource = JournalEntryPage.fromSource;
  const hadDatabase = Object.hasOwn(JournalEntryPage, "database");
  const originalDatabase = JournalEntryPage.database;
  const calls = [];
  const hydrations = [];
  const options = [];
  const hydrate = (source, opts) => {
    hydrations.push(source?._id ?? source?.id ?? null);
    options.push(opts);
    if (typeof fromSource === "function") return fromSource(source, opts);
    const page = new FakePage(structuredClone(source), null);
    page.update = async () => { throw new Error("detached database snapshot is not writable"); };
    page.delete = async () => { throw new Error("detached database snapshot is not deletable"); };
    return page;
  };
  if (hasFromSource) JournalEntryPage.fromSource = hydrate;
  else delete JournalEntryPage.fromSource;
  JournalEntryPage.database = {
    async get(DocumentClass, request, user) {
      calls.push({ DocumentClass, request, user });
      if (typeof onGet === "function") {
        const custom = await onGet({ DocumentClass, request, user, hydrate, calls });
        if (custom !== undefined) return custom;
      }
      if (mode === "raw") {
        if (request?.index === true) return entries.map(source => structuredClone(source));
        return entries.map(source => hydrate(source, { pack: undefined }));
      }
      if (mode === "hydrated") return entries.map(source => detachedSnapshotOf(source));
      if (mode === "instances") {
        return entries.map(source => {
          const page = new FakePage(structuredClone(source), null);
          page.update = async () => { throw new Error("detached database snapshot is not writable"); };
          page.delete = async () => { throw new Error("detached database snapshot is not deletable"); };
          return page;
        });
      }
      return entries;
    }
  };
  return {
    calls, hydrations, options, hydrate,
    restore() {
      if (hadFromSource) JournalEntryPage.fromSource = originalFromSource;
      else delete JournalEntryPage.fromSource;
      if (hadDatabase) JournalEntryPage.database = originalDatabase;
      else delete JournalEntryPage.database;
    }
  };
}

test("raw indexed read matches normal detached hydration and schema defaults while hydrating only targets", async () => {
  const { alice, shared } = makeSharedWorld();
  const layoutId = "ReadLayout000001";
  const noteId = "ReadNote00000001";
  const activityId = "ReadActivity0001";
  const sources = [
    pageSource(layoutId, LAYOUT_TYPE, {
      system: { subBoards: { default: { x: 0, y: 0, width: 100, height: 100, name: "B" } } }
    }),
    pageSource(noteId, NOTE_TYPE, {
      flags: { test: { a: 1 } },
      system: { body: "fresh raw body" }
    }),
    pageSource(activityId, ACTIVITY_TYPE)
  ];
  const reader = installPageReader({ entries: sources, mode: "raw" });
  try {
    const normal = await JournalEntryPage.database.get(JournalEntryPage, {
      parent: shared, query: { _id: layoutId }
    }, alice);
    assert.equal(normal.length, 3, "normal GET hydrates every sibling");
    assert.equal(reader.hydrations.length, 3);
    const normalLayout = normal.find(page => page.id === layoutId);
    const normalNote = normal.find(page => page.id === noteId);
    assert.ok(normalLayout && normalNote);
    reader.calls.length = 0;
    reader.hydrations.length = 0;
    reader.options.length = 0;

    const read = await readDirectSharedPages(shared, layoutId);
    assert.equal(read.ok, true);
    assert.equal(read.database, true);
    assert.equal(read.indexed, true);
    assert.equal(reader.calls.length, 1);
    const call = reader.calls[0];
    assert.equal(call.DocumentClass, JournalEntryPage);
    assert.equal(call.request.parent, shared, "scoped parent identity is preserved");
    assert.deepEqual(call.request.query, { _id: layoutId });
    assert.deepEqual(Object.keys(call.request).sort(), ["index", "parent", "query"]);
    assert.equal(call.request.index, true);
    assert.equal(call.user, alice);
    assert.deepEqual([...read.raw.keys()], [layoutId, noteId, activityId]);
    assert.equal(read.pages.size, 0);
    assert.equal(reader.hydrations.length, 0, "raw read hydrates no siblings");
    assert.equal(read.raw.get(noteId).system.skin, undefined,
      "raw source stays unnormalized until targeted hydration");

    const layout = resolveDirectPageFromRead(read, layoutId, { expectedType: LAYOUT_TYPE });
    assert.equal(layout.ok, true);
    assert.equal(layout.page.id, layoutId);
    assert.equal(layout.indexed, true);
    assert.equal(reader.hydrations.length, 1);
    const note = resolveDirectPageFromRead(read, noteId, { expectedType: NOTE_TYPE });
    assert.equal(note.ok, true);
    assert.equal(note.page.id, noteId);
    assert.equal(reader.hydrations.length, 2, "only requested pages are hydrated");
    assert.deepEqual(reader.options, [{ pack: undefined }, { pack: undefined }]);
    assert.deepEqual(note.page.system.toObject(), normalNote.system.toObject(),
      "targeted raw hydration matches normal detached read including schema defaults");
    assert.deepEqual(layout.page.system.toObject(), normalLayout.system.toObject());
    assert.equal(note.page.system.body, "fresh raw body");
    assert.deepEqual(note.page.system.skin, normalNote.system.skin);
    assert.deepEqual(note.page.system.attachment, normalNote.system.attachment);
    assert.deepEqual(note.page.system.linkMap, {});
    assert.deepEqual(note.page.flags, { test: { a: 1 } });
    const missing = resolveDirectPageFromRead(read, "ReadMissing000001", {
      expectedType: LAYOUT_TYPE
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.missing, true);
    assert.equal(reader.hydrations.length, 2);
  } finally {
    reader.restore();
  }
});

test("mismatched target type or id fails closed without returning stale live data", async () => {
  const { shared } = makeSharedWorld();
  const layoutId = "ReadLayout000002";
  const live = livePage(shared, pageSource(layoutId, LAYOUT_TYPE, {
    flags: { stale: true }, system: { marker: "stale" }
  }));

  let reader = installPageReader({
    entries: [pageSource(layoutId, NOTE_TYPE, { system: { body: "wrong type" } })],
    mode: "raw"
  });
  try {
    const read = await readDirectSharedPages(shared, layoutId);
    assert.equal(read.ok, true);
    const resolved = resolveDirectPageFromRead(read, layoutId, { expectedType: LAYOUT_TYPE });
    assert.equal(resolved.ok, false);
    assert.equal(resolved.reason, "malformed");
    const fresh = await readFreshLayoutSnapshot(shared, live);
    assert.equal(fresh.ok, false);
    assert.equal(fresh.reason, "missing");
    assert.equal(fresh.missing, true);
    assert.equal("system" in fresh, false);
  } finally {
    reader.restore();
  }

  reader = installPageReader({
    entries: [pageSource("ReadOther00000001", LAYOUT_TYPE, { system: { marker: "other" } })],
    mode: "raw"
  });
  try {
    const read = await readDirectSharedPages(shared, layoutId);
    const resolved = resolveDirectPageFromRead(read, layoutId, { expectedType: LAYOUT_TYPE });
    assert.equal(resolved.ok, false);
    assert.equal(resolved.missing, true);
    const fresh = await readFreshLayoutSnapshot(shared, live);
    assert.equal(fresh.ok, false);
    assert.equal(fresh.missing, true);
  } finally {
    reader.restore();
  }

  const mismatched = new FakePage(
    structuredClone(pageSource(layoutId, LAYOUT_TYPE, { system: { marker: "bad id" } })),
    null
  );
  mismatched._id = "ReadMismatch00001";
  reader = installPageReader({
    entries: [], mode: "hydrated", onGet: () => [mismatched]
  });
  try {
    const read = await readDirectSharedPages(shared, layoutId);
    assert.equal(read.ok, true);
    assert.equal(read.indexed, true);
    const resolved = resolveDirectPageFromRead(read, layoutId, { expectedType: LAYOUT_TYPE });
    assert.equal(resolved.ok, false);
    assert.equal(resolved.reason, "malformed");
  } finally {
    reader.restore();
  }
});

test("missing database falls back to live embedded pages only when no database reader exists", async () => {
  const { shared } = makeSharedWorld();
  const layoutId = "ReadLayout000003";
  const noteId = "ReadNote00000003";
  const liveLayout = livePage(shared, pageSource(layoutId, LAYOUT_TYPE, {
    flags: { live: true }, system: { marker: "live layout" }
  }));
  livePage(shared, pageSource(noteId, NOTE_TYPE, { system: { body: "live note" } }));
  const hadFromSource = Object.hasOwn(JournalEntryPage, "fromSource");
  const originalFromSource = JournalEntryPage.fromSource;
  const hadDatabase = Object.hasOwn(JournalEntryPage, "database");
  const originalDatabase = JournalEntryPage.database;
  try {
    delete JournalEntryPage.database;
    delete JournalEntryPage.fromSource;
    const read = await readDirectSharedPages(shared, layoutId);
    assert.equal(read.ok, true);
    assert.equal(read.database, false);
    assert.equal(read.indexed, false);
    assert.equal(read.raw.size, 0);
    assert.equal(read.pages.size, 0);
    const resolved = resolveDirectPageFromRead(read, layoutId);
    assert.equal(resolved.ok, false);
    assert.equal(resolved.missing, true);
    const fresh = await readFreshLayoutSnapshot(shared, liveLayout);
    assert.equal(fresh.ok, true);
    assert.equal(fresh.fallback, true);
    assert.equal(fresh.system.marker, "live layout");
    assert.equal(fresh.flags.live, true);
    const snapshot = await readFreshClipboardSnapshot(shared, liveLayout);
    assert.equal(snapshot.ok, true);
    assert.equal(snapshot.fallback, true);
    assert.equal(snapshot.complete, true);
    const mapped = await snapshot.mapFor([noteId]);
    assert.equal(mapped.ok, true);
    assert.equal(mapped.pages.get(noteId).system.body, "live note");
  } finally {
    if (hadFromSource) JournalEntryPage.fromSource = originalFromSource;
    else delete JournalEntryPage.fromSource;
    if (hadDatabase) JournalEntryPage.database = originalDatabase;
    else delete JournalEntryPage.database;
  }
});

test("unsupported fromSource conservatively uses normal GET and preserves hydrated results", async () => {
  const { alice, shared } = makeSharedWorld();
  const layoutId = "ReadLayout000004";
  const live = livePage(shared, pageSource(layoutId, LAYOUT_TYPE, {
    flags: { stale: true }, system: { marker: "stale" }
  }));
  const freshSource = pageSource(layoutId, LAYOUT_TYPE, {
    flags: { fresh: true }, system: { marker: "hydrated normal" }
  });
  const freshHydrated = detachedSnapshotOf(freshSource);
  let observedRequest = null;
  const reader = installPageReader({
    entries: [], mode: "hydrated", hasFromSource: false,
    onGet: ({ request }) => {
      observedRequest = request;
      return [freshHydrated];
    }
  });
  try {
    const read = await readDirectSharedPages(shared, layoutId);
    assert.equal(read.ok, true);
    assert.equal(read.database, true);
    assert.equal(read.indexed, false);
    assert.equal(Object.hasOwn(observedRequest, "index"), false,
      "unsupported readers keep the original normal GET");
    assert.equal(observedRequest.parent, shared);
    assert.deepEqual(observedRequest.query, { _id: layoutId });
    assert.equal(reader.calls[0].user, alice);
    assert.equal(read.raw.size, 0);
    assert.equal(read.pages.get(layoutId), freshHydrated);
    const resolved = resolveDirectPageFromRead(read, layoutId, { expectedType: LAYOUT_TYPE });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.page, freshHydrated, "hydrated backend result is preserved");
    assert.equal(reader.hydrations.length, 0);
    const fresh = await readFreshLayoutSnapshot(shared, live);
    assert.equal(fresh.ok, true);
    assert.equal(fresh.fallback, false);
    assert.equal(fresh.system.marker, "hydrated normal");
    assert.equal(fresh.flags.fresh, true);
  } finally {
    reader.restore();
  }
});

test("hydrated instances and detached fixtures ignoring index are used without local hydration", async () => {
  const { shared } = makeSharedWorld();
  const layoutId = "ReadLayout000005";
  const live = livePage(shared, pageSource(layoutId, LAYOUT_TYPE, {
    flags: { stale: true }, system: { marker: "stale" }
  }));
  const source = pageSource(layoutId, LAYOUT_TYPE, {
    flags: { fresh: true }, system: { marker: "instance" }
  });
  const instance = new FakePage(structuredClone(source), null);
  instance.update = async () => { throw new Error("detached database snapshot is not writable"); };
  let current = instance;
  let observedRequest = null;
  const reader = installPageReader({
    entries: [], mode: "hydrated",
    onGet: ({ request }) => {
      observedRequest = request;
      return [current];
    }
  });
  try {
    const read = await readDirectSharedPages(shared, layoutId);
    assert.equal(read.ok, true);
    assert.equal(read.indexed, true, "supported v14 still requests index:true");
    assert.equal(observedRequest.index, true);
    assert.equal(read.raw.size, 0, "hydrated instance is not misclassified as raw source");
    assert.equal(read.pages.get(layoutId), current);
    assert.equal(reader.hydrations.length, 0);
    const resolved = resolveDirectPageFromRead(read, layoutId, { expectedType: LAYOUT_TYPE });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.page, current);
    assert.equal(resolved.indexed, false);
    const fresh = await readFreshLayoutSnapshot(shared, live);
    assert.equal(fresh.ok, true);
    assert.equal(fresh.fallback, false);
    assert.equal(fresh.system.marker, "instance");
    assert.equal(fresh.flags.fresh, true);

    const detached = detachedSnapshotOf(source);
    current = detached;
    const readDetached = await readDirectSharedPages(shared, layoutId);
    assert.equal(readDetached.pages.get(layoutId), detached);
    const resolvedDetached = resolveDirectPageFromRead(readDetached, layoutId, {
      expectedType: LAYOUT_TYPE
    });
    assert.equal(resolvedDetached.ok, true);
    assert.equal(resolvedDetached.page, detached);
    assert.equal(reader.hydrations.length, 0,
      "hydrated results ignoring index are never rehydrated through fromSource");
  } finally {
    reader.restore();
  }
});

test("fresh layout reads use raw authoritative state and fail closed on failed or missing targets", async () => {
  const { shared } = makeSharedWorld();
  const layoutId = "ReadLayout000006";
  const live = livePage(shared, pageSource(layoutId, LAYOUT_TYPE, {
    flags: { stale: true }, system: { marker: "stale" }
  }));
  const freshSource = pageSource(layoutId, LAYOUT_TYPE, {
    flags: { fresh: true }, system: { marker: "fresh" }
  });
  let mode = "fresh";
  const reader = installPageReader({
    entries: [], mode: "raw",
    onGet: () => {
      if (mode === "fresh") return [structuredClone(freshSource)];
      if (mode === "throw") throw new Error("synthetic read failure");
      if (mode === "empty") return [];
      if (mode === "wrongType") {
        return [structuredClone({ ...freshSource, type: NOTE_TYPE })];
      }
      if (mode === "fromSourceThrows") return [structuredClone(freshSource)];
      if (mode === "malformed") return [null];
      return undefined;
    },
    fromSource: (source, opts) => {
      if (mode === "fromSourceThrows") throw new Error("synthetic hydration failure");
      const page = new FakePage(structuredClone(source), null);
      page.update = async () => { throw new Error("detached database snapshot is not writable"); };
      return page;
    }
  });
  try {
    const fresh = await readFreshLayoutSnapshot(shared, live);
    assert.equal(fresh.ok, true);
    assert.equal(fresh.fallback, false);
    assert.equal(fresh.system.marker, "fresh", "fresh data overrides stale live cache");
    assert.equal(fresh.flags.fresh, true);

    mode = "throw";
    const failed = await readFreshLayoutSnapshot(shared, live);
    assert.equal(failed.ok, false);
    assert.equal(failed.reason, "readFailed");
    assert.equal(failed.error?.message, "synthetic read failure");
    assert.equal("system" in failed, false, "failed reads never fall back to stale live data");
    assert.equal("flags" in failed, false);

    mode = "empty";
    const missing = await readFreshLayoutSnapshot(shared, live);
    assert.equal(missing.ok, false);
    assert.equal(missing.missing, true);
    assert.equal("system" in missing, false);

    mode = "wrongType";
    const wrongType = await readFreshLayoutSnapshot(shared, live);
    assert.equal(wrongType.ok, false);
    assert.equal(wrongType.missing, true);
    assert.equal("system" in wrongType, false);

    mode = "fromSourceThrows";
    const hydrationFailed = await readFreshLayoutSnapshot(shared, live);
    assert.equal(hydrationFailed.ok, false);
    assert.equal(hydrationFailed.missing, true);
    assert.equal("system" in hydrationFailed, false);

    mode = "malformed";
    const malformed = await readFreshLayoutSnapshot(shared, live);
    assert.equal(malformed.ok, false);
    assert.equal(malformed.missing, true);
    assert.equal("system" in malformed, false);
  } finally {
    reader.restore();
  }
});

test("clipboard snapshot hydrates layout and requested notes lazily from one raw broad read", async () => {
  const { shared } = makeSharedWorld();
  const layoutId = "ReadLayout000007";
  const activityId = "ReadActivity0007";
  const noteA = "ReadNoteA0000007";
  const noteB = "ReadNoteB0000007";
  const liveLayout = livePage(shared, pageSource(layoutId, LAYOUT_TYPE, {
    flags: { stale: true }, system: { cards: {} }
  }));
  const sources = [
    pageSource(layoutId, LAYOUT_TYPE, {
      flags: { fresh: true }, system: { cards: {}, labels: { fresh: 1 } }
    }),
    pageSource(activityId, ACTIVITY_TYPE),
    pageSource(noteA, NOTE_TYPE, { system: { body: "body A" } }),
    pageSource(noteB, NOTE_TYPE, { system: { body: "body B" } })
  ];
  const reader = installPageReader({ entries: sources, mode: "raw" });
  try {
    reader.calls.length = 0;
    reader.hydrations.length = 0;
    const snapshot = await readFreshClipboardSnapshot(shared, liveLayout);
    assert.equal(snapshot.ok, true);
    assert.equal(snapshot.fallback, false);
    assert.equal(snapshot.system.labels.fresh, 1);
    assert.deepEqual(reader.hydrations, [layoutId], "only the layout is hydrated initially");
    assert.equal(reader.calls.length, 1);
    assert.deepEqual([...snapshot.pageIds].sort(), [noteA, noteB].sort(),
      "only shared note ids are advertised for note page resolution");
    const descriptor = Object.getOwnPropertyDescriptor(snapshot, "rawPages");
    assert.ok(descriptor && descriptor.enumerable === false,
      "per-read raw map stays non-enumerable");
    assert.ok(snapshot.rawPages instanceof Map);
    assert.deepEqual([...snapshot.rawPages.keys()].sort(),
      [activityId, layoutId, noteA, noteB].sort());
    assert.equal(Object.keys(snapshot).includes("rawPages"), false,
      "raw map does not spread into public snapshot fields");
    assert.equal(JSON.stringify(snapshot).includes("body A"), false);

    const mappedA = await snapshot.mapFor([noteA]);
    assert.equal(mappedA.ok, true);
    assert.equal(mappedA.pages.get(noteA).system.body, "body A");
    assert.deepEqual(reader.hydrations, [layoutId, noteA],
      "mapFor hydrates only requested pages");
    assert.equal(reader.calls.length, 1, "broad read is reused without another database read");
    const mappedBoth = await snapshot.mapFor([noteA, noteB]);
    assert.equal(mappedBoth.ok, true);
    assert.equal(mappedBoth.pages.get(noteB).system.body, "body B");
    assert.deepEqual(reader.hydrations, [layoutId, noteA, noteB],
      "each requested page hydrates at most once per snapshot");
    assert.deepEqual(reader.options, [{ pack: undefined }, { pack: undefined }, { pack: undefined }]);
    assert.equal(reader.calls.length, 1);
  } finally {
    reader.restore();
  }
});

test("clipboard fallback reads only missing ids and fails closed on a failed fallback", async () => {
  const { shared } = makeSharedWorld();
  const layoutId = "ReadLayout000008";
  const noteA = "ReadNoteA0000008";
  const noteB = "ReadNoteB0000008";
  const liveLayout = livePage(shared, pageSource(layoutId, LAYOUT_TYPE, { system: { cards: {} } }));
  livePage(shared, pageSource(noteA, NOTE_TYPE, { system: { body: "stale live A" } }));
  const sources = new Map([
    [layoutId, pageSource(layoutId, LAYOUT_TYPE, { system: { cards: {}, labels: { fresh: 1 } } })],
    [noteA, pageSource(noteA, NOTE_TYPE, { system: { body: "fallback A" } })],
    [noteB, pageSource(noteB, NOTE_TYPE, { system: { body: "fallback B" } })]
  ]);
  let failId = null;
  const reader = installPageReader({
    entries: [], mode: "raw",
    onGet: ({ request }) => {
      const id = request?.query?._id;
      if (id === failId) throw new Error("fallback read failed");
      const source = sources.get(id);
      if (!source) return [];
      if (request.index === true) return [structuredClone(source)];
      return [];
    }
  });
  try {
    const snapshot = await readFreshClipboardSnapshot(shared, liveLayout);
    assert.equal(snapshot.ok, true);
    assert.equal(reader.calls.length, 1);
    assert.deepEqual(reader.hydrations, [layoutId]);
    assert.deepEqual(snapshot.pageIds, [], "filter-honoring layout read has no note ids yet");
    const mapped = await snapshot.mapFor([noteA, noteB]);
    assert.equal(mapped.ok, true);
    assert.equal(mapped.pages.get(noteA).system.body, "fallback A");
    assert.equal(mapped.pages.get(noteB).system.body, "fallback B");
    assert.equal(reader.calls.length, 3, "one layout read plus one fallback per missing note");
    assert.deepEqual(reader.hydrations, [layoutId, noteA, noteB]);
    assert.equal(snapshot.rawPages.has(noteA), true,
      "fallback raw source stays in the per-read raw map");
    await snapshot.mapFor([noteA, noteB]);
    assert.equal(reader.calls.length, 3);
    assert.deepEqual(reader.hydrations, [layoutId, noteA, noteB]);

    const failureSnapshot = await readFreshClipboardSnapshot(shared, liveLayout);
    assert.equal(failureSnapshot.ok, true);
    failId = noteA;
    const failed = await failureSnapshot.mapFor([noteA]);
    assert.equal(failed.ok, false);
    assert.equal(failed.reason, "readFailed");
    assert.equal(failed.error?.message, "fallback read failed");
    assert.equal(failed.pages, undefined, "failed fallback never returns stale live pages");
  } finally {
    reader.restore();
  }
});

test("clipboard fallback broad raw answer indexes siblings once without eager hydration", async () => {
  const { shared } = makeSharedWorld();
  const layoutId = "ReadLayout000009";
  const activityId = "ReadActivity0009";
  const noteA = "ReadNoteA0000009";
  const noteB = "ReadNoteB0000009";
  const liveLayout = livePage(shared, pageSource(layoutId, LAYOUT_TYPE, { system: { cards: {} } }));
  const allSources = [
    pageSource(layoutId, LAYOUT_TYPE, { system: { cards: {} } }),
    pageSource(activityId, ACTIVITY_TYPE),
    pageSource(noteA, NOTE_TYPE, { system: { body: "broad fallback A" } }),
    pageSource(noteB, NOTE_TYPE, { system: { body: "broad fallback B" } })
  ];
  const reader = installPageReader({
    entries: [], mode: "raw",
    onGet: ({ request }) => {
      const id = request?.query?._id;
      if (id === layoutId) return [structuredClone(allSources[0])];
      return allSources.map(source => structuredClone(source));
    }
  });
  try {
    const snapshot = await readFreshClipboardSnapshot(shared, liveLayout);
    assert.equal(snapshot.ok, true);
    assert.deepEqual(reader.hydrations, [layoutId]);
    assert.equal(reader.calls.length, 1);
    const first = await snapshot.mapFor([noteA]);
    assert.equal(first.ok, true);
    assert.equal(first.pages.get(noteA).system.body, "broad fallback A");
    assert.equal(reader.calls.length, 2, "first broad fallback read is indexed once");
    assert.deepEqual(reader.hydrations, [layoutId, noteA],
      "broad fallback hydrates only the requested note, not all siblings");
    assert.equal(snapshot.rawPages.has(activityId), true);
    assert.equal(snapshot.rawPages.has(noteB), true);
    const second = await snapshot.mapFor([noteB]);
    assert.equal(second.ok, true);
    assert.equal(second.pages.get(noteB).system.body, "broad fallback B");
    assert.equal(reader.calls.length, 2, "broad fallback result satisfies later ids without reads");
    assert.deepEqual(reader.hydrations, [layoutId, noteA, noteB]);
  } finally {
    reader.restore();
  }
});

test("native fake direct dispatch reads raw indexed pages with bounded hydration", async () => {
  const fx = await createDirectFixture({ noteCount: 4 });
  const noteId = fx.noteIds[0];
  const card = structuredClone(fx.layout.system.cards[noteId]);
  const request = {
    type: "layoutMotion",
    motions: [{
      kind: "cards", id: noteId, x: card.x + 20, y: card.y + 20,
      expected: {
        x: card.x, y: card.y, boardId: card.boardId,
        origin: { ...card.autoSizeOrigin }
      }
    }]
  };
  const dragged = await fx.measure(() => fx.editReply(request));
  assert.equal(dragged.result?.type, "writeApplied");
  assert.equal(fx.layout.system.cards[noteId].x, card.x + 20);
  assert.ok(dragged.metrics.reads <= 2);
  assert.ok(dragged.metrics.hydrations <= 2,
    `drag hydrated ${dragged.metrics.hydrations} pages for 4 notes plus layout and activity`);

  const noteBefore = structuredClone(fx.layout.system.cards[noteId]);
  const deleted = await fx.editReply({ type: "deleteNote", noteId, undoId: "ReadDeleteNote01" });
  assert.equal(deleted?.type, "noteDeleteApplied");
  fx.resetCounters();
  const restored = await fx.editReply({ type: "restoreNote", noteId, undoId: "ReadDeleteNote01" });
  assert.equal(restored?.type, "noteRestoreApplied");
  const restoreCounters = fx.counters();
  const restoredCard = fx.layout.system.cards[noteId];
  assert.ok(restoredCard, "restore puts the card back");
  assert.equal(restoredCard.x, noteBefore.x);
  assert.equal(restoredCard.y, noteBefore.y);
  assert.equal(restoredCard.boardId, noteBefore.boardId);
  assert.deepEqual(restoredCard.autoSizeOrigin, noteBefore.autoSizeOrigin);
  assert.ok(restoreCounters.hydrations <= restoreCounters.reads,
    `restore hydrated ${restoreCounters.hydrations} pages across ${restoreCounters.reads} reads`);

  const moved = await fx.editReply({ type: "moveCard", noteId, x: 500, y: 500 });
  assert.equal(moved?.type, "writeApplied");
  clearDirectHistory({ userId: fx.alice.id, shared: fx.shared });
  const movedBack = await fx.editReply({ type: "moveCard", noteId, x: 510, y: 510 });
  assert.equal(movedBack?.type, "writeApplied");
  fx.resetCounters();
  const notices = [];
  const undone = await replayDirectHistory("undo", {
    userId: fx.alice.id, shared: fx.shared, notify: message => notices.push(message)
  });
  const historyCounters = fx.counters();
  assert.equal(undone, true, notices.join("; "));
  assert.equal(fx.layout.system.cards[noteId].x, 500,
    "direct history undo reads fresh raw layout state and restores the previous card");
  assert.ok(historyCounters.hydrations <= historyCounters.reads,
    `history undo hydrated ${historyCounters.hydrations} pages across`
    + ` ${historyCounters.reads} reads`);
});
