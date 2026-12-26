import { test } from "node:test";
import assert from "node:assert/strict";
import {
  installFoundry, makeContainers, makeUser, JournalEntryPage, FakePage
} from "./fake-foundry.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";
import {
  MODULE_ID } from "../scripts/store/write-mode.mjs";
import {
  BOARD_GEOMETRY_RESERVATIONS_KEY, BOARD_GEOMETRY_TTL_MS, BOARD_RESERVATION_MEMBERSHIP
} from "../scripts/socket/direct-board-guard.mjs";
import {
  clearDirectHistory, directHistoryState, replayDirectHistory
} from "../scripts/direct-history.mjs";
import { readLinks } from "../scripts/board/link-store.mjs";

const SKIN = {
  paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0
};
const GM_ID = "ObjGuardGM000001";
const ALICE_ID = "ObjGuardAlice001";
const BOB_ID = "ObjGuardBob00001";
let socket = null;

function board(x = 0, y = 0, name = "Board") {
  return { x, y, width: 1200, height: 900, name, createdBy: GM_ID };
}

function card(x, y, boardId = "a", anchors = null) {
  return {
    x, y, boardId,
    sizing: { mode: "manual", width: 240, minHeight: 140 },
    autoSizeOrigin: { x: x + 120, y },
    rotation: 0,
    ports: ["left", "right"],
    anchors: anchors ?? {
      main: { kind: "main", x: 0.5, y: 0, createdBy: ALICE_ID }
    }
  };
}

function pin(x, y, boardId = "a") {
  return { noteId: "", x, y, boardId, isDefault: false, createdBy: ALICE_ID };
}

function label(x, y, text = "Loose", boardId = "a") {
  return {
    text, x, y, size: 14, color: "", stamp: "", noteId: "", boardId, corner: "bottom-right"
  };
}

/** Emulates LayoutModel cleaning persisted nested records with schema defaults. */
function normalizeLayoutModel(system) {
  if (!system || typeof system !== "object") return system;
  for (const card of Object.values(system.cards ?? {})) {
    if (!card || typeof card !== "object") continue;
    for (const anchor of Object.values(card.anchors ?? {})) {
      if (!anchor || typeof anchor !== "object") continue;
      if (!Object.hasOwn(anchor, "appearance")) anchor.appearance = null;
      if (typeof anchor.createdBy !== "string") anchor.createdBy = "";
    }
  }
  for (const pin of Object.values(system.pins ?? {})) {
    if (!pin || typeof pin !== "object") continue;
    if (typeof pin.boardId !== "string") pin.boardId = "";
    if (typeof pin.createdBy !== "string") pin.createdBy = "";
    if (typeof pin.noteId !== "string") pin.noteId = "";
    if (typeof pin.isDefault !== "boolean") pin.isDefault = false;
    if (!Object.hasOwn(pin, "appearance")) pin.appearance = null;
  }
  for (const item of Object.values(system.labels ?? {})) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.boardId !== "string") item.boardId = "";
    if (typeof item.text !== "string") item.text = "";
    if (!Number.isFinite(item.x)) item.x = 0;
    if (!Number.isFinite(item.y)) item.y = 0;
    if (!Number.isFinite(item.size)) item.size = 12;
    if (typeof item.color !== "string") item.color = "";
    if (typeof item.stamp !== "string") item.stamp = "";
    if (typeof item.noteId !== "string") item.noteId = "";
    if (typeof item.corner !== "string") item.corner = "bottom-right";
  }
  for (const link of Object.values(system.pinLinks ?? {})) {
    if (!link || typeof link !== "object") continue;
    if (typeof link.label !== "string") link.label = "";
    if (typeof link.color !== "string") link.color = "";
    if (typeof link.secondaryColor !== "string") link.secondaryColor = "";
    if (typeof link.material !== "string") link.material = "linen";
    if (!Number.isFinite(link.thickness)) link.thickness = 7;
    if (!Number.isFinite(link.slack)) link.slack = 0;
    if (typeof link.pattern !== "string") link.pattern = "continuous";
    if (typeof link.ends !== "string") link.ends = "standard";
    if (!Object.hasOwn(link, "appearance")) link.appearance = null;
  }
  return system;
}

function detachedSnapshot(page) {
  return {
    id: page.id,
    _id: page._id,
    name: page.name,
    type: page.type,
    parent: page.parent,
    ownership: structuredClone(page.ownership ?? {}),
    flags: structuredClone(page.flags ?? {}),
    system: structuredClone(page.system ?? {}),
    async update() { throw new Error("detached snapshot must not be updated"); }
  };
}

const deferred = () => {
  let resolve;
  const promise = new Promise(res => { resolve = res; });
  return { promise, resolve };
};
const turn = () => new Promise(resolve => setImmediate(resolve));

async function waitFor(predicate, label = "condition") {
  for (let index = 0; index < 10000; index += 1) {
    if (predicate()) return;
    await turn();
  }
  throw new Error(`${label} was not reached`);
}

async function setupWorld({
  boards = { a: board(), b: board(1400, 0, "B") },
  cards = {},
  pins = {},
  labels = {},
  pinLinks = {},
  noteLinks = {},
  normalizeLayout = false
} = {}) {
  const gm = makeUser(GM_ID, { isGM: true, name: "GM" });
  const alice = makeUser(ALICE_ID, { name: "Alice" });
  const bob = makeUser(BOB_ID, { name: "Bob" });
  const env = installFoundry({ user: gm, users: [gm, alice, bob] });
  const containers = await makeContainers(env, { boards });
  await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
  assert.equal((await reconcileDirectPermissions()).ok, true);
  gm.active = false;
  if (!socket) socket = await import("../scripts/socket.mjs");
  const serverShared = containers.shared;
  const serverLayout = serverShared.pages.get(containers.ids.layoutPage);
  const clock = { now: 1_700_000_000_000 };
  game.time = { get serverTime() { return clock.now; } };
  serverLayout.system.cards = structuredClone(cards);
  serverLayout.system.pins = structuredClone(pins);
  serverLayout.system.labels = structuredClone(labels);
  serverLayout.system.pinLinks = structuredClone(pinLinks);
  if (normalizeLayout) normalizeLayoutModel(serverLayout.system);

  const originalJournal = game.journal;
  const originalDatabase = JournalEntryPage.database;
  const originalCreate = JournalEntryPage.create;
  for (const id of Object.keys(cards)) {
    await originalCreate.call(JournalEntryPage, {
      _id: id,
      name: `jn-note-${id}`,
      type: `${MODULE_ID}.note`,
      system: {
        schemaVersion: 2, body: `# ${id}`, revision: 0, layout: "plain", skin: { ...SKIN },
        attachment: {
          mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
        },
        links: structuredClone(noteLinks[id] ?? []),
        authorId: ALICE_ID, createdAt: 1, updatedAt: 1, deleted: null, lastSave: null
      }
    }, { parent: serverShared, keepId: true });
  }

  const clients = new Map();
  const clientsByShared = new Map();
  let databaseHook = null;
  game.journal = {
    get(id) {
      if (id === serverShared.id) return clients.get(game.user?.id)?.shared ?? serverShared;
      return originalJournal.get?.(id);
    }
  };
  JournalEntryPage.database = {
    async get(_DocumentClass, { query } = {}) {
      const id = query?._id;
      if (databaseHook) {
        const result = await databaseHook(id);
        if (result !== undefined) return result;
      }
      const page = id === serverLayout.id ? serverLayout : serverShared.pages.get(id) ?? null;
      return page ? [detachedSnapshot(page)] : [];
    }
  };

  function installPage(client, serverPage) {
    const live = new FakePage({
      _id: serverPage.id,
      name: serverPage.name,
      type: serverPage.type,
      ownership: structuredClone(serverPage.ownership ?? {}),
      flags: structuredClone(serverPage.flags ?? {}),
      system: structuredClone(serverPage.system ?? {})
    }, null);
    const baseUpdate = live.update.bind(live);
    live.update = async function update(changes) {
      const write = async () => {
        const result = await serverPage.update(changes);
        if (normalizeLayout && serverPage.id === serverLayout.id) {
          normalizeLayoutModel(serverPage.system);
        }
        await baseUpdate(changes);
        if (normalizeLayout && serverPage.id === serverLayout.id) {
          normalizeLayoutModel(live.system);
        }
        return result === null || result === false ? result : live;
      };
      if (serverPage.id === serverLayout.id) {
        client.layoutWrites.push(structuredClone(changes));
        if (client.onLayoutWrite) {
          const outcome = await client.onLayoutWrite(changes, { client, live, serverPage, write });
          if (outcome !== undefined) return outcome;
        }
      } else {
        client.pageWrites.push({ id: serverPage.id, changes: structuredClone(changes) });
        if (client.onPageWrite) {
          const outcome = await client.onPageWrite(changes, { client, live, serverPage, write });
          if (outcome !== undefined) return outcome;
        }
      }
      return write();
    };
    client.livePages.set(serverPage.id, live);
    client.shared.pages.set(serverPage.id, live);
    return live;
  }

  function makeClient(user) {
    const shared = {
      id: serverShared.id, name: serverShared.name,
      flags: structuredClone(serverShared.flags ?? {}),
      ownership: structuredClone(serverShared.ownership ?? {}),
      pages: new Map()
    };
    const client = {
      user, shared, layout: null, livePages: new Map(),
      layoutWrites: [], pageWrites: [], onLayoutWrite: null, onPageWrite: null
    };
    clientsByShared.set(shared, client);
    for (const serverPage of serverShared.pages.values()) installPage(client, serverPage);
    client.layout = client.livePages.get(serverLayout.id);
    return client;
  }

  const aliceClient = makeClient(alice);
  const bobClient = makeClient(bob);
  clients.set(alice.id, aliceClient);
  clients.set(bob.id, bobClient);

  function syncClient(client) {
    for (const [id, live] of client.livePages) {
      const serverPage = id === serverLayout.id ? serverLayout : serverShared.pages.get(id);
      if (!serverPage) continue;
      live.name = serverPage.name;
      live.type = serverPage.type;
      live.flags = structuredClone(serverPage.flags ?? {});
      live.ownership = structuredClone(serverPage.ownership ?? {});
      live.system = structuredClone(serverPage.system ?? {});
    }
  }

  const startWrite = (client, message) => {
    game.user = client.user;
    return socket.requestEditReply(message);
  };
  const startReply = startWrite;
  const reservations = () =>
    serverLayout.flags?.[MODULE_ID]?.[BOARD_GEOMETRY_RESERVATIONS_KEY] ?? {};
  const restore = () => {
    if (originalJournal === undefined) delete game.journal;
    else game.journal = originalJournal;
    if (originalDatabase === undefined) delete JournalEntryPage.database;
    else JournalEntryPage.database = originalDatabase;
    JournalEntryPage.create = originalCreate;
  };
  return {
    env, gm, alice, bob, containers, serverShared, serverLayout, clock,
    aliceClient, bobClient, reservations, syncClient,
    setDatabaseHook: hook => { databaseHook = hook; },
    startWrite, startReply, restore
  };
}

const isPublish = changes => Object.keys(changes).some(key =>
  key.startsWith(`flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}.`)
  && !key.includes(".-="));
const systemKeys = changes => Object.keys(changes).filter(key => key.startsWith("system."));
const undo = (client, userId, notices = []) => replayDirectHistory("undo", {
  userId, shared: client.shared, notify: message => notices.push(message)
});
const history = (client, userId) => directHistoryState({ userId, shared: client.shared });
const refused = result => !(result === true || result?.ok === true);

test("realistic normalized post-write supports two simultaneous creators and dispatch undo/redo", async () => {
  const w = await setupWorld({ normalizeLayout: true });
  try {
    const gate = deferred();
    for (const client of [w.aliceClient, w.bobClient]) {
      client.onLayoutWrite = async (changes, { write }) => {
        const result = await write();
        if (isPublish(changes)) await gate.promise;
        return result;
      };
    }
    const aliceTask = w.startReply(w.aliceClient, {
      type: "addLabel", text: "Normalized label", x: 300, y: 320
    });
    const bobTask = w.startReply(w.bobClient, {
      type: "boardPinAction", action: { type: "add", x: 500, y: 500 }
    });
    await waitFor(() => Object.keys(w.reservations()).length === 2, "two normalized claims");
    gate.resolve();
    const [alice, bob] = await Promise.all([aliceTask, bobTask]);
    assert.equal(alice.ok, true, JSON.stringify(alice));
    assert.equal(bob.ok, true, JSON.stringify(bob));
    assert.equal("changes" in alice, false, "no internal changes leak in a user reply");
    assert.equal("plan" in alice, false, "no internal plan leaks in a user reply");
    assert.equal("changes" in bob, false);
    assert.equal("plan" in bob, false);
    assert.equal(w.serverLayout.system.pins[bob.pinId].appearance, null);
    assert.equal(w.serverLayout.system.labels[alice.labelId].corner, "bottom-right");
    assert.equal(w.serverLayout.system.labels[alice.labelId].boardId, "a");
    assert.equal(history(w.aliceClient, w.alice.id).canUndo, true);
    assert.equal(history(w.bobClient, w.bob.id).canUndo, true);

    assert.equal(await undo(w.aliceClient, w.alice.id), true);
    assert.equal(w.serverLayout.system.labels[alice.labelId], undefined);
    assert.ok(w.serverLayout.system.pins[bob.pinId], "peer pin survives Alice undo");
    assert.equal(await replayDirectHistory("redo", {
      userId: w.alice.id, shared: w.aliceClient.shared, notify: () => {}
    }), true);
    assert.equal(w.serverLayout.system.labels[alice.labelId].corner, "bottom-right");

    assert.equal(await undo(w.bobClient, w.bob.id), true);
    assert.equal(w.serverLayout.system.pins[bob.pinId], undefined);
    assert.ok(w.serverLayout.system.labels[alice.labelId], "peer label survives Bob undo");
    assert.equal(await replayDirectHistory("redo", {
      userId: w.bob.id, shared: w.bobClient.shared, notify: () => {}
    }), true);
    assert.equal(w.serverLayout.system.pins[bob.pinId].appearance, null);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("normalized verification rejects a peer change to an intended value", async () => {
  const w = await setupWorld({ normalizeLayout: true });
  try {
    let labelId = null;
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      const keys = systemKeys(changes);
      if (keys.length) {
        const result = await write();
        const created = keys.find(key => key.startsWith("system.labels."));
        if (created && !labelId) {
          labelId = created.split(".")[2];
          await w.serverLayout.update({
            [`system.labels.${labelId}.text`]: "Peer overwrite",
            [`system.labels.${labelId}.unexpected`]: true
          });
        }
        return result;
      }
      return undefined;
    };
    const result = await w.startReply(w.aliceClient, {
      type: "addLabel", text: "Normalized peer check", x: 300, y: 300
    });
    assert.equal(refused(result), true);
    assert.ok(labelId);
    assert.equal(w.serverLayout.system.labels[labelId].text, "Peer overwrite");
    assert.equal(w.serverLayout.system.labels[labelId].unexpected, true,
      "an untrusted extra key is not ignored by verification");
    assert.equal(history(w.aliceClient, w.alice.id).canUndo, false);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("simultaneous disjoint pin and label creation both persist with keyed claims", async () => {
  const w = await setupWorld();
  try {
    const gate = deferred();
    for (const client of [w.aliceClient, w.bobClient]) {
      client.onLayoutWrite = async (changes, { write }) => {
        const result = await write();
        if (isPublish(changes)) await gate.promise;
        return result;
      };
    }
    const aliceLabel = w.startWrite(w.aliceClient, {
      type: "addLabel", text: "Alice", x: 300, y: 320
    });
    const bobPin = w.startWrite(w.bobClient, {
      type: "boardPinAction", action: { type: "add", x: 500, y: 500 }
    });
    await waitFor(() => Object.keys(w.reservations()).length === 2, "two disjoint claims");
    const records = Object.values(w.reservations());
    assert.ok(records.every(record => record.kind === BOARD_RESERVATION_MEMBERSHIP));
    assert.ok(records.every(record => Array.isArray(record.members) && record.members.length === 1));
    assert.ok(records.every(record => ["pins", "labels"].includes(record.members[0].kind)));
    gate.resolve();
    const [labelResult, pinResult] = await Promise.all([aliceLabel, bobPin]);
    assert.equal(labelResult.ok, true, JSON.stringify(labelResult));
    assert.equal(pinResult.ok, true, JSON.stringify(pinResult));
    assert.equal(Object.keys(w.serverLayout.system.labels).length, 1);
    assert.equal(Object.keys(w.serverLayout.system.pins).length, 1);
    assert.equal(w.serverLayout.system.pins[pinResult.pinId].boardId, "a");
    assert.equal(w.serverLayout.system.labels[labelResult.labelId].boardId, "a");
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("same-item label move versus delete has one winner and the stale loser creates no history", async () => {
  const labelId = "GuardLabel000001";
  const w = await setupWorld({ labels: { [labelId]: label(300, 300) } });
  try {
    const gate = deferred();
    const reached = deferred();
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      if (systemKeys(changes).some(key => key.startsWith(`system.labels.${labelId}.`))) {
        reached.resolve();
        await gate.promise;
      }
      return undefined;
    };
    const moveTask = w.startWrite(w.aliceClient, {
      type: "updateLabel", labelId, x: 420, y: 430
    });
    await reached.promise;
    assert.equal(Object.keys(w.reservations()).length, 1, "move claim is live");
    const deleteTask = w.startWrite(w.bobClient, { type: "removeLabel", labelId });
    await waitFor(() => w.bobClient.layoutWrites.length >= 1, "delete attempt");
    gate.resolve();
    const [moved, deleted] = await Promise.all([moveTask, deleteTask]);
    assert.equal(moved.ok, true, JSON.stringify(moved));
    assert.equal(refused(deleted), true);
    assert.equal(w.serverLayout.system.labels[labelId].x, 420);
    assert.equal(w.serverLayout.system.labels[labelId].y, 430);
    assert.deepEqual(Object.keys(w.reservations()), []);
    assert.equal(history(w.bobClient, w.bob.id).canUndo, false);
    assert.equal(history(w.aliceClient, w.alice.id).canUndo, true);
    void labelId;
  } finally {
    w.restore();
  }
});

test("stale label and pin updates delete nothing and never resurrect a missing member", async () => {
  const labelId = "MissingLabel0001";
  const pinId = "MissingPin000001";
  const w = await setupWorld({
    labels: { [labelId]: label(300, 300) }, pins: { [pinId]: pin(500, 500) }
  });
  try {
    const deletedLabel = await w.startWrite(w.bobClient, { type: "removeLabel", labelId });
    assert.equal(deletedLabel.ok, true);
    const deletedPin = await w.startWrite(w.bobClient, {
      type: "boardPinAction", action: { type: "delete", ref: `p:${pinId}` }
    });
    assert.equal(deletedPin.ok, true);
    const staleUpdate = await w.startWrite(w.aliceClient, {
      type: "updateLabel", labelId, text: "Ghost"
    });
    assert.equal(refused(staleUpdate), true);
    const staleMove = await w.startWrite(w.aliceClient, {
      type: "boardPinAction", action: {
        type: "move", ref: `p:${pinId}`, noteId: "", x: 600, y: 600
      }
    });
    assert.equal(refused(staleMove), true);
    assert.equal(w.serverLayout.system.labels[labelId], undefined);
    assert.equal(w.serverLayout.system.pins[pinId], undefined);
    assert.deepEqual(Object.keys(w.reservations()), []);
    assert.equal(history(w.aliceClient, w.alice.id).canUndo, false);
  } finally {
    w.restore();
  }
});

test("lock granted while a new pin or stamp write waits refuses without writes", async () => {
  const noteId = "GuardNote0000001";
  const anchors = {
    main: { kind: "main", x: 0.5, y: 0, createdBy: ALICE_ID },
    MinorANCHOR00001: { kind: "minor", x: 0.3, y: 0.4, createdBy: ALICE_ID }
  };
  const w = await setupWorld({ cards: { [noteId]: card(300, 300, "a", anchors) } });
  const edit = await import("../scripts/edit-session.mjs");
  let held = null;
  try {
    w.aliceClient.onLayoutWrite = async (changes) => {
      if (isPublish(changes) && !held) {
        held = edit.grantLease({ noteId, userId: w.bob.id, clientSessionId: "obj-lock" });
      }
      return undefined;
    };
    const anchorMove = await w.startWrite(w.aliceClient, {
      type: "moveCardAnchor", noteId, anchorId: "MinorANCHOR00001", x: 0.6, y: 0.5
    });
    assert.equal(refused(anchorMove), true);
    assert.equal(anchorMove.reason, "locked");
    assert.equal(w.serverLayout.system.cards[noteId].anchors.MinorANCHOR00001.x, 0.3);
    assert.deepEqual(Object.keys(w.reservations()), []);
    const stamp = await w.startWrite(w.aliceClient, {
      type: "addLabel", noteId, stamp: "flag", x: 4, y: 8
    });
    assert.equal(refused(stamp), true);
    assert.equal(Object.keys(w.serverLayout.system.labels).length, 0);
    assert.equal(history(w.aliceClient, w.alice.id).canUndo, false);
  } finally {
    if (held?.lease) edit.releaseLease(held.lease);
    w.restore();
  }
});

test("cancelled label commit releases only its claim and records no history", async () => {
  const w = await setupWorld();
  try {
    w.aliceClient.onLayoutWrite = async (changes) => {
      if (systemKeys(changes).some(key => key.startsWith("system.labels."))) return null;
      return undefined;
    };
    const result = await w.startWrite(w.aliceClient, {
      type: "addLabel", text: "Cancelled", x: 300, y: 300
    });
    assert.equal(refused(result), true);
    assert.equal(Object.keys(w.serverLayout.system.labels).length, 0);
    assert.deepEqual(Object.keys(w.reservations()), []);
    assert.equal(history(w.aliceClient, w.alice.id).canUndo, false);
    assert.deepEqual(
      w.serverLayout.flags?.[MODULE_ID]?.[BOARD_GEOMETRY_RESERVATIONS_KEY] ?? {}, {}
    );
  } finally {
    w.restore();
  }
});

test("expired label claim cleanup leaves no member write or history", async () => {
  const w = await setupWorld();
  try {
    let reads = 0;
    w.setDatabaseHook(async id => {
      if (id === w.serverLayout.id) {
        reads += 1;
        w.clock.now += BOARD_GEOMETRY_TTL_MS + 1;
      }
      return undefined;
    });
    const result = await w.startWrite(w.aliceClient, {
      type: "addLabel", text: "Expired", x: 300, y: 300
    });
    assert.ok(reads > 0);
    assert.equal(refused(result), true);
    assert.equal(Object.keys(w.serverLayout.system.labels).length, 0);
    assert.deepEqual(Object.keys(w.reservations()), []);
    assert.equal(history(w.aliceClient, w.alice.id).canUndo, false);
  } finally {
    w.restore();
  }
});

test("stale conversion retry refuses a moved anchor and succeeds after a fresh sync", async () => {
  const noteId = "ConvertNote00001";
  const anchorId = "ConvertAnchor001";
  const anchors = {
    main: { kind: "main", x: 0.5, y: 0, createdBy: ALICE_ID },
    [anchorId]: { kind: "minor", x: 0.2, y: 0.3, createdBy: ALICE_ID }
  };
  const w = await setupWorld({ cards: { [noteId]: card(300, 300, "a", anchors) } });
  try {
    let cancelled = false;
    w.aliceClient.onLayoutWrite = async (changes) => {
      if (!cancelled && systemKeys(changes).some(key => key.startsWith("system.pins."))) {
        cancelled = true;
        return null;
      }
      return undefined;
    };
    const action = {
      type: "move", ref: `n:${noteId}:${anchorId}`, noteId: "", x: 600, y: 500,
      undoId: "ConvertStale001"
    };
    const first = await w.startWrite(w.aliceClient, { type: "boardPinAction", action });
    assert.equal(cancelled, true);
    assert.equal(refused(first), true);
    assert.equal(Object.keys(w.serverLayout.system.pins).length, 0);
    assert.ok(w.serverLayout.system.cards[noteId].anchors[anchorId]);
    assert.deepEqual(Object.keys(w.reservations()), []);

    w.aliceClient.onLayoutWrite = null;
    const moved = await w.startWrite(w.bobClient, {
      type: "moveCardAnchor", noteId, anchorId, x: 0.75, y: 0.25
    });
    assert.equal(moved.ok, true, JSON.stringify(moved));
    assert.equal(w.serverLayout.system.cards[noteId].anchors[anchorId].x, 0.75);

    const staleRetry = await w.startWrite(w.aliceClient, { type: "boardPinAction", action });
    assert.equal(refused(staleRetry), true);
    assert.equal(Object.keys(w.serverLayout.system.pins).length, 0);
    assert.equal(w.serverLayout.system.cards[noteId].anchors[anchorId].x, 0.75,
      "the peer move is not overwritten");
    assert.deepEqual(Object.keys(w.reservations()), []);

    w.syncClient(w.aliceClient);
    const repaired = await w.startWrite(w.aliceClient, { type: "boardPinAction", action });
    assert.equal(repaired.ok, true, JSON.stringify(repaired));
    assert.ok(repaired.targetRef.startsWith("p:"));
    assert.ok(w.serverLayout.system.pins[repaired.targetRef.slice(2)]);
    assert.equal(w.serverLayout.system.cards[noteId].anchors[anchorId], undefined);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("actual undo after concurrent peer additions never removes the peer label or pin", async () => {
  const w = await setupWorld();
  try {
    const peerLabel = "PeerLabel000001";
    const peerPin = "PeerPin00000001";
    let injected = false;
    w.aliceClient.onLayoutWrite = async (changes) => {
      if (!injected && isPublish(changes)) {
        injected = true;
        await w.serverLayout.update({
          [`system.labels.${peerLabel}`]: label(700, 700, "Peer"),
          [`system.pins.${peerPin}`]: pin(800, 800)
        });
        w.syncClient(w.aliceClient);
      }
      return undefined;
    };
    const added = await w.startWrite(w.aliceClient, {
      type: "addLabel", text: "Mine", x: 300, y: 300
    });
    assert.equal(added.ok, true, JSON.stringify(added));
    assert.ok(w.serverLayout.system.labels[peerLabel]);
    assert.ok(w.serverLayout.system.labels[added.labelId]);
    assert.equal(await undo(w.aliceClient, w.alice.id), true);
    assert.equal(w.serverLayout.system.labels[added.labelId], undefined);
    assert.ok(w.serverLayout.system.labels[peerLabel], "peer label survives undo");

    w.syncClient(w.aliceClient);
    w.aliceClient.onLayoutWrite = async (changes) => {
      if (isPublish(changes)) {
        await w.serverLayout.update({
          [`system.labels.PeerLabel000002`]: label(710, 710, "Peer2")
        });
        w.syncClient(w.aliceClient);
      }
      return undefined;
    };
    const minePin = await w.startWrite(w.aliceClient, {
      type: "boardPinAction", action: { type: "add", x: 400, y: 400 }
    });
    assert.equal(minePin.ok, true, JSON.stringify(minePin));
    assert.ok(w.serverLayout.system.pins[peerPin]);
    assert.ok(w.serverLayout.system.pins[minePin.pinId]);
    assert.equal(await undo(w.aliceClient, w.alice.id), true);
    assert.equal(w.serverLayout.system.pins[minePin.pinId], undefined);
    assert.ok(w.serverLayout.system.pins[peerPin], "peer pin survives undo");
    assert.ok(w.serverLayout.system.labels.PeerLabel000002);
  } finally {
    w.restore();
  }
});

test("bulk deletePins guards stale plans, links and locks without orphaning peers", async () => {
  const noteId = "BatchNote0000001";
  const pinA = "BatchPinA0000001";
  const pinB = "BatchPinB0000001";
  const linkId = "BatchLink0000001";
  const w = await setupWorld({
    cards: {
      [noteId]: card(300, 300, "a", {
        main: { kind: "main", x: 0.5, y: 0, createdBy: ALICE_ID },
        BatchAnchor00001: { kind: "minor", x: 0.4, y: 0.5, createdBy: ALICE_ID }
      })
    },
    pins: { [pinA]: pin(500, 500), [pinB]: pin(700, 500) },
    pinLinks: { [linkId]: { source: `p:${pinA}`, target: `p:${pinB}` } }
  });
  const edit = await import("../scripts/edit-session.mjs");
  let held = null;
  try {
    const removed = await w.startWrite(w.aliceClient, {
      type: "deletePins", refs: [`p:${pinA}`, `p:${pinB}`]
    });
    assert.equal(removed.ok, true, JSON.stringify(removed));
    assert.equal(w.serverLayout.system.pins[pinA], undefined);
    assert.equal(w.serverLayout.system.pins[pinB], undefined);
    assert.equal(w.serverLayout.system.pinLinks[linkId], undefined);
    assert.deepEqual(Object.keys(w.reservations()), []);
    assert.equal(history(w.aliceClient, w.alice.id).canUndo, true,
      "confirmed bulk delete records one real undo entry");
    assert.equal(await undo(w.aliceClient, w.alice.id), true);
    assert.ok(w.serverLayout.system.pins[pinA]);
    assert.ok(w.serverLayout.system.pins[pinB]);
    assert.ok(w.serverLayout.system.pinLinks[linkId]);
    assert.equal(await replayDirectHistory("redo", {
      userId: w.alice.id, shared: w.aliceClient.shared, notify: () => {}
    }), true);
    assert.equal(w.serverLayout.system.pins[pinA], undefined);
    assert.equal(w.serverLayout.system.pinLinks[linkId], undefined);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }

  const stale = await setupWorld({
    pins: { [pinA]: pin(500, 500), [pinB]: pin(700, 500) }
  });
  try {
    stale.aliceClient.onLayoutWrite = async (changes) => {
      if (isPublish(changes)) {
        await stale.serverLayout.update({
          [`system.pinLinks.${linkId}`]: {
            source: `p:${pinA}`, target: `p:${pinB}`, label: "", color: "",
            secondaryColor: "", material: "linen", thickness: 2.6, slack: 0.09,
            pattern: "continuous", ends: "standard"
          }
        });
      }
      return undefined;
    };
    const staleRefused = await stale.startWrite(stale.aliceClient, {
      type: "deletePins", refs: [`p:${pinA}`]
    });
    assert.equal(refused(staleRefused), true);
    assert.ok(stale.serverLayout.system.pins[pinA], "stale delete leaves the pin");
    assert.ok(stale.serverLayout.system.pinLinks[linkId], "new peer link is not orphaned");
    assert.deepEqual(Object.keys(stale.reservations()), []);
  } finally {
    stale.restore();
  }

  const locked = await setupWorld({
    cards: {
      [noteId]: card(300, 300, "a", {
        main: { kind: "main", x: 0.5, y: 0, createdBy: ALICE_ID },
        BatchAnchor00001: { kind: "minor", x: 0.4, y: 0.5, createdBy: ALICE_ID }
      })
    }
  });
  try {
    locked.bobClient.onLayoutWrite = async (changes) => {
      if (isPublish(changes) && !held) {
        held = edit.grantLease({ noteId, userId: locked.alice.id, clientSessionId: "batch-lock" });
      }
      return undefined;
    };
    const lockRefused = await locked.startWrite(locked.bobClient, {
      type: "deletePins", refs: [`n:${noteId}:BatchAnchor00001`]
    });
    assert.equal(refused(lockRefused), true);
    assert.ok(locked.serverLayout.system.cards[noteId].anchors.BatchAnchor00001);
    assert.deepEqual(Object.keys(locked.reservations()), []);
  } finally {
    if (held?.lease) edit.releaseLease(held.lease);
    locked.restore();
  }
});

test("normalized anchor and pin-link creation persist canonical records through undo and redo", async () => {
  const noteId = "NormAnchorNote01";
  const w = await setupWorld({
    normalizeLayout: true,
    cards: { [noteId]: card(300, 300) }
  });
  try {
    const added = await w.startReply(w.aliceClient, {
      type: "addCardAnchor", noteId, kind: "minor", x: 0.25, y: 0.5
    });
    assert.equal(added.ok, true, JSON.stringify(added));
    const anchorId = added.anchorId;
    assert.deepEqual(w.serverLayout.system.cards[noteId].anchors[anchorId], {
      kind: "minor", x: 0.25, y: 0.5, createdBy: w.alice.id, appearance: null
    });
    assert.equal(await undo(w.aliceClient, w.alice.id), true);
    assert.equal(w.serverLayout.system.cards[noteId].anchors[anchorId], undefined);
    assert.equal(await replayDirectHistory("redo", {
      userId: w.alice.id, shared: w.aliceClient.shared, notify: () => {}
    }), true);
    assert.equal(w.serverLayout.system.cards[noteId].anchors[anchorId].appearance, null);
    w.syncClient(w.bobClient);

    const pinA = await w.startReply(w.bobClient, {
      type: "boardPinAction", action: { type: "add", x: 300, y: 500 }
    });
    const pinB = await w.startReply(w.bobClient, {
      type: "boardPinAction", action: { type: "add", x: 500, y: 500 }
    });
    assert.equal(pinA.ok, true, JSON.stringify(pinA));
    assert.equal(pinB.ok, true, JSON.stringify(pinB));
    const connected = await w.startReply(w.bobClient, {
      type: "boardPinAction", action: {
        type: "connect", source: `n:${noteId}:${anchorId}`, target: `p:${pinA.pinId}`,
        style: {}
      }
    });
    assert.equal(connected.ok, true, JSON.stringify(connected));
    const stored = w.serverLayout.system.pinLinks[connected.linkId];
    assert.deepEqual(Object.keys(stored).sort(), [
      "appearance", "color", "createdBy", "ends", "label", "material", "pattern",
      "secondaryColor", "slack", "source", "target", "thickness"
    ].sort());
    assert.equal(stored.createdBy, w.bob.id, "new pin links record their creator author");
    assert.equal(stored.appearance, null);
    assert.equal(stored.source, `n:${noteId}:${anchorId}`);
    assert.equal(stored.target, `p:${pinA.pinId}`);
    assert.equal(await undo(w.bobClient, w.bob.id), true);
    assert.equal(w.serverLayout.system.pinLinks[connected.linkId], undefined);
    assert.ok(w.serverLayout.system.pins[pinA.pinId]);
    assert.equal(await replayDirectHistory("redo", {
      userId: w.bob.id, shared: w.bobClient.shared, notify: () => {}
    }), true);
    assert.equal(w.serverLayout.system.pinLinks[connected.linkId].appearance, null);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("large valid bulk deletePins uses a bounded exclusive geometry claim", async () => {
  const pins = {};
  const refs = [];
  for (let index = 0; index < 205; index += 1) {
    const id = `LargePin${String(index).padStart(8, "0")}`;
    pins[id] = pin(150 + (index % 10) * 20, 150 + Math.floor(index / 10) * 10);
    refs.push(`p:${id}`);
  }
  const w = await setupWorld({ pins });
  try {
    let claim = null;
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      const result = await write();
      if (isPublish(changes) && !claim) {
        claim = Object.values(w.reservations()).find(record => record.by === w.alice.id) ?? null;
      }
      return result;
    };
    const result = await w.startReply(w.aliceClient, { type: "deletePins", refs });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(claim?.kind, "geometry");
    assert.equal(Object.hasOwn(claim ?? {}, "members"), false);
    assert.equal(Object.keys(w.serverLayout.system.pins).length, 0);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("conversion rechecks its lease before deleting the source after a target write", async () => {
  const noteId = "LeaseConvertNote1";
  const anchorId = "LeaseConvertAnc01";
  const w = await setupWorld({
    cards: {
      [noteId]: card(300, 300, "a", {
        main: { kind: "main", x: 0.5, y: 0, createdBy: ALICE_ID, appearance: null },
        [anchorId]: { kind: "minor", x: 0.4, y: 0.5, createdBy: ALICE_ID, appearance: null }
      })
    }
  });
  try {
    let expired = false;
    w.aliceClient.onLayoutWrite = async (changes) => {
      if (!expired && systemKeys(changes).some(key => key.startsWith("system.pins."))) {
        expired = true;
        w.clock.now += BOARD_GEOMETRY_TTL_MS + 1;
      }
      return undefined;
    };
    const action = {
      type: "move", ref: `n:${noteId}:${anchorId}`, noteId: "", x: 600, y: 500,
      undoId: "LeaseConvert0001"
    };
    const result = await w.startReply(w.aliceClient, { type: "boardPinAction", action });
    assert.equal(expired, true);
    assert.equal(refused(result), true);
    assert.ok(w.serverLayout.system.cards[noteId].anchors[anchorId],
      "the source anchor is not removed after lease expiry");
    const receipt = w.serverLayout.flags?.[MODULE_ID]?.directPinOperations?.[
      `${w.alice.id}_LeaseConvert0001`
    ];
    assert.equal(receipt?.kind, "convert");
    assert.notEqual(receipt?.status, "applied");
    assert.deepEqual(Object.keys(w.reservations()), []);
    assert.equal(history(w.aliceClient, w.alice.id).canUndo, false);
  } finally {
    w.restore();
  }
});

test("merge rechecks its lease before removing the source after an async page write", async () => {
  const sourceNote = "LeaseMergeNote01";
  const targetNote = "LeaseMergeNote02";
  const sourcePin = "LeaseMergePin001";
  const targetPin = "LeaseMergePin002";
  const link = {
    id: "LeaseMergeLink01", targetId: targetNote, label: "", direction: "one", color: "",
    lineStyle: "solid", origin: "drawn", edited: false, createdBy: "",
    sourceAnchorId: "", targetAnchorId: "main", sourcePinRef: `p:${sourcePin}`,
    targetPinRef: "", routeAnchors: [], pins: []
  };
  const w = await setupWorld({
    cards: { [sourceNote]: card(300, 300), [targetNote]: card(500, 300) },
    pins: { [sourcePin]: pin(350, 350), [targetPin]: pin(550, 350) },
    noteLinks: { [sourceNote]: [link] }
  });
  try {
    let expired = false;
    w.aliceClient.onPageWrite = async (changes, { write }) => {
      const result = await write();
      if (!expired) {
        expired = true;
        w.clock.now += BOARD_GEOMETRY_TTL_MS + 1;
      }
      return result;
    };
    const result = await w.startReply(w.aliceClient, {
      type: "boardPinAction", action: {
        type: "merge", source: `p:${sourcePin}`, target: `p:${targetPin}`,
        undoId: "LeaseMerge000001"
      }
    });
    assert.equal(expired, true);
    assert.equal(refused(result), true);
    assert.ok(w.serverLayout.system.pins[sourcePin], "source pin survives lease expiry");
    assert.ok(w.serverLayout.system.pins[targetPin]);
    assert.deepEqual(Object.keys(w.reservations()), []);
    assert.equal(history(w.aliceClient, w.alice.id).canUndo, false);
  } finally {
    w.restore();
  }
});

test("bulk deletePins rechecks its lease before final layout removal after link cleanup", async () => {
  const firstNote = "LeaseDeleteNote01";
  const secondNote = "LeaseDeleteNote02";
  const pinA = "LeaseDeletePin001";
  const pinB = "LeaseDeletePin002";
  const w = await setupWorld({
    cards: { [firstNote]: card(300, 300), [secondNote]: card(500, 300) },
    pins: { [pinA]: pin(350, 350), [pinB]: pin(550, 350) },
    noteLinks: {
      [firstNote]: [{
        id: "LeaseDeleteLink1", targetId: secondNote, label: "", direction: "one", color: "",
        lineStyle: "solid", origin: "drawn", edited: false, createdBy: "",
        sourceAnchorId: "", targetAnchorId: "main", sourcePinRef: `p:${pinA}`,
        targetPinRef: "", routeAnchors: [], pins: []
      }]
    }
  });
  try {
    let expired = false;
    w.aliceClient.onPageWrite = async (changes, { write }) => {
      const result = await write();
      if (!expired) {
        expired = true;
        w.clock.now += BOARD_GEOMETRY_TTL_MS + 1;
      }
      return result;
    };
    const result = await w.startReply(w.aliceClient, {
      type: "deletePins", refs: [`p:${pinA}`]
    });
    assert.equal(expired, true, JSON.stringify(result));
    assert.equal(refused(result), true);
    assert.ok(w.serverLayout.system.pins[pinA], "pin survives lease expiry after page cleanup");
    assert.ok(w.serverLayout.system.pins[pinB]);
    assert.deepEqual(Object.keys(w.reservations()), []);
    assert.equal(history(w.aliceClient, w.alice.id).canUndo, false);
  } finally {
    w.restore();
  }
});

test("clean direct normalizePins returns without claims or writes", async () => {
  const noteId = "CleanNormNote001";
  const w = await setupWorld({
    normalizeLayout: true,
    cards: { [noteId]: card(300, 300) }
  });
  try {
    w.aliceClient.layoutWrites.length = 0;
    const result = await w.startReply(w.aliceClient, { type: "normalizePins" });
    assert.equal(result?.applied, true);
    assert.equal(w.aliceClient.layoutWrites.length, 0, "clean startup writes no layout data");
    assert.deepEqual(Object.keys(w.reservations()), []);
    assert.equal(history(w.aliceClient, w.alice.id).canUndo, false);
  } finally {
    w.restore();
  }
});

test("dirty direct normalizePins guards one canonical dirty write without relay tests churn", async () => {
  const noteId = "DirtyNormNote001";
  const legacyMain = "LegacyMain0000001";
  const linkId = "DirtyNormLink0001";
  const w = await setupWorld({
    normalizeLayout: true,
    cards: {
      [noteId]: card(300, 300, "a", {
        main: { kind: "main", x: 0.5, y: 0, createdBy: ALICE_ID },
        [legacyMain]: { kind: "main", x: 0.5, y: 0, createdBy: ALICE_ID }
      })
    },
    noteLinks: {
      [noteId]: [{
        id: linkId, targetId: noteId, label: "", direction: "one", color: "",
        lineStyle: "solid", origin: "drawn", edited: false, createdBy: "",
        sourceAnchorId: "", targetAnchorId: legacyMain, sourcePinRef: "",
        targetPinRef: "", routeAnchors: [], pins: []
      }]
    }
  });
  try {
    let claim = null;
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      const result = await write();
      if (isPublish(changes) && !claim) {
        claim = Object.values(w.reservations()).find(record => record.by === w.alice.id) ?? null;
      }
      return result;
    };
    const result = await w.startReply(w.aliceClient, { type: "normalizePins" });
    assert.equal(result?.applied, true, JSON.stringify(result));
    assert.equal(claim?.kind, "membership");
    assert.ok(claim.members.some(member => member.kind === "cards" && member.id === noteId));
    assert.equal(Object.hasOwn(w.serverLayout.system.cards[noteId].anchors, legacyMain), false);
    assert.equal(w.serverLayout.system.cards[noteId].anchors.main.appearance, null);
    assert.equal(w.serverLayout.system.cards[noteId].anchors.main.createdBy, ALICE_ID);
    assert.equal(readLinks(w.serverShared.pages.get(noteId))[0].targetAnchorId, "main");
    assert.deepEqual(Object.keys(w.reservations()), []);
    assert.equal(history(w.aliceClient, w.alice.id).canUndo, false);
  } finally {
    w.restore();
  }
});

test("attached stamps claim the note member and persist without a board assignment", async () => {
  const noteId = "StampNote0000001";
  const w = await setupWorld({ cards: { [noteId]: card(300, 300) } });
  try {
    let claimed = null;
    const gate = deferred();
    const reached = deferred();
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      const result = await write();
      if (isPublish(changes)) {
        claimed = Object.values(w.reservations()).find(record => record.by === w.alice.id);
        reached.resolve();
        await gate.promise;
      }
      return result;
    };
    const task = w.startWrite(w.aliceClient, {
      type: "addLabel", noteId, stamp: "flag", x: 4, y: 8
    });
    await reached.promise;
    assert.deepEqual(claimed.members, [
      { kind: "cards", id: noteId },
      { kind: "labels", id: claimed.members[1].id }
    ]);
    gate.resolve();
    const added = await task;
    assert.equal(added.ok, true, JSON.stringify(added));
    const stored = w.serverLayout.system.labels[added.labelId];
    assert.equal(stored.noteId, noteId);
    assert.equal(stored.stamp, "flag");
    assert.equal(stored.boardId, "");
    assert.equal(stored.corner, "bottom-right");
    assert.deepEqual(Object.keys(w.reservations()), []);
    assert.equal(history(w.aliceClient, w.alice.id).canUndo, true);
  } finally {
    w.restore();
  }
});
