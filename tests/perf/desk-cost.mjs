/**
 * Lab-only 12F.5 controlled cost comparison for Playwright:
 *
 *   await page.evaluate(deskCost, { phase, n, kind })
 *
 * Self-contained: no imports, module state, external paths, services or lab execution. Runs only
 * in an initialized synthetic `jn-lab` world with `sharedWriteMode` already set to `direct`.
 * `seed` (GM) copies the existing QA12F-<n>-split fixtures READ ONLY into four new QA parents:
 * typed layout, raw card flag map, compact card flag map, and a 100-note bucket. `measure`
 * (GM offline, Elin) runs four sequential ops on one new typed/raw/compact parent. `note`
 * (Elin, GM offline) updates Bench00000000002 in the new bucket or the original synthetic split
 * fixture (`all`). Raw and compact are experimental cost floors, never product code.
 */
export async function deskCost({ phase, n, kind } = {}) {
  const MODULE_ID = "fvtt-journalinator";
  const WORLD_ID = "jn-lab";
  const NOTE_TYPE = `${MODULE_ID}.note`;
  const LAYOUT_TYPE = `${MODULE_ID}.layout`;
  const ACTIVITY_TYPE = `${MODULE_ID}.activity`;
  const COST_CARDS_KEY = "costCards";
  const COST_CLAIM_KEY = "costClaim";
  const CARD_ID = "Bench00000000000";
  const NOTE_ID = "Bench00000000002";
  const LAYOUT_PAGE_NAME = "__layout__";
  const COST_PAGE_NAME = "__cost__";
  const BODY_A = "desk-cost note body A";
  const BODY_B = "desk-cost note body B";
  const ALLOWED_N = [500, 1000, 5000];
  const KINDS = ["typed", "raw", "compact", "bucket"];
  const MEASURE_KINDS = ["typed", "raw", "compact"];
  const NOTE_KINDS = ["bucket", "all"];

  const g = globalThis.game;
  if (!g?.ready || g.world?.id !== WORLD_ID) {
    throw new Error("deskCost requires initialized jn-lab world");
  }
  if (g.settings?.get(MODULE_ID, "sharedWriteMode") !== "direct") {
    throw new Error("deskCost requires sharedWriteMode direct");
  }
  if (typeof phase !== "string" || !["seed", "measure", "note"].includes(phase)) {
    throw new Error(`deskCost unknown phase: ${String(phase)}`);
  }
  if (!ALLOWED_N.includes(n)) throw new Error(`deskCost unsupported n: ${n}`);

  const roles = globalThis.CONST?.USER_ROLES ?? {};
  const levels = globalThis.CONST?.DOCUMENT_OWNERSHIP_LEVELS ?? {};
  const GAMEMASTER_ROLE = Number.isFinite(Number(roles.GAMEMASTER))
    ? Number(roles.GAMEMASTER) : 4;
  const PLAYER_ROLE = Number.isFinite(Number(roles.PLAYER))
    ? Number(roles.PLAYER) : 1;
  const OWNER = Number.isFinite(Number(levels.OWNER)) ? Number(levels.OWNER) : 3;
  const OBSERVER = Number.isFinite(Number(levels.OBSERVER)) ? Number(levels.OBSERVER) : 2;
  const INHERIT = Number.isFinite(Number(levels.INHERIT)) ? Number(levels.INHERIT) : -1;

  const noteId = index => `Bench${String(index).padStart(11, "0")}`;
  const sourceNotesName = `QA12F-${n}-split`;
  const sourceDeskName = `QA12F-${n}-split-desk`;
  const costJournalName = costKind => `QA12F-${n}-cost-${costKind}`;
  const clock = () => (globalThis.performance?.now?.() ?? Date.now());

  function valuesOf(value) {
    if (!value) return [];
    if (typeof value.values === "function") return Array.from(value.values());
    return Array.from(value);
  }

  function clonePlain(value) {
    if (value === undefined) return undefined;
    try {
      return JSON.parse(JSON.stringify(value));
    } catch (error) {
      throw new Error(`deskCost could not clone plain data: ${error?.message ?? error}`);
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

  function sameJSON(left, right) {
    return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
  }

  function isPlainObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }

  function exactUserNamed(name) {
    const matches = valuesOf(g.users).filter(user => user?.name === name);
    if (matches.length !== 1) {
      throw new Error(`deskCost expected one user named ${name} (found ${matches.length})`);
    }
    return matches[0];
  }

  function assertGM(user, label) {
    if (!user || user.isGM !== true || Number(user.role) !== GAMEMASTER_ROLE) {
      throw new Error(`deskCost ${label} requires the ${GAMEMASTER_ROLE} Gamemaster role`);
    }
  }

  function assertPlayer(user, name, label) {
    if (!user || user.name !== name || user.isGM || Number(user.role) !== PLAYER_ROLE) {
      throw new Error(`deskCost ${label} requires the ${PLAYER_ROLE} Player role for ${name}`);
    }
  }

  function requireGMOffline() {
    const activeGM = g.users?.activeGM ?? null;
    if (activeGM) {
      throw new Error(`deskCost ${phase} requires GM offline (active GM ${activeGM.name ?? activeGM.id})`);
    }
    const anyActiveGM = valuesOf(g.users)
      .find(user => user?.active === true && user?.isGM === true);
    if (anyActiveGM) {
      throw new Error(`deskCost ${phase} requires GM offline (active ${anyActiveGM.name ?? anyActiveGM.id})`);
    }
  }

  function ownershipOf(document) {
    const source = document?.ownership ?? document?._source?.ownership ?? {};
    return clonePlain(source) ?? {};
  }

  function flagsOf(document) {
    const raw = document?.flags;
    if (!raw || typeof raw !== "object") return {};
    if (typeof raw.toObject === "function") {
      const out = raw.toObject();
      return out && typeof out === "object" ? out : {};
    }
    return raw;
  }

  function systemOf(document) {
    const raw = document?.system;
    if (!raw || typeof raw !== "object") return null;
    if (typeof raw.toObject === "function") {
      const out = raw.toObject();
      return out && typeof out === "object" ? out : null;
    }
    return raw;
  }

  function effectiveMapLevel(pageOwnership, parentOwnership, userId) {
    const pageMap = isPlainObject(pageOwnership) ? pageOwnership : {};
    if (Object.hasOwn(pageMap, userId)) {
      const level = Number(pageMap[userId]);
      if (Number.isFinite(level) && level !== INHERIT) return level;
    }
    if (Object.hasOwn(pageMap, "default")) {
      const level = Number(pageMap.default);
      if (Number.isFinite(level) && level !== INHERIT) return level;
    }
    const parentMap = isPlainObject(parentOwnership) ? parentOwnership : {};
    if (Object.hasOwn(parentMap, userId)) {
      const level = Number(parentMap[userId]);
      if (Number.isFinite(level) && level !== INHERIT) return level;
    }
    return Number.isFinite(Number(parentMap.default)) ? Number(parentMap.default) : 0;
  }

  function exactJournalNamed(name, label) {
    const matches = valuesOf(g.journal).filter(journal => journal?.name === name);
    if (matches.length !== 1) {
      throw new Error(`deskCost ${label} expected one journal named ${name} (found ${matches.length})`);
    }
    return matches[0];
  }

  function pageById(journal, id) {
    if (typeof journal?.pages?.get === "function") return journal.pages.get(id) ?? null;
    return valuesOf(journal?.pages).find(page => page?.id === id) ?? null;
  }

  function assertParentObservers(parent, label, gmId = null) {
    if (!parent || typeof parent.id !== "string" || !parent.id) {
      throw new Error(`deskCost ${label} parent identity missing`);
    }
    const ownership = ownershipOf(parent);
    if (Number(ownership.default) !== OBSERVER) {
      throw new Error(`deskCost ${label} parent default ownership is not OBSERVER`);
    }
    if (gmId) {
      if (Number(ownership[gmId]) !== OWNER) {
        throw new Error(`deskCost ${label} parent is not owned by the creating GM`);
      }
    } else {
      const gmOwners = valuesOf(g.users)
        .filter(user => user?.isGM === true && Number(ownership[user.id]) === OWNER);
      if (!gmOwners.length) {
        throw new Error(`deskCost ${label} parent is not owned by a GM account`);
      }
    }
    return ownership;
  }

  function assertPageOwners(ownership, elin, mira, label) {
    if (!isPlainObject(ownership)) throw new Error(`deskCost ${label} page ownership missing`);
    if (Number(ownership.default) !== INHERIT
        || Number(ownership[elin.id]) !== OWNER
        || Number(ownership[mira.id]) !== OWNER) {
      throw new Error(`deskCost ${label} page must grant Elin and Mira explicit OWNER`);
    }
    // Foundry automatically adds the creating Gamemaster as an explicit OWNER on creation.
    const gmIds = new Set(valuesOf(g.users)
      .filter(user => user?.isGM === true && Number(user.role) === GAMEMASTER_ROLE
        && typeof user.id === "string" && user.id)
      .map(user => user.id));
    for (const key of Object.keys(ownership)) {
      if (key === "default" || key === elin.id || key === mira.id) continue;
      if (gmIds.has(key) && Number(ownership[key]) === OWNER) continue;
      throw new Error(`deskCost ${label} page has an unexpected ownership grant`);
    }
  }

  function validateSourceNotes(journal, label) {
    if (!journal || journal.name !== sourceNotesName) {
      throw new Error(`deskCost ${label} missing ${sourceNotesName}`);
    }
    const pages = valuesOf(journal.pages);
    if (pages.length !== n + 1) {
      throw new Error(`deskCost ${label} ${sourceNotesName} page count does not match n=${n}`);
    }
    const notes = pages.filter(page => page?.type === NOTE_TYPE);
    const activities = pages.filter(page =>
      page?.type === ACTIVITY_TYPE && page?.name === "__activity__");
    if (notes.length !== n || activities.length !== 1) {
      throw new Error(`deskCost ${label} ${sourceNotesName} page types do not match n=${n}`);
    }
    for (let i = 0; i < n; i++) {
      const id = noteId(i);
      const page = pageById(journal, id);
      if (!page || page.id !== id || page.type !== NOTE_TYPE) {
        throw new Error(`deskCost ${label} ${sourceNotesName} missing note page ${id}`);
      }
    }
    return journal;
  }

  function validateSourceDesk(journal, label) {
    if (!journal || journal.name !== sourceDeskName) {
      throw new Error(`deskCost ${label} missing ${sourceDeskName}`);
    }
    const pages = valuesOf(journal.pages);
    if (pages.length !== 1) {
      throw new Error(`deskCost ${label} ${sourceDeskName} must contain one layout page`);
    }
    const page = pages[0];
    if (!page || typeof page.id !== "string" || !page.id || page.name !== LAYOUT_PAGE_NAME
        || page.type !== LAYOUT_TYPE) {
      throw new Error(`deskCost ${label} ${sourceDeskName} layout page mismatch`);
    }
    const template = clonePlain(systemOf(page));
    if (!isPlainObject(template) || !isPlainObject(template.cards)) {
      throw new Error(`deskCost ${label} source layout system is incomplete`);
    }
    const cards = template.cards;
    if (Object.keys(cards).length !== n) {
      throw new Error(`deskCost ${label} source layout card count does not match n=${n}`);
    }
    for (let i = 0; i < n; i++) {
      const card = cards[noteId(i)];
      if (!isPlainObject(card) || !Number.isFinite(card.x) || !Number.isFinite(card.y)) {
        throw new Error(`deskCost ${label} source layout card ${noteId(i)} is unusable`);
      }
    }
    return { page, template };
  }

  // Exact card schema defaults (scripts/data/layout-model.mjs), stripped only when equal.
  const PROTECTED_CARD_FIELDS = new Set(["x", "y", "anchors", "autoSizeOrigin", "boardId"]);
  function isExactCardDefault(key, value) {
    if (key === "layer") return value === 0;
    if (key === "rotation") return value === 0;
    if (key === "ports") {
      return Array.isArray(value) && value.length === 1 && value[0] === "right";
    }
    if (key === "sizing") {
      return isPlainObject(value)
        && Object.keys(value).length === 3
        && value.mode === "auto" && value.width === null && value.minHeight === null;
    }
    return false;
  }

  function reconstructCardDefaults(card) {
    if (!isPlainObject(card)) throw new Error("deskCost card must be a plain object");
    const out = clonePlain(card);
    if (!Object.hasOwn(out, "boardId")) out.boardId = "";
    if (!Object.hasOwn(out, "layer")) out.layer = 0;
    if (!Object.hasOwn(out, "x")) out.x = 0;
    if (!Object.hasOwn(out, "y")) out.y = 0;
    if (!Object.hasOwn(out, "sizing")) out.sizing = { mode: "auto", width: null, minHeight: null };
    if (!Object.hasOwn(out, "autoSizeOrigin")) out.autoSizeOrigin = null;
    if (!Object.hasOwn(out, "rotation")) out.rotation = 0;
    if (!Object.hasOwn(out, "ports")) out.ports = ["right"];
    if (!Object.hasOwn(out, "anchors")) out.anchors = {};
    return out;
  }

  function reconstructCardsDefaults(cards) {
    if (!isPlainObject(cards)) throw new Error("deskCost card map must be a plain object");
    const out = {};
    for (const [id, card] of Object.entries(cards)) out[id] = reconstructCardDefaults(card);
    return out;
  }

  function compactCard(card) {
    if (!isPlainObject(card)) throw new Error("deskCost source card must be a plain object");
    const out = {};
    for (const [key, value] of Object.entries(card)) {
      if (PROTECTED_CARD_FIELDS.has(key) || !isExactCardDefault(key, value)) {
        out[key] = clonePlain(value);
      }
    }
    return out;
  }

  function buildCompactCards(rawCards) {
    const compact = {};
    for (const [id, card] of Object.entries(rawCards)) compact[id] = compactCard(card);
    // Prove only exact known defaults were removed and every anchor/position survived.
    for (const [id, rawCard] of Object.entries(rawCards)) {
      const sparse = compact[id];
      if (!isPlainObject(sparse)) throw new Error(`deskCost compact card ${id} missing`);
      for (const key of Object.keys(rawCard)) {
        if (Object.hasOwn(sparse, key)) {
          if (!sameJSON(rawCard[key], sparse[key])) {
            throw new Error(`deskCost compact card ${id} changed retained field ${key}`);
          }
        } else {
          if (PROTECTED_CARD_FIELDS.has(key) || !isExactCardDefault(key, rawCard[key])) {
            throw new Error(`deskCost compact card ${id} removed non-default field ${key}`);
          }
        }
      }
      for (const key of Object.keys(sparse)) {
        if (!Object.hasOwn(rawCard, key)) {
          throw new Error(`deskCost compact card ${id} added field ${key}`);
        }
      }
      for (const key of PROTECTED_CARD_FIELDS) {
        if (Object.hasOwn(rawCard, key)) {
          if (!Object.hasOwn(sparse, key) || !sameJSON(rawCard[key], sparse[key])) {
            throw new Error(`deskCost compact card ${id} did not preserve ${key}`);
          }
        } else if (Object.hasOwn(sparse, key)) {
          throw new Error(`deskCost compact card ${id} unexpectedly added ${key}`);
        }
      }
    }
    const reconstructed = reconstructCardsDefaults(compact);
    const expected = reconstructCardsDefaults(rawCards);
    if (!sameJSON(reconstructed, expected)) {
      throw new Error("deskCost compact card JSON semantic round trip failed");
    }
    return compact;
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

  function entryView(entry) {
    if (isRawPageSource(entry)) return entry;
    return {
      _id: typeof entry?.id === "string" ? entry.id : entry?._id,
      name: entry?.name,
      type: entry?.type,
      ownership: ownershipOf(entry),
      flags: flagsOf(entry),
      system: systemOf(entry) ?? {}
    };
  }

  function expectedPageShape(forKind) {
    return forKind === "typed"
      ? { name: LAYOUT_PAGE_NAME, type: LAYOUT_TYPE }
      : { name: COST_PAGE_NAME, type: "text" };
  }

  function cardMapFromDocument(document, forKind) {
    if (forKind === "typed") {
      const system = systemOf(document);
      return isPlainObject(system) ? system.cards : null;
    }
    const flags = flagsOf(document);
    const moduleFlags = isPlainObject(flags?.[MODULE_ID]) ? flags[MODULE_ID] : null;
    return moduleFlags?.[COST_CARDS_KEY] ?? null;
  }

  function assertCardMapShape(cards, label, expectedCount = n) {
    if (!isPlainObject(cards)) throw new Error(`deskCost ${label} card map missing`);
    if (Object.keys(cards).length !== expectedCount) {
      throw new Error(`deskCost ${label} card count does not match n=${n}`);
    }
    for (let i = 0; i < n; i++) {
      const id = noteId(i);
      const card = cards[id];
      if (!isPlainObject(card) || !Number.isFinite(card.x) || !Number.isFinite(card.y)) {
        throw new Error(`deskCost ${label} missing usable card ${id}`);
      }
    }
    return cards;
  }

  function byteLengthOfJSON(value) {
    const text = JSON.stringify(value);
    if (typeof globalThis.TextEncoder === "function") {
      return new globalThis.TextEncoder().encode(text).length;
    }
    let bytes = 0;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i += 1; } else bytes += 3;
      } else bytes += 3;
    }
    return bytes;
  }

  async function freshIndexRead(journal, page, forKind) {
    const DocumentClass = globalThis.JournalEntryPage;
    const database = DocumentClass?.database;
    if (!DocumentClass || typeof database?.get !== "function") {
      throw new Error("deskCost fresh read unavailable: JournalEntryPage.database.get missing");
    }
    let result;
    try {
      result = await database.get(DocumentClass, {
        parent: journal,
        query: { _id: page.id },
        index: true
      }, g.user);
    } catch (error) {
      throw new Error(`deskCost fresh indexed read failed: ${error?.message ?? error}`);
    }
    const entries = Array.from(result ?? []);
    if (entries.length !== 1) {
      throw new Error(`deskCost fresh indexed read expected one page (got ${entries.length})`);
    }
    const view = entryView(entries[0]);
    if (view._id !== page.id || (typeof view.id === "string" && view.id !== page.id)) {
      throw new Error("deskCost fresh indexed read page identity mismatch");
    }
    const expected = expectedPageShape(forKind);
    if (view.type !== expected.type) {
      throw new Error("deskCost fresh indexed read page type mismatch");
    }
    const flags = isPlainObject(view.flags) ? view.flags : {};
    const moduleFlags = isPlainObject(flags[MODULE_ID]) ? flags[MODULE_ID] : {};
    const claimPresent = Object.hasOwn(moduleFlags, COST_CLAIM_KEY);
    const claimValue = claimPresent ? clonePlain(moduleFlags[COST_CLAIM_KEY]) : null;
    const cards = forKind === "typed"
      ? systemOf(view)?.cards
      : moduleFlags[COST_CARDS_KEY];
    if (!isPlainObject(cards) || Object.keys(cards).length !== n) {
      throw new Error("deskCost fresh indexed read card map mismatch");
    }
    const card = cards[CARD_ID];
    if (!isPlainObject(card) || !Number.isFinite(card.x)) {
      throw new Error("deskCost fresh indexed read target card x missing");
    }
    return { x: card.x, claimPresent, claimValue };
  }

  // ---------------------------------------------------------------------------------------
  // seed: GM copies the read-only QA12F-<n>-split fixtures into four fresh QA parents.
  // ---------------------------------------------------------------------------------------
  if (phase === "seed") {
    if (kind !== undefined && kind !== "all" && !KINDS.includes(kind)) {
      throw new Error(`deskCost seed unknown kind: ${String(kind)}`);
    }
    assertGM(g.user, "seed");
    const elin = exactUserNamed("Elin");
    assertPlayer(elin, "Elin", "seed");
    const mira = exactUserNamed("Mira");
    assertPlayer(mira, "Mira", "seed");
    if (elin.id === mira.id) throw new Error("deskCost Elin and Mira must be distinct users");

    const JournalEntry = globalThis.JournalEntry;
    const JournalEntryPage = globalThis.JournalEntryPage;
    if (!JournalEntry?.create || !JournalEntryPage?.create || !JournalEntryPage?.createDocuments) {
      throw new Error("deskCost seed requires Foundry journal document APIs");
    }

    const sourceNotes = validateSourceNotes(exactJournalNamed(sourceNotesName, "seed"), "seed");
    const { template: layoutTemplate } = validateSourceDesk(
      exactJournalNamed(sourceDeskName, "seed"), "seed");
    const rawCards = clonePlain(layoutTemplate.cards);
    const compactCards = buildCompactCards(rawCards);
    const sourceNotePages = [];
    for (let i = 0; i < 100; i++) {
      const id = noteId(i);
      const page = pageById(sourceNotes, id);
      if (!page || page.id !== id || page.type !== NOTE_TYPE) {
        throw new Error(`deskCost seed source note page ${id} missing`);
      }
      sourceNotePages.push(page);
    }
    // Keep source pages in deterministic Bench00000000000..Bench00000000099 order.
    sourceNotePages.sort((left, right) => left.id.localeCompare(right.id));

    for (const candidate of KINDS) {
      const name = costJournalName(candidate);
      if (valuesOf(g.journal).some(journal => journal?.name === name)) {
        throw new Error(`deskCost seed refused existing fixture journal ${name}`);
      }
    }

    const parentOwnership = { default: OBSERVER };
    parentOwnership[g.user.id] = OWNER;
    const pageOwnership = { default: INHERIT };
    pageOwnership[elin.id] = OWNER;
    pageOwnership[mira.id] = OWNER;

    async function createParent(costKind) {
      const name = costJournalName(costKind);
      const parent = await JournalEntry.create({ name, ownership: clonePlain(parentOwnership) });
      if (!parent?.id || parent.name !== name) {
        throw new Error(`deskCost seed failed to create parent ${name}`);
      }
      assertParentObservers(parent, `seed ${costKind}`, g.user.id);
      return parent;
    }

    const typedParent = await createParent("typed");
    const typedPage = await JournalEntryPage.create({
      name: LAYOUT_PAGE_NAME,
      type: LAYOUT_TYPE,
      ownership: clonePlain(pageOwnership),
      system: clonePlain(layoutTemplate)
    }, { parent: typedParent });
    const typedSystem = systemOf(typedPage);
    if (!typedPage?.id || typedPage.type !== LAYOUT_TYPE || typedPage.name !== LAYOUT_PAGE_NAME
        || !sameJSON(typedSystem, layoutTemplate)
        || !sameJSON(typedSystem?.cards, rawCards)) {
      throw new Error("deskCost seed typed layout copy mismatch");
    }
    assertPageOwners(ownershipOf(typedPage), elin, mira, "seed typed");
    assertParentObservers(typedParent, "seed typed", g.user.id);

    const rawParent = await createParent("raw");
    const rawPage = await JournalEntryPage.create({
      name: COST_PAGE_NAME,
      type: "text",
      ownership: clonePlain(pageOwnership),
      system: {},
      flags: { [MODULE_ID]: { [COST_CARDS_KEY]: clonePlain(rawCards) } }
    }, { parent: rawParent });
    if (!rawPage?.id || rawPage.type !== "text" || rawPage.name !== COST_PAGE_NAME
        || !sameJSON(cardMapFromDocument(rawPage, "raw"), rawCards)) {
      throw new Error("deskCost seed raw card map mismatch");
    }
    assertPageOwners(ownershipOf(rawPage), elin, mira, "seed raw");
    assertParentObservers(rawParent, "seed raw", g.user.id);

    const compactParent = await createParent("compact");
    const compactPage = await JournalEntryPage.create({
      name: COST_PAGE_NAME,
      type: "text",
      ownership: clonePlain(pageOwnership),
      system: {},
      flags: { [MODULE_ID]: { [COST_CARDS_KEY]: clonePlain(compactCards) } }
    }, { parent: compactParent });
    const storedCompact = cardMapFromDocument(compactPage, "compact");
    if (!compactPage?.id || compactPage.type !== "text" || compactPage.name !== COST_PAGE_NAME
        || !sameJSON(storedCompact, compactCards)
        || !sameJSON(reconstructCardsDefaults(storedCompact), reconstructCardsDefaults(rawCards))) {
      throw new Error("deskCost seed compact card map round trip mismatch");
    }
    assertPageOwners(ownershipOf(compactPage), elin, mira, "seed compact");
    assertParentObservers(compactParent, "seed compact", g.user.id);

    const bucketParent = await createParent("bucket");
    const sourceParentOwnership = ownershipOf(sourceNotes);
    const bucketExpectations = new Map();
    const bucketData = sourceNotePages.map(sourcePage => {
      const raw = typeof sourcePage.toObject === "function" ? sourcePage.toObject() : sourcePage;
      const data = clonePlain(raw);
      if (!isPlainObject(data)) throw new Error("deskCost seed source note page is not plain");
      delete data.parent;
      delete data.collection;
      delete data._stats;
      delete data.id;
      data._id = sourcePage.id;
      data.name = sourcePage.name;
      data.type = sourcePage.type;
      const sourceOwnership = ownershipOf(sourcePage);
      const sourceElinLevel = effectiveMapLevel(sourceOwnership, sourceParentOwnership, elin.id);
      const pageElinLevel = Object.hasOwn(sourceOwnership, elin.id)
        ? Number(sourceOwnership[elin.id]) : INHERIT;
      const pageDefaultLevel = Object.hasOwn(sourceOwnership, "default")
        ? Number(sourceOwnership.default) : INHERIT;
      const inheritedFromParent = (!Number.isFinite(pageElinLevel) || pageElinLevel === INHERIT)
        && (!Number.isFinite(pageDefaultLevel) || pageDefaultLevel === INHERIT);
      const needsExplicitElin = inheritedFromParent && sourceElinLevel >= OWNER;
      const suppliedOwnership = clonePlain(sourceOwnership);
      if (needsExplicitElin) suppliedOwnership[elin.id] = OWNER;
      const expectedOwnership = clonePlain(suppliedOwnership);
      expectedOwnership[g.user.id] = OWNER; // automatic GM creator grant on creation
      bucketExpectations.set(sourcePage.id, {
        expectedOwnership, sourceElinLevel, needsExplicitElin
      });
      data.ownership = suppliedOwnership;
      if (!Object.hasOwn(data, "system")) {
        data.system = clonePlain(systemOf(sourcePage) ?? {});
      }
      if (!Object.hasOwn(data, "flags")) data.flags = clonePlain(flagsOf(sourcePage));
      return data;
    });
    const createdBucket = await JournalEntryPage.createDocuments(bucketData,
      { parent: bucketParent, keepId: true });
    if (Array.from(createdBucket ?? []).length !== 100) {
      throw new Error("deskCost seed bucket did not create 100 note pages");
    }
    const bucketCurrent = g.journal?.get?.(bucketParent.id) ?? bucketParent;
    const bucketPages = valuesOf(bucketCurrent.pages);
    if (bucketPages.length !== 100) {
      throw new Error(`deskCost seed bucket page count mismatch (got ${bucketPages.length})`);
    }
    const bucketParentOwnership = assertParentObservers(bucketCurrent, "seed bucket", g.user.id);
    for (const sourcePage of sourceNotePages) {
      const copied = pageById(bucketCurrent, sourcePage.id);
      const expectation = bucketExpectations.get(sourcePage.id);
      const copiedOwnership = ownershipOf(copied);
      if (!copied || copied.id !== sourcePage.id || copied.type !== NOTE_TYPE
          || copied.name !== sourcePage.name
          || !sameJSON(copiedOwnership, expectation.expectedOwnership)) {
        throw new Error(`deskCost seed bucket page ${sourcePage.id} ownership mismatch`);
      }
      const copiedElinLevel = effectiveMapLevel(
        copiedOwnership, bucketParentOwnership, elin.id);
      if (copiedElinLevel < expectation.sourceElinLevel
          || (expectation.needsExplicitElin
            && Number(copiedOwnership[elin.id]) !== OWNER)) {
        throw new Error(`deskCost seed bucket page ${sourcePage.id} lost Elin effective rights`);
      }
      const sourceBody = systemOf(sourcePage)?.body ?? sourcePage.system?.body;
      const copiedBody = systemOf(copied)?.body ?? copied.system?.body;
      if (copiedBody !== sourceBody) {
        throw new Error(`deskCost seed bucket page ${sourcePage.id} body mismatch`);
      }
    }
    return { phase: "seed", n, kinds: [...KINDS] };
  }

  // ---------------------------------------------------------------------------------------
  // measure: one controlled four-op sample as Elin with the GM offline.
  // ---------------------------------------------------------------------------------------
  if (phase === "measure") {
    if (!MEASURE_KINDS.includes(kind)) throw new Error(`deskCost measure unknown kind: ${String(kind)}`);
    requireGMOffline();
    if (g.user?.name !== "Elin") throw new Error("deskCost measure must run as Elin");
    const elin = exactUserNamed("Elin");
    assertPlayer(elin, "Elin", "measure");
    if (g.user.id !== elin.id) throw new Error("deskCost measure Elin identity mismatch");
    const mira = exactUserNamed("Mira");
    assertPlayer(mira, "Mira", "measure");

    const journalName = costJournalName(kind);
    const parent = exactJournalNamed(journalName, "measure");
    const parentOwnership = assertParentObservers(parent, "measure");
    const parentLevel = effectiveMapLevel(parentOwnership, null, elin.id);
    if (parentLevel !== OBSERVER) {
      throw new Error(`deskCost measure parent must be visible to Elin as OBSERVER (got ${parentLevel})`);
    }
    if (typeof parent.testUserPermission === "function") {
      if (parent.testUserPermission(g.user, "OBSERVER") !== true
          || parent.testUserPermission(g.user, "OWNER") === true) {
        throw new Error("deskCost measure parent permissions do not match OBSERVER");
      }
    }
    const pages = valuesOf(parent.pages);
    if (pages.length !== 1) {
      throw new Error(`deskCost measure ${journalName} must contain exactly one page`);
    }
    const page = pages[0];
    const expected = expectedPageShape(kind);
    if (!page || typeof page.id !== "string" || !page.id || page.name !== expected.name
        || page.type !== expected.type) {
      throw new Error(`deskCost measure ${journalName} target page mismatch`);
    }
    const pageOwnership = ownershipOf(page);
    assertPageOwners(pageOwnership, elin, mira, "measure");
    const pageLevel = effectiveMapLevel(pageOwnership, parentOwnership, elin.id);
    if (pageLevel < OWNER) {
      throw new Error(`deskCost measure page must be owned by Elin (level ${pageLevel})`);
    }
    if (typeof page.testUserPermission === "function"
        && page.testUserPermission(g.user, "OWNER") !== true) {
      throw new Error("deskCost measure page is not owned by Elin");
    }

    const initialCards = assertCardMapShape(cardMapFromDocument(page, kind), "measure");
    const moduleFlags = flagsOf(page)?.[MODULE_ID];
    if (isPlainObject(moduleFlags) && Object.hasOwn(moduleFlags, COST_CLAIM_KEY)) {
      throw new Error("deskCost measure target already carries a costClaim flag");
    }
    const initialX = initialCards[CARD_ID].x;
    // Diagnostics only: UTF-8 JSON size of the stored card map, outside every timed op.
    const bytes = byteLengthOfJSON(initialCards);

    const claimPath = `flags.${MODULE_ID}.${COST_CLAIM_KEY}`;
    const removeClaimPath = `flags.${MODULE_ID}.-=${COST_CLAIM_KEY}`;
    const cardXPath = kind === "typed"
      ? `system.cards.${CARD_ID}.x`
      : `flags.${MODULE_ID}.${COST_CARDS_KEY}.${CARD_ID}.x`;
    const claimValue = { by: elin.id, at: Date.now() };

    const op1Start = clock();
    const published = await page.update({ [claimPath]: claimValue });
    const op1Ms = clock() - op1Start;
    if (published === null || published === false) {
      throw new Error("deskCost measure claim flag update returned an uncertain result");
    }

    const op2Start = clock();
    const firstRead = await freshIndexRead(parent, page, kind);
    const op2Ms = clock() - op2Start;
    if (!firstRead.claimPresent || !sameJSON(firstRead.claimValue, claimValue)) {
      throw new Error("deskCost measure fresh read did not confirm claim flag");
    }
    if (firstRead.x !== initialX) {
      throw new Error("deskCost measure claim flag update unexpectedly changed card x");
    }

    const nextX = initialX + 5;
    if (!Number.isFinite(nextX)) throw new Error("deskCost measure next card x is not finite");
    const combinedChanges = {
      [cardXPath]: nextX,
      [removeClaimPath]: null
    };
    const op3Start = clock();
    const combined = await page.update(combinedChanges);
    const op3Ms = clock() - op3Start;
    if (combined === null || combined === false) {
      throw new Error("deskCost measure combined update returned an uncertain result");
    }

    const op4Start = clock();
    const lastRead = await freshIndexRead(parent, page, kind);
    const op4Ms = clock() - op4Start;
    if (lastRead.claimPresent) {
      throw new Error("deskCost measure combined update did not remove costClaim flag");
    }
    if (lastRead.x !== nextX) {
      throw new Error(`deskCost measure persisted card x mismatch: expected ${nextX}, got ${lastRead.x}`);
    }

    const ms = op1Ms + op2Ms + op3Ms + op4Ms;
    const readsMs = op2Ms + op4Ms;
    return { kind, ms, bytes, readsMs, x: lastRead.x };
  }

  // ---------------------------------------------------------------------------------------
  // note: one real note page body update on Bench00000000002 as Elin, GM offline.
  // ---------------------------------------------------------------------------------------
  if (!NOTE_KINDS.includes(kind)) throw new Error(`deskCost note unknown kind: ${String(kind)}`);
  requireGMOffline();
  if (g.user?.name !== "Elin") throw new Error("deskCost note must run as Elin");
  const elin = exactUserNamed("Elin");
  assertPlayer(elin, "Elin", "note");
  if (g.user.id !== elin.id) throw new Error("deskCost note Elin identity mismatch");

  const noteJournalName = kind === "all" ? sourceNotesName : costJournalName("bucket");
  const parent = exactJournalNamed(noteJournalName, "note");
  const parentOwnership = ownershipOf(parent);
  const pages = valuesOf(parent.pages);

  if (kind === "all") {
    validateSourceNotes(parent, "note");
  } else {
    assertParentObservers(parent, "note bucket");
    const parentLevel = effectiveMapLevel(parentOwnership, null, elin.id);
    if (parentLevel !== OBSERVER) {
      throw new Error(`deskCost note bucket parent level must be OBSERVER (got ${parentLevel})`);
    }
    if (pages.length !== 100) {
      throw new Error(`deskCost note bucket must contain 100 note pages (got ${pages.length})`);
    }
    for (let i = 0; i < 100; i++) {
      const id = noteId(i);
      const page = pageById(parent, id);
      if (!page || page.id !== id || page.type !== NOTE_TYPE) {
        throw new Error(`deskCost note bucket missing note page ${id}`);
      }
    }
  }

  const notePage = pageById(parent, NOTE_ID);
  if (!notePage || notePage.id !== NOTE_ID || notePage.type !== NOTE_TYPE) {
    throw new Error(`deskCost note target page ${NOTE_ID} missing or wrong type`);
  }
  const noteLevel = effectiveMapLevel(ownershipOf(notePage), parentOwnership, elin.id);
  if (noteLevel < OWNER) {
    throw new Error(`deskCost note target page ${NOTE_ID} is not owned by Elin (level ${noteLevel})`);
  }
  if (typeof notePage.testUserPermission === "function"
      && notePage.testUserPermission(g.user, "OWNER") !== true) {
    throw new Error(`deskCost note target page ${NOTE_ID} is not owned by Elin`);
  }

  const currentBody = systemOf(notePage)?.body ?? notePage.system?.body;
  if (typeof currentBody !== "string") {
    throw new Error(`deskCost note target page ${NOTE_ID} has no body string`);
  }
  const nextBody = currentBody === BODY_A ? BODY_B : BODY_A;
  if (nextBody === currentBody) {
    throw new Error(`deskCost note body toggle would not change ${NOTE_ID}`);
  }
  const started = clock();
  const updated = await notePage.update({ "system.body": nextBody });
  const ms = clock() - started;
  if (updated === null || updated === false) {
    throw new Error("deskCost note body update returned an uncertain result");
  }
  const updatedBody = systemOf(notePage)?.body ?? notePage.system?.body;
  if (updatedBody !== nextBody) {
    const returnedSystem = systemOf(updated) ?? updated?.system;
    const returnedBody = returnedSystem?.body;
    if (returnedBody !== nextBody) {
      throw new Error("deskCost note body update was not confirmed changed");
    }
  }
  return { kind, ms };
}
