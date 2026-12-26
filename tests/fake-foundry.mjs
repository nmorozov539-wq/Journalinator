/**
 * Just enough of Foundry v14's client surface to run the module's data paths (shared write
 * handler, read layer) in Node. Not a UI harness: the app/editor/canvas classes are not
 * loaded here. Documents apply dotted-path updates and fire the same hooks Foundry does.
 */

import { readFileSync } from "node:fs";

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const EN = JSON.parse(readFileSync(new URL("../lang/en.json", import.meta.url), "utf8"));
export function randomID(n = 16) {
  let id = "";
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(n));
  for (const b of bytes) id += ALNUM[b % ALNUM.length];
  return id;
}

const hooks = new Map();
let hookSeq = 0;
export const Hooks = {
  on(name, fn) { const id = ++hookSeq; if (!hooks.has(name)) hooks.set(name, new Map()); hooks.get(name).set(id, fn); return id; },
  once(name, fn) { const id = Hooks.on(name, (...a) => { Hooks.off(name, id); fn(...a); }); return id; },
  off(name, id) { hooks.get(name)?.delete(id); },
  callAll(name, ...args) { for (const fn of [...(hooks.get(name)?.values() ?? [])]) fn(...args); return true; },
  call(name, ...args) { return Hooks.callAll(name, ...args); },
  reset() { hooks.clear(); }
};

function isPlainObject(value) {
  if (!value || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Foundry updates documents by recursively merging plain objects: omitting a key leaves the old
 * value in place, and an explicit `-=key` entry deletes it. Arrays and scalars are replaced.
 * Mirroring that here keeps deletion regressions from being hidden by the test document.
 */
function mergeObject(target, changes) {
  for (const [key, value] of Object.entries(changes)) {
    if (key.startsWith("-=")) {
      delete target[key.slice(2)];
      continue;
    }
    if (isPlainObject(value)) {
      if (!isPlainObject(target[key])) target[key] = {};
      mergeObject(target[key], value);
    } else {
      target[key] = structuredClone(value);
    }
  }
}

function applyUpdate(target, changes) {
  for (const [path, value] of Object.entries(changes)) {
    const parts = path.split(".");
    const last = parts.pop();
    // Foundry v14's ownership ObjectField rejects legacy deletion keys. Keep the fake as strict
    // as the real document so a regression cannot pass only in tests.
    if (parts[0] === "ownership" && last.startsWith("-=")) {
      throw new Error("ownership: is not a mapping of user IDs and document permission levels");
    }
    let obj = target;
    for (const p of parts) {
      if (!isPlainObject(obj[p])) obj[p] = {};
      obj = obj[p];
    }
    if (last.startsWith("-=")) delete obj[last.slice(2)];
    else if (isPlainObject(value)) {
      if (!isPlainObject(obj[last])) obj[last] = {};
      mergeObject(obj[last], value);
    } else obj[last] = structuredClone(value);
  }
}

function expand(changes) {
  const out = {};
  applyUpdate(out, changes);
  return out;
}

/** Foundry `Document.update(..., { recursive: false })`: root keys are replaced, not merged. */
function applyReplacementUpdate(target, changes) {
  for (const [key, value] of Object.entries(changes)) {
    if (key === "_id") continue;
    if (key.startsWith("-=")) delete target[key.slice(2)];
    else target[key] = structuredClone(value);
  }
}

function withToObject(system) {
  Object.defineProperty(system, "toObject", { value() { const copy = structuredClone({ ...this }); return copy; }, enumerable: false });
  return system;
}

const NOTE_DEFAULTS = () => ({
  schemaVersion: 2,
  body: "",
  revision: 0,
  layout: "plain",
  skin: {
    paper: "amber",
    font: "default",
    torn: false,
    backgroundImage: null,
    tiltSeed: 0
  },
  attachment: {
    mainPinEnabled: true,
    mainSnapRadius: 24,
    minorSnapRadius: 6,
    pinStyle: "default"
  },
  links: [],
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
const DEFAULTS = {
  "fvtt-journalinator.note": NOTE_DEFAULTS,
  "fvtt-journalinator.layout": () => ({
    schemaVersion: 2, cards: {}, labels: {}, pins: {}, pinLinks: {}, viewport: null
  }),
  "fvtt-journalinator.activity": () => ({ schemaVersion: 2, activity: {} }),
  "fvtt-journalinator.history": () => ({ schemaVersion: 2, snapshots: {} })
};

export class FakePage {
  constructor(data, parent) {
    this.id = this._id = data._id ?? randomID();
    this.name = data.name;
    this.type = data.type;
    this.parent = parent;
    this.ownership = structuredClone(data.ownership ?? {});
    this.flags = structuredClone(data.flags ?? {});
    const system = { ...(DEFAULTS[data.type]?.() ?? {}), ...structuredClone(data.system ?? {}) };
    if (data.type === "fvtt-journalinator.note") {
      system.links = (system.links ?? []).map(l => ({ label: "", direction: "none", color: "", lineStyle: "solid", origin: "drawn", edited: false, createdBy: "", ...l }));
    }
    this.system = withToObject(system);
  }
  async update(changes, options = {}) {
    const data = { name: this.name, system: this.system, ownership: this.ownership, flags: this.flags };
    if (options?.recursive === false) applyReplacementUpdate(data, changes);
    else applyUpdate(data, changes);
    this.name = data.name;
    this.ownership = data.ownership;
    this.flags = data.flags;
    if (this.type === "fvtt-journalinator.note") {
      this.system.links = (this.system.links ?? []).map(l => ({ ...l }));
    }
    Hooks.callAll("updateJournalEntryPage", this, expand(changes));
    return this;
  }
  async delete() {
    this.parent?.pages?.delete(this.id);
    Hooks.callAll("deleteJournalEntryPage", this);
    return this;
  }
}

class PageCollection extends Map {
  filter(fn) { return [...this.values()].filter(fn); }
  find(fn) { return [...this.values()].find(fn); }
  map(fn) { return [...this.values()].map(fn); }
  [Symbol.iterator]() { return this.values(); }
}

export class FakeEntry {
  constructor(data) {
    this.id = this._id = data._id ?? randomID();
    this.name = data.name;
    this.flags = structuredClone(data.flags ?? {});
    this.ownership = data.ownership ?? {};
    this.pages = new PageCollection();
  }
  async update(changes, options = {}) {
    const data = { flags: this.flags, name: this.name, ownership: this.ownership };
    if (options?.recursive === false) applyReplacementUpdate(data, changes);
    else applyUpdate(data, changes);
    this.flags = data.flags;
    this.name = data.name;
    this.ownership = data.ownership;
    Hooks.callAll("updateJournalEntry", this, expand(changes));
    return this;
  }

  /** Batch embedded-page updates used by direct-mode permission reconciliation. */
  async updateEmbeddedDocuments(embeddedName, updates, options = {}) {
    if (embeddedName !== "JournalEntryPage") return [];
    const updated = [];
    for (const update of updates) {
      const page = this.pages.get(update._id);
      if (!page) continue;
      const { _id, ...changes } = update;
      await page.update(changes, options);
      updated.push(page);
    }
    return updated;
  }
}

export const JournalEntryPage = {
  async create(data, { parent, keepId } = {}) {
    const page = new FakePage(keepId ? data : { ...data, _id: undefined }, parent);
    if (parent.pages.has(page.id)) throw new Error("duplicate id");
    parent.pages.set(page.id, page);
    Hooks.callAll("createJournalEntryPage", page);
    return page;
  },
  async deleteDocuments(ids, { parent }) {
    for (const id of ids) { const p = parent.pages.get(id); parent.pages.delete(id); Hooks.callAll("deleteJournalEntryPage", p); }
  }
};

export function makeUser(id, { isGM = false, role = isGM ? 4 : 1, name = id } = {}) {
  return { id, name, isGM, role, color: "#888888", active: true };
}

/**
 * Installs globals. `socketLog` records every module-socket emit as { message, options } so tests
 * can assert what would leave this client.
 */
export function installFoundry({ user, users, worldId = "test-world" }) {
  Hooks.reset();
  const journal = new Map();
  const settings = new Map();
  const notifications = [];
  const socketLog = [];
  const socketHandlers = [];
  const storage = new Map();
  const userMap = new Map(users.map(u => [u.id, u]));

  globalThis.Hooks = Hooks;
  globalThis.JournalEntry = {
    async create(data) {
      const entry = new FakeEntry(data);
      journal.set(entry.id, entry);
      Hooks.callAll("createJournalEntry", entry);
      return entry;
    }
  };
  globalThis.JournalEntryPage = JournalEntryPage;
  globalThis.CONST = { USER_ROLES: { PLAYER: 1, TRUSTED: 2, ASSISTANT: 3, GAMEMASTER: 4 }, DOCUMENT_OWNERSHIP_LEVELS: { NONE: 0, OBSERVER: 2, OWNER: 3 } };
  globalThis.foundry = {
    utils: {
      randomID,
      deepClone: v => structuredClone(v),
      escapeHTML: s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
    }
  };
  globalThis.ui = {
    notifications: {
      info: m => notifications.push(["info", m]),
      warn: m => notifications.push(["warn", m]),
      error: m => notifications.push(["error", m])
    }
  };
  globalThis.localStorage = {
    getItem: k => storage.get(k) ?? null,
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: k => storage.delete(k),
    key: i => [...storage.keys()][i] ?? null,
    get length() { return storage.size; }
  };
  globalThis.game = {
    user,
    world: { id: worldId },
    i18n: {
      lang: "en",
      localize: (key, data) => {
        const text = EN[key] ?? key;
        return data ? text.replace(/\{([^{}]+)\}/g, (_, name) => data[name]) : text;
      },
      format: (text, data) => text.replace(/\{(\w+)\}/g, (whole, key) => (data[key] ?? whole)),
      has: key => Object.hasOwn(EN, key)
    },
    journal,
    users: {
      get: id => userMap.get(id),
      get activeGM() { return users.find(u => u.isGM && u.active) ?? null; },
      [Symbol.iterator]: () => userMap.values()
    },
    settings: {
      register() {},
      get: (mod, key) => settings.get(`${mod}.${key}`) ?? (key === "assistantSecrets" ? true : null),
      set: async (mod, key, value) => { settings.set(`${mod}.${key}`, value); return value; }
    },
    socket: {
      emit: (channel, message, options) => socketLog.push({ channel, message: structuredClone(message), options }),
      on: (channel, fn) => socketHandlers.push(fn)
    }
  };
  /** Delivers a module-socket message to this client as if the server relayed it from `senderId`. */
  const deliver = (message, senderId) => { for (const fn of socketHandlers) fn(structuredClone(message), senderId); };
  return { journal, settings, notifications, socketLog, storage, deliver };
}

/** Builds the module's current containers the same way ensureContainers does. */
export async function makeContainers(env, { emptyLayout = false, boards = null } = {}) {
  const flag = container => ({ "fvtt-journalinator": { container } });
  const shared = new FakeEntry({ name: "Journalinator: Shared Journal", flags: flag("shared") });
  const history = new FakeEntry({ name: "Journalinator: History", flags: flag("history") });
  const privateJournal = new FakeEntry({ name: "Journalinator: Private Journals", flags: flag("private") });
  for (const e of [shared, history, privateJournal]) env.journal.set(e.id, e);
  const layoutPage = await JournalEntryPage.create({ name: "__layout__", type: "fvtt-journalinator.layout",
    system: emptyLayout ? {} : { schemaVersion: 2, subBoards: boards ?? { default: {
      x: 0, y: 0, width: 1200, height: 900,
      name: EN["JN.Board.DefaultName"], createdBy: game.user.id
    } } } }, { parent: shared });
  const activityPage = await JournalEntryPage.create({ name: "__activity__", type: "fvtt-journalinator.activity", system: {} }, { parent: shared });
  const historyPage = await JournalEntryPage.create({ name: "__history__", type: "fvtt-journalinator.history", system: {} }, { parent: history });
  const ids = {
    shared: shared.id, history: history.id, private: privateJournal.id,
    layoutPage: layoutPage.id, activityPage: activityPage.id, historyPage: historyPage.id
  };
  await game.settings.set("fvtt-journalinator", "containerIds", ids);
  return { shared, history, private: privateJournal, ids };
}
