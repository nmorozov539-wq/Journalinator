import test from "node:test";
import assert from "node:assert/strict";
import {
  DESK_SURFACE_ORDER, defaultDeskPreference, deskPreferenceKey, normalizeDeskPreference,
  readDeskPreference, selectDeskSurface, setDeskVignette, subscribeDeskPreference,
  writeDeskPreference
} from "../scripts/app/journal-app/desk-preference.mjs";

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: key => map.has(key) ? map.get(key) : null,
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); },
    dump: () => Object.fromEntries(map)
  };
}

const ids = { worldId: "world-a", userId: "user-a" };

test("default desk is Night with per-preset vignette defaults", () => {
  const preference = defaultDeskPreference();
  assert.equal(preference.surface, "night");
  assert.deepEqual(preference.vignettes, {
    night: 0, graphite: 0, ink: 0, ember: 0, wood: 0,
    chalk: 0, museum: 0, linen: 50, kraft: 50, azure: 50
  });
  assert.deepEqual([...DESK_SURFACE_ORDER], [
    "night", "graphite", "ink", "ember", "wood",
    "chalk", "museum", "linen", "kraft", "azure"
  ]);
  assert.deepEqual(readDeskPreference({ ...ids, storage: memoryStorage() }), preference);
});

test("surface and per-preset vignette persist locally and are independent per preset", () => {
  const storage = memoryStorage({ "unrelated:key": "keep" });
  const options = { ...ids, storage };
  selectDeskSurface("kraft", options);
  assert.equal(readDeskPreference(options).surface, "kraft");
  assert.equal(readDeskPreference(options).vignettes.kraft, 50);
  setDeskVignette("kraft", 73, options);
  assert.equal(readDeskPreference(options).vignettes.kraft, 73);
  assert.equal(readDeskPreference(options).vignettes.azure, 50);
  assert.equal(readDeskPreference(options).vignettes.night, 0);
  selectDeskSurface("night", options);
  assert.equal(readDeskPreference(options).vignettes.night, 0);
  selectDeskSurface("kraft", options);
  assert.equal(readDeskPreference(options).vignettes.kraft, 73);
  assert.equal(storage.dump()["unrelated:key"], "keep");
});

test("storage key is keyed by world and user, not workspace or peers", () => {
  const storage = memoryStorage();
  const otherUser = { worldId: "world-a", userId: "user-b", storage };
  const otherWorld = { worldId: "world-b", userId: "user-a", storage };
  selectDeskSurface("azure", { ...ids, storage });
  assert.equal(readDeskPreference({ ...ids, storage }).surface, "azure");
  assert.equal(readDeskPreference(otherUser).surface, "night");
  assert.equal(readDeskPreference(otherWorld).surface, "night");
  assert.notEqual(deskPreferenceKey("world-a", "user-a"), deskPreferenceKey("world-a", "user-b"));
  assert.notEqual(deskPreferenceKey("world-a", "user-a"), deskPreferenceKey("world-b", "user-a"));
});

test("invalid local values fall back safely without rewriting storage or legacy settings", () => {
  const key = deskPreferenceKey(ids.worldId, ids.userId);
  const corrupt = memoryStorage({ [key]: "{not json" });
  assert.deepEqual(readDeskPreference({ ...ids, storage: corrupt }), defaultDeskPreference());
  assert.equal(corrupt.dump()[key], "{not json");

  const invalidValues = JSON.stringify({
    version: 1, surface: "unknown", vignettes: { kraft: 999, azure: "x", night: -4 }
  });
  const invalid = memoryStorage({ [key]: invalidValues });
  const read = readDeskPreference({ ...ids, storage: invalid });
  assert.equal(read.surface, "night");
  assert.equal(read.vignettes.kraft, 100, "out-of-range numeric vignette clamps into 0..100");
  assert.equal(read.vignettes.azure, 50, "non-numeric vignette falls back to preset default");
  assert.equal(read.vignettes.night, 0);
  assert.equal(invalid.dump()[key], invalidValues, "reads never rewrite stored data");

  const unknownVersion = memoryStorage({ [key]: JSON.stringify({ version: 9, surface: "kraft" }) });
  assert.equal(readDeskPreference({ ...ids, storage: unknownVersion }).surface, "night");
});

test("normalization clamps valid numbers and rejects unknown surfaces", () => {
  const normalized = normalizeDeskPreference({
    version: 1, surface: "linen", vignettes: { linen: 150, chalk: 12.6, wood: -1 }
  });
  assert.equal(normalized.surface, "linen");
  assert.equal(normalized.vignettes.linen, 100);
  assert.equal(normalized.vignettes.chalk, 12.6);
  assert.equal(normalized.vignettes.wood, 0);
  assert.equal(normalizeDeskPreference({ version: 1, surface: "bogus" }).surface, "night");
});

test("local writes notify live subscribers and unsubscribe cleanly", () => {
  const storage = memoryStorage();
  const seen = [];
  const unsubscribe = subscribeDeskPreference(preference => seen.push(preference.surface), { ...ids, storage });
  selectDeskSurface("ember", { ...ids, storage });
  setDeskVignette("ember", 40, { ...ids, storage });
  assert.deepEqual(seen, ["ember", "ember"]);
  unsubscribe();
  selectDeskSurface("wood", { ...ids, storage });
  assert.deepEqual(seen, ["ember", "ember"]);
});

test("writing without an explicit surface keeps the current surface and vignettes", () => {
  const storage = memoryStorage();
  selectDeskSurface("museum", { ...ids, storage });
  writeDeskPreference({ vignettes: { museum: 22 } }, { ...ids, storage });
  const preference = readDeskPreference({ ...ids, storage });
  assert.equal(preference.surface, "museum");
  assert.equal(preference.vignettes.museum, 22);
});

test("failed local writes keep the memory fallback authoritative over stale storage until the next successful write", () => {
  const base = memoryStorage();
  let failWrites = false;
  const storage = {
    getItem: key => base.getItem(key),
    setItem: (key, value) => {
      if (failWrites) throw new Error("quota");
      base.setItem(key, value);
    },
    removeItem: key => base.removeItem(key)
  };
  const fallbackIds = { worldId: "world-fallback", userId: "user-fallback" };
  const options = { ...fallbackIds, storage };
  selectDeskSurface("kraft", options);
  assert.equal(JSON.parse(base.getItem(deskPreferenceKey(fallbackIds.worldId, fallbackIds.userId))).surface, "kraft");

  failWrites = true;
  selectDeskSurface("azure", options);
  assert.equal(readDeskPreference(options).surface, "azure",
    "the failed write's in-memory record wins over stale getItem data");
  setDeskVignette("azure", 77, options);
  assert.equal(readDeskPreference(options).vignettes.azure, 77);
  assert.equal(JSON.parse(base.getItem(deskPreferenceKey(fallbackIds.worldId, fallbackIds.userId))).surface,
    "kraft", "stale storage remains untouched while writes fail");

  failWrites = false;
  selectDeskSurface("linen", options);
  const stored = JSON.parse(base.getItem(deskPreferenceKey(fallbackIds.worldId, fallbackIds.userId)));
  assert.equal(stored.surface, "linen", "the next successful write persists and clears the fallback");
  assert.equal(stored.vignettes.azure, 77);
  const read = readDeskPreference(options);
  assert.equal(read.surface, "linen");
  assert.equal(read.vignettes.azure, 77);
});
