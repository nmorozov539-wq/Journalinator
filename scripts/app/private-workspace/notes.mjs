/**
 * Private workspace note flows: creation, metadata, task toggles, image/template insertion,
 * copy/paste, delete/trash/undo/restore and permanent trash cleanup.
 *
 * All writes use the shared `save` CAS seam; trash undo keeps its entry until persistence
 * succeeds and permanent deletion removes the dependent private graph and history.
 */
import { undoPinMerge } from "./pins.mjs";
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
import { save, waitForWrites } from "./persistence.mjs";
import { withLease } from "./appearance.mjs";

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
    x, y, appearance: resolved.appearance ?? null
  });
}

export async function createFromEntry(ws, entry, { x = 0, y = 0, appearance = null, bodyOverride = null } = {}) {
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
    focus: seed.focus,
    appearance
  });
}

export async function createFromTemplate(ws, templateId, { x = 0, y = 0 } = {}) {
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
  x = 0, y = 0, focus = "body-start", appearance = null
}) {
  const cards = ws.workspace?.layout?.cards ?? {};
  const notes = ws.workspace?.notes ?? {};
  let note;
  let card;
  try {
    const creationAppearance = appearance === null
      ? validatedCreationAppearance(ws.resolveNoteCreationAppearance?.() ?? null)
      : validatedCreationAppearance(appearance);
    ({ note, card } = privateStore.makeNote({
      body, layout, skin, template, creationTypeId, appearance: creationAppearance, x, y, cards, notes
    }));
  } catch {
    ui.notifications?.warn(t("JN.Creation.Failed"));
    return null;
  }
  const ok = await save(ws, data => {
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

export async function deleteNotes(ws, ids) {
  const noteIds = ids.filter(id => ws.workspace?.notes?.[id]);
  if (!noteIds.length) return false;
  const undoId = foundry.utils.randomID();
  const deletedAt = Date.now();
  let pushed = null;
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
    if (deleted > 0) {
      pushed = { noteIds, undoId };
      ws.history.push(pushed);
    }
  });
  if (!ok) {
    if (pushed) ws.history = ws.history.filter(entry => entry !== pushed);
    return false;
  }
  if (pushed) {
    while (ws.history.length > 20) ws.history.shift();
  } else {
    return false;
  }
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
  if (noteIds.length > 1) {
    if (ws.deleteConfirmPending) return;
    ws.deleteConfirmPending = true;
    let confirmed;
    try {
      confirmed = await DialogV2.confirm({
        window: { title: t("JN.Delete.ConfirmTitle") },
        content: `<p>${t("JN.Delete.ConfirmMultiplePrivate", { count: noteIds.length })}</p>`
      });
    } finally {
      ws.deleteConfirmPending = false;
    }
    if (!confirmed) return;
  }
  const undoId = foundry.utils.randomID();
  const deletedAt = Date.now();
  let pushed = null;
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
    if (deleted > 0) {
      pushed = { noteIds, undoId };
      ws.history.push(pushed);
    }
  });
  if (!ok) {
    if (pushed) ws.history = ws.history.filter(entry => entry !== pushed);
    return;
  }
  if (pushed) while (ws.history.length > 20) ws.history.shift();
  if (noteIds.includes(ws.selectedNoteId)) ws.selectedNoteId = null;
  ws.canvas.clearSelection();
  if (deleted) ui.notifications?.info(t("JN.Delete.Notice", { count: deleted }));
  ws.onChange();
}

export function undo(ws) {
  const run = ws.undoTail.then(() => undoNow(ws), () => undoNow(ws));
  ws.undoTail = run.then(() => undefined, () => undefined);
  return run;
}

async function undoNow(ws) {
  // Wait for any in-flight delete/write so the delete's undo entry is already recorded.
  await waitForWrites(ws);
  const deletion = ws.history.at(-1);
  if (!deletion) return false;
  if (deletion.kind === "pinMerge") return undoPinMerge(ws, deletion);
  let restored = 0;
  const ok = await save(ws, data => {
    const keep = [];
    for (const entry of data.trash) {
      if (entry.undoId !== deletion.undoId) { keep.push(entry); continue; }
      data.notes[entry.note.id] = entry.note;
      if (entry.card) data.layout.cards[entry.note.id] = entry.card;
      restored += 1;
    }
    data.trash = keep;
  });
  // Consume the undo entry only after persistence succeeds and actually restored something.
  if (ok && restored > 0 && ws.history.at(-1) === deletion) ws.history.pop();
  ws.onChange();
  return ok && restored > 0;
}

export async function restoreTrash(ws, key) {
  const restoredUndoIds = new Set();
  const ok = await save(ws, data => {
    const keep = [];
    for (const entry of data.trash) {
      const matches = entry.undoId === key || (!entry.undoId && entry.note?.id === key);
      if (key && !matches) { keep.push(entry); continue; }
      data.notes[entry.note.id] = entry.note;
      if (entry.card) data.layout.cards[entry.note.id] = entry.card;
      if (entry.undoId) restoredUndoIds.add(entry.undoId);
    }
    data.trash = keep;
  });
  if (ok && restoredUndoIds.size) {
    ws.history = ws.history.filter(entry => !restoredUndoIds.has(entry.undoId));
  }
  ws.onChange();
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
    const result = deletePrivateHistory(data, [...noteIds]);
    data.history = result.workspace.history;
  });
  ws.onChange();
}

export async function openTrash(ws) {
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
  await DialogV2.wait({
    window: { title: t("JN.Trash.Title") },
    content: `<label class="jn-trash-search-wrap">
          <input type="search" class="jn-trash-search" autocomplete="off"
            aria-label="${esc(t("JN.Trash.SearchLabel"))}" placeholder="${esc(t("JN.Trash.Search"))}">
        </label>
        <div class="jn-trash-results" role="region" aria-live="polite" aria-label="${esc(t("JN.Trash.Title"))}"></div>` +
      (groups.length ? `<button type="button" class="jn-trash-empty">${t("JN.Trash.EmptyButton")}</button>` : ""),
    buttons: [{ action: "close", label: t("JN.Common.Close"), default: true }],
    rejectClose: false,
    render: (event, dialog) => {
      const root = dialog.element;
      const input = root.querySelector(".jn-trash-search");
      const results = root.querySelector(".jn-trash-results");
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
            await ws.restoreTrash(button.dataset.id);
            dialog.close();
          });
        });
      };
      input?.addEventListener("input", () => paint(input.value));
      paint("");
      root.querySelector(".jn-trash-empty")?.addEventListener("click", async () => {
        const confirmed = await DialogV2.confirm({
          window: { title: t("JN.Trash.EmptyConfirmTitle") },
          content: `<p>${t("JN.Trash.EmptyConfirm")}</p>`
        });
        if (confirmed) await ws.emptyTrash();
        dialog.close();
      });
    }
  });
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
        notes: data.notes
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

export async function addImageNote(ws, ids) {
  const noteId = Array.isArray(ids) ? ids[0] : ids;
  if (!noteId) return false;
  if (ws.editor.isEditing && ws.editor.noteId === noteId) {
    const asset = await pickImageAsset();
    if (!asset) return false;
    return ws.editor.editor?.insertImageAsset(asset.src) ?? false;
  }
  const note = ws.workspace?.notes?.[noteId];
  if (!note || !ws.page) return false;
  const selectedLayout = note.layout === "profile" ? "profile" : "plain";
  const template = note.template ?? null;
  const asset = await pickImageAsset();
  if (!asset?.src) return false;
  const insertion = imageInsertionForBody(note.body, asset.markdown, {
    selectedLayout, template
  });
  if (!insertion || insertion.body === note.body) return false;
  let saved = false;
  await withLease(ws, noteId, async (transport, grant) => {
    const reply = await transport.save({
      noteId,
      sequence: 1,
      baseRevision: Number.isInteger(grant?.revision) ? grant.revision : note.revision,
      body: insertion.body,
      template
    });
    saved = reply?.type === "noteSaveAck";
  }, { checkpoint: false });
  if (saved) {
    ws.reloadWorkspace();
    ws.onChange();
  } else {
    ui.notifications?.warn(t("JN.Editor.Status.SaveFailed"));
  }
  return saved;
}
