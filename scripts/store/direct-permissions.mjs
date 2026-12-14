/**
 * DM setup and rollback for direct shared writes.
 *
 * Direct mode needs ordinary players to own the shared journal *parent* because Foundry requires
 * parent ownership to create an embedded JournalEntryPage. Parent ownership also allows a user
 * with developer tools to alter or delete the journal entry itself. We accept that residual risk
 * only as a deliberate GM opt-in, and the setup warning helper states it plainly.
 *
 * Existing pages are protected with page-level ownership, which overrides the parent ownership in
 * Foundry v14. Note and layout pages grant participating players OWNER; hidden history/activity
 * pages are explicitly GM-only so parent ownership cannot silently open them.
 *
 * Backup format v2 records:
 *  - document identity (world, shared journal, layout, activity and history ids);
 *  - the full prior ownership map of every document that existed at setup;
 *  - a presence-aware prior state, applied level and durable `written` completion marker for every
 *    ownership key we manage.
 *
 * Grants are recorded before they are applied, first-write-wins across reconnects and repeated
 * setup, so users promoted or added later are captured before they receive access. Each grant also
 * carries a durable `written` marker, persisted only after the document update verified: a write
 * that landed but was not marked is adopted on the next reconcile instead of being re-applied, so
 * a deliberate GM downgrade (even back to the originally recorded level) survives reconnects.
 * Rollback only restores a key while its current value still equals the level we applied; a later
 * human change is preserved. A key that was absent before direct mode is deleted on rollback
 * (never set to 0), and users removed from the world are never revived. New pages created during
 * direct mode keep their data, become readable (default OBSERVER) and lose explicit player write
 * grants.
 *
 * A persisted status (`active`, `restoring`, `restore-incomplete`) makes an interrupted rollback
 * resumable: the backup is only cleared after every document restore verifies, and direct writes
 * are refused while a restore is in progress.
 */

import { getContainerIds } from "./containers.mjs";
import {
  MODULE_ID, WRITE_MODE_DIRECT, gmUserIds, isDirectWriteMode, isParticipatingPlayer,
  ownershipLevel, participatingPlayerIds, readWriteMode
} from "./write-mode.mjs";

export const DIRECT_BACKUP_SETTING = "directModeOwnershipBackup";
export const DIRECT_BACKUP_VERSION = 2;
export const LEGACY_DIRECT_BACKUP_VERSION = 1;

export const DIRECT_SETUP_LOCALE_KEYS = Object.freeze({
  warning: "JN.Settings.WriteModeWarning",
  participants: "JN.Settings.WriteModeParticipants"
});

const NOTE_TYPE = `${MODULE_ID}.note`;
const LAYOUT_TYPE = `${MODULE_ID}.layout`;
const ACTIVITY_TYPE = `${MODULE_ID}.activity`;
const HISTORY_TYPE = `${MODULE_ID}.history`;

const STATUS_ACTIVE = "active";
const STATUS_RESTORING = "restoring";
const STATUS_RESTORE_INCOMPLETE = "restore-incomplete";
const BACKUP_STATUSES = new Set([STATUS_ACTIVE, STATUS_RESTORING, STATUS_RESTORE_INCOMPLETE]);

const OWNER = 3;
const OBSERVER = 2;

function clone(value) {
  if (value == null) return value;
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

function isObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function ownershipOf(document) {
  return clone(document?.ownership ?? document?._source?.ownership ?? {});
}

function sameLevel(left, right) {
  if (left === right) return true;
  const a = Number(left);
  const b = Number(right);
  return Number.isFinite(a) && Number.isFinite(b) && a === b;
}

function sameOwnership(left, right) {
  const a = isObject(left) ? left : {};
  const b = isObject(right) ? right : {};
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every(key => Object.hasOwn(b, key) && sameLevel(a[key], b[key]));
}

function stateOf(map, key) {
  const present = isObject(map) && Object.hasOwn(map, key);
  const value = present ? map[key] : undefined;
  return {
    present,
    value: present ? value : null,
    effective: present ? (Number(value) || 0) : (Number(map?.default) || 0)
  };
}

function sameStateAsPrior(current, grant) {
  if (current.present !== !!grant?.present) return false;
  if (!current.present) return true;
  return sameLevel(current.value, grant.value);
}

/** A grant applied by deleting the key records `applied: null`; legacy grants never do. */
function appliedAbsent(grant) {
  return isObject(grant) && Object.hasOwn(grant, "applied") && grant.applied == null;
}

/** True when the document still holds exactly the level this grant verified applied. */
function matchesApplied(current, grant) {
  if (!isObject(grant)) return false;
  if (appliedAbsent(grant)) return !current.present;
  if (grant.applied == null) return false;
  return current.present && sameLevel(current.value, grant.applied);
}

/** Compare a planned target (a level, or null for "delete the key") with the recorded applied
 * level. */
function sameAppliedLevel(desired, grant) {
  if (desired == null) return appliedAbsent(grant);
  return !appliedAbsent(grant) && sameLevel(desired, grant.applied);
}

function writeLevel(map, key, level) {
  map[key] = level;
  return map;
}

function deleteLevel(map, key) {
  delete map[key];
  return map;
}

function playersFromIds(ids) {
  return Array.isArray(ids) ? ids.filter(id => typeof id === "string" && id) : [];
}

function uniqueIds(...lists) {
  const out = [];
  const seen = new Set();
  for (const list of lists) {
    for (const id of playersFromIds(list)) {
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function gmIdsFromBackup(backup, fallback) {
  const stored = backup?.gms;
  return Array.isArray(stored) && stored.length ? stored : fallback;
}

function userExists(userId, users) {
  if (!users) return true;
  if (typeof users.get === "function") return !!users.get(userId);
  return [...users].some(user => user?.id === userId);
}

/** True when this client has enough ownership to create notes and update the shared board. */
export function directModeWritable(user = null) {
  if (!isDirectWriteMode()) return false;
  // While a rollback is persisted or incomplete, no client may perform shared direct writes.
  const backup = readBackup();
  if (backup && backup.status !== STATUS_ACTIVE) return false;
  const current = user ?? globalThis.game?.user;
  if (!current) return false;
  if (current.isGM) return true;
  let ids;
  try {
    ids = getContainerIds();
  } catch {
    return false;
  }
  if (!ids?.shared) return false;
  const shared = globalThis.game?.journal?.get?.(ids.shared);
  if (!shared) return false;
  const layout = shared.pages?.get?.(ids.layoutPage);
  return ownershipLevel(ownershipOf(shared), current.id) >= OWNER
    && ownershipLevel(ownershipOf(layout), current.id) >= OWNER;
}

/** Register the hidden ownership snapshot setting. Call once during module init. */
export function registerDirectPermissionSettings() {
  globalThis.game?.settings?.register?.(MODULE_ID, DIRECT_BACKUP_SETTING, {
    scope: "world",
    config: false,
    type: Object,
    default: null
  });
}

// ---------------------------------------------------------------------------------------------
// Backup schema
// ---------------------------------------------------------------------------------------------

function documentRecord(id, type, prior) {
  return {
    id: id ?? "",
    type: type ?? "",
    prior: clone(isObject(prior) ? prior : {}),
    grants: {}
  };
}

function captureContext({ shared, history, ids, game = globalThis.game }) {
  const layout = ids?.layoutPage ? shared?.pages?.get?.(ids.layoutPage) ?? null : null;
  const activity = ids?.activityPage ? shared?.pages?.get?.(ids.activityPage) ?? null : null;
  const historyPage = ids?.historyPage ? history?.pages?.get?.(ids.historyPage) ?? null : null;
  return { game, shared, history, ids, layout, activity, historyPage };
}

function captureIdentity(ctx) {
  return {
    worldId: ctx.game?.world?.id ?? "",
    sharedId: ctx.shared?.id ?? ctx.ids?.shared ?? "",
    layoutPageId: ctx.layout?.id ?? ctx.ids?.layoutPage ?? "",
    activityPageId: ctx.activity?.id ?? ctx.ids?.activityPage ?? "",
    historyId: ctx.history?.id ?? ctx.ids?.history ?? "",
    historyPageId: ctx.historyPage?.id ?? ctx.ids?.historyPage ?? ""
  };
}

function currentIdentity(ctx) {
  return {
    worldId: ctx.game?.world?.id ?? "",
    sharedId: ctx.shared?.id ?? "",
    layoutPageId: ctx.layout?.id ?? "",
    activityPageId: ctx.activity?.id ?? "",
    historyId: ctx.history?.id ?? "",
    historyPageId: ctx.historyPage?.id ?? ""
  };
}

/**
 * True when the recorded identity still describes this world's documents. An empty identity is
 * accepted for legacy v1 backups, which did not record one.
 */
function backupIdentityMatches(backup, ctx) {
  const recorded = backup?.identity;
  if (!isObject(recorded) || !Object.keys(recorded).length) return true;
  const actual = currentIdentity(ctx);
  for (const key of ["worldId", "sharedId", "layoutPageId", "historyId", "historyPageId"]) {
    const expected = recorded[key];
    if (typeof expected !== "string" || !expected) continue;
    if (actual[key] !== expected) return false;
  }
  return true;
}

/** Record the current maps before direct mode changes anything. */
export function captureDirectBackup({ shared, history, ids, players, gms, now = Date.now(), game = globalThis.game } = {}) {
  const ctx = captureContext({ shared, history, ids, game });
  const documents = {};

  if (shared) documents.shared = documentRecord(shared.id, "journal", ownershipOf(shared));

  const pages = {};
  for (const page of shared?.pages?.values?.() ?? []) {
    const record = documentRecord(page.id, page.type, ownershipOf(page));
    if (ctx.layout && page.id === ctx.layout.id) documents.layout = record;
    else if (page.type === LAYOUT_TYPE && !documents.layout) documents.layout = record;
    else pages[page.id] = record;
  }
  documents.pages = pages;

  if (ctx.historyPage) {
    documents.history = documentRecord(
      ctx.historyPage.id, ctx.historyPage.type, ownershipOf(ctx.historyPage)
    );
  }

  return {
    version: DIRECT_BACKUP_VERSION,
    status: STATUS_ACTIVE,
    at: now,
    updatedAt: now,
    identity: captureIdentity(ctx),
    players: playersFromIds(players),
    gms: playersFromIds(gms),
    documents
  };
}

function legacyAppliedLevel(type, prior, userId) {
  if (type === ACTIVITY_TYPE || type === HISTORY_TYPE) {
    return Math.min(Math.max(ownershipLevel(prior, userId), 0), OBSERVER);
  }
  return OWNER;
}

function legacyGrants(type, prior, players) {
  const grants = {};
  // v1 only changed note/layout pages and protected activity/history pages. Other custom page
  // types were never granted, so do not invent a prior OWNER grant for them.
  if (!["journal", NOTE_TYPE, LAYOUT_TYPE, ACTIVITY_TYPE, HISTORY_TYPE].includes(type)) return grants;
  for (const userId of playersFromIds(players)) {
    const state = stateOf(prior, userId);
    grants[userId] = {
      present: state.present,
      value: state.value,
      effective: state.effective,
      applied: legacyAppliedLevel(type, prior, userId)
    };
  }
  // v1 did not record the default separately, but its restore path always restored it. Synthetic
  // grants make the v2 rollback engine reproduce that result without touching other documents.
  const defaultState = stateOf(prior, "default");
  const protectedPage = type === ACTIVITY_TYPE || type === HISTORY_TYPE;
  grants.default = {
    present: defaultState.present,
    value: defaultState.value,
    effective: defaultState.effective,
    applied: protectedPage ? 0 : (defaultState.present ? defaultState.value : 0)
  };
  return grants;
}

/**
 * v1 only recorded the players list that existed at its first setup. When a role-0 user was
 * promoted later, the old reconcile granted them OWNER without recording any prior state. On
 * upgrade, an explicit current OWNER for a participating player who is not in that v1 list can
 * only have come from that old grant, so record it as absent and let rollback delete it.
 */
function addLegacyInferredGrants(record, document, currentPlayers) {
  if (!document || !currentPlayers?.size) return;
  const current = ownershipOf(document);
  for (const [userId, level] of Object.entries(current)) {
    if (userId === "default") continue;
    if (record.grants[userId]) continue; // v1 players list is authoritative
    if (Number(level) !== OWNER) continue; // a manual non-OWNER change is preserved
    if (!currentPlayers.has(userId)) continue;
    record.grants[userId] = {
      present: false,
      value: null,
      effective: ownershipLevel(record.prior, userId),
      applied: OWNER
    };
  }
}

/** Upgrade a v1 backup to the v2 shape without losing its prior maps. */
function upgradeLegacyBackup(raw, ctx = null) {
  const players = playersFromIds(raw?.players);
  const gms = playersFromIds(raw?.gms);
  const documents = {};
  if (isObject(raw?.shared)) {
    documents.shared = {
      id: "",
      type: "journal",
      prior: clone(raw.shared),
      grants: legacyGrants("journal", raw.shared, players)
    };
  }
  const pages = {};
  for (const [pageId, entry] of Object.entries(isObject(raw?.pages) ? raw.pages : {})) {
    const type = entry?.type ?? "";
    const prior = clone(isObject(entry?.ownership) ? entry.ownership : {});
    pages[pageId] = {
      id: pageId,
      type,
      prior,
      grants: legacyGrants(type, prior, players)
    };
  }
  documents.pages = pages;
  if (isObject(raw?.history)) {
    // v1 recorded the history *entry*, but never changed it. Keep the data for diagnosis only.
    documents.historyEntry = { id: "", type: "journal", prior: clone(raw.history), grants: {} };
  }

  if (ctx) {
    const currentPlayers = new Set(participatingPlayerIds(ctx.game?.users));
    if (documents.shared) {
      addLegacyInferredGrants(documents.shared, ctx.shared, currentPlayers);
    }
    for (const [pageId, record] of Object.entries(documents.pages)) {
      if (record.type !== NOTE_TYPE && record.type !== LAYOUT_TYPE) continue;
      addLegacyInferredGrants(record, ctx.shared?.pages?.get?.(pageId) ?? null, currentPlayers);
    }
  }

  return {
    version: DIRECT_BACKUP_VERSION,
    status: STATUS_ACTIVE,
    at: Number(raw?.at) || 0,
    updatedAt: Number(raw?.at) || 0,
    identity: {},
    players,
    gms,
    documents
  };
}

function normalizeDocumentRecord(key, record) {
  if (!isObject(record)) return null;
  return {
    id: typeof record.id === "string" ? record.id : "",
    type: typeof record.type === "string" ? record.type : "",
    prior: clone(isObject(record.prior) ? record.prior : {}),
    grants: isObject(record.grants) ? clone(record.grants) : {}
  };
}

function normalizeBackup(raw, ctx = null) {
  if (!isObject(raw)) return null;
  if (raw.version === LEGACY_DIRECT_BACKUP_VERSION) return upgradeLegacyBackup(raw, ctx);
  if (raw.version !== DIRECT_BACKUP_VERSION) return null;

  const documents = {};
  const source = isObject(raw.documents) ? raw.documents : {};
  for (const key of ["shared", "layout", "history", "historyEntry"]) {
    const record = normalizeDocumentRecord(key, source[key]);
    if (record) documents[key] = record;
  }
  const pages = {};
  for (const [pageId, record] of Object.entries(isObject(source.pages) ? source.pages : {})) {
    const normalized = normalizeDocumentRecord(pageId, record);
    if (normalized) {
      if (!normalized.id) normalized.id = pageId;
      pages[pageId] = normalized;
    }
  }
  documents.pages = pages;

  return {
    version: DIRECT_BACKUP_VERSION,
    status: BACKUP_STATUSES.has(raw.status) ? raw.status : STATUS_ACTIVE,
    at: Number(raw.at) || 0,
    updatedAt: Number(raw.updatedAt ?? raw.at) || 0,
    identity: isObject(raw.identity) ? clone(raw.identity) : {},
    players: playersFromIds(raw.players),
    gms: playersFromIds(raw.gms),
    documents
  };
}

function readBackup(ctx = null) {
  try {
    const value = globalThis.game?.settings?.get?.(MODULE_ID, DIRECT_BACKUP_SETTING);
    return normalizeBackup(value, ctx);
  } catch {
    return null;
  }
}

async function writeBackup(value) {
  await globalThis.game?.settings?.set?.(MODULE_ID, DIRECT_BACKUP_SETTING, value);
  return value;
}

/** Existing backup wins; a racing tab may only contribute identity and player lists. */
function mergeBackups(existing, captured) {
  const merged = clone(existing);
  if (!isObject(merged.identity) || !Object.keys(merged.identity).length) {
    merged.identity = clone(captured.identity ?? {});
  }
  merged.players = uniqueIds(merged.players, captured.players);
  merged.gms = uniqueIds(merged.gms, captured.gms);
  return merged;
}

// ---------------------------------------------------------------------------------------------
// Ownership maps
// ---------------------------------------------------------------------------------------------

/**
 * Full ownership map that keeps every existing entry and raises the named users to OWNER.
 * Returning the whole map makes the intent testable; Foundry still merges it into the document.
 */
export function grantOwners(ownership, userIds, level = OWNER) {
  const next = { ...(isObject(ownership) ? ownership : {}) };
  for (const userId of playersFromIds(userIds)) next[userId] = level;
  return next;
}

/** Full map that keeps GMs as owners and makes every player an observer or lower. */
export function protectFromPlayers(ownership, playerIds, gmIds, { defaultLevel = 0 } = {}) {
  const next = { ...(isObject(ownership) ? ownership : {}) };
  for (const userId of playersFromIds(playerIds)) {
    // INHERIT (-1) is not a safe protection: Foundry would defer it to the parent journal,
    // which direct mode has just granted to players. Pin an explicit capped level instead.
    const current = ownershipLevel(next, userId);
    next[userId] = Math.min(Math.max(current, 0), OBSERVER);
  }
  next.default = Number.isFinite(defaultLevel) ? defaultLevel : 0;
  for (const userId of playersFromIds(gmIds)) next[userId] = OWNER;
  return next;
}

/**
 * Restore the effective level recorded for a user. Kept for API compatibility; v2 rollback uses
 * presence-aware grants instead so absent keys can be deleted exactly.
 */
export function restoreOwnership(ownership, backupOwnership, userIds, fallbackLevel = 0) {
  const next = { ...(isObject(ownership) ? ownership : {}) };
  const before = isObject(backupOwnership) ? backupOwnership : {};
  if (Number.isFinite(before.default)) next.default = before.default;
  for (const userId of playersFromIds(userIds)) {
    const original = ownershipLevel(before, userId);
    next[userId] = Number.isFinite(original) ? original : fallbackLevel;
  }
  return next;
}

/**
 * Apply a full desired ownership map. Foundry's `ownership` field does not accept legacy
 * `ownership.-=<key>` deletion keys, so the map is replaced with a non-recursive update; an
 * absent prior key is thereby deleted rather than written as 0.
 */
async function applyMapSafe(document, desired) {
  if (!document || typeof document.update !== "function") {
    return { changed: false, verified: false, error: "noDocument" };
  }
  const before = ownershipOf(document);
  if (sameOwnership(before, desired)) return { changed: false, verified: true };

  // Foundry v14's ownership field is an ObjectField: legacy `ownership.-=<id>` keys are not
  // expanded inside it and fail schema validation ("not a mapping of user IDs..."). Update the
  // whole ownership map non-recursively instead. That replaces the map exactly (so an absent key
  // is deleted) without touching any other document field.
  let error = null;
  try {
    await document.update({ ownership: clone(desired) }, { recursive: false });
  } catch (caught) {
    error = caught?.message ?? String(caught);
  }
  const after = ownershipOf(document);
  return {
    changed: !sameOwnership(before, after),
    verified: sameOwnership(after, desired),
    error
  };
}

/**
 * Apply ownership changes for many note pages in one embedded-document transaction.
 *
 * A direct-mode setup or a player promotion touches every note page. Updating them one by one is
 * O(pages) client round trips and made a large journal take a minute to grant a new player. Foundry
 * supports updating an embedded collection in one call; we still verify every page afterwards so a
 * partial/refused batch is reported and rolled back. The sequential path remains for test doubles
 * and Foundry builds without embedded batch updates.
 */
async function applyPageBatch(parent, entries) {
  const results = new Map();
  if (!entries.length) return results;
  if (typeof parent?.updateEmbeddedDocuments !== "function") {
    for (const { page, desired } of entries) {
      results.set(page.id, await applyMapSafe(page, desired));
    }
    return results;
  }
  const before = new Map(entries.map(({ page }) => [page.id, ownershipOf(page)]));
  let batchError = null;
  try {
    await parent.updateEmbeddedDocuments("JournalEntryPage",
      entries.map(({ page, desired }) => ({ _id: page.id, ownership: clone(desired) })),
      // `recursive:false` replaces the ownership ObjectField exactly, so a pruned user key is
      // deleted rather than merged back in. This is the same contract as applyMapSafe.
      { render: false, recursive: false });
  } catch (caught) {
    batchError = caught?.message ?? String(caught);
  }
  for (const { page, desired } of entries) {
    const live = parent.pages?.get?.(page.id) ?? page;
    const after = ownershipOf(live);
    results.set(page.id, {
      changed: !sameOwnership(before.get(page.id), after),
      verified: sameOwnership(after, desired),
      error: batchError
    });
  }
  return results;
}

// ---------------------------------------------------------------------------------------------
// Grant planning
// ---------------------------------------------------------------------------------------------

function documentItems(backup, ctx) {
  const items = [];
  const add = (key, record) => {
    if (!record) return;
    let document = null;
    if (key === "shared") document = ctx.shared;
    else if (key === "layout") {
      document = ctx.shared?.pages?.get?.(record.id)
        ?? ctx.shared?.pages?.get?.(ctx.ids?.layoutPage)
        ?? ctx.layout;
    } else if (key === "history") {
      document = ctx.history?.pages?.get?.(record.id)
        ?? ctx.history?.pages?.get?.(ctx.ids?.historyPage)
        ?? ctx.historyPage;
    } else {
      document = ctx.shared?.pages?.get?.(record.id) ?? ctx.history?.pages?.get?.(record.id) ?? null;
    }
    items.push({
      key,
      record,
      document,
      role: key === "shared" || key === "layout" || key === "history" ? key : null,
      type: record.type ?? ""
    });
  };

  add("shared", backup.documents?.shared);
  add("layout", backup.documents?.layout);
  add("history", backup.documents?.history);
  for (const [pageId, record] of Object.entries(backup.documents?.pages ?? {})) add(pageId, record);
  return items;
}

function isOwnerDoc(item) {
  return item.role === "shared" || item.role === "layout" || item.type === LAYOUT_TYPE
    || item.type === NOTE_TYPE;
}

function isProtectedDoc(item) {
  return item.role === "history" || item.type === ACTIVITY_TYPE || item.type === HISTORY_TYPE;
}

function managedKeysFor(item, players, gms) {
  if (isOwnerDoc(item)) return playersFromIds(players);
  if (isProtectedDoc(item)) return uniqueIds(players, gms, ["default"]);
  return [];
}

function desiredLevelFor(item, key, current, gms) {
  if (isOwnerDoc(item)) return OWNER;
  if (key === "default") return 0;
  if (gms.includes(key)) return OWNER;
  return Math.min(Math.max(ownershipLevel(current, key), 0), OBSERVER);
}

/**
 * Record prior state, then compute the desired map for one document.
 *
 * Grant state machine (per managed key):
 *  - no grant: record the current prior state and plan the first write (`written: false`);
 *  - `written: true` and current == applied: only our own applied state may be changed further
 *    (for example re-granting after a revocation);
 *  - `written: true` and current != applied: a deliberate GM change, preserved forever;
 *  - `written` not true and current == applied: the write landed but the marker was not persisted
 *    (interrupted client), so adopt it instead of writing again;
 *  - `written` not true and current == prior: the first write never landed, so retry it;
 *  - `written` not true and current matches neither: not our un-applied write, so treat the
 *    observed value as a deliberate change and settle the grant.
 *
 * The returned `writes` map lists every key this pass wants the caller to apply; `applied` and
 * `written` are only advanced after the caller verifies the document update.
 */
function planDocumentGrants(item, { players, gms, users }) {
  const record = item.record;
  const current = ownershipOf(item.document);
  const next = clone(current);
  const managed = new Set(managedKeysFor(item, players, gms));
  const writes = new Map();
  let recordChanged = false;

  const planWrite = (key, desired) => {
    writes.set(key, desired);
    if (desired == null) deleteLevel(next, key);
    else writeLevel(next, key, desired);
  };

  for (const key of managed) {
    const desired = desiredLevelFor(item, key, current, gms);
    const currentState = stateOf(current, key);
    const grant = record.grants[key];

    if (!isObject(grant)) {
      record.grants[key] = {
        present: currentState.present,
        value: currentState.value,
        effective: currentState.effective,
        applied: desired,
        written: false
      };
      recordChanged = true;
      planWrite(key, desired);
      continue;
    }

    if (grant.written === true) {
      // A verified write is the boundary for deliberate GM edits. Anything other than the level
      // we applied belongs to the GM from now on, including the originally recorded prior level.
      if (!matchesApplied(currentState, grant)) continue;
      if (!sameAppliedLevel(desired, grant)) planWrite(key, desired);
      continue;
    }

    if (matchesApplied(currentState, grant)) {
      // The document write verified but the marker was lost (client interrupted before the backup
      // write). Adopt the applied level; do not grant again.
      grant.written = true;
      recordChanged = true;
      if (!sameAppliedLevel(desired, grant)) planWrite(key, desired);
      continue;
    }

    if (sameStateAsPrior(currentState, grant)) {
      // The first write never landed; retry the same grant with the same recorded prior state.
      planWrite(key, desired);
      continue;
    }

    // Neither prior nor applied while no verified write is recorded: it cannot be our own
    // un-applied write, so preserve the observed value and settle the grant.
    grant.written = true;
    recordChanged = true;
  }

  // Users who were granted before but are no longer managed (role downgrade/removal) lose the
  // grant now, not only at the final rollback. Removed users are never restored.
  for (const key of Object.keys(record.grants)) {
    if (managed.has(key) || key === "default") continue;
    const grant = record.grants[key];
    if (!isObject(grant)) continue;
    const currentState = stateOf(current, key);
    if (!currentState.present) {
      // The key is absent and the user is no longer managed: either our revocation delete landed
      // before a client interruption or a human removed it. Settle it as revoked (never revive).
      // Managed keys never reach this branch, so a deliberate human delete of a live grant is
      // still preserved by the loop above.
      if (!appliedAbsent(grant) || grant.written !== true) {
        grant.applied = null;
        grant.written = true;
        recordChanged = true;
      }
      continue;
    }
    if (!matchesApplied(currentState, grant)) continue; // a human changed it; preserve
    const restore = grant.present && userExists(key, users) ? grant.value : null;
    if (grant.written === true && sameAppliedLevel(restore, grant)) continue;
    planWrite(key, restore);
  }

  return { desired: next, recordChanged, writes };
}

// ---------------------------------------------------------------------------------------------
// Rollback
// ---------------------------------------------------------------------------------------------

function restoreDocumentMap(current, record, { users }) {
  const next = clone(current);
  for (const [key, grant] of Object.entries(record?.grants ?? {})) {
    if (!isObject(grant)) continue;
    const state = stateOf(current, key);
    // Only touch a key while it still holds the exact level we applied. A later human change wins.
    // `applied: null` means we applied the absence of the key, so there is nothing to restore.
    if (appliedAbsent(grant) || !state.present || !sameLevel(state.value, grant.applied)) continue;
    if (key !== "default" && !userExists(key, users)) {
      // The user was removed from the world during direct mode. Delete our grant; do not revive.
      deleteLevel(next, key);
      continue;
    }
    if (grant.present) writeLevel(next, key, grant.value);
    else deleteLevel(next, key);
  }
  return next;
}

/** New page created during direct mode: keep data, readable by all, no explicit player writes. */
function newPageOwnership(current, gms) {
  const next = clone(current);
  next.default = OBSERVER;
  const gmSet = new Set(gms);
  for (const [key, level] of Object.entries(next)) {
    if (key === "default") continue;
    if (gmSet.has(key)) continue;
    if (Number(level) >= OWNER) deleteLevel(next, key);
  }
  return next;
}

/**
 * A note created during direct mode carries an explicit OWNER grant for every participant at
 * creation time. Such pages are not in the setup backup, so a later role downgrade or account
 * deletion would otherwise leave a stale explicit grant that silently outlives the revocation.
 * Prune only grants this module hands out (OWNER) for users who are no longer participants; GMs,
 * the default/inherit entry and deliberate lower-level entries are preserved.
 */
function pruneUnrecordedPageGrants(current, { players, gms }) {
  const next = clone(current);
  const managed = new Set([...playersFromIds(players), ...playersFromIds(gms)]);
  for (const [key, level] of Object.entries(next)) {
    if (key === "default" || managed.has(key)) continue;
    if (Number(level) >= OWNER) deleteLevel(next, key);
  }
  return next;
}

function recordedPageIds(backup) {
  const ids = new Set();
  for (const record of Object.values(backup?.documents ?? {})) {
    if (isObject(record) && typeof record.id === "string" && record.id) ids.add(record.id);
  }
  for (const [pageId, record] of Object.entries(backup?.documents?.pages ?? {})) {
    if (typeof pageId === "string" && pageId) ids.add(pageId);
    if (isObject(record) && typeof record.id === "string" && record.id) ids.add(record.id);
  }
  return ids;
}

/**
 * Restore the recorded maps without clearing the backup (the caller clears it). Returns
 * `verified: true` only when every document reachable now matches its restored map.
 */
export async function restoreFromBackup({ shared, history, ids, backup, game = globalThis.game } = {}) {
  const ctx = captureContext({ shared, history, ids, game });
  const normalized = normalizeBackup(backup, ctx);
  if (!normalized) return { changed: 0, verified: false, failures: [{ reason: "invalidBackup" }] };

  if (!backupIdentityMatches(normalized, ctx)) {
    return { changed: 0, verified: false, reason: "identityMismatch", failures: [{ reason: "identityMismatch" }] };
  }

  const users = game?.users ?? null;
  const gms = gmIdsFromBackup(normalized, gmUserIds(users));
  let changed = 0;
  const failures = [];

  for (const item of documentItems(normalized, ctx)) {
    if (!item.document) continue; // deleted pages/containers are handled by identity checks
    const desired = restoreDocumentMap(ownershipOf(item.document), item.record, { users });
    const result = await applyMapSafe(item.document, desired);
    if (result.changed) changed += 1;
    if (!result.verified) {
      failures.push({
        document: item.key,
        id: item.record.id ?? "",
        reason: result.error ?? "unverified"
      });
    }
  }

  // Pages created while direct mode was active have no prior map.
  const recorded = recordedPageIds(normalized);
  const pages = new Map();
  for (const page of shared?.pages?.values?.() ?? []) pages.set(page.id, page);
  for (const page of history?.pages?.values?.() ?? []) pages.set(page.id, page);
  for (const [pageId, page] of pages) {
    if (recorded.has(pageId)) continue;
    if (page?.type !== NOTE_TYPE) continue;
    const desired = newPageOwnership(ownershipOf(page), gms);
    const result = await applyMapSafe(page, desired);
    if (result.changed) changed += 1;
    if (!result.verified) {
      failures.push({ document: `page:${pageId}`, id: pageId, reason: result.error ?? "unverified" });
    }
  }

  return {
    changed,
    verified: failures.length === 0,
    failures,
    ...(failures.length ? { reason: failures[0].reason } : {})
  };
}

// ---------------------------------------------------------------------------------------------
// Setup / reconcile
// ---------------------------------------------------------------------------------------------

async function restoreForReconcile({ ctx, backup }) {
  backup.status = STATUS_RESTORING;
  backup.updatedAt = Date.now();
  await writeBackup(backup);

  let result;
  try {
    result = await restoreFromBackup({
      shared: ctx.shared,
      history: ctx.history,
      ids: ctx.ids,
      backup,
      game: ctx.game
    });
  } catch (error) {
    result = {
      changed: 0,
      verified: false,
      failures: [{ reason: error?.message ?? String(error) }]
    };
  }

  if (!result.verified) {
    backup.status = STATUS_RESTORE_INCOMPLETE;
    backup.updatedAt = Date.now();
    await writeBackup(backup);
  }
  return result;
}

/**
 * Apply or roll back the direct-mode permission plan for the active world.
 *
 * Only the active GM should call this. It is idempotent: unchanged documents and backups are not
 * rewritten, and a second GM tab reading the same backup cannot consume it.
 */
export async function reconcileDirectPermissions({
  user = globalThis.game?.user,
  game = globalThis.game
} = {}) {
  if (!user?.isGM) return { ok: false, reason: "notGM" };
  const ids = getContainerIds();
  if (!ids?.shared) return { ok: false, reason: "missingContainers" };
  const shared = game?.journal?.get?.(ids.shared);
  if (!shared) return { ok: false, reason: "missingShared" };
  const history = ids.history ? game?.journal?.get?.(ids.history) : null;
  const ctx = captureContext({ shared, history, ids, game });
  const mode = readWriteMode(game?.settings);
  let backup = readBackup(ctx);

  if (backup && !backupIdentityMatches(backup, ctx)) {
    return {
      ok: false,
      reason: "identityMismatch",
      mode,
      restored: false,
      changed: 0,
      backupKept: true
    };
  }

  // Finish an interrupted rollback before direct mode may be re-enabled or further writes applied.
  if (backup && backup.status !== STATUS_ACTIVE) {
    const result = await restoreForReconcile({ ctx, backup });
    if (!result.verified) {
      return {
        ok: false,
        reason: "restoreIncomplete",
        mode,
        restored: false,
        changed: result.changed ?? 0,
        failures: result.failures,
        backupKept: true
      };
    }
    await writeBackup(null);
    backup = null;
    if (mode !== WRITE_MODE_DIRECT) {
      return { ok: true, mode, restored: true, changed: result.changed ?? 0 };
    }
    // Direct mode was requested during the recovery. Continue with a fresh, fully restored state.
  }

  if (mode !== WRITE_MODE_DIRECT) {
    if (!backup) return { ok: true, mode, restored: false, changed: 0 };
    const result = await restoreForReconcile({ ctx, backup });
    if (!result.verified) {
      return {
        ok: false,
        reason: "restoreIncomplete",
        mode,
        restored: false,
        changed: result.changed ?? 0,
        failures: result.failures,
        backupKept: true
      };
    }
    await writeBackup(null);
    return { ok: true, mode, restored: true, changed: result.changed ?? 0 };
  }

  const players = participatingPlayerIds(game?.users);
  const gms = gmUserIds(game?.users);

  if (!backup) {
    const captured = captureDirectBackup({
      shared,
      history,
      ids,
      players,
      gms,
      game
    });
    // A second GM tab may have written its capture between our read and this point. The existing
    // backup wins so neither tab can replace the first-recorded prior state.
    const raced = readBackup(ctx);
    backup = raced ? mergeBackups(raced, captured) : captured;
  } else {
    backup.players = uniqueIds(backup.players, players);
    backup.gms = uniqueIds(backup.gms, gms);
  }

  let recordChanged = false;
  const plans = [];
  for (const item of documentItems(backup, ctx)) {
    if (!item.document) continue;
    const plan = planDocumentGrants(item, { players, gms, users: game?.users });
    if (plan.recordChanged) recordChanged = true;
    plans.push({ item, desired: plan.desired, writes: plan.writes });
  }

  // Persist every newly recorded prior state before the first grant is applied.
  if (!backup.at) backup.at = Date.now();
  if (recordChanged || backup.version !== DIRECT_BACKUP_VERSION) {
    backup.updatedAt = Date.now();
    await writeBackup(backup);
  } else if (!readBackup(ctx)) {
    // Defensive: a racing tab cleared the setting; keep ours rather than lose recovery data.
    backup.updatedAt = Date.now();
    await writeBackup(backup);
  }

  // Protect hidden pages before granting the parent. If a protection write fails, aborting before
  // the parent grant means a still-inherited hidden page never becomes readable through it.
  const priority = item => isProtectedDoc(item) ? 0 : item.key === "shared" ? 2 : 1;
  plans.sort((left, right) => priority(left.item) - priority(right.item));

  // Notes created while direct mode was active were never captured in the backup. They still
  // carry an explicit OWNER entry for every user who participated at creation time, so a removed
  // or demoted player must lose that entry here rather than waiting for rollback.
  const recordedPages = recordedPageIds(backup);
  const unrecordedPagePlans = [];
  for (const page of shared?.pages?.values?.() ?? []) {
    if (recordedPages.has(page.id) || page.type !== NOTE_TYPE) continue;
    const desired = pruneUnrecordedPageGrants(ownershipOf(page), { players, gms });
    if (!sameOwnership(ownershipOf(page), desired)) {
      unrecordedPagePlans.push({ page, desired });
    }
  }

  let changed = 0;
  const failures = [];
  let markersChanged = false;
  const recordWrites = (item, writes) => {
    // Durably record completion only after the document update was verified applied. A failed or
    // unverified write keeps `written` false so the next reconcile retries instead of trusting it.
    for (const [key, level] of writes) {
      const grant = item.record.grants[key];
      if (!isObject(grant)) continue;
      grant.applied = level;
      grant.written = true;
      markersChanged = true;
    }
  };
  const notePagePlans = [];
  const documentPlans = [];
  for (const plan of plans) {
    const { item } = plan;
    if (!item.document) continue;
    if (item.type === NOTE_TYPE && !item.role) notePagePlans.push(plan);
    else documentPlans.push(plan);
  }
  const sharedPlans = documentPlans.filter(plan => plan.item.key === "shared");
  const leadingPlans = documentPlans.filter(plan => plan.item.key !== "shared");

  // Protected pages, the layout and any other singleton document first; the parent is granted
  // last. Note pages below are one embedded-document batch, not one round trip per note.
  for (const { item, desired, writes } of leadingPlans) {
    const result = await applyMapSafe(item.document, desired);
    if (result.changed) changed += 1;
    if (!result.verified) {
      failures.push({
        document: item.key,
        id: item.record.id ?? "",
        reason: result.error ?? "unverified"
      });
      continue;
    }
    recordWrites(item, writes);
  }

  const pageBatch = [];
  for (const plan of notePagePlans) {
    if (sameOwnership(ownershipOf(plan.item.document), plan.desired)) {
      // No document write is needed; adopt any marker whose write already landed.
      recordWrites(plan.item, plan.writes);
    } else {
      pageBatch.push({ page: plan.item.document, desired: plan.desired, plan });
    }
  }
  for (const { page, desired } of unrecordedPagePlans) {
    pageBatch.push({ page, desired, plan: null });
  }
  if (pageBatch.length) {
    const results = await applyPageBatch(shared, pageBatch);
    for (const entry of pageBatch) {
      const result = results.get(entry.page.id)
        ?? { changed: false, verified: false, error: "missingBatchResult" };
      if (result.changed) changed += 1;
      if (!result.verified) {
        failures.push({
          document: entry.plan ? entry.plan.item.key : `page:${entry.page.id}`,
          id: entry.page.id,
          reason: result.error ?? "unverified"
        });
        continue;
      }
      if (entry.plan) recordWrites(entry.plan.item, entry.plan.writes);
    }
  }

  for (const { item, desired, writes } of sharedPlans) {
    const result = await applyMapSafe(item.document, desired);
    if (result.changed) changed += 1;
    if (!result.verified) {
      failures.push({
        document: item.key,
        id: item.record.id ?? "",
        reason: result.error ?? "unverified"
      });
      continue;
    }
    recordWrites(item, writes);
  }

  if (markersChanged) {
    backup.updatedAt = Date.now();
    await writeBackup(backup);
  }

  if (failures.length) {
    // A half-applied setup is not a usable direct world: roll back every grant already applied
    // so no player keeps partial access and the GM can retry from a clean, recorded state.
    const rollback = await restoreForReconcile({ ctx, backup });
    if (rollback.verified) await writeBackup(null);
    return {
      ok: false,
      reason: "setupIncomplete",
      mode,
      restored: rollback.verified,
      changed,
      failures,
      backupKept: !rollback.verified,
      ...(rollback.verified ? {} : { rollbackFailures: rollback.failures })
    };
  }

  return {
    ok: true,
    mode,
    restored: false,
    changed,
    players,
    gms
  };
}

// ---------------------------------------------------------------------------------------------
// Setup warning/status for the setting hint
// ---------------------------------------------------------------------------------------------

/**
 * Plain-language status the controller can surface in the write-mode setting hint.
 *
 * The warning must be shown before direct mode is enabled: every participating player receives
 * owner access to the entire shared journal, not only their own notes. Only users with role
 * PLAYER or higher are included; role 0 users and GMs are not.
 */
export function directModeSetupStatus({ users = globalThis.game?.users, roles = null } = {}) {
  const list = [...(users ?? [])];
  const players = list.filter(user => isParticipatingPlayer(user, roles));
  const excluded = list.filter(user => !!user && !user.isGM && !isParticipatingPlayer(user, roles));
  return {
    keys: { ...DIRECT_SETUP_LOCALE_KEYS },
    playerIds: players.map(user => user.id).filter(Boolean),
    excludedUserIds: excluded.map(user => user.id).filter(Boolean),
    playerCount: players.length,
    text: {
      en: {
        warning: "Warning: every participating player can edit or delete the ENTIRE shared journal, including notes they did not create and the journal entry itself. Only enable direct writes in a world you can restore from a backup.",
        participants: "Included: players with role Player or higher ({count}). Role 0 users and GMs are not included."
      },
      ru: {
        warning: "Внимание: каждый участвующий игрок может редактировать или удалить ВЕСЬ общий журнал, включая заметки, созданные не им, и сам элемент журнала. Включайте прямую запись только в мире, который можно восстановить из резервной копии.",
        participants: "Включены: игроки с ролью «Игрок» и выше ({count}). Пользователи с ролью 0 и ведущие не включаются."
      }
    }
  };
}
