/**
 * 12F.1 synthetic world probe, intended to be passed directly to Playwright:
 *
 *   await page.evaluate(deskAccess, { phase, id })
 *
 * Self-contained by design: no imports, module-level state, network access or setup outside the
 * exported function. The coordinator supplies fresh `jn-lab` worlds and moves the browser
 * sessions between Gamemaster, Elin and Mira around the GM-offline direct phases.
 */
export async function deskAccess({ phase, id }) {
  const MODULE_ID = "fvtt-journalinator";
  const WORLD_ID = "jn-lab";
  const FIXTURE_NAME = "QA-12F-access";
  const SOURCE_NAME = "QA-size-10";
  const LAYOUT_TYPE = `${MODULE_ID}.layout`;
  const LAYOUT_PAGE_NAME = "__layout__";
  const CARD_ID = "Bench00000000000";
  const FLAG_KEY = "qa12fAccess";
  const DENIED_FLAG_KEY = "qa12fDenied";
  const FLAG_PATH = `flags.${MODULE_ID}.${FLAG_KEY}`;
  const FLAG_REMOVE_PATH = `flags.${MODULE_ID}.-=${FLAG_KEY}`;
  const DENIED_FLAG_PATH = `flags.${MODULE_ID}.${DENIED_FLAG_KEY}`;

  const roles = globalThis.CONST?.USER_ROLES ?? {};
  const ownershipLevels = globalThis.CONST?.DOCUMENT_OWNERSHIP_LEVELS ?? {};
  const GAMEMASTER_ROLE = Number.isFinite(Number(roles.GAMEMASTER))
    ? Number(roles.GAMEMASTER) : 4;
  const PLAYER_ROLE = Number.isFinite(Number(roles.PLAYER))
    ? Number(roles.PLAYER) : 1;
  const OWNER = Number.isFinite(Number(ownershipLevels.OWNER))
    ? Number(ownershipLevels.OWNER) : 3;
  const OBSERVER = Number.isFinite(Number(ownershipLevels.OBSERVER))
    ? Number(ownershipLevels.OBSERVER) : 2;
  const INHERIT = Number.isFinite(Number(ownershipLevels.INHERIT))
    ? Number(ownershipLevels.INHERIT) : -1;

  const game = globalThis.game;
  if (!game || typeof game !== "object") {
    throw new Error("deskAccess requires an initialized Foundry game");
  }
  const worldId = game.world?.id ?? game.world?.data?.id ?? null;
  if (worldId !== WORLD_ID) {
    throw new Error(`deskAccess requires world ${WORLD_ID} (got ${worldId ?? "missing"})`);
  }
  if (typeof phase !== "string"
      || !["setup", "write", "observe", "revoke", "denied"].includes(phase)) {
    throw new Error(`deskAccess unknown phase: ${String(phase)}`);
  }

  function collectionValues(value) {
    if (!value) return [];
    if (typeof value.values === "function") return Array.from(value.values());
    return Array.from(value);
  }

  function clonePlain(value) {
    if (value === undefined) return undefined;
    try {
      return JSON.parse(JSON.stringify(value));
    } catch (error) {
      throw new Error(`deskAccess could not clone plain data: ${error?.message ?? error}`);
    }
  }

  function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.keys(value).sort()
        .map(key => [key, canonical(value[key])]));
    }
    return value;
  }

  function samePlain(left, right) {
    return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
  }

  function assertGM(user, label) {
    if (!user || user.isGM !== true || Number(user.role) !== GAMEMASTER_ROLE) {
      throw new Error(`${label} requires the ${GAMEMASTER_ROLE} Gamemaster role`);
    }
  }

  function assertPlayer(user, name) {
    if (!user || user.name !== name || user.isGM || Number(user.role) !== PLAYER_ROLE) {
      throw new Error(`${name} phase requires the ${PLAYER_ROLE} Player role for ${name}`);
    }
  }

  function uniqueUserNamed(name) {
    const matches = collectionValues(game.users).filter(user => user?.name === name);
    if (matches.length !== 1) {
      throw new Error(`deskAccess expected one user named ${name} (found ${matches.length})`);
    }
    return matches[0];
  }

  function requireGMOffline() {
    const activeGM = game.users?.activeGM ?? null;
    if (activeGM) {
      throw new Error(`deskAccess ${phase} requires GM offline (active GM ${activeGM.name ?? activeGM.id})`);
    }
    const anyActiveGM = collectionValues(game.users)
      .find(user => user?.active === true && user?.isGM === true);
    if (anyActiveGM) {
      throw new Error(`deskAccess ${phase} requires GM offline (active GM ${anyActiveGM.name ?? anyActiveGM.id})`);
    }
  }

  function pageOwnershipMap(page) {
    return clonePlain(page?.ownership ?? {}) ?? {};
  }

  function effectiveMapLevel(pageOwnership, parentOwnership, userId) {
    const pageMap = pageOwnership && typeof pageOwnership === "object" ? pageOwnership : {};
    if (Object.hasOwn(pageMap, userId)) {
      const level = Number(pageMap[userId]);
      if (Number.isFinite(level) && level !== INHERIT) return level;
    }
    if (Object.hasOwn(pageMap, "default")) {
      const level = Number(pageMap.default);
      if (Number.isFinite(level) && level !== INHERIT) return level;
    }
    const parentMap = parentOwnership && typeof parentOwnership === "object" ? parentOwnership : {};
    if (Object.hasOwn(parentMap, userId)) {
      const level = Number(parentMap[userId]);
      if (Number.isFinite(level) && level !== INHERIT) return level;
    }
    return Number.isFinite(Number(parentMap.default)) ? Number(parentMap.default) : 0;
  }

  function resolveFixture() {
    if (typeof id !== "string" || !id) {
      throw new Error(`deskAccess ${phase} requires the exact fixture parent id`);
    }
    const parent = game.journal?.get?.(id) ?? null;
    if (!parent) throw new Error(`deskAccess fixture parent not found: ${id}`);
    if (parent.id !== id) throw new Error(`deskAccess fixture parent id mismatch: ${parent.id}`);
    if (parent.name !== FIXTURE_NAME) {
      throw new Error(`deskAccess fixture name mismatch: expected ${FIXTURE_NAME}, got ${parent.name}`);
    }
    const parentOwnership = clonePlain(parent.ownership ?? {}) ?? {};
    if (Number(parentOwnership.default) !== OBSERVER) {
      throw new Error(`deskAccess fixture parent default ownership is not OBSERVER`);
    }
    const pages = collectionValues(parent.pages);
    if (pages.length !== 1) {
      throw new Error(`deskAccess fixture must have exactly one page (found ${pages.length})`);
    }
    const page = pages[0];
    if (!page || typeof page.id !== "string" || !page.id || page.type !== LAYOUT_TYPE) {
      throw new Error(`deskAccess fixture layout page mismatch`);
    }
    return { parent, page, parentOwnership };
  }

  function findSourceLayout() {
    const matches = new Map();
    for (const entry of collectionValues(game.journal)) {
      for (const page of collectionValues(entry?.pages)) {
        if (!page || page.type !== LAYOUT_TYPE) continue;
        if (entry?.name !== SOURCE_NAME && page.name !== SOURCE_NAME) continue;
        if (typeof page.id !== "string" || !page.id) continue;
        if (!matches.has(page.id)) matches.set(page.id, page);
      }
    }
    if (matches.size !== 1) {
      throw new Error(`deskAccess expected one ${SOURCE_NAME} layout page (found ${matches.size})`);
    }
    return matches.values().next().value;
  }

  function sourceSystemOf(page) {
    const system = typeof page?.system?.toObject === "function"
      ? page.system.toObject() : page?.system;
    const cloned = clonePlain(system);
    if (!cloned || typeof cloned !== "object" || Array.isArray(cloned)) {
      throw new Error("deskAccess source layout system is missing");
    }
    const card = cloned.cards?.[CARD_ID];
    if (!card || typeof card !== "object" || typeof card.x !== "number"
        || !Number.isFinite(card.x)) {
      throw new Error(`deskAccess source layout is missing ${CARD_ID}.x`);
    }
    return cloned;
  }

  function pageState(page) {
    const system = typeof page?.system?.toObject === "function"
      ? page.system.toObject() : page?.system;
    const card = system?.cards?.[CARD_ID];
    const x = card && typeof card === "object"
      && typeof card.x === "number" && Number.isFinite(card.x) ? card.x : null;
    const flags = clonePlain(page?.flags ?? {}) ?? {};
    const moduleFlags = flags?.[MODULE_ID];
    const hasAccess = !!moduleFlags && typeof moduleFlags === "object"
      && Object.hasOwn(moduleFlags, FLAG_KEY);
    const hasDenied = !!moduleFlags && typeof moduleFlags === "object"
      && Object.hasOwn(moduleFlags, DENIED_FLAG_KEY);
    return {
      x,
      ownership: pageOwnershipMap(page),
      accessFlag: {
        present: hasAccess,
        value: hasAccess ? clonePlain(moduleFlags[FLAG_KEY]) : null
      },
      deniedFlag: {
        present: hasDenied,
        value: hasDenied ? clonePlain(moduleFlags[DENIED_FLAG_KEY]) : null
      }
    };
  }

  function isRawPageSource(entry) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const proto = Object.getPrototypeOf(entry);
    if (proto !== Object.prototype && proto !== null) return false;
    if (typeof entry._id !== "string" || !entry._id) return false;
    if (typeof entry.id === "string" && entry.id) return false;
    if (typeof entry.update === "function" || typeof entry.toObject === "function") return false;
    return true;
  }

  /**
   * Foundry v14.367 raw indexed embedded-parent read using the module's real
   * direct-page-read pattern: request every sibling raw source, then hydrate only the exact
   * requested target with fromSource. Genuine read failures never fall back to local cache.
   */
  async function readFreshFixturePage(parent, pageId) {
    const DocumentClass = globalThis.JournalEntryPage;
    const database = DocumentClass?.database;
    if (!DocumentClass || typeof database?.get !== "function") {
      throw new Error("deskAccess fresh read unavailable: JournalEntryPage.database.get missing");
    }
    if (typeof DocumentClass.fromSource !== "function") {
      throw new Error("deskAccess fresh read unavailable: JournalEntryPage.fromSource missing");
    }
    const request = { parent, query: { _id: pageId }, index: true };
    let entries;
    try {
      const result = await database.get(DocumentClass, request, game.user);
      entries = Array.from(result ?? []);
    } catch (error) {
      throw new Error(`deskAccess fresh read failed: ${error?.message ?? error}`);
    }
    let raw = null;
    let hydrated = null;
    for (const entry of entries) {
      if (isRawPageSource(entry)) {
        if (entry._id !== pageId) continue;
        if (raw) throw new Error("deskAccess fresh read returned duplicate raw targets");
        raw = entry;
        continue;
      }
      const entryId = typeof entry?.id === "string" && entry.id
        ? entry.id : (typeof entry?._id === "string" ? entry._id : null);
      if (entryId !== pageId) continue;
      if (hydrated) throw new Error("deskAccess fresh read returned duplicate hydrated targets");
      hydrated = entry;
    }
    let page;
    let rawTarget = false;
    if (raw) {
      rawTarget = true;
      try {
        page = DocumentClass.fromSource(raw, { pack: undefined });
      } catch (error) {
        throw new Error(`deskAccess fresh raw hydration failed: ${error?.message ?? error}`);
      }
    } else if (hydrated) {
      page = hydrated;
    } else {
      throw new Error(`deskAccess fresh read missing fixture page ${pageId}`);
    }
    const pageIdValue = typeof page?.id === "string" ? page.id : null;
    const underscore = typeof page?._id === "string" ? page._id : null;
    if (pageIdValue !== pageId || (underscore && underscore !== pageId)) {
      throw new Error("deskAccess fresh read page identity mismatch");
    }
    if (page.type !== LAYOUT_TYPE) {
      throw new Error("deskAccess fresh read page type mismatch");
    }
    return {
      state: pageState(page),
      indexed: true,
      rawTarget,
      hydratedTarget: !rawTarget,
      count: entries.length
    };
  }

  function rejectionReason(message) {
    const text = String(message ?? "").toLowerCase();
    if (/not authorized|permission|forbidden|access denied|lacks permission/.test(text)) {
      return "forbidden";
    }
    if (/does not exist|not found|missing/.test(text)) return "missing";
    return "rejected";
  }

  // ---------------------------------------------------------------------------------------
  // setup: create the fresh named fixture from the existing synthetic layout source.
  // ---------------------------------------------------------------------------------------
  if (phase === "setup") {
    assertGM(game.user, "setup");
    for (const entry of collectionValues(game.journal)) {
      if (entry?.name === FIXTURE_NAME) {
        throw new Error(`deskAccess fresh setup refused: ${FIXTURE_NAME} already exists`);
      }
    }
    const elin = uniqueUserNamed("Elin");
    assertPlayer(elin, "Elin");
    const mira = uniqueUserNamed("Mira");
    assertPlayer(mira, "Mira");
    if (elin.id === mira.id) throw new Error("deskAccess Elin and Mira must be distinct users");

    const sourcePage = findSourceLayout();
    const sourceSystem = sourceSystemOf(sourcePage);

    const parentOwnership = { default: OBSERVER };
    parentOwnership[game.user.id] = OWNER;
    const createdParent = await JournalEntry.create({
      name: FIXTURE_NAME,
      ownership: parentOwnership
    });
    if (!createdParent || typeof createdParent.id !== "string" || !createdParent.id) {
      throw new Error("deskAccess setup failed to create parent JournalEntry");
    }

    const pageOwnership = { default: INHERIT };
    pageOwnership[elin.id] = OWNER;
    pageOwnership[mira.id] = OWNER;
    const createdPage = await JournalEntryPage.create({
      name: LAYOUT_PAGE_NAME,
      type: LAYOUT_TYPE,
      ownership: pageOwnership,
      system: sourceSystem
    }, { parent: createdParent });
    if (!createdPage || typeof createdPage.id !== "string" || !createdPage.id) {
      throw new Error("deskAccess setup failed to create layout page");
    }

    const parent = game.journal?.get?.(createdParent.id) ?? null;
    const page = parent?.pages?.get?.(createdPage.id) ?? null;
    if (!parent || !page) throw new Error("deskAccess setup verification failed");
    if (parent.name !== FIXTURE_NAME || Number(parent.ownership?.default) !== OBSERVER) {
      throw new Error("deskAccess setup parent mismatch");
    }
    if (page.type !== LAYOUT_TYPE || !Number.isFinite(pageState(page).x)) {
      throw new Error("deskAccess setup layout page mismatch");
    }
    const createdOwnership = pageOwnershipMap(page);
    if (Number(createdOwnership[elin.id]) !== OWNER || Number(createdOwnership[mira.id]) !== OWNER) {
      throw new Error("deskAccess setup failed to grant Elin and Mira explicit OWNER");
    }
    for (const [userId, level] of Object.entries(createdOwnership)) {
      if (userId === "default") continue;
      if (userId !== game.user.id && userId !== elin.id && userId !== mira.id
          && Number(level) >= OWNER) {
        throw new Error("deskAccess setup granted OWNER beyond creator GM, Elin and Mira");
      }
    }
    return { id: parent.id, pageId: page.id };
  }

  // ---------------------------------------------------------------------------------------
  // write: Elin, with GM offline, proves parent OBSERVER/page OWNER and exercises dotted
  // writes. Every verification is a fresh raw indexed embedded read.
  // ---------------------------------------------------------------------------------------
  if (phase === "write") {
    requireGMOffline();
    if (game.user?.name !== "Elin") throw new Error("write phase must run as Elin");
    const elin = uniqueUserNamed("Elin");
    assertPlayer(game.user, "Elin");
    if (game.user.id !== elin.id) throw new Error("write phase Elin identity mismatch");
    const { parent, page, parentOwnership } = resolveFixture();
    const elinLocalPageOwnership = pageOwnershipMap(page);
    const parentLevel = effectiveMapLevel(parentOwnership, null, elin.id);
    const pageLevel = effectiveMapLevel(elinLocalPageOwnership, parentOwnership, elin.id);
    if (parentLevel < OBSERVER || parentLevel >= OWNER) {
      throw new Error(`write phase parent must be visible to Elin but not owned (level ${parentLevel})`);
    }
    if (pageLevel < OWNER) {
      throw new Error(`write phase page must be owned by Elin (level ${pageLevel})`);
    }
    if (typeof parent.testUserPermission === "function") {
      if (parent.testUserPermission(game.user, "OBSERVER") !== true) {
        throw new Error("write phase parent is not observable by Elin");
      }
      if (parent.testUserPermission(game.user, "OWNER") === true) {
        throw new Error("write phase parent is unexpectedly owned by Elin");
      }
    }
    if (typeof page.testUserPermission === "function"
        && page.testUserPermission(game.user, "OWNER") !== true) {
      throw new Error("write phase page is not owned by Elin");
    }

    const before = await readFreshFixturePage(parent, page.id);
    if (before.state.x === null) throw new Error("write phase fresh read has no target card x");
    if (before.state.accessFlag.present || before.state.deniedFlag.present) {
      throw new Error("write phase fresh fixture already carries a probe flag");
    }
    const initialX = before.state.x;
    const flagValue = { by: elin.id, at: Date.now() };

    let published;
    try {
      published = await page.update({ [FLAG_PATH]: flagValue });
    } catch (error) {
      throw new Error(`write phase flag publish failed: ${error?.message ?? error}`);
    }
    if (published === null || published === false) {
      throw new Error("write phase flag publish returned an uncertain result");
    }
    const afterPublish = await readFreshFixturePage(parent, page.id);
    if (afterPublish.state.x !== initialX) {
      throw new Error("write phase flag publish unexpectedly changed card x");
    }
    if (!afterPublish.state.accessFlag.present
        || !samePlain(afterPublish.state.accessFlag.value, flagValue)) {
      throw new Error("write phase flag publish was not confirmed by fresh read");
    }
    if (afterPublish.state.deniedFlag.present) {
      throw new Error("write phase unexpected denied probe flag after publish");
    }

    const nextX = initialX + 5;
    const combinedChanges = {
      [`system.cards.${CARD_ID}.x`]: nextX,
      [FLAG_REMOVE_PATH]: null
    };
    let coordinated;
    try {
      coordinated = await page.update(combinedChanges);
    } catch (error) {
      throw new Error(`write phase coordinated update failed: ${error?.message ?? error}`);
    }
    if (coordinated === null || coordinated === false) {
      throw new Error("write phase coordinated update returned an uncertain result");
    }
    const afterCombined = await readFreshFixturePage(parent, page.id);
    if (afterCombined.state.x !== nextX) {
      throw new Error(`write phase combined update x mismatch: expected ${nextX}, got ${afterCombined.state.x}`);
    }
    if (afterCombined.state.accessFlag.present) {
      throw new Error("write phase combined update did not remove the published flag");
    }
    if (afterCombined.state.deniedFlag.present) {
      throw new Error("write phase unexpected denied probe flag after combined update");
    }

    return {
      phase: "write",
      ok: true,
      user: { id: elin.id, name: elin.name },
      parentId: parent.id,
      pageId: page.id,
      activeGM: null,
      permission: {
        parentLevel,
        parentVisible: true,
        parentOwner: false,
        pageLevel,
        pageOwner: true
      },
      freshRead: {
        indexed: afterCombined.indexed,
        rawTarget: afterCombined.rawTarget,
        hydratedTarget: afterCombined.hydratedTarget,
        count: afterCombined.count
      },
      initial: { x: initialX, flag: null },
      published: {
        x: afterPublish.state.x,
        flag: afterPublish.state.accessFlag.value
      },
      combined: {
        x: afterCombined.state.x,
        flagPresent: afterCombined.state.accessFlag.present
      }
    };
  }

  // ---------------------------------------------------------------------------------------
  // observe: Mira or Elin reports fresh and local x, flag and ownership values.
  // ---------------------------------------------------------------------------------------
  if (phase === "observe") {
    const observerName = game.user?.name;
    if (observerName !== "Elin" && observerName !== "Mira") {
      throw new Error("observe phase must run as Mira or Elin");
    }
    const observer = uniqueUserNamed(observerName);
    assertPlayer(game.user, observerName);
    if (game.user.id !== observer.id) throw new Error("observe phase user identity mismatch");
    const { parent, page, parentOwnership } = resolveFixture();
    const fresh = await readFreshFixturePage(parent, page.id);
    const local = pageState(page);
    const elin = uniqueUserNamed("Elin");
    const mira = uniqueUserNamed("Mira");
    return {
      phase: "observe",
      user: { id: observer.id, name: observer.name },
      activeGM: game.users?.activeGM?.id ?? null,
      x: { fresh: fresh.state.x, local: local.x },
      flag: {
        fresh: fresh.state.accessFlag.present ? fresh.state.accessFlag.value : null,
        local: local.accessFlag.present ? local.accessFlag.value : null
      },
      grants: {
        fresh: fresh.state.ownership,
        local: local.ownership,
        parent: parentOwnership
      },
      effective: {
        elin: {
          parent: effectiveMapLevel(parentOwnership, null, elin.id),
          page: effectiveMapLevel(fresh.state.ownership, parentOwnership, elin.id)
        },
        mira: {
          parent: effectiveMapLevel(parentOwnership, null, mira.id),
          page: effectiveMapLevel(fresh.state.ownership, parentOwnership, mira.id)
        }
      },
      freshRead: {
        indexed: fresh.indexed,
        rawTarget: fresh.rawTarget,
        hydratedTarget: fresh.hydratedTarget,
        count: fresh.count
      }
    };
  }

  // ---------------------------------------------------------------------------------------
  // revoke: GM removes only Elin's explicit page grant and verifies the fresh ownership map.
  // ---------------------------------------------------------------------------------------
  if (phase === "revoke") {
    assertGM(game.user, "revoke");
    const elin = uniqueUserNamed("Elin");
    assertPlayer(elin, "Elin");
    const mira = uniqueUserNamed("Mira");
    assertPlayer(mira, "Mira");
    const { parent, page, parentOwnership } = resolveFixture();
    const beforeOwnership = pageOwnershipMap(page);
    if (!Object.hasOwn(beforeOwnership, elin.id) || Number(beforeOwnership[elin.id]) !== OWNER) {
      throw new Error("revoke phase fixture is missing Elin's explicit OWNER grant");
    }
    if (!Object.hasOwn(beforeOwnership, mira.id) || Number(beforeOwnership[mira.id]) !== OWNER) {
      throw new Error("revoke phase fixture is missing Mira's explicit OWNER grant");
    }
    const nextOwnership = { ...beforeOwnership };
    delete nextOwnership[elin.id];
    if (Object.hasOwn(nextOwnership, elin.id)) {
      throw new Error("revoke phase failed to remove Elin's exact ownership key");
    }
    let result;
    try {
      result = await page.update({ ownership: nextOwnership }, { recursive: false });
    } catch (error) {
      throw new Error(`revoke phase update failed: ${error?.message ?? error}`);
    }
    if (result === null || result === false) {
      throw new Error("revoke phase update returned an uncertain result");
    }
    const fresh = await readFreshFixturePage(parent, page.id);
    const afterOwnership = fresh.state.ownership;
    if (Object.hasOwn(afterOwnership, elin.id)) {
      throw new Error("revoke phase fresh read still contains Elin's explicit grant");
    }
    const elinLevel = effectiveMapLevel(afterOwnership, parentOwnership, elin.id);
    if (elinLevel >= OWNER) {
      throw new Error(`revoke phase fresh read still leaves Elin at level ${elinLevel}`);
    }
    const miraLevel = effectiveMapLevel(afterOwnership, parentOwnership, mira.id);
    if (miraLevel !== OWNER || Number(afterOwnership[mira.id]) !== OWNER) {
      throw new Error("revoke phase fresh read did not preserve Mira's explicit OWNER grant");
    }
    return {
      phase: "revoke",
      ok: true,
      parentId: parent.id,
      pageId: page.id,
      removedUserId: elin.id,
      ownership: {
        before: beforeOwnership,
        after: afterOwnership
      },
      effective: {
        elin: elinLevel,
        mira: miraLevel
      },
      freshRead: {
        indexed: fresh.indexed,
        rawTarget: fresh.rawTarget,
        hydratedTarget: fresh.hydratedTarget,
        count: fresh.count
      }
    };
  }

  // ---------------------------------------------------------------------------------------
  // denied: reconnected Elin with GM offline tries a controlled flag write. The update must
  // reject and a fresh read must confirm no data changed.
  // ---------------------------------------------------------------------------------------
  requireGMOffline();
  if (game.user?.name !== "Elin") throw new Error("denied phase must run as Elin");
  const elin = uniqueUserNamed("Elin");
  assertPlayer(game.user, "Elin");
  if (game.user.id !== elin.id) throw new Error("denied phase Elin identity mismatch");
  const { parent, page, parentOwnership } = resolveFixture();
  const localOwnership = pageOwnershipMap(page);
  const localLevel = effectiveMapLevel(localOwnership, parentOwnership, elin.id);
  if (localLevel >= OWNER) {
    throw new Error("denied phase requires Elin to reconnect after the page grant was revoked");
  }
  const before = await readFreshFixturePage(parent, page.id);
  if (before.state.x === null) throw new Error("denied phase fresh read has no target card x");
  const freshLevel = effectiveMapLevel(before.state.ownership, parentOwnership, elin.id);
  if (freshLevel >= OWNER) {
    throw new Error("denied phase still sees Elin as page owner in fresh read");
  }
  if (before.state.accessFlag.present || before.state.deniedFlag.present) {
    throw new Error("denied phase fresh fixture already carries a probe flag");
  }
  const controlledValue = { by: elin.id, at: Date.now(), phase: "denied" };
  let rejected = false;
  let rejectionMessage = null;
  let resolved = false;
  try {
    await page.update({ [DENIED_FLAG_PATH]: controlledValue });
    resolved = true;
  } catch (error) {
    rejected = true;
    rejectionMessage = String(error?.message ?? error);
  }
  const after = await readFreshFixturePage(parent, page.id);
  if (after.state.deniedFlag.present || after.state.accessFlag.present) {
    throw new Error("denied phase safety failure: revoked Elin flag update persisted");
  }
  if (after.state.x !== before.state.x) {
    throw new Error("denied phase safety failure: revoked Elin changed the target card");
  }
  return {
    phase: "denied",
    ok: true,
    user: { id: elin.id, name: elin.name },
    parentId: parent.id,
    pageId: page.id,
    activeGM: null,
    rejected,
    resolvedWithoutThrow: resolved,
    reason: rejected ? rejectionReason(rejectionMessage) : "settledWithoutRejection",
    error: rejectionMessage,
    ownership: {
      localLevel,
      freshLevel
    },
    unchanged: {
      x: after.state.x,
      deniedFlagPresent: after.state.deniedFlag.present,
      accessFlagPresent: after.state.accessFlag.present
    },
    freshRead: {
      indexed: after.indexed,
      rawTarget: after.rawTarget,
      hydratedTarget: after.hydratedTarget,
      count: after.count
    }
  };
}
