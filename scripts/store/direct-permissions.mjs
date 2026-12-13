/**
 * DM setup and rollback for direct shared writes.
 *
 * Direct mode needs ordinary players to own the shared journal *parent* because Foundry requires
 * parent ownership to create an embedded JournalEntryPage. Parent ownership also allows a user
 * with developer tools to alter or delete the journal entry itself. We accept that residual risk
 * only as a deliberate GM opt-in.
 *
 * Existing pages are protected with page-level ownership, which overrides the parent ownership in
 * Foundry v14. Note and layout pages grant participating players OWNER; hidden history/activity
 * pages are explicitly GM-only so parent ownership cannot silently open them.
 *
 * The prior parent/page ownership is recorded before the first change. Rollback restores the
 * effective level for every user, and leaves pages created during direct mode in place as
 * readable data with no player write access.
 */

import { getContainerIds } from "./containers.mjs";
import {
  MODULE_ID, WRITE_MODE_DIRECT, gmUserIds, isDirectWriteMode, ownershipLevel,
  participatingPlayerIds, readWriteMode
} from "./write-mode.mjs";

export const DIRECT_BACKUP_SETTING = "directModeOwnershipBackup";
export const DIRECT_BACKUP_VERSION = 1;

const NOTE_TYPE = `${MODULE_ID}.note`;
const LAYOUT_TYPE = `${MODULE_ID}.layout`;
const ACTIVITY_TYPE = `${MODULE_ID}.activity`;
const HISTORY_TYPE = `${MODULE_ID}.history`;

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

function same(left, right) {
  return JSON.stringify(left ?? {}) === JSON.stringify(right ?? {});
}

function levelFor(map, userId) {
  return ownershipLevel(map, userId);
}

function playersFromIds(ids) {
  return Array.isArray(ids) ? ids.filter(id => typeof id === "string" && id) : [];
}

function gmIdsFromBackup(backup, fallback) {
  const stored = backup?.gms;
  return Array.isArray(stored) && stored.length ? stored : fallback;
}

/** True when this client has enough ownership to create notes and update the shared board. */
export function directModeWritable(user = null) {
  if (!isDirectWriteMode()) return false;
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
  return levelFor(ownershipOf(shared), current.id) >= 3
    && levelFor(ownershipOf(layout), current.id) >= 3;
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

function readBackup() {
  const value = globalThis.game?.settings?.get?.(MODULE_ID, DIRECT_BACKUP_SETTING);
  return isObject(value) && value.version === DIRECT_BACKUP_VERSION ? value : null;
}

async function writeBackup(value) {
  await globalThis.game?.settings?.set?.(MODULE_ID, DIRECT_BACKUP_SETTING, value);
  return value;
}

function pageIdsFor(shared, ids) {
  const pages = [...(shared?.pages?.values?.() ?? [])];
  return pages.map(page => page.id).filter(Boolean);
}

function capturePageOwnership(page) {
  return {
    type: page?.type ?? "",
    ownership: ownershipOf(page)
  };
}

/** Record the current effective maps before direct mode changes anything. */
export function captureDirectBackup({ shared, history, ids, players, gms, now = Date.now() } = {}) {
  const pages = {};
  for (const page of shared?.pages?.values?.() ?? []) {
    pages[page.id] = capturePageOwnership(page);
  }
  const historyPage = history?.pages?.get?.(ids?.historyPage) ?? null;
  if (historyPage) pages[historyPage.id] = capturePageOwnership(historyPage);
  return {
    version: DIRECT_BACKUP_VERSION,
    at: now,
    players: playersFromIds(players),
    gms: playersFromIds(gms),
    shared: ownershipOf(shared),
    history: ownershipOf(history),
    pages
  };
}

/**
 * Full ownership map that keeps every existing entry and raises the named users to OWNER.
 * Returning the whole map makes the intent testable; Foundry still merges it into the document.
 */
export function grantOwners(ownership, userIds, level = 3) {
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
    const current = levelFor(next, userId);
    next[userId] = Math.min(Math.max(current, 0), 2);
  }
  next.default = Number.isFinite(defaultLevel) ? defaultLevel : 0;
  for (const userId of playersFromIds(gmIds)) next[userId] = 3;
  return next;
}

/**
 * Restore the effective level recorded for a user. A backup without an explicit key still has a
 * default level, so removing the direct-mode grant must not accidentally lower that user.
 */
export function restoreOwnership(ownership, backupOwnership, userIds, fallbackLevel = 0) {
  const next = { ...(isObject(ownership) ? ownership : {}) };
  const before = isObject(backupOwnership) ? backupOwnership : {};
  if (Number.isFinite(before.default)) next.default = before.default;
  for (const userId of playersFromIds(userIds)) {
    const original = levelFor(before, userId);
    next[userId] = Number.isFinite(original) ? original : fallbackLevel;
  }
  return next;
}

async function applyMap(document, ownership) {
  if (!document || typeof document.update !== "function") return false;
  if (same(ownershipOf(document), ownership)) return false;
  await document.update({ ownership: clone(ownership) });
  return true;
}

function modulePageKind(page) {
  if (page?.type === NOTE_TYPE) return "note";
  if (page?.type === LAYOUT_TYPE) return "layout";
  if (page?.type === ACTIVITY_TYPE) return "activity";
  if (page?.type === HISTORY_TYPE) return "history";
  return "other";
}

/**
 * Apply or roll back the direct-mode permission plan for the active world.
 *
 * Only the active GM should call this. It is idempotent: unchanged documents are not rewritten.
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
  const mode = readWriteMode(game?.settings);
  const existing = readBackup();

  if (mode !== WRITE_MODE_DIRECT) {
    if (!existing) return { ok: true, mode, restored: false, changed: 0 };
    const result = await restoreFromBackup({ shared, history, ids, backup: existing });
    await writeBackup(null);
    return { ok: true, mode, restored: true, ...result };
  }

  const players = participatingPlayerIds(game?.users);
  const gms = gmUserIds(game?.users);
  let backup = existing;
  if (!backup) {
    backup = captureDirectBackup({ shared, history, ids, players, gms });
    await writeBackup(backup);
  }

  let changed = 0;
  const sharedOwnership = grantOwners(ownershipOf(shared), players);
  if (await applyMap(shared, sharedOwnership)) changed += 1;

  for (const page of shared.pages?.values?.() ?? []) {
    const kind = modulePageKind(page);
    let next;
    if (kind === "note" || kind === "layout") {
      next = grantOwners(ownershipOf(page), players);
    } else if (kind === "activity") {
      next = protectFromPlayers(ownershipOf(page), players, gms);
    } else {
      continue;
    }
    if (await applyMap(page, next)) changed += 1;
  }

  const historyPage = history?.pages?.get?.(ids.historyPage);
  if (historyPage) {
    const next = protectFromPlayers(ownershipOf(historyPage), players, gms);
    if (await applyMap(historyPage, next)) changed += 1;
  }

  return { ok: true, mode, restored: false, changed, players, gms };
}

/** Restore the recorded maps without clearing the backup (the caller clears it). */
export async function restoreFromBackup({ shared, history, ids, backup, game = globalThis.game } = {}) {
  if (!backup) return { changed: 0 };
  const players = playersFromIds(backup.players);
  const gms = gmIdsFromBackup(backup, gmUserIds(game?.users));
  let changed = 0;

  if (shared) {
    const next = restoreOwnership(ownershipOf(shared), backup.shared, players, 0);
    // Restore any non-player keys that were explicitly recorded too.
    for (const [userId, level] of Object.entries(backup.shared ?? {})) {
      if (userId === "default") continue;
      if (players.includes(userId)) continue;
      next[userId] = level;
    }
    if (await applyMap(shared, next)) changed += 1;
  }

  const pages = new Map();
  for (const page of shared?.pages?.values?.() ?? []) pages.set(page.id, page);
  for (const page of history?.pages?.values?.() ?? []) pages.set(page.id, page);

  for (const [pageId, page] of pages) {
    if (ids && pageId === ids.layoutPage) {
      // The layout page follows the normal restore path below.
    }
    const recorded = backup.pages?.[pageId];
    let next;
    if (recorded?.ownership) {
      next = restoreOwnership(ownershipOf(page), recorded.ownership, players, 0);
      for (const [userId, level] of Object.entries(recorded.ownership)) {
        if (userId === "default" || players.includes(userId)) continue;
        next[userId] = level;
      }
    } else {
      // A page created while direct mode was active has no prior map. Keep its data, but make it
      // readable and remove player write access so the relay mode is a single writer model again.
      next = protectFromPlayers(ownershipOf(page), players, gms, { defaultLevel: 2 });
    }
    if (await applyMap(page, next)) changed += 1;
  }

  return { changed };
}
