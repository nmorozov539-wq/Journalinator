/**
 * Private workspace layout actions: card move/resize/auto-size plus labels and legacy stamps.
 * All mutations go through `save` (the one private CAS model); geometry is shared with the
 * shared board through `board/geometry`, `board/labels` and `sizing/geometry`.
 */
import { cardBox as sharedCardBox } from "../../board/geometry.mjs";
import {
  clampLabelCoordinate, clampLabelSize, MAX_LABEL_TEXT, planLabelPatch
} from "../../board/labels.mjs";
import { hasOwnEntry, isSafeLabelId, isSafeTargetId, own } from "../../board/keys.mjs";
import { getLayout } from "../../layouts/registry.mjs";
import { cardPinOrigin } from "../../sizing/geometry.mjs";
import { attachedStampIds, DEFAULT_STAMP_CORNER, isStampCorner, STAMP_COLORS, stampUrl } from "../../stamps.mjs";
import { t } from "../../i18n.mjs";
import { save, anyNoteLockedByOther, pageOf } from "./persistence.mjs";
import {validLayerEntries} from '../../card-layers.mjs';
import { planLayoutMotion, placeNewMember, resolvePlacement } from '../../visual-boards.mjs';
import { privateStore } from '../../store/private-store.mjs';

export function layoutMotion(ws, motions) {
  if (privateStore.assignmentProblem(pageOf(ws), game.user?.id)) return false;
  const preview = planLayoutMotion(ws.workspace?.layout, motions);
  if (!preview || anyNoteLockedByOther(ws, preview.noteIds)) return false;
  return save(ws, data => {
    if (privateStore.assignmentProblem(pageOf(ws), game.user?.id)) return false;
    const plan = planLayoutMotion(data.layout, motions);
    if (!plan || anyNoteLockedByOther(ws, plan.noteIds)
        || plan.noteIds.some(id => !data.notes?.[id])) return false;
    for (const [path, value] of Object.entries(plan.patch)) {
      const [, id, field] = path.split('.');
      data.layout[path.split('.')[0]][id][field] = value;
    }
  });
}

export function setCardLayers(ws,entries) {
  if(!validLayerEntries(entries)||entries.some(e=>!ws.workspace?.notes?.[e.noteId]||!ws.workspace?.layout?.cards?.[e.noteId])
      ||anyNoteLockedByOther(ws,entries.map(e=>e.noteId)))return false;
  return save(ws,data=>{
    if(entries.some(e=>!data.notes[e.noteId]||!data.layout.cards[e.noteId]))return false;
    for(const entry of entries)data.layout.cards[entry.noteId].layer=entry.layer;
  });
}

const { DialogV2 } = foundry.applications.api;
const esc = text => foundry.utils.escapeHTML(String(text ?? ""));

/** Private stamps store one of the six canonical ink colours; anything else is rejected. */
function privateStampColor(value, fallback = STAMP_COLORS.red) {
  if (value === undefined || value === null || value === "") return fallback;
  return Object.values(STAMP_COLORS).includes(value) ? value : null;
}

/**
 * Private label ink is deliberately stricter than the shared board: only the canonical stamp
 * palette is stored, and an explicit empty value clears the colour. Shared labels additionally
 * accept simple CSS colour names and hex colours, then trim/lowercase them.
 */
function privateLabelColor(value) {
  if (value === undefined || value === null || typeof value !== "string") return null;
  return privateStampColor(value, "");
}

function clamp(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.round(number))) : fallback;
}

export function box(ws, card, note) {
  const definition = getLayout(note?.layout);
  return sharedCardBox(card, {
    width: definition.widths[definition.widths.length - 1],
    height: definition.minHeight
  });
}

/** Auto clears manual overrides; the stable origin is the rotated main-pin world point. */
export async function autoSizeNotes(ws, ids) {
  const targets = (Array.isArray(ids) ? ids : []).filter(id => ws.workspace?.layout?.cards?.[id]);
  if (!targets.length) return false;
  if (anyNoteLockedByOther(ws, targets)) {
    ui.notifications?.warn(t("JN.Lock.LockedAction"));
    return false;
  }
  return save(ws, data => {
    for (const noteId of targets) {
      const card = data.layout.cards[noteId];
      if (!card) continue;
      const origin = cardPinOrigin(card);
      card.sizing = { mode: "auto", width: null, minHeight: null };
      card.autoSizeOrigin = origin;
    }
  });
}

export function moveCard(ws, id, x, y) {
  const card = ws.workspace?.layout?.cards?.[id];
  if (!card || !Number.isFinite(x) || !Number.isFinite(y)) return false;
  if (anyNoteLockedByOther(ws, [id])) {
    ui.notifications?.warn(t("JN.Lock.LockedAction"));
    return false;
  }
  return save(ws, data => {
    const target = data.layout.cards[id];
    if (!target) return;
    const dx = x - (target.x ?? 0);
    const dy = y - (target.y ?? 0);
    const origin = cardPinOrigin(target);
    target.x = x;
    target.y = y;
    target.autoSizeOrigin = { x: origin.x + dx, y: origin.y + dy };
  });
}

export function moveCards(ws, moves) {
  if (!Array.isArray(moves) || !moves.length) return false;
  const targets = moves.map(move => move?.noteId).filter(Boolean);
  if (anyNoteLockedByOther(ws, targets)) {
    ui.notifications?.warn(t("JN.Lock.LockedAction"));
    return false;
  }
  return save(ws, data => {
    for (const move of moves) {
      const target = data.layout.cards[move?.noteId];
      if (!target || !Number.isFinite(move.x) || !Number.isFinite(move.y)) continue;
      const dx = move.x - (target.x ?? 0);
      const dy = move.y - (target.y ?? 0);
      const origin = cardPinOrigin(target);
      target.x = move.x;
      target.y = move.y;
      target.autoSizeOrigin = { x: origin.x + dx, y: origin.y + dy };
    }
  });
}

/** Resize enters manual sizing; automatic origin is retained for a later Auto toggle. */
export function resizeCard(ws, id, width, height) {
  if (!ws.workspace?.layout?.cards?.[id]) return false;
  if (anyNoteLockedByOther(ws, [id])) {
    ui.notifications?.warn(t("JN.Lock.LockedAction"));
    return false;
  }
  return save(ws, data => {
    const card = data.layout.cards[id];
    if (!card) return;
    card.autoSizeOrigin = cardPinOrigin(card);
    card.sizing = {
      mode: "manual",
      width: clamp(width, 160, 800, 300),
      minHeight: clamp(height, 80, 1600, 120)
    };
  });
}

/** Create a free private label; the canvas opens the text editor on double-click. */
export async function addLabel(ws, { x = 0, y = 0, text = null, size = 14, color = "" } = {}) {
  if (!ws.page || !ws.workspace) return false;
  const left = clampLabelCoordinate(x);
  const top = clampLabelCoordinate(y);
  if (left === null || top === null) return false;
  if (text !== null && typeof text !== "string") return false;
  if (!Number.isFinite(size)) return false;
  if (color === undefined || color === null) color = "";
  if (typeof color !== "string") return false;
  const ink = color === "" ? "" : privateStampColor(color, "");
  if (ink === null) return false;
  let labelId = foundry.utils.randomID();
  while (hasOwnEntry(ws.workspace.layout?.labels, labelId)) labelId += "x";
  if (!isSafeLabelId(labelId)) return false;
  const ok = await save(ws, data => {
    if (!data.layout.labels || typeof data.layout.labels !== "object") data.layout.labels = {};
    const boardId = placeNewMember(data.layout.subBoards, { x: left, y: top }, "labels");
    if (!boardId) throw new Error(t("JN.Board.ChooseDestination"));
    data.layout.labels[labelId] = {
      text: (text ?? t("JN.Label.Default")).slice(0, MAX_LABEL_TEXT),
      x: left,
      y: top,
      size: clampLabelSize(size),
      color: ink,
      stamp: "",
      noteId: "",
      boardId,
      corner: DEFAULT_STAMP_CORNER
    };
  });
  return ok;
}

/** Move, retitle, resize or recolour one private label with the same bounds as shared. */
export async function updateLabel(ws, id, fields = {}) {
  if (!isSafeLabelId(id) || !hasOwnEntry(ws.workspace?.layout?.labels, id)) return false;
  if (!fields || typeof fields !== "object") return false;
  // Private coordinates keep their historical Number(...) coercion; colour stays canonical-only.
  const patch = planLabelPatch(fields, {
    normalizeCoordinate: clampLabelCoordinate,
    normalizeColor: privateLabelColor,
    validateCorner: isStampCorner
  });
  if (!patch) return false;
  let applied = false;
  const ok = await save(ws, data => {
    const target = own(data.layout.labels, id);
    if (!target) return;
    if (!target.noteId && (Object.hasOwn(patch, "x") || Object.hasOwn(patch, "y"))) {
      const boardId = resolvePlacement(data.layout.subBoards,
        { x: patch.x ?? target.x, y: patch.y ?? target.y }, target.boardId, fields.boardId);
      if (!boardId) throw new Error(t("JN.Board.ChooseDestination"));
      patch.boardId = boardId;
    }
    Object.assign(target, patch);
    applied = true;
  });
  return ok && applied;
}

/** Prompt for one label's text. An empty result removes the label, like the shared board. */
export async function editLabel(ws, id) {
  if (!isSafeLabelId(id) || !hasOwnEntry(ws.workspace?.layout?.labels, id)) return false;
  const label = own(ws.workspace.layout.labels, id);
  const value = await DialogV2.prompt({
    window: { title: t("JN.Label.Edit") },
    modal: true,
    content: `<input type="text" name="value" autofocus maxlength="${MAX_LABEL_TEXT}" value="${esc(label.text ?? "")}">`,
    render: (_event, dialog) => {
      const input = dialog.element.querySelector('input[name="value"]');
      input?.focus();
      input?.select();
    },
    ok: {
      label: t("JN.Common.OK"),
      callback: (_event, button) => button.form.elements.value.value.trim()
    },
    rejectClose: false
  }).catch(() => null);
  if (value === null || value === undefined) return false;
  if (value === "") return ws.removeLabel(id);
  return ws.updateLabel(id, { text: value });
}

/** Attach (or restyle) the one legacy stamp for a private note. */
export async function attachStamp(ws, noteId, stamp, color = null, corner = null) {
  if (!ws.page || !isSafeTargetId(noteId)
      || !hasOwnEntry(ws.workspace?.notes, noteId)) return false;
  if (!stampUrl(stamp)) return false;
  if (corner !== null && !isStampCorner(corner)) return false;
  const ink = privateStampColor(color);
  if (ink === null) return false;
  let applied = false;
  let appliedId = null;
  const ok = await save(ws, data => {
    if (!data.layout.labels || typeof data.layout.labels !== "object") data.layout.labels = {};
    const target = data.layout.labels;
    const existing = attachedStampIds(target, noteId)
      .filter(id => isSafeLabelId(id) && hasOwnEntry(target, id));
    const keepId = existing[0] ?? foundry.utils.randomID();
    if (!isSafeLabelId(keepId)) return;
    for (const duplicate of existing.slice(1)) delete target[duplicate];
    const previous = own(target, keepId);
    target[keepId] = {
      ...(previous ?? {}),
      text: "",
      x: Number.isFinite(previous?.x) ? previous.x : 0,
      y: Number.isFinite(previous?.y) ? previous.y : 0,
      size: clampLabelSize(previous?.size, 14),
      color: ink,
      stamp,
      noteId,
      corner: isStampCorner(corner) ? corner
        : (isStampCorner(previous?.corner) ? previous.corner : DEFAULT_STAMP_CORNER)
    };
    applied = true;
    appliedId = keepId;
  });
  return ok && applied && isSafeLabelId(appliedId);
}

/** Remove a private layout label; attached legacy stamps clear with their note. */
export async function removeLabel(ws, id) {
  if (!isSafeLabelId(id) || !hasOwnEntry(ws.workspace?.layout?.labels, id)) return false;
  const label = own(ws.workspace.layout.labels, id);
  return save(ws, data => {
    const ids = label.noteId && stampUrl(label.stamp)
      ? attachedStampIds(data.layout.labels ?? {}, label.noteId).filter(isSafeLabelId) : [id];
    for (const removeId of ids) delete data.layout.labels[removeId];
  });
}
