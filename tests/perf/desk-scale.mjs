/**
 * Lab-only 12F.3 desk-scale fixture for Playwright page.evaluate(deskScale, { phase, n, split }).
 * Seeds fresh QA12F journals as GM, or selects them as GM-offline Elin/Mira without mutating.
 */
export async function deskScale({ phase, n, split = false } = {}) {
  const MODULE_ID = "fvtt-journalinator";
  const NOTE_TYPE = `${MODULE_ID}.note`, LAYOUT_TYPE = `${MODULE_ID}.layout`;
  const ACTIVITY_TYPE = `${MODULE_ID}.activity`;
  const g = globalThis.game;
  if (!g?.ready || g.world?.id !== "jn-lab") throw new Error("deskScale requires initialized jn-lab world");
  if (g.settings?.get(MODULE_ID, "sharedWriteMode") !== "direct") {
    throw new Error("deskScale requires sharedWriteMode direct");
  }
  if (phase !== "seed" && phase !== "select") throw new Error(`deskScale unknown phase: ${phase}`);
  if (![10, 100, 500, 1000, 5000].includes(n)) throw new Error(`deskScale unsupported n: ${n}`);
  if (typeof split !== "boolean") throw new Error("deskScale split must be boolean");

  const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  const noteId = i => `Bench${String(i).padStart(11, "0")}`;
  const notesName = `QA12F-${n}-${split ? "split" : "base"}`, deskName = `${notesName}-desk`;
  const levels = globalThis.CONST?.DOCUMENT_OWNERSHIP_LEVELS ?? {};
  const OBSERVER = levels.OBSERVER ?? 2, OWNER = levels.OWNER ?? 3, INHERIT = levels.INHERIT ?? -1;
  const users = [...(g.users ?? [])];
  const exactUser = name => {
    const matches = users.filter(user => user?.name === name);
    if (matches.length !== 1) throw new Error(`deskScale requires exactly one user named ${name}`);
    return matches[0];
  };
  const descriptor = (shared, activityPage, layoutPage, desk = null) => ({
    shared: shared.id, activityPage: activityPage.id, layoutPage: layoutPage.id,
    ...(desk ? { desk: { parentId: desk.id, version: 1, generation: 1 } } : {})
  });

  if (phase === "select") {
    const current = g.user;
    if (!current || current.isGM || !["Elin", "Mira"].includes(current.name)) {
      throw new Error("deskScale select requires Elin or Mira");
    }
    const sameName = users.filter(user => user?.name === current.name);
    if (sameName.length !== 1 || sameName[0].id !== current.id) {
      throw new Error(`deskScale select requires one exact ${current.name} account`);
    }
    if (g.users?.activeGM || users.some(user => user?.isGM && user.active)) {
      throw new Error("deskScale select requires GM offline");
    }
    const exactJournal = name => {
      const matches = [...g.journal.values()].filter(journal => journal.name === name);
      if (matches.length !== 1) throw new Error(`deskScale expected one journal named ${name}`);
      return matches[0];
    };
    const notes = exactJournal(notesName), pages = [...notes.pages.values()];
    const notePages = pages.filter(page => page.type === NOTE_TYPE);
    const activities = pages.filter(page => page.type === ACTIVITY_TYPE && page.name === "__activity__");
    const layouts = pages.filter(page => page.type === LAYOUT_TYPE && page.name === "__layout__");
    if (notePages.length !== n || activities.length !== 1) {
      throw new Error(`deskScale ${notesName} page counts/types do not match n=${n}`);
    }
    for (let i = 0; i < n; i++) {
      const id = noteId(i);
      if (notes.pages.get(id)?.type !== NOTE_TYPE) {
        throw new Error(`deskScale ${notesName} missing note page ${id}`);
      }
    }
    if (!split) {
      if (pages.length !== n + 2 || layouts.length !== 1) {
        throw new Error(`deskScale ${notesName} base layout/activity counts do not match`);
      }
      return descriptor(notes, activities[0], layouts[0]);
    }
    if (pages.length !== n + 1 || layouts.length !== 0) {
      throw new Error(`deskScale ${notesName} split page counts/types do not match`);
    }
    const desk = exactJournal(deskName), deskPages = [...desk.pages.values()];
    if (deskPages.length !== 1 || deskPages[0].name !== "__layout__"
        || deskPages[0].type !== LAYOUT_TYPE) {
      throw new Error(`deskScale ${deskName} must contain one __layout__ page`);
    }
    return descriptor(notes, activities[0], deskPages[0], desk);
  }

  if (!g.user?.isGM) throw new Error("deskScale seed requires GM");
  if ([...g.journal.values()].some(journal =>
    journal.name === notesName || (split && journal.name === deskName))) {
    throw new Error(`deskScale refuses existing fixture journal for ${notesName}`);
  }
  const elin = exactUser("Elin"), mira = split ? exactUser("Mira") : null;
  if (mira && mira.id === elin.id) throw new Error("deskScale Elin and Mira must be distinct");
  const ids = g.settings.get(MODULE_ID, "containerIds");
  const sourceShared = ids?.shared ? g.journal.get(ids.shared) : null;
  const sourceLayout = sourceShared?.pages?.get(ids?.layoutPage) ?? null;
  const sourceActivity = sourceShared?.pages?.get(ids?.activityPage) ?? null;
  if (!sourceShared || !sourceLayout || !sourceActivity
      || sourceLayout.type !== LAYOUT_TYPE || sourceActivity.type !== ACTIVITY_TYPE) {
    throw new Error("deskScale source shared containers are incomplete");
  }
  const layoutTemplate = sourceLayout.system.toObject();
  const sourceCards = layoutTemplate.cards ?? {};
  const sourceNote = [...sourceShared.pages.values()].find(page =>
    page.type === NOTE_TYPE && !page.system?.deleted && sourceCards[page.id]
    && typeof sourceCards[page.id] === "object" && !Array.isArray(sourceCards[page.id])
  );
  const sourceCard = sourceNote ? sourceCards[sourceNote.id] : null;
  if (!sourceNote || !sourceCard || !Number.isFinite(sourceCard.x) || !Number.isFinite(sourceCard.y)) {
    throw new Error("deskScale source shared journal has no live note with a usable card");
  }
  const noteTemplate = sourceNote.system.toObject();
  const sharedOwnership = clone(sourceShared.ownership ?? {});
  const noteOwnership = clone(sourceNote.ownership ?? {});
  const activityOwnership = clone(sourceActivity.ownership ?? {});
  const layoutOwnership = split
    ? { default: INHERIT, [elin.id]: OWNER, [mira.id]: OWNER }
    : clone(sourceLayout.ownership ?? {});

  const places = ["Lantern Quay", "Old Mill Road", "Cinder Market", "North Gate",
    "Silver Creek", "Watchtower Hill", "Salt Marsh", "Copper Row"];
  const leads = ["A sealed letter", "Two muddy footprints", "A broken compass", "The missing key",
    "A whispered warning", "The cartographer's map", "A cracked bell", "The night ferry"];
  const actions = ["check the ledger", "question the ferryman", "mark the cellar door",
    "follow the east trail", "count the lanterns", "compare the seals", "search the loft", "watch the tide"];
  const details = ["The ink is still wet, and the margin carries a small compass mark.",
    "Fresh mud on the threshold does not match the dry road outside.",
    "A witness heard three bells where the schedule calls for two.",
    "The crate was moved after the inventory was sealed, not before.",
    "Chalk arrows point uphill, but the rope marks lead back to the creek.",
    "The lock shows no scratches; whoever opened it had the proper key.",
    "A torn corner of blue cloth is caught beneath the cellar latch.",
    "The ledger lists a payment made two days after the merchant left."];
  const bodyFor = index => {
    const place = places[index % places.length];
    const lead = leads[(index * 5 + 1) % leads.length];
    const action = actions[(index * 3 + 2) % actions.length];
    const stamp = String(index + 1).padStart(4, "0"), title = `${place} — ${lead}`;
    if (index % 97 === 0 || index === n - 1) {
      const lines = [`# ${title}`, "",
        `**Expedition note ${stamp}.** ${lead} surfaced near ${place} after the evening bell. ` +
          `The party has **one clear lead** and *limited daylight* to verify it.`, "", "## Observations", ""];
      for (let step = 0; step < 10; step++) {
        lines.push(`- **Step ${step + 1}:** ${details[(index + step) % details.length]} We should ` +
          `${actions[(index + step * 3) % actions.length]} before dusk.`);
      }
      lines.push("", "### Working table", "", "| Clue | Status | Next |", "| --- | --- | --- |",
        `| ${lead} (${stamp}) | Open | ${action} |`,
        `| ${place} gate | Watch | Confirm the watch rotation |`, "",
        "> Keep this note with the route papers; the second copy belongs in the archive.", "",
        "- [ ] Confirm the witness account", "- [ ] Sketch the approach",
        "- [ ] Return before the tide turns", "",
        `Additional margin note ${stamp}: ${details[(index * 7) % details.length]} ` +
          `The survey team marked ${place} twice, once in charcoal and once in faded red chalk. ` +
          `No one has yet explained why the two marks disagree by nearly a full street.`);
      return lines.join("\n");
    }
    if (index % 4 === 0) {
      return [`# ${title}`, "",
        `${lead} turned up near **${place}** just before dusk. ${details[index % details.length]}`, "",
        `- Next: ${action}.`, `- Carry a spare lantern and the *field ledger*.`,
        `- Ask about the old signpost and the missing crate.`, "",
        `> Entry ${stamp}: keep the original wording; the margin sketch is only a reminder.`
      ].join("\n");
    }
    return `# ${title}\n\n${lead} was reported near ${place}. ` +
      `${details[(index + 2) % details.length]} Remember to ${action} (entry ${stamp}).`;
  };

  const notes = [], cards = {}, subBoards = {}, boardCount = Math.ceil(n / 484);
  for (let b = 0; b < boardCount; b++) {
    const id = b === 0 ? "default" : `board${b + 1}`;
    subBoards[id] = {
      x: b * 8000, y: 0, width: 7800, height: 7800,
      name: `Board ${b + 1}`, createdBy: elin.id
    };
  }
  const sourcePinX = Number.isFinite(sourceCard.autoSizeOrigin?.x)
    ? sourceCard.autoSizeOrigin.x : sourceCard.x + 110;
  const sourcePinY = Number.isFinite(sourceCard.autoSizeOrigin?.y)
    ? sourceCard.autoSizeOrigin.y : sourceCard.y;
  for (let i = 0; i < n; i++) {
    const id = noteId(i), system = clone(noteTemplate);
    Object.assign(system, {
      schemaVersion: 2, body: bodyFor(i), revision: 0, authorId: elin.id,
      createdAt: 1, updatedAt: 1, deleted: null, lastSave: null, saveClaims: {}, directHistory: {},
      links: [], linkStorageVersion: 0, linkMap: {}, linkTombstones: {}, linkMigration: null,
      template: null, creationTypeId: null
    });
    notes.push({
      _id: id, name: `jn-note-${id}`, type: NOTE_TYPE,
      ownership: clone(noteOwnership), system
    });
    const boardIndex = Math.floor(i / 484);
    const boardId = boardIndex === 0 ? "default" : `board${boardIndex + 1}`;
    const pinX = boardIndex * 8000 + 200 + (i % 22) * 340;
    const pinY = 200 + (Math.floor(i / 22) % 22) * 340;
    cards[id] = {
      ...clone(sourceCard), boardId,
      x: sourceCard.x + pinX - sourcePinX, y: sourceCard.y + pinY - sourcePinY,
      autoSizeOrigin: { x: pinX, y: pinY },
      anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: elin.id } }
    };
  }
  const layoutSystem = clone(layoutTemplate);
  Object.assign(layoutSystem, {
    schemaVersion: 2, subBoards, cards,
    labels: {}, pins: {}, pinLinks: {}, viewport: null
  });

  const J = globalThis.JournalEntry, P = globalThis.JournalEntryPage;
  const shared = await J.create({ name: notesName, ownership: sharedOwnership });
  const activityPage = await P.create({
    name: "__activity__", type: ACTIVITY_TYPE, ownership: activityOwnership,
    system: { schemaVersion: 2, activity: {} }
  }, { parent: shared });
  for (let start = 0; start < notes.length; start += 200) {
    await P.createDocuments(notes.slice(start, start + 200), { parent: shared, keepId: true });
  }
  const desk = split ? await J.create({ name: deskName, ownership: { default: OBSERVER } }) : null;
  const layoutPage = await P.create({
    name: "__layout__", type: LAYOUT_TYPE, ownership: layoutOwnership, system: layoutSystem
  }, { parent: desk ?? shared });
  return descriptor(shared, activityPage, layoutPage, desk);
}
