/**
 * Central validation and routing for the opt-in separate desk layout container.
 *
 * When `containerIds.desk` is absent, layout storage keeps the released shape: the layout page
 * lives under the shared notes journal. When the property is present (even if malformed), strict
 * v1 validation is required and every layout lookup fails closed instead of falling back to the
 * shared notes journal or repairing a split.
 */

export const MODULE_ID = "fvtt-journalinator";
export const CONTAINER_IDS_SETTING = "containerIds";
export const DESK_BINDING_VERSION = 1;
export const LAYOUT_TYPE = `${MODULE_ID}.layout`;

const OWNER = 3;
const OBSERVER = 2;
const INHERIT = -1;
const DESK_KEYS = Object.freeze(["version", "parentId", "generation"]);

function isObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isPlainObject(value) {
  if (!isObject(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function documentId(value) {
  if (typeof value === "string") return value || null;
  if (!isObject(value)) return null;
  const id = typeof value.id === "string" && value.id ? value.id : null;
  const raw = typeof value._id === "string" && value._id ? value._id : null;
  if (id && raw && id !== raw) return null;
  return id ?? raw;
}

function pageIdOf(page) {
  if (!isObject(page)) return null;
  const id = typeof page.id === "string" && page.id ? page.id : null;
  const raw = typeof page._id === "string" && page._id ? page._id : null;
  if (id && raw && id !== raw) return null;
  return id ?? raw;
}

function parentIdOfPage(page) {
  const ids = [];
  for (const parent of [page?.parent, page?.entry]) {
    if (parent === undefined || parent === null) continue;
    const id = documentId(parent);
    if (!id) return null;
    ids.push(id);
  }
  return ids.length && ids.every(id => id === ids[0]) ? ids[0] : null;
}

function currentContainerIds() {
  try {
    return globalThis.game?.settings?.get?.(MODULE_ID, CONTAINER_IDS_SETTING) ?? null;
  } catch {
    return null;
  }
}

function optionsIds(options = {}) {
  return Object.hasOwn(options, "ids") ? options.ids : currentContainerIds();
}

function optionsGame(options = {}) {
  return options.game ?? globalThis.game;
}

function optionsUser(options = {}, game = null) {
  if (Object.hasOwn(options, "user")) return options.user;
  return game?.user ?? globalThis.game?.user ?? null;
}

function failure(mode, reason, extra = {}) {
  return { ok: false, mode, reason, ...extra };
}

/** True when the world container setting declares the separate desk binding at all. */
export function deskBindingDeclared(ids = currentContainerIds()) {
  return isObject(ids) && Object.hasOwn(ids, "desk");
}

/** Effective ownership for a page, resolving Foundry's INHERIT (-1) through its parent journal. */
export function effectivePageOwnership(page, parent, userId) {
  if (!userId) return 0;
  const pageMap = isObject(page?.ownership) ? page.ownership : null;
  const parentMap = isObject(parent?.ownership) ? parent.ownership : isObject(page?.parent?.ownership)
    ? page.parent.ownership : null;
  const read = (map, key) => {
    if (!map || !Object.hasOwn(map, key)) return null;
    const level = Number(map[key]);
    return Number.isFinite(level) && level !== INHERIT ? level : null;
  };
  const explicitPage = read(pageMap, userId);
  if (explicitPage !== null) return explicitPage;
  const defaultPage = read(pageMap, "default");
  if (defaultPage !== null) return defaultPage;
  const explicitParent = read(parentMap, userId);
  if (explicitParent !== null) return explicitParent;
  const defaultParent = read(parentMap, "default");
  if (defaultParent !== null) return defaultParent;
  return 0;
}

function permissionName(level) {
  return level >= OWNER ? "OWNER" : level >= OBSERVER ? "OBSERVER" : "NONE";
}

function validOwnershipMap(ownership) {
  if (ownership === undefined || ownership === null) return true;
  if (!isPlainObject(ownership)) return false;
  return Object.values(ownership).every(value =>
    typeof value === "number" && Number.isInteger(value)
    && value >= INHERIT && value <= OWNER);
}

function validDocumentGrant(document) {
  if (!validOwnershipMap(document?.ownership)) return false;
  if (document?.parent && typeof document.parent === "object"
      && !validOwnershipMap(document.parent.ownership)) return false;
  return true;
}

function userCanAccessPage(page, parent, user, requiredLevel) {
  if (!user || typeof user.id !== "string" || !user.id) return false;
  if (!validDocumentGrant(page) || !validOwnershipMap(parent?.ownership)) return false;
  if (user.isGM === true) return true;
  if (typeof page?.testUserPermission === "function") {
    try {
      const result = page.testUserPermission(user, permissionName(requiredLevel));
      if (result === true || result === false) return result;
    } catch {
      // Fall through to the ownership map below.
    }
  }
  return effectivePageOwnership(page, parent, user.id) >= requiredLevel;
}

export function canObserveLayoutPage(page, parent, user) {
  return userCanAccessPage(page, parent, user, OBSERVER);
}

export function canWriteLayoutPage(page, parent, user) {
  return userCanAccessPage(page, parent, user, OWNER);
}

/**
 * Validate the world container setting and resolve the registered notes/desk parents plus the
 * live layout page. A legacy setting (no `desk` property) returns a minimal legacy result and
 * keeps the released lookup paths unchanged.
 */
export function resolveDeskBinding(options = {}) {
  const ids = optionsIds(options);
  const game = optionsGame(options);
  if (!ids || !isObject(ids)) return failure("desk", "missingContainers");
  if (!deskBindingDeclared(ids)) {
    return {
      ok: true,
      mode: "legacy",
      reason: null,
      ids,
      notesParentId: typeof ids.shared === "string" && ids.shared ? ids.shared : null,
      layoutParentId: typeof ids.shared === "string" && ids.shared ? ids.shared : null,
      layoutId: typeof ids.layoutPage === "string" && ids.layoutPage ? ids.layoutPage : null,
      deskParentId: null,
      generation: null,
      binding: null,
      token: null
    };
  }

  if (typeof ids.shared !== "string" || !ids.shared
      || typeof ids.layoutPage !== "string" || !ids.layoutPage) {
    return failure("desk", "invalidContainers");
  }
  const desk = ids.desk;
  if (!isPlainObject(desk)) return failure("desk", "invalidDeskBinding");
  const keys = Object.keys(desk);
  if (keys.length !== DESK_KEYS.length
      || keys.some(key => !DESK_KEYS.includes(key))
      || !DESK_KEYS.every(key => Object.hasOwn(desk, key))) {
    return failure("desk", "invalidDeskBinding");
  }
  if (desk.version !== DESK_BINDING_VERSION) return failure("desk", "invalidDeskVersion");
  if (!Number.isSafeInteger(desk.generation) || desk.generation <= 0) {
    return failure("desk", "invalidDeskGeneration");
  }
  if (typeof desk.parentId !== "string" || !desk.parentId) {
    return failure("desk", "invalidDeskParent");
  }
  if (desk.parentId === ids.shared) return failure("desk", "sameDeskAndNotesParent");

  const journal = game?.journal;
  if (!journal || typeof journal.get !== "function") {
    return failure("desk", "missingNotesParent");
  }
  const notesParent = journal.get(ids.shared) ?? null;
  if (!notesParent || documentId(notesParent) !== ids.shared) {
    return failure("desk", "missingNotesParent");
  }
  if (!validOwnershipMap(notesParent.ownership)) return failure("desk", "invalidGrant");
  const deskParent = journal.get(desk.parentId) ?? null;
  if (!deskParent || documentId(deskParent) !== desk.parentId) {
    return failure("desk", "missingDeskParent");
  }
  if (!validOwnershipMap(deskParent.ownership)) return failure("desk", "invalidGrant");
  if (deskParent === notesParent) return failure("desk", "sameDeskAndNotesParent");

  const pages = deskParent.pages;
  if (!pages || typeof pages.get !== "function") {
    return failure("desk", "missingLayout");
  }
  const layout = pages.get(ids.layoutPage) ?? null;
  if (!layout) return failure("desk", "missingLayout");
  if (pageIdOf(layout) !== ids.layoutPage) return failure("desk", "invalidLayoutIdentity");
  if (layout.type !== LAYOUT_TYPE) return failure("desk", "invalidLayoutType");
  const layoutParentId = parentIdOfPage(layout);
  if (!layoutParentId || layoutParentId !== desk.parentId) {
    return failure("desk", "invalidLayoutParent");
  }
  if (!validDocumentGrant(layout)) return failure("desk", "invalidGrant");

  const user = optionsUser(options, game);
  if (!user || typeof user.id !== "string" || !user.id) {
    return failure("desk", "notAuthorized");
  }
  if (!canObserveLayoutPage(layout, deskParent, user)) {
    return failure("desk", "notAuthorized");
  }

  const worldId = game?.world?.id ?? "";
  const token = [
    worldId, ids.shared, desk.parentId, desk.generation, ids.layoutPage
  ].join(":");
  return {
    ok: true,
    mode: "desk",
    reason: null,
    ids,
    binding: {
      version: desk.version,
      parentId: desk.parentId,
      generation: desk.generation
    },
    deskBinding: desk,
    notesParentId: ids.shared,
    layoutParentId: desk.parentId,
    deskParentId: desk.parentId,
    layoutId: ids.layoutPage,
    generation: desk.generation,
    notesParent,
    deskParent,
    layoutParent: deskParent,
    layout,
    token,
    user
  };
}

/**
 * Resolve the live layout page for UI/store reads. Legacy lookups use the supplied shared entry;
 * a declared desk binding is validated strictly and never falls back to a same-id shadow.
 */
export function resolveLayoutPage(shared = null, options = {}) {
  const ids = optionsIds(options);
  if (!ids) return null;
  if (!deskBindingDeclared(ids)) {
    const holder = shared ?? optionsGame(options)?.journal?.get?.(ids.shared) ?? null;
    return holder?.pages?.get?.(ids.layoutPage) ?? null;
  }
  const binding = resolveDeskBinding({
    ids,
    game: optionsGame(options),
    ...(Object.hasOwn(options, "user") ? { user: options.user } : {})
  });
  return binding.ok ? binding.layout : null;
}

/** Configured layout identity/mode used by hooks, metadata filtering and scope checks. */
export function configuredLayoutIdentity(options = {}) {
  const ids = optionsIds(options);
  if (!ids || !isObject(ids)) return failure(null, "missingContainers");
  if (!deskBindingDeclared(ids)) {
    if (typeof ids.shared !== "string" || !ids.shared
        || typeof ids.layoutPage !== "string" || !ids.layoutPage) {
      return failure("legacy", "invalidContainers");
    }
    return {
      ok: true,
      mode: "legacy",
      reason: null,
      layoutId: ids.layoutPage,
      layoutParentId: ids.shared,
      token: null
    };
  }
  const binding = resolveDeskBinding({
    ids,
    game: optionsGame(options),
    ...(Object.hasOwn(options, "user") ? { user: options.user } : {})
  });
  if (!binding.ok) return binding;
  return {
    ok: true,
    mode: "desk",
    reason: null,
    layoutId: binding.layoutId,
    layoutParentId: binding.layoutParentId,
    binding: binding.binding,
    token: binding.token
  };
}

/** Stable identity for per-client history/session keys without performing document reads. */
export function deskBindingIdentity(ids = currentContainerIds()) {
  if (!ids || !isObject(ids)) return "none";
  if (!deskBindingDeclared(ids)) {
    return `legacy:${String(ids.shared ?? "")}:${String(ids.layoutPage ?? "")}`;
  }
  const desk = isPlainObject(ids.desk) ? ids.desk : null;
  return [
    "desk", String(desk?.version), String(desk?.parentId), String(desk?.generation),
    String(ids.shared ?? ""), String(ids.layoutPage ?? "")
  ].join(":");
}

function resolveLayoutContextInternal(shared, options = {}) {
  const ids = optionsIds(options);
  const game = optionsGame(options);
  if (!ids || !isObject(ids)) {
    return {
      ok: true,
      mode: "legacy",
      reason: null,
      ids: ids ?? {},
      notesParentId: null,
      layoutParentId: null,
      layoutId: options.layout?.id ?? null,
      layoutParent: shared ?? null,
      notesParent: shared ?? null,
      layout: options.layout ?? null,
      token: [game?.world?.id ?? "", "", "", "legacy"].join(":"),
      user: optionsUser(options, game),
      requireWrite: false
    };
  }
  if (!deskBindingDeclared(ids)) {
    const user = optionsUser(options, game);
    return {
      ok: true,
      mode: "legacy",
      reason: null,
      ids,
      notesParentId: typeof ids.shared === "string" ? ids.shared : null,
      layoutParentId: typeof ids.shared === "string" ? ids.shared : null,
      layoutId: typeof ids.layoutPage === "string" ? ids.layoutPage : null,
      layoutParent: shared ?? null,
      notesParent: shared ?? null,
      layout: options.layout ?? (shared?.pages?.get?.(ids.layoutPage) ?? null),
      token: [
        game?.world?.id ?? "", String(ids.shared ?? ""), String(ids.layoutPage ?? ""), "legacy"
      ].join(":"),
      user,
      requireWrite: false
    };
  }
  const binding = resolveDeskBinding({
    ids,
    game,
    ...(Object.hasOwn(options, "user") ? { user: options.user } : {})
  });
  if (!binding.ok) return binding;
  if (options.layout && options.layout !== binding.layout) {
    return failure("desk", "staleBinding");
  }
  if (shared && typeof shared.id === "string" && shared.id
      && shared.id !== binding.notesParentId) {
    return failure("desk", "staleBinding");
  }
  const actor = optionsUser(options, game) ?? binding.user;
  if (options.requireWrite === true
      && !canWriteLayoutPage(binding.layout, binding.layoutParent, actor)) {
    return failure("desk", "notAuthorized");
  }
  return { ...binding, layout: binding.layout, requireWrite: options.requireWrite === true };
}

/**
 * Resolve and optionally verify a binding snapshot for guarded direct operations. Legacy mode keeps
 * the released paths (a snapshot only pins the container ids); desk mode pins the generation,
 * registered parent documents and live layout page reference across awaited work.
 */
export function captureLayoutBinding(shared, layout, options = {}) {
  const context = resolveLayoutContextInternal(shared, { ...options, layout });
  if (!context.ok) return context;
  return { ...context, snapshot: true };
}

export function verifyLayoutBinding(snapshot, options = {}) {
  if (!snapshot || snapshot.ok !== true) {
    return failure(snapshot?.mode ?? null, snapshot?.reason ?? "missingBinding");
  }
  const currentIds = currentContainerIds();
  const ids = Object.hasOwn(options, "ids") ? options.ids : currentIds;
  if (snapshot.mode === "legacy") {
    if (deskBindingDeclared(ids)) return failure("legacy", "staleBinding");
    if (ids && snapshot.ids && (
      ids.shared !== snapshot.ids.shared || ids.layoutPage !== snapshot.ids.layoutPage
    )) return failure("legacy", "staleBinding");
    if (options.layout && snapshot.layout && options.layout !== snapshot.layout) {
      return failure("legacy", "staleBinding");
    }
    return { ...snapshot, ok: true };
  }
  const current = resolveLayoutContextInternal(options.shared ?? null, {
    ids,
    game: options.game,
    user: options.user ?? snapshot.user,
    layout: options.layout ?? snapshot.layout,
    requireWrite: options.requireWrite === true || snapshot.requireWrite === true
  });
  if (!current.ok) return failure("desk", current.reason ?? "staleBinding");
  if (current.mode !== "desk"
      || current.token !== snapshot.token
      || current.deskParent !== snapshot.deskParent
      || current.layout !== snapshot.layout
      || current.layoutId !== snapshot.layoutId
      || current.layoutParentId !== snapshot.layoutParentId
      || current.notesParentId !== snapshot.notesParentId
      || current.ids?.shared !== snapshot.ids?.shared
      || current.ids?.layoutPage !== snapshot.ids?.layoutPage) {
    return failure("desk", "staleBinding");
  }
  return { ...snapshot, ...current, ok: true };
}

/**
 * Resolve the layout context for fresh embedded reads and history verification. When a snapshot is
 * supplied, the current binding must still match it before any read/write is accepted.
 */
export function resolveLayoutContext(shared, options = {}) {
  const binding = options.binding ?? null;
  if (binding) {
    const verified = verifyLayoutBinding(binding, {
      ...options,
      shared
    });
    if (!verified.ok) return verified;
    return { ...verified, layout: verified.layout };
  }
  return resolveLayoutContextInternal(shared, options);
}
