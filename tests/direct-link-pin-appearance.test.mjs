/**
 * Direct-mode appearance for shared note links, card anchors and board pins (Ticket A4).
 *
 * These tests pin the keyed, per-target write contract:
 * - a note link's appearance is stored only at `system.linkMap.<linkId>.appearance` (a legacy
 *   page migrates through `planPatchLink`; the legacy `system.links` array is never written);
 * - an anchor writes only `system.cards.<noteId>.anchors.<anchorId>.appearance`;
 * - a board pin writes only `system.pins.<pinId>.appearance`;
 * - different targets merge and survive concurrent updates, while a same-target stale write
 *   retries once and then reports a failure instead of success;
 * - a forbidden/failed write reports failure and rolls nothing back;
 * - world background/interface publication stays GM-only and untouched.
 *
 * The production bridge is also exercised end-to-end against the fake Foundry documents so the
 * controller wiring cannot regress independently of the pure planner.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyFoundryChanges, readLinks } from "../scripts/board/link-store.mjs";
import {
  applyDirectSharedAppearance, createAppearanceBridge, planDirectSharedAppearance
} from "../scripts/app/journal-app/appearance-bridge.mjs";
import { createSharedAdapter } from "../scripts/appearance/adapters/shared.mjs";
import { createSharedInterfaceAdapter } from "../scripts/appearance/adapters/shared-interface.mjs";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";
import {
  MODULE_ID, WRITE_MODE_DIRECT, WRITE_MODE_SETTING
} from "../scripts/store/write-mode.mjs";

const gm = makeUser("DirectGraphGM00001", { isGM: true, name: "GM" });
const alice = makeUser("DirectGraphAlice01", { name: "Alice" });
const bob = makeUser("DirectGraphBob0001", { name: "Bob" });
const env = installFoundry({ user: gm, users: [gm, alice, bob] });
foundry.applications = {
  api: {
    DialogV2: { confirm: async () => true, prompt: async () => null, wait: async () => null }
  }
};
const containers = await makeContainers(env);
await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
assert.equal((await reconcileDirectPermissions()).ok, true);
// Every direct write below happens with no active GM; the local lease/ownership is the grant.
gm.active = false;
globalThis.game.user = alice;

const LINK_A = "DirectLinkA000001";
const LINK_B = "DirectLinkB000001";
const NOTE_A = "DirectNoteA000001";
const NOTE_B = "DirectNoteB000001";
const ANCHOR_A = "MinorA";
const ANCHOR_B = "MinorB";
const PIN_A = "DirectPinA000001";
const PIN_B = "DirectPinB000001";

const linkFixture = (id, targetId, extra = {}) => ({
  id,
  targetId,
  sourceSide: null,
  targetSide: null,
  sourcePoint: null,
  targetPoint: null,
  pins: [],
  sourceAnchorId: "",
  targetAnchorId: "",
  sourcePinRef: "",
  targetPinRef: "",
  routeAnchors: [],
  material: "linen",
  thickness: 2.6,
  slack: 0.09,
  pattern: "continuous",
  ends: "standard",
  secondaryColor: "",
  label: "",
  direction: "none",
  color: "",
  lineStyle: "solid",
  origin: "drawn",
  edited: false,
  createdBy: "",
  ...extra
});

const noteSystemFixture = (links = []) => ({
  schemaVersion: 2,
  body: "",
  revision: 0,
  layout: "plain",
  attachment: {
    mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
  },
  links,
  linkStorageVersion: 0,
  linkMap: {},
  linkTombstones: {},
  linkMigration: null,
  authorId: "",
  createdAt: 0,
  updatedAt: 0,
  deleted: null,
  lastSave: null,
  saveClaims: {}
});

const layoutSystemFixture = () => ({
  schemaVersion: 2,
  appearance: null,
  cards: {
    [NOTE_A]: {
      x: 10,
      y: 20,
      rotation: 0,
      anchors: {
        main: { kind: "main", x: 0.5, y: 0, createdBy: "" },
        [ANCHOR_A]: { kind: "minor", x: 0.2, y: 0.3, createdBy: "" },
        [ANCHOR_B]: { kind: "minor", x: 0.6, y: 0.7, createdBy: "" }
      }
    }
  },
  labels: {},
  pins: {
    [PIN_A]: { x: 30, y: 40, noteId: "", label: "", color: "" },
    [PIN_B]: { x: 50, y: 60, noteId: "", label: "", color: "" }
  },
  pinLinks: {},
  viewport: null
});

/** Minimal Foundry-like page: dotted-path update, merge semantics, observable stored state. */
function makePage({ id, type, system }) {
  return {
    id,
    type,
    system: structuredClone(system),
    updates: [],
    async update(changes) {
      this.updates.push(structuredClone(changes));
      this.system = applyFoundryChanges(this.system, changes);
      return this;
    }
  };
}

function updateKeys(page) {
  return page.updates.flatMap(changes => Object.keys(changes));
}

function linkTarget(noteId = NOTE_A, linkId = LINK_A) {
  return { kind: "note-link", board: "shared", noteId, linkId };
}

function anchorTarget(noteId = NOTE_A, anchorId = ANCHOR_A) {
  return { kind: "anchor-pin", board: "shared", noteId, anchorId };
}

function pinTarget(pinId = PIN_A) {
  return { kind: "board-pin", board: "shared", pinId };
}

const linkPatch = (fields = { thickness: 3 }) => ({
  set: { link: fields }, unset: []
});
const pinPatch = (fields = { definitionId: "journalinator:pin-brass", playerId: null }) => ({
  set: { pin: fields }, unset: []
});

/** Failure-injection cases deliberately log; keep the expected stack out of test output. */
async function quietly(action) {
  const original = console.error;
  console.error = () => {};
  try { return await action(); } finally { console.error = original; }
}

test("link appearance persists at the keyed appearance path and reloads", async () => {
  const page = makePage({
    id: NOTE_A,
    type: "fvtt-journalinator.note",
    system: noteSystemFixture([
      linkFixture(LINK_A, NOTE_B, { label: "Clue" }),
      linkFixture(LINK_B, NOTE_B)
    ])
  });
  const legacyLinks = structuredClone(page.system.links);

  const first = await applyDirectSharedAppearance(page, {
    target: linkTarget(),
    patch: linkPatch({ thickness: 3.1, color: { type: "literal", value: "#b85d4d" } }),
    expectedRevision: 0,
    actorId: alice.id,
    requestId: "DirectLinkWrite001"
  });
  assert.equal(first.ok, true);
  assert.equal(first.changed, true);
  assert.equal(first.revision, 1);

  const keys = updateKeys(page);
  assert.equal(keys.some(key => key === "system.links"), false, "the legacy array is never written");
  assert.equal(keys.some(key => key === "system.linkMap"), false, "the whole map is never written");
  assert.deepEqual(page.system.links, legacyLinks, "the legacy array stays as the migration source");
  assert.equal(page.system.linkStorageVersion, 1);

  const stored = readLinks(page).find(link => link.id === LINK_A);
  assert.equal(stored.appearance.version, 1);
  assert.equal(stored.appearance.revision, 1);
  assert.equal(stored.appearance.values.link.thickness, 3.1);
  assert.equal(stored.appearance.values.link.color.value, "#b85d4d");
  assert.equal(stored.appearance.lastWrite.requestId, "DirectLinkWrite001");
  assert.equal(readLinks(page).find(link => link.id === LINK_B).appearance, undefined,
    "an unrelated link is untouched");

  // Reload: the stored envelope survives JSON serialisation and resolves through readLinks.
  const reloaded = JSON.parse(JSON.stringify(page.system));
  const reloadedLink = readLinks({ system: reloaded }).find(link => link.id === LINK_A);
  assert.equal(reloadedLink.appearance.values.link.thickness, 3.1);

  // A second write on the already-keyed page uses only the one appearance path plus updatedAt.
  page.updates.length = 0;
  const second = await applyDirectSharedAppearance(page, {
    target: linkTarget(),
    patch: linkPatch({ ends: "loose" }),
    expectedRevision: 1,
    actorId: alice.id,
    requestId: "DirectLinkWrite002"
  });
  assert.equal(second.ok, true);
  assert.equal(second.revision, 2);
  assert.deepEqual(Object.keys(page.updates[0]).sort(), [
    `system.linkMap.${LINK_A}.appearance`,
    "system.updatedAt"
  ].sort());
  const updated = readLinks(page).find(link => link.id === LINK_A);
  assert.equal(updated.appearance.values.link.ends, "loose");
  assert.equal(updated.appearance.values.link.thickness, 3.1, "earlier fields merge");
  assert.equal(updated.appearance.lastWrite.requestId, "DirectLinkWrite002");
});

test("anchor and board-pin appearances persist at their single keyed paths", async () => {
  const page = makePage({
    id: "DirectLayout000001",
    type: "fvtt-journalinator.layout",
    system: layoutSystemFixture()
  });
  const pinB = structuredClone(page.system.pins[PIN_B]);
  const anchorMain = structuredClone(page.system.cards[NOTE_A].anchors.main);

  const anchor = await applyDirectSharedAppearance(page, {
    target: anchorTarget(NOTE_A, ANCHOR_A),
    patch: pinPatch({ definitionId: "journalinator:pin-brass" }),
    expectedRevision: 0,
    actorId: alice.id,
    requestId: "DirectAnchorWrite01"
  });
  assert.equal(anchor.ok, true);
  assert.deepEqual(Object.keys(page.updates.at(-1)), [
    `system.cards.${NOTE_A}.anchors.${ANCHOR_A}.appearance`
  ]);
  assert.equal(
    page.system.cards[NOTE_A].anchors[ANCHOR_A].appearance.values.pin.definitionId,
    "journalinator:pin-brass"
  );
  assert.equal(page.system.cards[NOTE_A].x, 10, "card geometry is untouched");
  assert.deepEqual(page.system.cards[NOTE_A].anchors.main, anchorMain);

  page.updates.length = 0;
  const pin = await applyDirectSharedAppearance(page, {
    target: pinTarget(PIN_A),
    patch: pinPatch({ definitionId: "journalinator:pin-iron", color: "#112233" }),
    expectedRevision: 0,
    actorId: alice.id,
    requestId: "DirectPinWrite0001"
  });
  assert.equal(pin.ok, true);
  assert.deepEqual(Object.keys(page.updates.at(-1)), [
    `system.pins.${PIN_A}.appearance`
  ]);
  assert.equal(page.system.pins[PIN_A].appearance.values.pin.definitionId, "journalinator:pin-iron");
  assert.equal(page.system.pins[PIN_A].appearance.values.pin.color, "#112233");
  assert.deepEqual(page.system.pins[PIN_B], pinB, "an unrelated pin is untouched");
  assert.equal(page.system.appearance, null, "world appearance is never a graph target");

  // Reload through the same plain-object read used by the resolver.
  const reloaded = JSON.parse(JSON.stringify(page.system));
  assert.equal(
    reloaded.cards[NOTE_A].anchors[ANCHOR_A].appearance.revision, 1
  );
  assert.equal(reloaded.pins[PIN_A].appearance.revision, 1);
});

test("different links, anchors and pins merge under concurrent updates", async () => {
  const base = noteSystemFixture([
    linkFixture(LINK_A, NOTE_B, { label: "Alpha" }),
    linkFixture(LINK_B, NOTE_B, { label: "Beta" })
  ]);
  const clientA = makePage({ id: NOTE_A, type: "fvtt-journalinator.note", system: base });
  const clientB = makePage({ id: NOTE_A, type: "fvtt-journalinator.note", system: base });

  const [writeA, writeB] = await Promise.all([
    applyDirectSharedAppearance(clientA, {
      target: linkTarget(NOTE_A, LINK_A),
      patch: linkPatch({ thickness: 3.2 }),
      expectedRevision: 0,
      actorId: alice.id,
      requestId: "ConcurrentLinkA1"
    }),
    applyDirectSharedAppearance(clientB, {
      target: linkTarget(NOTE_A, LINK_B),
      patch: linkPatch({ ends: "loose" }),
      expectedRevision: 0,
      actorId: bob.id,
      requestId: "ConcurrentLinkB1"
    })
  ]);
  assert.equal(writeA.ok, true);
  assert.equal(writeB.ok, true);

  // Merge the two clients' dotted changes exactly as Foundry merges an update document.
  const merged = applyFoundryChanges(
    applyFoundryChanges(structuredClone(base), clientA.updates[0]),
    clientB.updates[0]
  );
  const links = readLinks({ system: merged });
  const linkA = links.find(link => link.id === LINK_A);
  const linkB = links.find(link => link.id === LINK_B);
  assert.equal(linkA.appearance.values.link.thickness, 3.2);
  assert.equal(linkB.appearance.values.link.ends, "loose");
  assert.equal(linkA.label, "Alpha", "unrelated link fields survive");
  assert.equal(linkB.label, "Beta");

  const layoutBase = layoutSystemFixture();
  const anchorClient = makePage({
    id: "DirectLayout000001", type: "fvtt-journalinator.layout", system: layoutBase
  });
  const pinClient = makePage({
    id: "DirectLayout000001", type: "fvtt-journalinator.layout", system: layoutBase
  });
  const [anchorWrite, pinWrite] = await Promise.all([
    applyDirectSharedAppearance(anchorClient, {
      target: anchorTarget(NOTE_A, ANCHOR_B),
      patch: pinPatch({ definitionId: "journalinator:pin-wood" }),
      expectedRevision: 0,
      actorId: alice.id,
      requestId: "ConcurrentAnchor1"
    }),
    applyDirectSharedAppearance(pinClient, {
      target: pinTarget(PIN_B),
      patch: pinPatch({ definitionId: "journalinator:pin-enamel" }),
      expectedRevision: 0,
      actorId: bob.id,
      requestId: "ConcurrentPin001"
    })
  ]);
  assert.equal(anchorWrite.ok, true);
  assert.equal(pinWrite.ok, true);
  const mergedLayout = applyFoundryChanges(
    applyFoundryChanges(structuredClone(layoutBase), anchorClient.updates[0]),
    pinClient.updates[0]
  );
  assert.equal(
    mergedLayout.cards[NOTE_A].anchors[ANCHOR_B].appearance.values.pin.definitionId,
    "journalinator:pin-wood"
  );
  assert.equal(
    mergedLayout.pins[PIN_B].appearance.values.pin.definitionId,
    "journalinator:pin-enamel"
  );
  assert.equal(mergedLayout.cards[NOTE_A].anchors.main.kind, "main");
  assert.equal(mergedLayout.pins[PIN_A].x, 30);
});

test("a same-target stale write retries once, then fails without claiming success", async () => {
  // Retry case: another client already advanced the link envelope to revision 1.
  const page = makePage({
    id: NOTE_A, type: "fvtt-journalinator.note", system: noteSystemFixture([])
  });
  page.system.linkStorageVersion = 1;
  page.system.linkMap = {
    [LINK_A]: {
      ...linkFixture(LINK_A, NOTE_B),
      appearance: {
        version: 1,
        revision: 1,
        values: { link: { thickness: 4 } },
        lastWrite: { requestId: "OtherClient00001", actorId: bob.id }
      }
    }
  };
  const retried = await applyDirectSharedAppearance(page, {
    target: linkTarget(),
    patch: linkPatch({ ends: "loose" }),
    expectedRevision: 0,
    actorId: alice.id,
    requestId: "StaleRetry000001"
  });
  assert.equal(retried.ok, true);
  assert.equal(retried.revision, 2, "the retry plans against the current envelope");
  const retriedLink = readLinks(page).find(link => link.id === LINK_A);
  assert.equal(retriedLink.appearance.values.link.thickness, 4, "the other write is merged, not lost");
  assert.equal(retriedLink.appearance.values.link.ends, "loose");

  // Double-stale case: the envelope keeps moving, so the one retry cannot land.
  const base = structuredClone(page.system);
  let reads = 0;
  const moving = {
    id: NOTE_A,
    type: "fvtt-journalinator.note",
    updates: [],
    get system() {
      reads += 1;
      const next = structuredClone(base);
      next.linkMap[LINK_A].appearance.revision = 100 + reads;
      return next;
    },
    async update() {
      throw new Error("no write may be attempted for a permanent stale revision");
    }
  };
  const stale = await applyDirectSharedAppearance(moving, {
    target: linkTarget(),
    patch: linkPatch({ ends: "standard" }),
    expectedRevision: 0,
    actorId: alice.id,
    requestId: "PermanentStale001"
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, "staleRevision");
  assert.equal(moving.updates.length, 0);

  // Uncertain case: the update resolves but the envelope did not land.
  const uncertainPage = makePage({
    id: NOTE_A, type: "fvtt-journalinator.note", system: noteSystemFixture([])
  });
  uncertainPage.system.linkStorageVersion = 1;
  uncertainPage.system.linkMap = { [LINK_A]: linkFixture(LINK_A, NOTE_B) };
  uncertainPage.update = async () => uncertainPage;
  const uncertain = await applyDirectSharedAppearance(uncertainPage, {
    target: linkTarget(),
    patch: linkPatch({ thickness: 2.2 }),
    expectedRevision: 0,
    actorId: alice.id,
    requestId: "UncertainLink001"
  });
  assert.equal(uncertain.ok, false);
  assert.equal(uncertain.reason, "uncertain");
  assert.equal(uncertainPage.system.linkMap[LINK_A].appearance, undefined);

  // Malformed same-target patch: rejected before any write.
  const rejected = planDirectSharedAppearance({
    page,
    target: linkTarget(),
    patch: { set: { link: { unknownField: true } }, unset: [] },
    expectedRevision: 2
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, "invalid");
});

test("a forbidden or failed write never reports success and rolls nothing back", async () => {
  const page = makePage({
    id: "DirectLayout000001", type: "fvtt-journalinator.layout", system: layoutSystemFixture()
  });
  const before = structuredClone(page.system);
  const denied = makePage({
    id: "DirectLayout000001", type: "fvtt-journalinator.layout", system: layoutSystemFixture()
  });
  denied.update = async changes => {
    denied.updates.push(structuredClone(changes));
    throw new Error("not authorized to update this document");
  };
  const forbidden = await quietly(() => applyDirectSharedAppearance(denied, {
    target: anchorTarget(NOTE_A, ANCHOR_A),
    patch: pinPatch(),
    expectedRevision: 0,
    actorId: alice.id,
    requestId: "ForbiddenAnchor1"
  }));
  assert.equal(forbidden.ok, false);
  assert.equal(forbidden.reason, "forbidden");
  assert.deepEqual(denied.system, before, "no key is rolled back or partially applied");
  assert.deepEqual(updateKeys(denied), [
    `system.cards.${NOTE_A}.anchors.${ANCHOR_A}.appearance`
  ], "the failed write names only its own key");

  const broken = makePage({
    id: "DirectLayout000001", type: "fvtt-journalinator.layout", system: layoutSystemFixture()
  });
  broken.update = async changes => {
    broken.updates.push(structuredClone(changes));
    throw new Error("disk write failed");
  };
  const storageFailed = await quietly(() => applyDirectSharedAppearance(broken, {
    target: pinTarget(),
    patch: pinPatch(),
    expectedRevision: 0,
    actorId: alice.id,
    requestId: "StorageFailed001"
  }));
  assert.equal(storageFailed.ok, false);
  assert.equal(storageFailed.reason, "storage-failed");
  assert.deepEqual(broken.system, before);

  // A target that does not match the page is rejected before any write.
  assert.equal(planDirectSharedAppearance({
    page,
    target: { ...anchorTarget(), noteId: "OtherNote000001" },
    patch: pinPatch()
  }).reason, "missing");
  assert.equal(planDirectSharedAppearance({
    page,
    target: { ...linkTarget(), board: "private", workspaceId: "Workspace000001" },
    patch: linkPatch()
  }).reason, "invalid");
  assert.deepEqual(page.updates, []);
});

test("world background and shared interface publication stay GM-only", async () => {
  const layout = {
    id: "LayoutPage000001",
    type: "fvtt-journalinator.layout",
    system: layoutSystemFixture()
  };
  let relayed = 0;
  const shared = createSharedAdapter({
    getLayoutPage: () => layout,
    getNotePage: () => null,
    getTheme: () => null,
    legacyThemeId: () => "classic",
    requestEditReply: async () => { relayed += 1; return null; },
    currentUserId: () => alice.id,
    isGM: () => false,
    hasActiveGM: () => false,
    randomID: () => "read-request"
  });
  const layoutBefore = structuredClone(layout.system);
  const background = await shared.apply({ kind: "shared-background" }, {
    patch: {
      set: { background: { color: { type: "literal", value: "#101010" } } },
      unset: []
    }
  });
  assert.equal(background.ok, false);
  assert.equal(background.error.code, "no-active-gm");
  assert.deepEqual(layout.system, layoutBefore, "world publication is untouched without a GM");
  assert.equal(relayed, 0, "no relay was attempted");

  let interfaceWrites = 0;
  const iface = createSharedInterfaceAdapter({
    readEnvelope: () => ({
      version: 1, revision: 0, values: { interface: { mode: "light" } }, lastWrite: null
    }),
    writeEnvelope: async () => { interfaceWrites += 1; },
    currentUserId: () => alice.id,
    isGM: () => false,
    hasActiveGM: () => false,
    isActiveGM: () => false,
    randomID: () => "iface-request"
  });
  const published = await iface.apply({ kind: "shared-interface" }, {
    patch: { set: { interface: { mode: "dark" } }, unset: [] },
    expectedRevision: 0
  });
  assert.equal(published.ok, false);
  assert.equal(published.error.code, "no-active-gm");
  assert.equal(interfaceWrites, 0);
});

test("the production bridge writes link, anchor and pin appearance without a relay", async () => {
  const shared = containers.shared;
  const layoutPage = shared.pages.get(containers.ids.layoutPage);
  const skin = {
    paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0
  };
  const createNote = async name => JournalEntryPage.create({
    name,
    type: "fvtt-journalinator.note",
    system: {
      ...noteSystemFixture([]),
      body: `# ${name}`,
      authorId: alice.id
    }
  }, { parent: shared });
  const source = await createNote("direct-graph-source");
  const targetNote = await createNote("direct-graph-target");
  source.system.links = [linkFixture(LINK_A, targetNote.id)];
  layoutPage.system.cards[source.id] = {
    x: 100,
    y: 120,
    rotation: 0,
    anchors: {
      main: { kind: "main", x: 0.5, y: 0, createdBy: "" },
      [ANCHOR_A]: { kind: "minor", x: 0.2, y: 0.3, createdBy: "" }
    }
  };
  layoutPage.system.pins[PIN_A] = { x: 30, y: 40, noteId: "", label: "", color: "" };

  const linkUpdates = [];
  const layoutUpdates = [];
  const originalNoteUpdate = source.update.bind(source);
  const originalLayoutUpdate = layoutPage.update.bind(layoutPage);
  source.update = async changes => {
    linkUpdates.push(structuredClone(changes));
    return originalNoteUpdate(changes);
  };
  layoutPage.update = async changes => {
    layoutUpdates.push(structuredClone(changes));
    return originalLayoutUpdate(changes);
  };

  const readAdapter = createSharedAdapter({
    getLayoutPage: () => layoutPage,
    getNotePage: id => shared.pages.get(id) ?? null,
    getTheme: () => null,
    legacyThemeId: () => "classic",
    requestEditReply: async () => {
      throw new Error("direct appearance writes must not relay");
    },
    currentUserId: () => alice.id,
    isGM: () => false,
    hasActiveGM: () => false,
    randomID: () => "read-request"
  });
  globalThis.game.journalinator = {
    appearance: {
      apiVersion: 1,
      settings: { read: target => readAdapter.read(target) }
    }
  };

  const host = {
    _currentView: () => "shared",
    _sharedCanvas: () => ({ rightInspector: { update() {}, ensureVisible() {} } }),
    _privateWorkspace: () => null,
    _sharedEditor: () => null,
    _noteRecord: id => shared.pages.get(id) ?? null
  };
  const bridge = createAppearanceBridge(host);
  const socketsBefore = env.socketLog.length;

  const linkResult = await bridge.updateLinkAppearance(
    { noteId: source.id, linkId: LINK_A },
    { thickness: 3.4 }
  );
  assert.equal(linkResult.ok, true);
  const storedLink = readLinks(source).find(link => link.id === LINK_A);
  assert.equal(storedLink.appearance.values.link.thickness, 3.4);

  assert.equal(await bridge.updatePinAppearance(
    { attached: true, noteId: source.id, anchorId: ANCHOR_A },
    { definitionId: "journalinator:pin-brass", playerId: null }
  ), true);
  assert.equal(await bridge.updatePinAppearance(
    { attached: false, pinId: PIN_A },
    { definitionId: "journalinator:pin-iron" }
  ), true);
  assert.equal(await bridge.updatePinAppearanceBatch([
    { attached: true, noteId: source.id, anchorId: "main" },
    { attached: false, pinId: PIN_A }
  ], { definitionId: "journalinator:pin-wax" }), true);

  assert.equal(
    layoutPage.system.cards[source.id].anchors[ANCHOR_A].appearance.values.pin.definitionId,
    "journalinator:pin-brass"
  );
  assert.equal(
    layoutPage.system.cards[source.id].anchors.main.appearance.values.pin.definitionId,
    "journalinator:pin-wax"
  );
  assert.equal(layoutPage.system.pins[PIN_A].appearance.values.pin.definitionId,
    "journalinator:pin-wax", "the batch update is last-write-wins on the same pin");
  assert.equal(layoutPage.system.pins[PIN_A].appearance.revision, 2);
  assert.equal(env.socketLog.length, socketsBefore, "no relay traffic");

  const linkKeys = linkUpdates.flatMap(changes => Object.keys(changes));
  assert.equal(linkKeys.includes("system.links"), false);
  assert.equal(linkKeys.includes("system.linkMap"), false);
  const layoutKeys = layoutUpdates.flatMap(changes => Object.keys(changes));
  for (const key of layoutKeys) {
    assert.match(
      key,
      /^system\.(?:cards\.[A-Za-z0-9_-]+\.anchors\.[A-Za-z0-9_-]+|pins\.[A-Za-z0-9_-]+)\.appearance$/,
      `layout write ${key} must target one keyed appearance path`
    );
  }
  assert.equal(layoutPage.system.appearance, undefined,
    "no world background/interface envelope was written");
});
