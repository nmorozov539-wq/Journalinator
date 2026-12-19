/**
 * Compact synthetic fixture for the 12E.1 direct-shared performance baseline.
 *
 * It reuses the repository's fake Foundry and container helpers, then adds the v14.367
 * embedded-parent read behaviour that the small unit fake does not model:
 *
 * - `JournalEntryPage.database.get(...)` returns ALL siblings of the requested parent, ignoring
 *   `query._id`, because Foundry v14.367 ignores that embedded-parent id filter.
 * - The normal path hydrates every returned sibling into a detached document (`fromSource`), and
 *   counts each local page construction separately from the single database operation.
 * - A request with `index: true` returns cloned plain source objects with no hydration, so future
 *   targeted reads can call `JournalEntryPage.fromSource(raw)` only for the pages they need.
 *
 * Counters are deterministic: `reads` is database ops, `hydrations` is local document
 * constructions via `fromSource`, and writes are split into layout/page/create/other updates.
 * Timings are collected only for test diagnostics and must never be asserted.
 *
 * Run the baseline with: node --test tests/direct-performance.test.mjs
 */

import { performance } from "node:perf_hooks";
import { installFoundry, makeContainers, makeUser, JournalEntryPage, FakePage } from "../fake-foundry.mjs";
import { reconcileDirectPermissions } from "../../scripts/store/direct-permissions.mjs";
import {
  MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT, sharedPageOwnership
} from "../../scripts/store/write-mode.mjs";
import {
  resetDirectEditorForTests, setDirectSaveSettleMsForTests
} from "../../scripts/socket/direct-editor.mjs";

export { MODULE_ID };

const NATIVE_CREATE = JournalEntryPage.create;
const NATIVE_CREATE_DOCUMENTS = JournalEntryPage.createDocuments;
const NATIVE_PAGE_UPDATE = FakePage.prototype.update;

const BOARD_ID = "default";
const BOARDS = Object.freeze({
  [BOARD_ID]: Object.freeze({
    x: -100, y: -100, width: 8000, height: 8000,
    name: "Synthetic performance board", createdBy: "PerfDirectGM0001"
  })
});
const SKIN = Object.freeze({
  paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0
});
const ATTACHMENT = Object.freeze({
  mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
});
const NOTE_ID_PREFIX = "PerfNote";

export function noteIdFor(index) {
  return `${NOTE_ID_PREFIX}${String(index).padStart(8, "0")}`;
}

function restoreNativePageApi() {
  JournalEntryPage.create = NATIVE_CREATE;
  if (NATIVE_CREATE_DOCUMENTS === undefined) delete JournalEntryPage.createDocuments;
  else JournalEntryPage.createDocuments = NATIVE_CREATE_DOCUMENTS;
  delete JournalEntryPage.fromSource;
  delete JournalEntryPage.database;
}

function seedNote(shared, id, index, ownership, authorId) {
  const page = new FakePage({
    _id: id,
    name: `jn-note-${id}`,
    type: `${MODULE_ID}.note`,
    ownership,
    system: {
      schemaVersion: 2,
      body: `synthetic body ${index}`,
      revision: 0,
      layout: "plain",
      skin: SKIN,
      attachment: ATTACHMENT,
      links: [],
      authorId,
      createdAt: 1,
      updatedAt: 1,
      deleted: null,
      lastSave: null,
      saveClaims: {}
    }
  }, shared);
  shared.pages.set(page.id, page);
  return page;
}

function cardFor(index) {
  const column = index % 20;
  const row = Math.floor(index / 20);
  const x = 220 + column * 360;
  const y = 220 + row * 270;
  return {
    x, y,
    boardId: BOARD_ID,
    sizing: { mode: "manual", width: 240, minHeight: 140 },
    autoSizeOrigin: { x: x + 120, y },
    rotation: 0,
    ports: ["right"],
    anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: "" } }
  };
}

/**
 * Build a GM-less direct-mode world with `noteCount` synthetic shared notes on one roomy board.
 * Setup construction is outside the measured counters; call `measure()` or `resetCounters()`
 * before recording an operation.
 */
export async function createDirectFixture({ noteCount = 10 } = {}) {
  // Never let a wrapper from an earlier fixture in this process observe the new world.
  restoreNativePageApi();

  const gm = makeUser("PerfDirectGM0001", { isGM: true, name: "GM" });
  const alice = makeUser("PerfDirectAlice1", { name: "Alice" });
  const env = installFoundry({ user: gm, users: [gm, alice] });
  const containers = await makeContainers(env, { boards: BOARDS });
  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
  const reconciled = await reconcileDirectPermissions();
  if (!reconciled.ok) throw new Error(`direct permission setup failed: ${reconciled.reason}`);
  // Ordinary player, no active GM: direct shared writes must stay local.
  gm.active = false;
  game.user = alice;

  const shared = containers.shared;
  const { layoutPage } = containers.ids;
  const layout = shared.pages.get(layoutPage);
  const ownership = sharedPageOwnership();
  const noteIds = [];
  const cards = {};
  for (let index = 0; index < noteCount; index += 1) {
    const id = noteIdFor(index);
    noteIds.push(id);
    seedNote(shared, id, index, ownership, alice.id);
    cards[id] = cardFor(index);
  }
  layout.system.schemaVersion = 2;
  layout.system.subBoards = structuredClone(BOARDS);
  layout.system.cards = cards;
  layout.system.labels = {};
  layout.system.pins = {};
  layout.system.pinLinks = {};
  layout.system.viewport = null;
  layout.flags = {};

  const counts = {
    databaseOps: 0,
    localConstructions: 0,
    layoutWrites: 0,
    pageWrites: 0,
    createWrites: 0,
    otherWrites: 0
  };
  const rawByParent = new Map();
  const attached = new WeakSet();

  function rawSourceOf(page) {
    const system = typeof page.system?.toObject === "function"
      ? page.system.toObject() : page.system;
    return structuredClone({
      _id: page.id,
      name: page.name,
      type: page.type,
      ownership: page.ownership ?? {},
      flags: page.flags ?? {},
      system: system ?? {}
    });
  }

  function storeRaw(page, parent) {
    const parentId = parent?.id ?? parent?._id ?? shared.id;
    if (!rawByParent.has(parentId)) rawByParent.set(parentId, new Map());
    rawByParent.get(parentId).set(page.id, rawSourceOf(page));
  }

  function attachPage(page, parent = page.parent ?? shared) {
    if (!page || attached.has(page)) return page;
    attached.add(page);
    storeRaw(page, parent);
    page.update = async function update(changes, options = {}) {
      if (page.id === layoutPage) counts.layoutWrites += 1;
      else if (page.type === `${MODULE_ID}.note`) counts.pageWrites += 1;
      else counts.otherWrites += 1;
      const result = await NATIVE_PAGE_UPDATE.call(this, changes, options);
      storeRaw(page, parent);
      return result;
    };
    return page;
  }

  function fromSource(raw) {
    counts.localConstructions += 1;
    const hydrated = new FakePage(structuredClone(raw), null);
    hydrated.update = async () => { throw new Error("detached database snapshot is not writable"); };
    hydrated.delete = async () => { throw new Error("detached database snapshot is not deletable"); };
    return hydrated;
  }

  async function createPage(data, options = {}) {
    const page = await NATIVE_CREATE(data, options);
    counts.createWrites += 1;
    attachPage(page, options.parent ?? shared);
    return page;
  }

  async function createDocuments(dataList, options = {}) {
    const list = Array.from(dataList ?? []);
    const created = [];
    for (const data of list) {
      const page = await NATIVE_CREATE(data, options);
      attachPage(page, options.parent ?? shared);
      created.push(page);
    }
    // One batched create round-trip, matching Foundry's createDocuments.
    counts.createWrites += 1;
    return created;
  }

  async function databaseGet(DocumentClass, request = {}, _user = null) {
    counts.databaseOps += 1;
    const parentId = request?.parent?.id ?? request?.parent?._id ?? null;
    const entries = [...(rawByParent.get(parentId)?.values() ?? [])];
    // Deliberately ignore request.query._id: v14.367 returns every embedded sibling for a parent.
    if (request?.index === true || request?.options?.index === true) {
      return entries.map(raw => structuredClone(raw));
    }
    return entries.map(raw => fromSource(raw));
  }

  JournalEntryPage.create = createPage;
  JournalEntryPage.createDocuments = createDocuments;
  JournalEntryPage.fromSource = fromSource;
  JournalEntryPage.database = { get: databaseGet };

  for (const page of shared.pages.values()) attachPage(page, shared);

  resetDirectEditorForTests();
  setDirectSaveSettleMsForTests(0);
  const socket = await import("../../scripts/socket.mjs");

  function resetCounters() {
    for (const key of Object.keys(counts)) counts[key] = 0;
  }

  function counters() {
    const writes = counts.layoutWrites + counts.pageWrites + counts.createWrites
      + counts.otherWrites;
    return {
      reads: counts.databaseOps,
      hydrations: counts.localConstructions,
      writes,
      roundtrips: writes,
      layoutWrites: counts.layoutWrites,
      pageWrites: counts.pageWrites,
      createWrites: counts.createWrites,
      otherWrites: counts.otherWrites
    };
  }

  async function measure(operation) {
    resetCounters();
    const started = performance.now();
    const result = await operation();
    const elapsedMs = performance.now() - started;
    return { result, metrics: counters(), elapsedMs };
  }

  return {
    env, gm, alice, shared, layout, containers, ids: containers.ids,
    noteIds, ownership,
    editReply: message => socket.requestEditReply(message),
    write: message => socket.requestWrite(message),
    resetCounters, counters, measure
  };
}

export function formatMetrics(metrics, elapsedMs) {
  return `reads=${metrics.reads} hydrations=${metrics.hydrations} writes=${metrics.writes}`
    + ` roundtrips=${metrics.roundtrips} (layout=${metrics.layoutWrites}`
    + ` page=${metrics.pageWrites} create=${metrics.createWrites}`
    + ` other=${metrics.otherWrites}) timeMs=${Number(elapsedMs).toFixed(2)}`;
}
