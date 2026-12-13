/**
 * Shared harness for tools/benchmark-gm-free.mjs.
 *
 * This is diagnostic instrumentation only. It runs the module's real socket/handler code
 * against tests/fake-foundry.mjs, records document-update payloads and emitted socket messages,
 * and reports synthetic counts. It is not a browser frame-rate or live-network measurement.
 *
 * Nothing here is imported by shipping code.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const MODULE_ID = "fvtt-journalinator";
export const NOTE_TYPE = `${MODULE_ID}.note`;
export const LAYOUT_TYPE = `${MODULE_ID}.layout`;
export const SKIN = Object.freeze({
  paper: "amber",
  font: "default",
  torn: false,
  backgroundImage: null,
  tiltSeed: 0
});
export const APPEARANCE_SKIN = Object.freeze({
  paper: "parchment",
  font: "serif",
  torn: false,
  backgroundImage: null,
  tiltSeed: 3
});

export function parseArgs(argv = process.argv.slice(2)) {
  const out = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      out._.push(arg);
      continue;
    }
    const body = arg.slice(2);
    if (body.includes("=")) {
      const split = body.indexOf("=");
      out[body.slice(0, split)] = body.slice(split + 1);
      continue;
    }
    if (index + 1 < argv.length && !argv[index + 1].startsWith("--")) {
      out[body] = argv[index + 1];
      index += 1;
      continue;
    }
    out[body] = true;
  }
  return out;
}

export function numberOption(value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

export function sleep(ms) {
  return new Promise(resolve => {
    setTimeout(resolve, Math.max(0, ms));
  });
}

export async function waitFor(check, { timeoutMs = 4000, intervalMs = 5 } = {}) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) return false;
    await sleep(intervalMs);
  }
  return true;
}

export function jsonBytes(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value));
  } catch {
    return 0;
  }
}

export function byteSize(value) {
  try {
    return Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value));
  } catch {
    return 0;
  }
}

export function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

export function percentiles(samples) {
  const values = (Array.isArray(samples) ? samples : [])
    .filter(value => Number.isFinite(value))
    .map(value => Math.max(0, value))
    .sort((a, b) => a - b);
  if (!values.length) {
    return { count: 0, min: null, median: null, p95: null, max: null, mean: null };
  }
  const at = fraction => values[Math.min(values.length - 1,
    Math.max(0, Math.floor((values.length - 1) * fraction)))];
  return {
    count: values.length,
    min: round(values[0]),
    median: round(at(0.5)),
    p95: round(at(0.95)),
    max: round(values[values.length - 1]),
    mean: round(values.reduce((sum, value) => sum + value, 0) / values.length)
  };
}

export function round(value, digits = 2) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function rootVersion(root) {
  const pkg = readJson(join(root, "package.json"));
  const manifest = readJson(join(root, "module.json"));
  return {
    package: pkg?.version ?? null,
    module: manifest?.version ?? null
  };
}

/**
 * Load one checkout's fake Foundry and module entry points. Dynamic imports are deliberate:
 * the baseline checkout is a separate copy of the repository, not a copy of its files.
 */
export async function loadRoot(root) {
  const url = relative => pathToFileURL(join(root, relative)).href;
  const fake = await import(url("tests/fake-foundry.mjs"));
  const socket = await import(url("scripts/socket.mjs"));
  const direct = existsSync(join(root, "scripts/socket/direct.mjs"))
    ? await import(url("scripts/socket/direct.mjs"))
    : null;
  const directEditor = existsSync(join(root, "scripts/socket/direct-editor.mjs"))
    ? await import(url("scripts/socket/direct-editor.mjs"))
    : null;
  const writeMode = existsSync(join(root, "scripts/store/write-mode.mjs"))
    ? await import(url("scripts/store/write-mode.mjs"))
    : null;
  const permissions = existsSync(join(root, "scripts/store/direct-permissions.mjs"))
    ? await import(url("scripts/store/direct-permissions.mjs"))
    : null;
  return { root, fake, socket, direct, directEditor, writeMode, permissions };
}

export function makeUsers(fake) {
  const gm = fake.makeUser("PerfGM0000000001", { isGM: true, name: "GM" });
  const alice = fake.makeUser("PerfAlice00000001", { name: "Alice" });
  const bob = fake.makeUser("PerfBob000000001", { name: "Bob" });
  return { gm, alice, bob };
}

/**
 * A user collection whose `activeGM` can be absent while the same documents stay available.
 * The direct worker uses this to model "GM offline" without rebuilding the world.
 */
export function userCollection(users, lookup = null) {
  const list = [...users];
  const byId = new Map(list.map(user => [user.id, user]));
  return {
    get: id => byId.get(id) ?? lookup?.get?.(id) ?? null,
    get activeGM() {
      return list.find(user => user?.isGM && user.active) ?? null;
    },
    [Symbol.iterator]: () => list.values(),
    get size() { return list.length; }
  };
}

/** A deterministic synthetic board with real page/layout documents. */
export async function makeFixture({ fake, containers, noteCount = 50, linkCount = 75 } = {}) {
  const shared = containers.shared;
  const layout = shared.pages.get(containers.ids.layoutPage);
  const { gm, alice } = makeUsers(fake);
  const notes = [];
  for (let index = 0; index < noteCount; index += 1) {
    const page = await fake.JournalEntryPage.create({
      name: `perf-note-${index}`,
      type: NOTE_TYPE,
      system: {
        schemaVersion: 2,
        body: `# Benchmark note ${index}\n\nSynthetic body for local instrumentation.`,
        revision: 0,
        layout: "plain",
        skin: SKIN,
        attachment: {
          mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
        },
        links: [],
        authorId: alice.id,
        createdAt: 1,
        updatedAt: 1,
        deleted: null,
        lastSave: null,
        saveClaims: {}
      }
    }, { parent: shared });
    notes.push(page);
  }

  const linksByNote = new Map();
  for (let index = 0; index < linkCount; index += 1) {
    const source = notes[index % notes.length];
    let targetIndex = (index * 7 + 3) % notes.length;
    if (targetIndex === index % notes.length) targetIndex = (targetIndex + 1) % notes.length;
    const target = notes[targetIndex];
    const linkId = `L${String(index).padStart(15, "0")}`;
    const list = linksByNote.get(source.id) ?? [];
    list.push({
      id: linkId,
      targetId: target.id,
      label: `link-${index}`,
      direction: "none",
      color: "",
      lineStyle: "solid",
      origin: "drawn",
      edited: false,
      createdBy: alice.id
    });
    linksByNote.set(source.id, list);
  }
  for (const [noteId, links] of linksByNote) {
    shared.pages.get(noteId).system.links = links;
  }

  const cards = {};
  for (let index = 0; index < notes.length; index += 1) {
    cards[notes[index].id] = {
      x: 40 + (index % 10) * 240,
      y: 40 + Math.floor(index / 10) * 180,
      rotation: 0,
      sizing: { mode: "auto", width: null, minHeight: null },
      ports: ["right"],
      anchors: {
        main: { kind: "main", x: 0.5, y: 0, createdBy: alice.id }
      }
    };
  }
  await layout.update({ "system.cards": cards });
  return { shared, layout, notes, gm, alice };
}

/**
 * Instrument the fake documents and hooks. Counts are recorded only while `active` is true so
 * world setup does not pollute an operation measurement.
 */
export function installRecorder({ fake, Hooks }) {
  const updates = [];
  const creates = [];
  let active = false;
  let hookUpdates = 0;
  let hookCreates = 0;
  let hookEntries = 0;
  let inFlight = 0;

  const originalPageUpdate = fake.FakePage.prototype.update;
  fake.FakePage.prototype.update = async function instrumentedPageUpdate(changes) {
    const started = process.hrtime.bigint();
    inFlight += 1;
    try {
      return await originalPageUpdate.call(this, changes);
    } finally {
      inFlight -= 1;
      if (active) {
        const keys = Object.keys(changes ?? {});
        updates.push({
          docType: this.type ?? "unknown",
          id: this.id ?? null,
          keys,
          bytes: jsonBytes(changes),
          wholeCollection: keys.some(isWholeCollectionKey),
          wholeDocument: keys.includes("system"),
          durationMs: Number(process.hrtime.bigint() - started) / 1e6
        });
      }
    }
  };

  const originalEntryUpdate = fake.FakeEntry.prototype.update;
  fake.FakeEntry.prototype.update = async function instrumentedEntryUpdate(changes) {
    const started = process.hrtime.bigint();
    inFlight += 1;
    try {
      return await originalEntryUpdate.call(this, changes);
    } finally {
      inFlight -= 1;
      if (active) {
        const keys = Object.keys(changes ?? {});
        updates.push({
          docType: "JournalEntry",
          id: this.id ?? null,
          keys,
          bytes: jsonBytes(changes),
          wholeCollection: keys.some(isWholeCollectionKey),
          wholeDocument: false,
          durationMs: Number(process.hrtime.bigint() - started) / 1e6
        });
      }
    }
  };

  const originalPageCreate = fake.JournalEntryPage.create;
  fake.JournalEntryPage.create = async function instrumentedPageCreate(data, options) {
    const result = await originalPageCreate.call(this, data, options);
    if (active) {
      creates.push({
        docType: data?.type ?? "unknown",
        id: result?.id ?? null,
        bytes: jsonBytes(data),
        keys: Object.keys(data ?? {})
      });
    }
    return result;
  };

  const originalEntryCreate = globalThis.JournalEntry?.create;
  if (originalEntryCreate) {
    globalThis.JournalEntry.create = async function instrumentedEntryCreate(data, ...rest) {
      const result = await originalEntryCreate.call(this, data, ...rest);
      if (active) creates.push({
        docType: "JournalEntry", id: result?.id ?? null, bytes: jsonBytes(data),
        keys: Object.keys(data ?? {})
      });
      return result;
    };
  }
  if (globalThis.JournalEntryPage) globalThis.JournalEntryPage.create = fake.JournalEntryPage.create;

  Hooks.on("updateJournalEntryPage", () => { if (active) hookUpdates += 1; });
  Hooks.on("createJournalEntryPage", () => { if (active) hookCreates += 1; });
  Hooks.on("updateJournalEntry", () => { if (active) hookEntries += 1; });

  return {
    start() { active = true; },
    stop() { active = false; },
    mark() { return { updates: updates.length, creates: creates.length, hookUpdates, hookCreates, hookEntries }; },
    since(mark) {
      const updateSlice = updates.slice(mark.updates);
      const createSlice = creates.slice(mark.creates);
      return {
        updateCount: updateSlice.length,
        createCount: createSlice.length,
        payloadBytes: updateSlice.reduce((sum, entry) => sum + entry.bytes, 0)
          + createSlice.reduce((sum, entry) => sum + entry.bytes, 0),
        updatePayloadBytes: updateSlice.reduce((sum, entry) => sum + entry.bytes, 0),
        createPayloadBytes: createSlice.reduce((sum, entry) => sum + entry.bytes, 0),
        wholeCollectionWrites: updateSlice.filter(entry => entry.wholeCollection).length,
        wholeDocumentWrites: updateSlice.filter(entry => entry.wholeDocument).length,
        narrowWrites: updateSlice.filter(entry => !entry.wholeCollection && !entry.wholeDocument).length,
        updateDurationMs: updateSlice.reduce((sum, entry) => sum + entry.durationMs, 0),
        hookUpdates: hookUpdates - mark.hookUpdates,
        hookCreates: hookCreates - mark.hookCreates,
        hookEntries: hookEntries - mark.hookEntries,
        updateKeys: summarizeKeys(updateSlice.map(entry => entry.keys)),
        updateDocTypes: summarizeDocTypes(updateSlice),
        creates: createSlice.map(entry => ({ docType: entry.docType, bytes: entry.bytes })),
        inFlight
      };
    }
  };
}

function isWholeCollectionKey(key) {
  return key === "system.cards" || key === "system.links" || key === "system.pins"
    || key === "system.pinLinks" || key === "system.labels" || key === "system.saveClaims"
    || key.endsWith(".links") || key.endsWith(".saveClaims");
}

function summarizeKeys(keyLists) {
  const counts = new Map();
  for (const keys of keyLists) {
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 20)
    .map(([key, count]) => ({ key, count }));
}

function summarizeDocTypes(updates) {
  const counts = new Map();
  for (const entry of updates) counts.set(entry.docType, (counts.get(entry.docType) ?? 0) + 1);
  return [...counts.entries()].map(([docType, count]) => ({ docType, count }));
}

function messageTypeCounts(entries) {
  const counts = new Map();
  for (const entry of entries) {
    const type = entry?.message?.type ?? entry?.type ?? "unknown";
    counts.set(type, (counts.get(type) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([type, count]) => ({ type, count }));
}

function entryBytes(entry) {
  return jsonBytes(entry?.message ?? entry);
}

/**
 * Routes one logical command through the selected mode.
 *
 * Relay: emit from the player, deliver to the GM, wait for the GM's reply, then deliver the
 * GM's reply/broadcast messages back to the player. Direct: call the local dispatcher and
 * capture only ephemeral peer messages.
 */
export function createDriver({ mode, socket, env, fake, layout, gm, player, recorder }) {
  const direct = mode === "direct";
  let setUser = user => { globalThis.game.user = user; };

  async function relayCall(message, { expectReply = false, wait = null, timeoutMs = 5000 } = {}) {
    setUser(player);
    const start = env.socketLog.length;
    const returned = expectReply
      ? socket.requestEditReply({ ...message }, { timeoutMs })
      : socket.requestWrite({ ...message });
    let sent = env.socketLog.slice(start).map(entry => entry.message)
      .filter(item => item?.type === message.type);
    if (!sent.length) {
      // A player request can be handled locally if the active GM is this same user; the worker
      // only uses relay with a separate GM, so this is a hard instrumentation failure.
      throw new Error(`relay command ${message.type} was not emitted to the GM`);
    }
    const gmStart = env.socketLog.length;
    setUser(gm);
    for (const command of sent) env.deliver(command, player.id);

    if (expectReply) {
      const wanted = sent[0].requestId;
      await waitFor(() => env.socketLog.slice(gmStart).some(entry =>
        entry.message?.forUserId === player.id
        && (!wanted || entry.message?.requestId === wanted)));
    } else if (wait) {
      await waitFor(wait, { timeoutMs });
      // Give follow-on broadcasts (for example a preview render payload) one turn to emit.
      await sleep(2);
    } else {
      await waitFor(() => env.socketLog.length > gmStart, { timeoutMs: 150, intervalMs: 5 });
      await sleep(5);
    }
    const gmOut = env.socketLog.slice(gmStart);
    setUser(player);
    for (const entry of gmOut) env.deliver(entry.message, gm.id);
    let result;
    if (expectReply) {
      result = await returned;
    } else if (returned?.then) {
      result = await returned;
    }
    return { sent, gmOut, peer: [], result };
  }

  async function directCall(message, { expectReply = false } = {}) {
    setUser(player);
    const start = env.socketLog.length;
    const result = expectReply
      ? await socket.requestEditReply({ ...message }, { timeoutMs: 5000 })
      : await socket.requestWrite({ ...message });
    const peer = env.socketLog.slice(start);
    return { sent: [], gmOut: [], peer, result };
  }

  return {
    setUser,
    async call(message, options = {}) {
      const outcome = direct
        ? await directCall(message, options)
        : await relayCall(message, options);
      return {
        ...outcome,
        localCommands: direct ? 1 : 0,
        relayCommands: direct ? 0 : outcome.sent.length,
        gmMessages: direct ? 0 : outcome.gmOut.length,
        peerMessages: direct ? outcome.peer.length : 0
      };
    },
    resetUser() { setUser(player); }
  };
}

/**
 * Run the four shared operations plus a preview burst. Every operation is wrapped with the same
 * recorder mark, so relay and direct rows are directly comparable.
 */
export async function runOperationSuite({
  driver, recorder, layout, notes, condition, previewCount = 6
}) {
  const results = [];
  const targetMove = notes[0];
  const targetSave = notes[1] ?? notes[0];
  const targetAppearance = notes[2] ?? notes[0];
  const targetPreview = notes[3] ?? notes[0];

  async function operation(name, body) {
    recorder.start();
    const mark = recorder.mark();
    const started = process.hrtime.bigint();
    const calls = [];
    let error = null;
    let errorDetail = null;
    const ctx = {
      call: async (message, options = {}) => {
        const outcome = await driver.call(message, options);
        calls.push({ message, ...outcome });
        return outcome.result;
      }
    };
    try {
      await body(ctx);
    } catch (caught) {
      error = caught?.message ?? String(caught);
      errorDetail = caught?.stack ?? null;
    }
    const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
    const docs = recorder.since(mark);
    const relayCommands = calls.reduce((sum, call) => sum + call.relayCommands, 0);
    const gmMessages = calls.reduce((sum, call) => sum + call.gmMessages, 0);
    const peerMessages = calls.reduce((sum, call) => sum + call.peerMessages, 0);
    const localCommands = calls.reduce((sum, call) => sum + call.localCommands, 0);
    const gmEntries = calls.flatMap(call => call.gmOut ?? []);
    const peerEntries = calls.flatMap(call => call.peer ?? []);
    const sentEntries = calls.flatMap(call => call.sent ?? []);
    const gmTypes = messageTypeCounts(gmEntries);
    const peerTypes = messageTypeCounts(peerEntries);
    const sentTypes = messageTypeCounts(sentEntries);
    const gmInbound = condition.mode === "relay"
      ? sentEntries.length
      : (condition.gmPresent ? peerEntries.length : 0);
    const gmOutbound = condition.mode === "relay" ? gmEntries.length : 0;
    const gmPreviewMessages = condition.mode === "relay"
      ? gmEntries.filter(entry => entry.message?.type === "notePreview").length
      : (condition.gmPresent
        ? peerEntries.filter(entry => entry.message?.type === "directNotePreview").length
        : 0);
    const gmDocWork = condition.mode === "relay" ? docs.updateCount + docs.createCount : 0;
    const gmUiNotifications = condition.gmJournal === "open"
      ? (condition.mode === "relay" ? docs.hookUpdates + docs.hookCreates : 0)
      : 0;
    const gmPreviewRenders = condition.gmJournal === "open" ? gmPreviewMessages : 0;
    const gmBoardRefreshes = condition.gmJournal === "open" && gmDocWork > 0 ? 1 : 0;
    const gmWorkUnits = gmInbound + gmOutbound + gmDocWork + gmUiNotifications
      + gmPreviewRenders + gmBoardRefreshes;
    const row = {
      name,
      error,
      ...(errorDetail ? { errorDetail: errorDetail.split("\n").slice(0, 4) } : {}),
      durationMs: round(durationMs),
      logicalCommands: calls.length,
      localCommands,
      relayCommands,
      gmMessages,
      peerMessages,
      messageCounts: {
        relayCommands: sentTypes,
        gmMessages: gmTypes,
        peerMessages: peerTypes
      },
      bytes: {
        relayCommands: sentEntries.reduce((sum, entry) => sum + entryBytes(entry), 0),
        gmMessages: gmEntries.reduce((sum, entry) => sum + entryBytes(entry), 0),
        peerMessages: peerEntries.reduce((sum, entry) => sum + entryBytes(entry), 0),
        gmInbound: gmEntries.length && condition.mode === "relay"
          ? sentEntries.reduce((sum, entry) => sum + entryBytes(entry), 0)
          : (condition.gmPresent
            ? peerEntries.reduce((sum, entry) => sum + entryBytes(entry), 0) : 0),
        gmOutbound: gmEntries.reduce((sum, entry) => sum + entryBytes(entry), 0),
        documentPayload: docs.payloadBytes
      },
      documents: {
        updates: docs.updateCount,
        creates: docs.createCount,
        payloadBytes: docs.payloadBytes,
        updatePayloadBytes: docs.updatePayloadBytes,
        createPayloadBytes: docs.createPayloadBytes,
        narrowWrites: docs.narrowWrites,
        wholeCollectionWrites: docs.wholeCollectionWrites,
        wholeDocumentWrites: docs.wholeDocumentWrites,
        updateDurationMs: round(docs.updateDurationMs),
        updateKeys: docs.updateKeys,
        updateDocTypes: docs.updateDocTypes,
        hooks: {
          updates: docs.hookUpdates,
          creates: docs.hookCreates,
          entries: docs.hookEntries
        }
      },
      gmWork: {
        inboundMessages: gmInbound,
        inboundBytes: sentEntries.reduce((sum, entry) => sum + entryBytes(entry), 0)
          || (condition.gmPresent
            ? peerEntries.reduce((sum, entry) => sum + entryBytes(entry), 0) : 0),
        outboundMessages: gmOutbound,
        outboundBytes: gmEntries.reduce((sum, entry) => sum + entryBytes(entry), 0),
        documentWrites: gmDocWork,
        uiNotifications: gmUiNotifications,
        previewRenders: gmPreviewRenders,
        boardRefreshes: gmBoardRefreshes,
        totalUnits: gmWorkUnits
      },
      resetUser: driver.resetUser()
    };
    results.push(row);
    recorder.stop();
    return row;
  }

  await operation("createNote", async ctx => {
    const reply = await ctx.call({
      type: "createNote",
      body: "# Created by the GM-free benchmark\n\nSynthetic creation.",
      layout: "plain",
      skin: SKIN,
      x: 80,
      y: 90,
      requestEdit: false
    }, { expectReply: true });
    if (reply?.type !== "noteCreated") throw new Error(`createNote reply: ${reply?.type ?? "none"}`);
  });

  await operation("moveCard", async ctx => {
    const current = layout.system.cards?.[targetMove.id] ?? { x: 40, y: 40 };
    const x = Number(current.x ?? 40) + 37;
    const y = Number(current.y ?? 40) + 19;
    await ctx.call({ type: "moveCard", noteId: targetMove.id, x, y }, {
      wait: () => layout.system.cards?.[targetMove.id]?.x === x
        && layout.system.cards?.[targetMove.id]?.y === y
    });
  });

  await operation("saveMarkdown", async ctx => {
    const grant = await ctx.call({
      type: "beginNoteEdit",
      noteId: targetSave.id,
      clientSessionId: `perf-${condition.id}-save`
    }, { expectReply: true });
    if (grant?.type !== "noteEditGranted") {
      throw new Error(`beginNoteEdit reply: ${grant?.type ?? "none"}`);
    }
    const body = `${targetSave.system.body}\n\nSaved by the synthetic benchmark.`;
    const saved = await ctx.call({
      type: "saveNoteBody",
      noteId: targetSave.id,
      lease: grant.lease,
      sequence: 1,
      baseRevision: grant.revision,
      body,
      geometry: null,
      eventIds: []
    }, { expectReply: true });
    if (saved?.type !== "noteSaveAck") {
      throw new Error(`saveNoteBody reply: ${saved?.type ?? "none"} ${saved?.reason ?? ""}`);
    }
    await ctx.call({
      type: "endNoteEdit",
      noteId: targetSave.id,
      lease: grant.lease,
      sequence: 2,
      baseRevision: saved.revision,
      body,
      geometry: null,
      eventIds: []
    }, { expectReply: true });
  });

  await operation("editAppearance", async ctx => {
    const grant = await ctx.call({
      type: "beginNoteEdit",
      noteId: targetAppearance.id,
      clientSessionId: `perf-${condition.id}-appearance`
    }, { expectReply: true });
    if (grant?.type !== "noteEditGranted") {
      throw new Error(`beginNoteEdit reply: ${grant?.type ?? "none"}`);
    }
    const reply = await ctx.call({
      type: "saveNoteAppearance",
      noteId: targetAppearance.id,
      lease: grant.lease,
      layout: "profile",
      skin: APPEARANCE_SKIN
    }, { expectReply: true });
    if (reply?.type !== "noteAppearanceAck") {
      throw new Error(`saveNoteAppearance reply: ${reply?.type ?? "none"} ${reply?.reason ?? ""}`);
    }
    await ctx.call({
      type: "endNoteEdit",
      noteId: targetAppearance.id,
      lease: grant.lease,
      sequence: 1,
      baseRevision: grant.revision,
      geometry: null,
      eventIds: []
    }, { expectReply: true });
  });

  await operation("typingPreview", async ctx => {
    const grant = await ctx.call({
      type: "beginNoteEdit",
      noteId: targetPreview.id,
      clientSessionId: `perf-${condition.id}-preview`
    }, { expectReply: true });
    if (grant?.type !== "noteEditGranted") {
      throw new Error(`beginNoteEdit reply: ${grant?.type ?? "none"}`);
    }
    for (let index = 1; index <= previewCount; index += 1) {
      await ctx.call({
        type: "previewNoteBody",
        noteId: targetPreview.id,
        lease: grant.lease,
        sequence: index,
        body: `${targetPreview.system.body}\n\nDraft keystroke ${index}`
      }, {
        wait: () => true
      });
    }
    await ctx.call({
      type: "endNoteEdit",
      noteId: targetPreview.id,
      lease: grant.lease,
      sequence: previewCount + 1,
      baseRevision: grant.revision,
      geometry: null,
      eventIds: []
    }, { expectReply: true });
  });

  recorder.stop();
  return results;
}

/**
 * Measure the direct save handler through a tiny fake transport. The only injected behaviour is
 * `dispatchDirect`: there is no socket, no GM and no browser. The configured settle window is
 * reported separately so module work and the deliberate post-write wait are not conflated.
 */
export async function runLatencyBenchmark({
  dispatchDirect, fake, shared, player, recorder, samples = 6, settleMs = 600,
  noteBodyChars = 1200, conditionId = "latency"
}) {
  const note = await fake.JournalEntryPage.create({
    name: `latency-note-${settleMs}`,
    type: NOTE_TYPE,
    system: {
      schemaVersion: 2,
      body: `# Latency\n\n${"x".repeat(noteBodyChars)}`,
      revision: 0,
      layout: "plain",
      skin: SKIN,
      attachment: {
        mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
      },
      links: [],
      authorId: player.id,
      createdAt: 1,
      updatedAt: 1,
      deleted: null,
      lastSave: null,
      saveClaims: {}
    }
  }, { parent: shared });

  let requestCounter = 0;
  const requestId = () => `lat-${String(requestCounter++).padStart(8, "0")}`;
  const transport = {
    begin(payload) {
      return dispatchDirect({
        type: "beginNoteEdit",
        noteId: payload.noteId,
        clientSessionId: payload.clientSessionId,
        requestId: requestId()
      }, { expectReply: true });
    },
    save(payload) {
      return dispatchDirect({
        type: "saveNoteBody",
        ...payload,
        requestId: requestId()
      }, { expectReply: true });
    },
    end(payload) {
      return dispatchDirect({
        type: "endNoteEdit",
        ...payload,
        requestId: requestId()
      }, { expectReply: true });
    }
  };

  const session = `latency-${conditionId}-${settleMs}`;
  const grant = await transport.begin({ noteId: note.id, clientSessionId: session });
  if (grant?.type !== "noteEditGranted") {
    return { error: `begin reply ${grant?.type ?? "none"}`, settleMs, samples: [] };
  }
  let revision = grant.revision;
  let sequence = 0;
  const series = [];
  for (let index = 0; index <= samples; index += 1) {
    sequence += 1;
    const body = `# Latency\n\n${"x".repeat(noteBodyChars)}\n\nsample ${index}`;
    recorder.start();
    const mark = recorder.mark();
    const started = process.hrtime.bigint();
    const reply = await transport.save({
      noteId: note.id,
      lease: grant.lease,
      sequence,
      baseRevision: revision,
      body,
      geometry: null,
      eventIds: []
    });
    const totalMs = Number(process.hrtime.bigint() - started) / 1e6;
    const docs = recorder.since(mark);
    recorder.stop();
    if (reply?.type !== "noteSaveAck") {
      series.push({
        index, error: `save reply ${reply?.type ?? "none"} ${reply?.reason ?? ""}`,
        totalMs: round(totalMs)
      });
      revision = reply?.revision ?? revision;
      continue;
    }
    revision = reply.revision;
    series.push({
      index,
      totalMs: round(totalMs),
      writeMs: round(docs.updateDurationMs),
      documentWrites: docs.updateCount,
      moduleSideMs: round(Math.max(0, totalMs - settleMs))
    });
  }
  await transport.end({
    noteId: note.id, lease: grant.lease, sequence: sequence + 1, baseRevision: revision,
    geometry: null, eventIds: []
  });
  const warmup = series.shift() ?? null;
  const valid = series.filter(row => Number.isFinite(row.totalMs));
  return {
    settleMs,
    samples: series,
    warmup,
    stats: {
      total: percentiles(valid.map(row => row.totalMs)),
      write: percentiles(valid.map(row => row.writeMs)),
      moduleSide: percentiles(valid.map(row => row.moduleSideMs))
    },
    noteBodyChars,
    noteBodyBytes: byteSize(note.system.body)
  };
}

/** Expand either a claim array or the object-keyed transport value without assuming a format. */
export function claimEntries(raw) {
  if (Array.isArray(raw)) return raw.map((value, index) => ({ key: String(value?.id ?? index), value }));
  if (!raw || typeof raw !== "object") return [];
  return Object.entries(raw).filter(([, value]) => value && typeof value === "object" && !Array.isArray(value))
    .map(([key, value]) => ({ key, value }));
}

export function claimFormat(raw) {
  if (raw == null) return "empty";
  if (Array.isArray(raw)) return "array";
  if (typeof raw !== "object") return "invalid";
  const entries = claimEntries(raw);
  if (!entries.length) return "empty-object";
  const withId = entries.filter(({ value }) => typeof value.id === "string" && value.id).length;
  const sessionKeyed = entries.filter(({ key, value }) => value.clientSessionId === key).length;
  if (withId && sessionKeyed) return "object-with-id-and-session-alias";
  if (withId) return "object-keyed-id";
  if (sessionKeyed) return "object-keyed-session";
  return "object-keyed-unknown";
}

export function claimStats(page) {
  const raw = page?.system?.saveClaims;
  const entries = claimEntries(raw);
  const withId = entries.filter(({ value }) => typeof value.id === "string" && !!value.id);
  const ids = entries.map(({ key, value }) => value.id ?? key);
  const uniqueIds = [...new Set(ids)];
  return {
    format: claimFormat(raw),
    count: entries.length,
    uniqueIdCount: uniqueIds.length,
    aliasCount: entries.length - uniqueIds.length,
    canonicalWithId: withId.length,
    bytes: byteSize(raw ?? null),
    bodyBytes: byteSize(page?.system?.body ?? ""),
    lastSaveBytes: byteSize(page?.system?.lastSave ?? null),
    ids: entries.map(({ key, value }) => value.id ?? key).slice(0, 8),
    oldestAt: entries.reduce((oldest, { value }) => {
      const at = Number(value?.at);
      if (!Number.isFinite(at)) return oldest;
      return oldest === null ? at : Math.min(oldest, at);
    }, null),
    newestAt: entries.reduce((newest, { value }) => {
      const at = Number(value?.at);
      if (!Number.isFinite(at)) return newest;
      return newest === null ? at : Math.max(newest, at);
    }, null)
  };
}

/**
 * Create a claim record shape that both the current object-keyed transport and a future array
 * value can read. The benchmark never sends this over the socket; it only seeds document data.
 */
function probeClaim({ id, at, body, owner, unresolved = false }) {
  return {
    id,
    requestId: id,
    clientSessionId: "probe-session",
    sequence: 0,
    baseRevision: 0,
    revision: 0,
    bodyHash: "",
    body,
    authorId: owner,
    at,
    ...(unresolved ? { unresolved: true } : {})
  };
}

export async function runStoredSizeBenchmark({
  dispatchDirect, fake, shared, player, settleMs = 0, longBodyChars = 12000,
  repeatedSaves = 24, staleClaims = 48
}) {
  let requestCounter = 0;
  const requestId = () => `stored-${String(requestCounter++).padStart(8, "0")}`;
  const longBody = `# Long note\n\n${"y".repeat(longBodyChars)}`;
  const note = async name => fake.JournalEntryPage.create({
    name,
    type: NOTE_TYPE,
    system: {
      schemaVersion: 2,
      body: longBody,
      revision: 0,
      layout: "plain",
      skin: SKIN,
      attachment: {
        mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
      },
      links: [],
      authorId: player.id,
      createdAt: 1,
      updatedAt: 1,
      deleted: null,
      lastSave: null,
      saveClaims: {}
    }
  }, { parent: shared });

  const begin = async (page, session) => dispatchDirect({
    type: "beginNoteEdit", noteId: page.id, clientSessionId: session, requestId: requestId()
  }, { expectReply: true });
  const save = async (page, grant, { sequence, baseRevision, body }) => dispatchDirect({
    type: "saveNoteBody",
    noteId: page.id,
    lease: grant.lease,
    sequence,
    baseRevision,
    body,
    geometry: null,
    eventIds: [],
    requestId: requestId()
  }, { expectReply: true });

  const repeated = await note("stored-repeated");
  const repeatedGrant = await begin(repeated, "stored-repeated-session");
  let repeatedRevision = repeatedGrant.revision;
  const repeatedSeries = [];
  for (let index = 1; index <= repeatedSaves; index += 1) {
    const reply = await save(repeated, repeatedGrant, {
      sequence: index,
      baseRevision: repeatedRevision,
      body: `${longBody}\n\nrevision ${index}`
    });
    repeatedRevision = reply?.revision ?? repeatedRevision;
    const stats = claimStats(repeated);
    repeatedSeries.push({
      save: index,
      reply: reply?.type ?? "none",
      bodyBytes: stats.bodyBytes,
      claimBytes: stats.bytes,
      claimCount: stats.count,
      uniqueClaimCount: stats.uniqueIdCount,
      totalStoredBytes: stats.bodyBytes + stats.bytes
    });
  }
  const repeatedFinal = claimStats(repeated);
  await dispatchDirect({
    type: "endNoteEdit", noteId: repeated.id, lease: repeatedGrant.lease,
    sequence: repeatedSaves + 1, baseRevision: repeatedRevision, geometry: null, eventIds: [],
    requestId: requestId()
  }, { expectReply: true });

  const many = await note("stored-many-sessions");
  const seedGrant = await begin(many, "stored-many-seed");
  const seed = await save(many, seedGrant, {
    sequence: 1, baseRevision: seedGrant.revision, body: `${longBody}\n\nseed`
  });
  let manyRevision = seed?.revision ?? seedGrant.revision;
  const manySeries = [];
  for (let index = 0; index < staleClaims; index += 1) {
    const grant = await begin(many, `stored-many-${index}`);
    const reply = await save(many, grant, {
      sequence: 1,
      baseRevision: 0,
      body: `${longBody}\n\nstale ${index}`
    });
    const stats = claimStats(many);
    if (index === 0 || index === staleClaims - 1 || stats.count > 20) {
      manySeries.push({
        attempt: index + 1,
        reply: reply?.type ?? "none",
        reason: reply?.reason ?? null,
        claimCount: stats.count,
        uniqueClaimCount: stats.uniqueIdCount,
        claimBytes: stats.bytes
      });
    }
  }
  manyRevision = many.system.revision;
  const manyFinal = claimStats(many);

  const ttl = await note("stored-ttl-probe");
  const ttlGrant = await begin(ttl, "stored-ttl-seed");
  const ttlSeed = await save(ttl, ttlGrant, {
    sequence: 1, baseRevision: ttlGrant.revision, body: `${longBody}\n\nseed`
  });
  const now = Date.now();
  const probeBody = `${longBody}\n\nold claim`;
  const probes = [
    ["probe-old-8d", now - 8 * 24 * 60 * 60 * 1000, false],
    ["probe-old-15d", now - 15 * 24 * 60 * 60 * 1000, false],
    ["probe-unresolved-20d", now - 20 * 24 * 60 * 60 * 1000, true]
  ];
  const existing = ttl.system.saveClaims;
  if (Array.isArray(existing)) {
    ttl.system.saveClaims = probes.map(([id, at, unresolved]) =>
      probeClaim({ id, at, body: probeBody, owner: player.id, unresolved }));
  } else {
    ttl.system.saveClaims = Object.fromEntries(probes.map(([id, at, unresolved]) => [
      id, probeClaim({ id, at, body: probeBody, owner: player.id, unresolved })
    ]));
  }
  const ttlTrigger = await begin(ttl, "stored-ttl-trigger");
  const ttlReply = await save(ttl, ttlTrigger, {
    sequence: 1, baseRevision: ttlSeed?.revision ?? ttlTrigger.revision,
    body: `${longBody}\n\ntriggered save`
  });
  const ttlFinal = claimStats(ttl);
  const retainedRawKeys = claimEntries(ttl.system.saveClaims).map(({ key, value }) => value.id ?? key);
  const retainedKeys = [...new Set(retainedRawKeys)];
  await dispatchDirect({
    type: "endNoteEdit", noteId: ttl.id, lease: ttlTrigger.lease,
    sequence: 2, baseRevision: ttlReply?.revision ?? ttlSeed?.revision ?? 0,
    geometry: null, eventIds: [], requestId: requestId()
  }, { expectReply: true });

  const old8Retained = retainedKeys.includes("probe-old-8d");
  const old15Retained = retainedKeys.includes("probe-old-15d");
  const unresolved20Retained = retainedKeys.includes("probe-unresolved-20d");
  return {
    settleMs,
    longBodyChars,
    longBodyBytes: byteSize(longBody),
    repeatedSessions: {
      saves: repeatedSaves,
      series: repeatedSeries,
      final: repeatedFinal,
      growthBytes: repeatedSeries.length
        ? repeatedSeries.at(-1).totalStoredBytes - repeatedSeries[0].totalStoredBytes : 0
    },
    manySessions: {
      staleAttempts: staleClaims,
      series: manySeries,
      final: manyFinal,
      observedClaimCap: manyFinal.uniqueIdCount,
      rawStoredEntryCount: manyFinal.count,
      aliasCount: manyFinal.aliasCount,
      capReached: manyFinal.uniqueIdCount >= Math.min(staleClaims, 32)
    },
    ttl: {
      retainedKeys,
      retainedRawKeys,
      retainedCount: retainedKeys.length,
      old8DaysRetained: old8Retained,
      old15DaysRetained: old15Retained,
      unresolved20DaysRetained: unresolved20Retained,
      inferredTtlBand: old15Retained ? ">15d" : (old8Retained ? ">8d and <=15d" : "<=8d"),
      final: ttlFinal
    }
  };
}

export function aggregateOperations(rows) {
  const sums = {
    logicalCommands: 0, localCommands: 0, relayCommands: 0, gmMessages: 0, peerMessages: 0,
    relayCommandBytes: 0, gmMessageBytes: 0, peerMessageBytes: 0,
    documentUpdates: 0, documentCreates: 0, documentPayloadBytes: 0,
    narrowWrites: 0, wholeCollectionWrites: 0, wholeDocumentWrites: 0,
    gmInbound: 0, gmOutbound: 0, gmDocumentWrites: 0, gmUiNotifications: 0,
    gmPreviewRenders: 0, gmBoardRefreshes: 0, gmWorkUnits: 0, durationMs: 0
  };
  for (const row of rows) {
    sums.logicalCommands += row.logicalCommands;
    sums.localCommands += row.localCommands;
    sums.relayCommands += row.relayCommands;
    sums.gmMessages += row.gmMessages;
    sums.peerMessages += row.peerMessages;
    sums.relayCommandBytes += row.bytes.relayCommands;
    sums.gmMessageBytes += row.bytes.gmMessages;
    sums.peerMessageBytes += row.bytes.peerMessages;
    sums.documentUpdates += row.documents.updates;
    sums.documentCreates += row.documents.creates;
    sums.documentPayloadBytes += row.documents.payloadBytes;
    sums.narrowWrites += row.documents.narrowWrites;
    sums.wholeCollectionWrites += row.documents.wholeCollectionWrites;
    sums.wholeDocumentWrites += row.documents.wholeDocumentWrites;
    sums.gmInbound += row.gmWork.inboundMessages;
    sums.gmOutbound += row.gmWork.outboundMessages;
    sums.gmDocumentWrites += row.gmWork.documentWrites;
    sums.gmUiNotifications += row.gmWork.uiNotifications;
    sums.gmPreviewRenders += row.gmWork.previewRenders;
    sums.gmBoardRefreshes += row.gmWork.boardRefreshes;
    sums.gmWorkUnits += row.gmWork.totalUnits;
    sums.durationMs += row.durationMs ?? 0;
  }
  for (const key of Object.keys(sums)) sums[key] = round(sums[key]);
  return sums;
}
