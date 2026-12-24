/**
 * Private workspace note flows: creation, metadata, task toggles, image/template insertion,
 * copy/paste, delete/trash/undo/restore and permanent trash cleanup.
 *
 * All writes use the shared `save` CAS seam; trash undo keeps its entry until persistence
 * succeeds and permanent deletion removes the dependent private graph and history.
 */
import { privateStore } from "../../store/private-store.mjs";
import { layoutDependencies, pruneNoteLinks } from "../../board/graph.mjs";
import { PIN_STYLES, resolveAttachment } from "../../presentation.mjs";
import { normalizeCreationTypeId } from "../../creation-provenance.mjs";
import { createNoteFromQuery, normalizeTemplateMeta } from "../../templates.mjs";
import { resolveSkin } from "../../skins/registry.mjs";
import { toggleTaskListItem } from "../../markdown.mjs";
import { attachedStampIds, stampUrl } from "../../stamps.mjs";
import { validatedCreationAppearance } from "../../appearance/creation-defaults.mjs";
import { deletePrivateHistory } from "../../private/private-history.mjs";
import { t } from "../../i18n.mjs";
import {
  creationSeedForEntry, getCreationChoice, resolveCreationSelection
} from "../creation-menu.mjs";
import { creationTypeIdForTemplate } from "../creation-registry.mjs";
import { imageInsertionForBody, pickImageAsset } from "../image-dialog.mjs";
import {
  noteAuthorName, noteDateText, noteMatchesQuery, noteSearchExcerpt, noteSearchLabel
} from "../note-search.mjs";
import { save, saveResult, anyNoteLockedByOther } from "./persistence.mjs";
import { withLease } from "./appearance.mjs";
import { importPrivateTransfer } from "../../private-transfer.mjs";
import { privateSourceExpectation, sameExpectation, stableHash } from "../../clipboard-model.mjs";
import { noteLockedByOther } from "./pins.mjs";
import { placeNewMember, planLayoutMotion } from "../../visual-boards.mjs";
import {
  normalizeRestoreDestination, planRestoreGroup
} from "../../board/restore-placement.mjs";
import {
  createRestoreDestinationControl, restoreFailureNoticeKey
} from "../restore-destination.mjs";

const { DialogV2 } = foundry.applications.api;
const esc = text => foundry.utils.escapeHTML(String(text ?? ""));

export async function createFromSelection(ws, selection, { x = 0, y = 0 } = {}) {
  const context = ws.creationContext;
  if (!context) return null;
  const resolved = resolveCreationSelection(selection, {
    entries: context.entries, presets: context.presets
  });
  if (!resolved.ok) {
    ui.notifications?.warn(t("JN.Creation.UnavailableNotice"));
    return null;
  }
  return ws.createFromEntry(resolved.entry, {
    x, y,
    appearance: resolved.appearance ?? null,
    bodyOverride: resolved.preset?.content ?? null
  });
}

export async function createFromEntry(ws, entry, { x = 0, y = 0, appearance = null, bodyOverride = null,
  strictPlacement = false, boardId = null } = {}) {
  if (!ws.page) return null;
  const seed = creationSeedForEntry(entry);
  return createNote(ws, {
    body: typeof bodyOverride === "string" ? bodyOverride : seed.body,
    layout: seed.layout,
    skin: seed.skin,
    template: seed.template,
    creationTypeId: entry.id,
    x,
    y,
    strictPlacement,
    requestedBoardId: boardId,
    focus: seed.focus,
    appearance
  });
}

export async function createFromTemplate(ws, templateId, { x = 0, y = 0, strictPlacement = false,
  boardId = null } = {}) {
  if (!ws.page) return null;
  const choice = getCreationChoice(templateId);
  return createNote(ws, {
    body: choice.body,
    layout: choice.layout,
    skin: choice.skin,
    template: choice.template,
    creationTypeId: creationTypeIdForTemplate(choice.id),
    x,
    y,
    strictPlacement,
    requestedBoardId: boardId,
    focus: choice.focus
  });
}

/** Quick-switcher creation: typed text is a real first-line heading; empty is Blank. */
export function createFromQuery(ws, query, { x = 0, y = 0 } = {}) {
  const created = createNoteFromQuery(query);
  return createNote(ws, { ...created, x, y });
}

async function createNote(ws, {
  body = "", layout = "plain", skin = null, template = null, creationTypeId = null,
  x = 0, y = 0, focus = "body-start", appearance = null,
  strictPlacement = false, requestedBoardId = null
}) {
  let note;
  let card;
  let creationAppearance;
  try {
    creationAppearance = appearance === null
      ? validatedCreationAppearance(ws.resolveNoteCreationAppearance?.() ?? null)
      : validatedCreationAppearance(appearance);
  } catch {
    ui.notifications?.warn(t("JN.Creation.Failed"));
    return null;
  }
  const ok = await save(ws, data => {
    ({ note, card } = privateStore.makeNote({
      body, layout, skin, template, creationTypeId, appearance: creationAppearance,
      x, y, cards: data.layout.cards, notes: data.notes, subBoards: data.layout.subBoards,
      strictPlacement, requestedBoardId
    }));
    data.notes[note.id] = note;
    data.layout.cards[note.id] = card;
  }, { silent: true });
  if (!ok) return null;
  ws.selectedNoteId = note.id;
  ws.canvas.selectedNoteId = note.id;
  ws.refreshCanvas();
  ws.onSelectionChange(ws.getSelectedNoteIds());
  // Every creation template opens in place, including Blank and an empty quick-switcher
  // create. Document/Profile pass their seeded title slot so it is selected for replacement.
  const slot = template?.slots?.title === true ? "title" : null;
  await ws.beginEditing(note.id, null, focus, privateStore.noteView(ws.page, note), slot);
  return note.id;
}

/** Compatibility entry point for old create-button calls; always a Blank template. */
export function createNoteAt(ws, { x = 0, y = 0, templateId = "blank" } = {}) {
  return ws.createFromTemplate(templateId, { x, y });
}

/** Narrow metadata write for the pin extras; body/text never goes through here. */
export async function updateNote(ws, id, patch = {}) {
  if (!ws.workspace?.notes?.[id]) return false;
  return save(ws, data => {
    const note = data.notes[id];
    if (!note) return;
    if (patch.attachment && typeof patch.attachment === "object" && !Array.isArray(patch.attachment)) {
      const current = resolveAttachment({ attachment: note.attachment });
      note.attachment = resolveAttachment({
        attachment: { ...current, ...patch.attachment }
      });
    }
    note.updatedAt = Date.now();
  });
}

/** @deprecated Kept for callers that still patch pin attachment fields. */
export function setNotesAttachment(ws, ids, fields = {}) {
  const targets = ids.filter(id => ws.workspace?.notes?.[id]);
  if (!targets.length || !PIN_STYLES.includes(fields.pinStyle)) return false;
  return save(ws, data => {
    for (const id of targets) {
      const note = data.notes[id];
      if (!note) continue;
      const current = resolveAttachment({ attachment: note.attachment });
      note.attachment = resolveAttachment({
        attachment: { ...current, pinStyle: fields.pinStyle }
      });
      note.updatedAt = Date.now();
    }
  });
}

/**
 * Every note whose stored state the deletion can touch: the deleted notes themselves plus
 * source notes whose links target them (their link arrays are normalized together).
 */
function deletionLockIds(ws, noteIds) {
  const ids = new Set(noteIds);
  for (const note of Object.values(ws.workspace?.notes ?? {})) {
    if (!note?.links?.length) continue;
    if (note.links.some(link => ids.has(link?.targetId))) ids.add(note.id);
  }
  return [...ids];
}

export async function deleteNotes(ws, ids) {
  const noteIds = ids.filter(id => ws.workspace?.notes?.[id]);
  if (!noteIds.length) return false;
  const lockIds = deletionLockIds(ws, noteIds);
  if (anyNoteLockedByOther(ws, lockIds)) {
    ui.notifications?.warn(t("JN.Lock.LockedAction"));
    return false;
  }
  const undoId = foundry.utils.randomID();
  const deletedAt = Date.now();
  let deleted = 0;
  const ok = await save(ws, data => {
    for (const id of noteIds) {
      const note = data.notes[id];
      if (!note) continue;
      // History stays with the trash entry; only permanent deletion removes it.
      data.trash.unshift({ note, card: data.layout.cards[id] ?? null, deletedAt, undoId });
      delete data.notes[id];
      delete data.layout.cards[id];
      deleted += 1;
    }
  });
  if (!ok) {
    return false;
  }
  if (!deleted) return false;
  if (noteIds.includes(ws.selectedNoteId)) ws.selectedNoteId = null;
  ws.canvas.clearSelection();
  ui.notifications?.info(t("JN.Delete.Notice", { count: deleted }));
  ws.onChange();
  return true;
}

export async function deleteSelected(ws) {
  const labelIds = ws.getSelectedLabelIds();
  const noteIds = ws.getSelectedNoteIds();
  if (!labelIds.length && !noteIds.length) return;
  const lockIds = deletionLockIds(ws, noteIds);
  const labelOwners = labelIds.map(id => ws.workspace?.layout?.labels?.[id]?.noteId).filter(Boolean);
  if (anyNoteLockedByOther(ws, [...lockIds, ...labelOwners])) {
    ui.notifications?.warn(t("JN.Lock.LockedAction"));
    return;
  }
  if (noteIds.length > 1) {
    if (ws.deleteConfirmPending) return;
    ws.deleteConfirmPending = true;
    let confirmed;
    try {
      confirmed = await DialogV2.confirm({
        window: { title: t("JN.Delete.ConfirmTitle") },
        modal: true,
        content: `<p>${t("JN.Delete.ConfirmMultiplePrivate", { count: noteIds.length })}</p>`
      });
    } finally {
      ws.deleteConfirmPending = false;
    }
    if (!confirmed) return;
  }
  const undoId = foundry.utils.randomID();
  const deletedAt = Date.now();
  let deleted = 0;
  const ok = await save(ws, data => {
    for (const id of labelIds) {
      const label = data.layout.labels[id];
      if (!label) continue;
      const ids = label.noteId && stampUrl(label.stamp)
        ? attachedStampIds(data.layout.labels, label.noteId) : [id];
      for (const removeId of ids) delete data.layout.labels[removeId];
    }
    for (const id of noteIds) {
      const note = data.notes[id];
      if (!note) continue;
      data.trash.unshift({ note, card: data.layout.cards[id] ?? null, deletedAt, undoId });
      delete data.notes[id];
      delete data.layout.cards[id];
      deleted += 1;
    }
  });
  if (!ok) {
    return;
  }
  if (noteIds.includes(ws.selectedNoteId)) ws.selectedNoteId = null;
  ws.canvas.clearSelection();
  if (deleted) ui.notifications?.info(t("JN.Delete.Notice", { count: deleted }));
  ws.onChange();
}

function currentWorkspaceBoards(ws) {
  try {
    const inspected = privateStore.inspectWorkspace(ws.page);
    if (inspected?.ok) return inspected.workspace.layout?.subBoards ?? {};
  } catch { /* use the confirmed workspace snapshot */ }
  return ws.workspace?.layout?.subBoards ?? {};
}

export async function restoreTrash(ws, key, options = null) {
  if (!ws?.page || !ws?.workspace) return false;
  const parsedDestination = normalizeRestoreDestination(options);
  if (!parsedDestination.ok) {
    const notice = restoreFailureNoticeKey(
      parsedDestination.reason, currentWorkspaceBoards(ws)
    );
    if (notice) ui.notifications?.warn(t(notice));
    return false;
  }
  let failureReason = null;
  let failureBoards = currentWorkspaceBoards(ws);
  let noop = false;
  let restoredCount = 0;
  const result = await saveResult(ws, data => {
    failureBoards = data.layout?.subBoards ?? {};
    const selected = [];
    const keep = [];
    for (const entry of data.trash ?? []) {
      const matches = !key || (entry && (entry.undoId === key
        || (!entry.undoId && entry.note?.id === key)));
      if (!matches) { keep.push(entry); continue; }
      selected.push(entry);
    }
    if (!selected.length) { noop = true; return false; }
    const entries = [];
    const ids = new Set();
    for (const entry of selected) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)
          || !entry.note || typeof entry.note !== "object" || Array.isArray(entry.note)
          || typeof entry.note.id !== "string" || !entry.note.id
          || !entry.card || typeof entry.card !== "object" || Array.isArray(entry.card)) {
        failureReason = "invalidCard";
        return false;
      }
      const id = entry.note.id;
      if (ids.has(id) || Object.hasOwn(data.notes ?? {}, id)
          || Object.hasOwn(data.layout?.cards ?? {}, id)) {
        failureReason = "conflict";
        return false;
      }
      ids.add(id);
      entries.push({ id, card: entry.card });
    }
    if (anyNoteLockedByOther(ws, [...ids])) {
      failureReason = "locked";
      return false;
    }
    const plan = planRestoreGroup({
      entries,
      cards: data.layout?.cards ?? {},
      subBoards: data.layout?.subBoards ?? {},
      destination: parsedDestination.destination
    });
    if (!plan.ok) {
      failureReason = plan.reason;
      return false;
    }
    for (const entry of selected) {
      const id = entry.note.id;
      data.notes[id] = entry.note;
      data.layout.cards[id] = plan.cards[id];
    }
    data.trash = keep;
    restoredCount = selected.length;
    return true;
  });
  if (!result?.ok) {
    if (noop) return true;
    if (failureReason === "locked") ui.notifications?.warn(t("JN.Lock.LockedAction"));
    else {
      const notice = restoreFailureNoticeKey(failureReason, failureBoards);
      if (notice) ui.notifications?.warn(t(notice));
    }
    return false;
  }
  if (noop) return true;
  ws.onChange();
  return restoredCount > 0;
}

/** Emptying the trash permanently deletes those notes, their graph and private history. */
export async function emptyTrash(ws) {
  await save(ws, data => {
    const noteIds = new Set((data.trash ?? [])
      .map(entry => entry?.note?.id)
      .filter(id => typeof id === "string" && id));
    if (!noteIds.size) { data.trash = []; return; }
    const dependencies = layoutDependencies(data.layout, noteIds);
    for (const id of dependencies.labels) delete data.layout.labels?.[id];
    for (const id of dependencies.pins) delete data.layout.pins?.[id];
    for (const id of dependencies.pinLinks) delete data.layout.pinLinks?.[id];
    for (const id of noteIds) delete data.layout.cards?.[id];
    const removedPins = new Set(dependencies.pins.map(id => `p:${id}`));
    for (const note of Object.values(data.notes ?? {})) {
      const pruned = pruneNoteLinks(note, noteIds, removedPins);
      if (pruned.changed) note.links = pruned.links;
    }
    data.trash = [];
    const result = deletePrivateHistory(data, [...noteIds], { mutate: true });
    data.history = result.workspace.history;
  });
  ws.onChange();
}

export function openTrash(ws) {
  if (ws.trashPromise) {
    try { ws.trashDialog?.bringToTop?.(); } catch { /* best effort */ }
    return ws.trashPromise;
  }
  const trashed = (ws.workspace?.trash ?? [])
    .filter(entry => entry?.note?.id)
    .map(entry => ({ ...entry, key: entry.undoId ?? entry.note.id }));
  const grouped = new Map();
  for (const entry of trashed) {
    if (!grouped.has(entry.key)) grouped.set(entry.key, []);
    grouped.get(entry.key).push(entry);
  }
  const groups = [...grouped].map(([key, entries]) => {
    const note = entries[0]?.note;
    const view = note ? privateStore.noteView(ws.page, note) : null;
    const label = view ? noteSearchLabel(view) : t("JN.Search.EmptyNote");
    const excerpt = view ? noteSearchExcerpt(view) : "";
    const author = view ? noteAuthorName(view) : "";
    const created = view ? noteDateText(view, "created") : "";
    const deletedAt = entries.find(entry => Number.isFinite(entry.deletedAt))?.deletedAt;
    const date = Number.isFinite(deletedAt)
      ? new Date(deletedAt).toLocaleString(game.i18n?.lang || undefined) : "";
    const meta = date
      ? t("JN.Trash.DeletedByYouAt", { date: esc(date) })
      : t("JN.Trash.MetadataUnknown");
    const details = [excerpt, author, created].filter(Boolean).join(" · ");
    const html = `
      <div class="jn-trash-row">
        <span class="jn-trash-title">${esc(label)}</span>
        ${details ? `<span class="jn-trash-excerpt">${esc(details)}</span>` : ""}
        <span class="jn-trash-meta">${meta}</span>
        <button type="button" class="jn-trash-restore" data-id="${key}">${t("JN.Common.Restore")}</button></div>`;
    const matches = query => !query.trim() || entries.some(entry => {
      const entryNote = entry?.note;
      const entryView = entryNote ? privateStore.noteView(ws.page, entryNote) : null;
      return entryView
        ? noteMatchesQuery(entryView, query, noteAuthorName(entryView))
        : false;
    });
    return { key, html, matches };
  });
  const destinationControl = groups.length
    ? createRestoreDestinationControl(ws.workspace?.layout?.subBoards ?? {})
    : null;
  ws.trashPromise = (async () => {
    try {
      await DialogV2.wait({
        window: { title: t("JN.Trash.Title") },
        modal: true,
        classes: ["jn-trash-dialog"],
        content: `<label class="jn-trash-search-wrap">
          <input type="search" class="jn-trash-search" autocomplete="off"
            aria-label="${esc(t("JN.Trash.SearchLabel"))}" placeholder="${esc(t("JN.Trash.Search"))}">
        </label>
        ${destinationControl?.markup ?? ""}
        <div class="jn-trash-results" role="region" aria-live="polite" aria-label="${esc(t("JN.Trash.Title"))}"></div>` +
        (groups.length ? `<button type="button" class="jn-trash-empty">${t("JN.Trash.EmptyButton")}</button>` : ""),
        buttons: [{ action: "close", label: t("JN.Common.Close"), default: true }],
        rejectClose: false,
        render: (event, dialog) => {
          ws.trashDialog = dialog;
          const bringFront = () => { try { dialog?.bringToTop?.(); } catch { /* best effort */ } };
          bringFront();
          const bringTimer = globalThis.setTimeout(() => {
            if (dialog?.element?.isConnected !== false) bringFront();
          }, 0);
          bringTimer?.unref?.();
          if (typeof dialog.addEventListener === "function") {
            dialog.addEventListener("close", () => {
              globalThis.clearTimeout(bringTimer);
              if (ws.trashDialog === dialog) ws.trashDialog = null;
            });
          }
          const root = dialog.element;
          const input = root.querySelector(".jn-trash-search");
          const destinationSelect = root.querySelector(".jn-trash-destination");
          const results = root.querySelector(".jn-trash-results");
          let restorePending = false;
          let emptyPending = false;
          const paint = query => {
            if (!groups.length) {
              results.innerHTML = `<p class="journalinator-empty jn-trash-empty-message">${t("JN.Trash.Empty")}</p>`;
              return;
            }
            const filtered = groups.filter(group => group.matches(query));
            if (!filtered.length) {
              results.innerHTML = `<p class="journalinator-empty jn-trash-no-match">${t("JN.Trash.NoMatches")}</p>`;
              return;
            }
            results.innerHTML = `<p class="jn-trash-hint">${t("JN.Trash.RecoverableHint")}</p>
            <div class="jn-trash-list">${filtered.map(group => group.html).join("")}</div>`;
            results.querySelectorAll(".jn-trash-restore").forEach(button => {
              button.addEventListener("click", async () => {
                if (restorePending) return;
                restorePending = true;
                try {
                  const restoreOptions = destinationControl?.destinationFor(
                    destinationSelect?.value ?? "", currentWorkspaceBoards(ws)
                  ) ?? null;
                  const restored = await ws.restoreTrash(button.dataset.id, restoreOptions);
                  if (!restored) return;
                  dialog.close();
                } finally {
                  restorePending = false;
                }
              });
            });
          };
          input?.addEventListener("input", () => paint(input.value));
          paint("");
          root.querySelector(".jn-trash-empty")?.addEventListener("click", async () => {
            if (emptyPending) return;
            emptyPending = true;
            try {
              const confirmed = await DialogV2.confirm({
                window: { title: t("JN.Trash.EmptyConfirmTitle") },
                modal: true,
                content: `<p>${t("JN.Trash.EmptyConfirm")}</p>`
              });
              if (confirmed) await ws.emptyTrash();
              dialog.close();
            } finally {
              emptyPending = false;
            }
          });
        }
      });
    } finally {
      ws.trashDialog = null;
      ws.trashPromise = null;
    }
  })();
  return ws.trashPromise;
}

/** In-memory v2 clipboard for the private canvas. */
export function copyNotes(ws, ids) {
  const entries = (Array.isArray(ids) ? ids : [])
    .map(id => ws.workspace?.notes?.[id])
    .filter(Boolean)
    .map(note => {
      const creationTypeId = normalizeCreationTypeId(note.creationTypeId);
      return {
        body: note.body,
        layout: note.layout,
        skin: resolveSkin(note.skin),
        template: normalizeTemplateMeta(note.template),
        ...(creationTypeId ? { creationTypeId } : {}),
        ...(note.appearance && typeof note.appearance === "object"
          ? { appearance: JSON.parse(JSON.stringify(note.appearance)) } : {})
      };
    });
  if (!entries.length) return false;
  ws.clipboard = entries;
  ws.onCopy?.(entries);
  ui.notifications?.info(t("JN.Clipboard.Copied", { count: entries.length }));
  return true;
}

export async function pasteNotes(ws, entries, { x = 0, y = 0 } = {}) {
  if (!ws.page || !Array.isArray(entries) || !entries.length) return [];
  const ids = [];
  const ok = await save(ws, data => {
    for (const entry of entries) {
      const { note, card } = privateStore.makeNote({
        body: typeof entry?.body === "string" ? entry.body : "",
        layout: entry?.layout === "profile" ? "profile" : "plain",
        skin: entry?.skin ?? null,
        template: normalizeTemplateMeta(entry?.template),
        creationTypeId: entry?.creationTypeId ?? null,
        appearance: entry?.appearance && typeof entry.appearance === "object"
          ? entry.appearance : null,
        x, y,
        cards: data.layout.cards,
        notes: data.notes,
        subBoards: data.layout.subBoards
      });
      data.notes[note.id] = note;
      data.layout.cards[note.id] = card;
      ids.push(note.id);
    }
  });
  if (!ok || !ids.length) return [];
  ws.selectedNoteId = ids.at(-1);
  ws.onChange();
  return ids;
}

export async function pasteClipboard(ws, position = {}) {
  if (!ws.clipboard.length) return [];
  return ws.pasteNotes(ws.clipboard, position);
}

/** Import one self-contained clipboard transfer into this workspace with fresh ids. */
export async function importClipboardTransfer(ws, transfer, placement = null, offset = { x: 0, y: 0 }, operationId = null,
  sourceHash = "") {
  if (!ws.page || !transfer) return { ok: false, reason: "unavailable" };
  const intentHash = stableHash({ transfer, placement, offset, pageId: ws.page.id,
    userId: game.user.id, sourceHash });
  const inspectReceipt = () => {
    const inspected = privateStore.inspectWorkspace(ws.page);
    if (!inspected?.ok || !operationId) return null;
    const receipt = inspected.workspace.clipboardReceipts?.[operationId];
    if (!receipt) return null;
    if (receipt.intentHash !== intentHash || receipt.userId !== game.user.id
        || receipt.sourceHash !== sourceHash) {
      return { ok: false, reason: "operation-conflict" };
    }
    const valid = receipt.noteIds.every(id => {
      const card = inspected.workspace.layout.cards?.[id];
      return !!inspected.workspace.notes?.[id] && !!card?.boardId
        && placeNewMember(inspected.workspace.layout.subBoards, card, "cards", card.boardId) === card.boardId;
    }) && receipt.freePinIds.every(id => {
      const pin = inspected.workspace.layout.pins?.[id];
      return !!pin?.boardId && placeNewMember(inspected.workspace.layout.subBoards, pin, "pins", pin.boardId) === pin.boardId;
    }) && (!receipt.hashes || ["notes", "cards", "labels", "pins", "pinLinks"].every(kind =>
      Object.entries(receipt.hashes[kind] ?? {}).every(([id, hash]) =>
        stableHash(kind === "notes" ? inspected.workspace.notes?.[id]
          : inspected.workspace.layout?.[kind]?.[id]) === hash)));
    return valid ? { ok: true, noteIds: receipt.noteIds,
      freePinRefs: receipt.freePinIds.map(id => `p:${id}`), pinIds: receipt.freePinIds,
      replayed: true } : { ok: false, reason: "destination-changed" };
  };
  const existing = inspectReceipt();
  if (existing) return existing;
  try {
    const inspected = privateStore.inspectWorkspace(ws.page);
    if (!inspected?.ok) return { ok: false, reason: "unavailable", noWrite: true };
    importPrivateTransfer(inspected.workspace, transfer, game.user.id, {
      placement, offset, preserveRelative: !!placement
    });
  } catch {
    return { ok: false, reason: "invalid-destination", noWrite: true };
  }
  let result = null;
  const ok = await save(ws, data => {
    if (operationId && data.clipboardReceipts?.[operationId]) return false;
    const before = { notes: new Set(Object.keys(data.notes ?? {})),
      cards: new Set(Object.keys(data.layout?.cards ?? {})),
      labels: new Set(Object.keys(data.layout?.labels ?? {})),
      pins: new Set(Object.keys(data.layout?.pins ?? {})),
      pinLinks: new Set(Object.keys(data.layout?.pinLinks ?? {})) };
    result = importPrivateTransfer(data, transfer, game.user.id, {
      placement, offset, preserveRelative: !!placement
    });
    Object.assign(data, result.workspace);
    if (operationId) {
      const hashes = Object.fromEntries(["notes", "cards", "labels", "pins", "pinLinks"]
        .map(kind => [kind, Object.fromEntries(Object.entries(kind === "notes"
          ? result.workspace.notes : result.workspace.layout[kind])
          .filter(([id]) => !before[kind].has(id))
          .map(([id, value]) => [id, stableHash(value)]))]));
      data.clipboardReceipts ??= {};
      data.clipboardReceipts[operationId] = { intentHash, userId: game.user.id,
        sourceHash,
        noteIds: result.imported.slice(), freePinIds: result.importedFreePins.slice(),
        hashes, at: Date.now() };
    }
  }, { silent: true });
  if (!ok || !result) return inspectReceipt() ?? { ok: false, reason: "rejected" };
  const noteIds = result.imported.slice();
  const freePinRefs = result.importedFreePins.map(id => `p:${id}`);
  if (noteIds.length || freePinRefs.length) {
    ws.selectedNoteId = noteIds.at(-1) ?? null;
    ws.canvas.selectedNoteId = ws.selectedNoteId;
    ws.canvas.selection.setSelection(noteIds, noteIds.length === 1 ? noteIds[0] : null, [], freePinRefs, []);
  }
  ws.onSelectionChange(ws.getSelectedNoteIds());
  ws.onChange();
  return { ok: true, noteIds, freePinRefs, pinIds: result.importedFreePins.slice() };
}

/** Same-canvas move: stable ids and external edges stay; one workspace CAS write. */
export async function moveClipboardSelection(ws, {
  noteIds = [], freePinIds = [], dx = 0, dy = 0, expectation = null
} = {}) {
  if (!ws.page || !ws.workspace) return { ok: false, reason: "unavailable" };
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return { ok: false, reason: "invalid" };
  if (noteIds.some(id => noteLockedByOther(ws, id))) return { ok: false, reason: "locked" };
  let moved = false;
  let stale = false;
  const ok = await save(ws, data => {
    if (expectation && !sameExpectation(privateSourceExpectation(data, noteIds, freePinIds), expectation)) {
      stale = true;
      return;
    }
    const motions = [];
    for (const id of noteIds) {
      const card = data.layout.cards?.[id];
      if (!card || !Number.isFinite(card.x) || !Number.isFinite(card.y)) { stale = true; return; }
      motions.push({ kind: "cards", id, x: card.x + dx, y: card.y + dy,
        expected: { x: card.x, y: card.y, boardId: card.boardId ?? null,
          origin: card.autoSizeOrigin ?? null } });
    }
    for (const id of freePinIds) {
      const pin = data.layout.pins?.[id];
      if (!pin || pin.noteId) { stale = true; return; }
      motions.push({ kind: "pins", id, x: pin.x + dx, y: pin.y + dy,
        expected: { x: pin.x, y: pin.y, boardId: pin.boardId ?? null } });
    }
    const plan = planLayoutMotion(data.layout, motions);
    if (!plan) { stale = true; return; }
    for (const [path, value] of Object.entries(plan.patch)) {
      const keys = path.split(".");
      const last = keys.pop();
      let target = data.layout;
      for (const key of keys) target = target[key];
      target[last] = value;
    }
    moved = true;
  });
  if (!ok || stale || !moved) return { ok: false, reason: stale ? "stale" : "rejected" };
  ws.reloadWorkspace();
  ws.onChange();
  return { ok: true, noteIds: [...noteIds], freePinRefs: freePinIds.map(id => `p:${id}`) };
}

/** Remove a completed cross-canvas Cut's private source as one revision-checked action. */
export async function removeClipboardSelection(ws, {
  noteIds = [], freePinIds = [], expectation = null, operationId = null,
  destinationId = null
} = {}) {
  if (!ws.page || !ws.workspace) return { ok: false, reason: "unavailable" };
  const intentHash = stableHash(expectation);
  const replay = () => {
    if (!operationId) return null;
    const inspected = privateStore.inspectWorkspace(ws.page);
    const receipt = inspected?.ok && inspected.workspace.clipboardReceipts?.[operationId];
    if (!receipt) return null;
    return receipt.kind === "cleanup" && receipt.userId === game.user.id
      && receipt.intentHash === intentHash && receipt.destinationId === destinationId
      && stableHash(receipt.noteIds) === stableHash(noteIds)
      && stableHash(receipt.freePinIds) === stableHash(freePinIds)
      ? { ok: true, replayed: true } : { ok: false, reason: "operation-conflict" };
  };
  const prior = replay();
  if (prior) {
    if (prior.ok) { ws.reloadWorkspace(); ws.onChange(); }
    return prior;
  }
  if (noteIds.some(id => noteLockedByOther(ws, id))) return { ok: false, reason: "locked" };
  let stale = false;
  let removedNotes = 0;
  let removedPins = 0;
  const undoId = foundry.utils.randomID();
  const deletedAt = Date.now();
  const ok = await save(ws, data => {
    if (expectation && !sameExpectation(privateSourceExpectation(data, noteIds, freePinIds), expectation)) {
      stale = true;
      return;
    }
    for (const id of noteIds) {
      const note = data.notes?.[id];
      if (!note) { stale = true; return; }
      data.trash.unshift({ note, card: data.layout.cards?.[id] ?? null, deletedAt, undoId });
      delete data.notes[id];
      delete data.layout.cards?.[id];
      removedNotes += 1;
    }
    const removedRefs = new Set(freePinIds.map(id => `p:${id}`));
    for (const id of freePinIds) {
      const pin = data.layout.pins?.[id];
      if (!pin || pin.noteId) { stale = true; return; }
      delete data.layout.pins[id];
      removedPins += 1;
    }
    if (removedRefs.size) {
      for (const [id, link] of Object.entries(data.layout.pinLinks ?? {})) {
        if (removedRefs.has(link?.source) || removedRefs.has(link?.target)) {
          delete data.layout.pinLinks[id];
        }
      }
      for (const note of Object.values(data.notes ?? {})) {
        if (!Array.isArray(note.links)) continue;
        note.links = note.links.filter(link =>
          !removedRefs.has(link?.sourcePinRef) && !removedRefs.has(link?.targetPinRef))
          .map(link => Array.isArray(link.routeAnchors)
            ? { ...link, routeAnchors: link.routeAnchors.filter(route => !removedRefs.has(route?.pinRef)) }
            : link);
      }
    }
    if (operationId) {
      data.clipboardReceipts ??= {};
      data.clipboardReceipts[operationId] = { kind: "cleanup", intentHash,
        destinationId, userId: game.user.id, noteIds: [...noteIds],
        freePinIds: [...freePinIds], at: Date.now() };
    }
  });
  if (!ok || stale || (!removedNotes && !removedPins)) {
    const recovered = replay();
    if (recovered?.ok) { ws.reloadWorkspace(); ws.onChange(); }
    return recovered ?? { ok: false, reason: stale ? "stale" : "rejected" };
  }
  if (noteIds.includes(ws.selectedNoteId)) ws.selectedNoteId = null;
  ws.canvas.clearSelection();
  ws.reloadWorkspace();
  ws.onChange();
  return { ok: true, removedNotes, removedPins };
}

/** Checkbox click outside editing: one short private lease and one revisioned body save. */
export async function toggleTask(ws, noteId, index) {
  const note = ws.workspace?.notes?.[noteId];
  if (!note) return false;
  const body = toggleTaskListItem(note.body ?? "", index);
  if (typeof body !== "string") return false;
  const reply = await withLease(ws, noteId, (transport, grant) => transport.save({
    noteId,
    lease: grant.lease,
    sequence: 1,
    baseRevision: Number.isInteger(grant.revision) ? grant.revision : note.revision,
    body
  }));
  if (reply?.type === "noteSaveAck") {
    try { ws.reloadWorkspace(); } catch { /* app handles incompatible reload */ }
    return true;
  }
  return false;
}

async function pickCameraArt(ws) {
  if (typeof ws.pickTokenArt !== "function") return null;
  try {
    const picked = await ws.pickTokenArt();
    return typeof picked === "string" && picked.trim() ? picked : null;
  } catch {
    return null;
  }
}

const pendingPrivateImageAdds = new WeakMap();

export function addImageNote(ws, ids) {
  const noteId = Array.isArray(ids) ? ids[0] : ids;
  if (!noteId) return Promise.resolve(false);
  let pending = pendingPrivateImageAdds.get(ws);
  if (!pending) {
    pending = new Map();
    pendingPrivateImageAdds.set(ws, pending);
  }
  if (pending.has(noteId)) return pending.get(noteId);
  const task = performAddImageNote(ws, noteId);
  pending.set(noteId, task);
  const clear = () => {
    if (pending.get(noteId) === task) pending.delete(noteId);
  };
  task.then(clear, clear);
  return task;
}

async function performAddImageNote(ws, noteId) {
  if (ws.editor.isEditing && ws.editor.noteId === noteId) {
    const editor = ws.editor;
    const editorInstance = editor.editor;
    const pageId = ws.page?.id ?? null;
    const coordinator = editor.coordinator;
    const transport = editor.transport;
    const asset = await pickImageAsset({ pick: () => pickCameraArt(ws) });
    if (!asset?.src) return false;
    // Revalidate the exact private editor/page after the asynchronous scene picker.
    if (ws.page?.id !== pageId || ws.editor !== editor || !editor.isEditing
        || editor.noteId !== noteId || editor.editor !== editorInstance
        || editor.coordinator !== coordinator || editor.transport !== transport
        || !editorInstance?.isEditing?.()) return false;
    return editorInstance.insertImageAsset(asset.src) ?? false;
  }
  const pageId = ws.page?.id ?? null;
  if (!ws.page || !ws.workspace?.notes?.[noteId]) return false;
  const asset = await pickImageAsset({ pick: () => pickCameraArt(ws) });
  if (!asset?.src) return false;
  if (ws.page?.id !== pageId || !ws.page || !ws.workspace?.notes?.[noteId]) return false;
  let attempted = false;
  let saved = false;
  await withLease(ws, noteId, async (transport, grant) => {
    if (ws.page?.id !== pageId) return;
    const current = ws.workspace?.notes?.[noteId];
    const body = typeof grant?.body === "string"
      ? grant.body
      : (typeof current?.body === "string" ? current.body : "");
    const selectedLayout = (grant?.layout ?? current?.layout) === "profile" ? "profile" : "plain";
    const template = normalizeTemplateMeta(grant?.template ?? current?.template ?? null);
    // The grant's fresh body/revision prevent stale-overwriting text typed or saved while
    // the picker was open; existing text, images, captions and layouts are preserved.
    const insertion = imageInsertionForBody(body, asset.markdown, {
      selectedLayout, template
    });
    if (!insertion || insertion.body === body) return;
    attempted = true;
    const reply = await transport.save({
      noteId,
      sequence: 1,
      baseRevision: Number.isInteger(grant?.revision)
        ? grant.revision : (current?.revision ?? 0),
      body: insertion.body,
      template
    });
    saved = reply?.type === "noteSaveAck";
  }, { checkpoint: false });
  if (saved) {
    ws.reloadWorkspace();
    ws.onChange();
  } else if (attempted) {
    ui.notifications?.warn(t("JN.Editor.Status.SaveFailed"));
  }
  return saved;
}
