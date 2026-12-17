import {
  DEFAULT_STAMP_CORNER, attachedStampIds, isStampCorner, stampUrl
} from "../../stamps.mjs";
import {
  MAX_LABEL_TEXT_LENGTH, clampLabelCoordinate, clampLabelSize, planLabelPatch,
  sanitizeLabelColor
} from "../../board/labels.mjs";
import { hasOwnEntry, isSafeLabelId, own } from "../../board/keys.mjs";
import { DOCUMENT_ID_RE, MODULE_ID, layoutPage, unlockedOrReject } from "../core.mjs";
import { notifyUser } from "../transport.mjs";
import { t } from "../../i18n.mjs";
import { placeNewMember, resolvePlacement } from "../../visual-boards.mjs";

export async function handleAddLabel(shared, message, senderUserId) {
      const layout = layoutPage(shared);
      const stamp = message.stamp ?? "";
      if (!layout) {
        if (stamp) notifyUser(senderUserId, t("JN.Stamp.SaveFailed"));
        return;
      }
      const noteId = message.noteId ?? "";
      if (stamp !== "" && !stampUrl(stamp)) return;
      if (noteId !== "") {
        if (!stamp || typeof noteId !== "string" || !DOCUMENT_ID_RE.test(noteId)) return;
        const note = shared.pages.get(noteId);
        if (!note || note.type !== `${MODULE_ID}.note` || note.system.deleted) return;
        if (!unlockedOrReject(noteId, senderUserId)) return;
      }
      if (message.text !== undefined && typeof message.text !== "string") return;
      const text = stamp ? "" : (message.text ?? t("JN.Label.Default")).slice(0, MAX_LABEL_TEXT_LENGTH);
      const x = message.x === undefined ? 0 : message.x;
      const y = message.y === undefined ? 0 : message.y;
      const size = message.size === undefined ? 14 : message.size;
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(size)) return;
      const color = sanitizeLabelColor(message.color);
      if (color === null) return;
      const [existingRaw, ...duplicateRaw] = attachedStampIds(layout.system.labels, noteId);
      const existingId = isSafeLabelId(existingRaw) ? existingRaw : null;
      const duplicates = duplicateRaw.filter(isSafeLabelId);
      if (message.corner !== undefined && (!noteId || !isStampCorner(message.corner))) return;
      const boardId = noteId ? null : placeNewMember(layout.system.subBoards,
        { x: clampLabelCoordinate(x), y: clampLabelCoordinate(y) }, "labels", message.boardId);
      if (!noteId && !boardId) return;
      const corner = existingId ? (own(layout.system.labels, existingId)?.corner ?? DEFAULT_STAMP_CORNER)
        : DEFAULT_STAMP_CORNER;
      const labelId = existingId ?? foundry.utils.randomID();
      await layout.update({
        ...Object.fromEntries(duplicates.map(id => [`system.labels.-=${id}`, null])),
        [`system.labels.${labelId}`]: {
          text,
          x: clampLabelCoordinate(x),
          y: clampLabelCoordinate(y),
          size: clampLabelSize(size),
          color,
          stamp,
          noteId,
          ...(boardId ? { boardId } : {}),
          ...(noteId ? { corner } : {})
        }
      }).catch(error => {
        if (stamp) notifyUser(senderUserId, t("JN.Stamp.SaveFailed"));
        throw error;
      });
      if (stamp && own(layout.system.labels, labelId)?.stamp !== stamp) {
        notifyUser(senderUserId, t("JN.Stamp.SaveFailed"));
      }
      return;
}

export async function handleUpdateLabel(shared, message, senderUserId) {
      const layout = layoutPage(shared);
      if (!layout) return;
      if (!isSafeLabelId(message.labelId) || !hasOwnEntry(layout.system.labels, message.labelId)) return;
      const label = own(layout.system.labels, message.labelId);
      if (label.noteId && !unlockedOrReject(label.noteId, senderUserId)) return;
      const patch = planLabelPatch(message, {
        validateCorner: corner =>
          !!label.noteId && !!stampUrl(label.stamp) && isStampCorner(corner)
      });
      if (!patch) return;
      if (!label.noteId && (Object.hasOwn(patch, "x") || Object.hasOwn(patch, "y"))) {
        const boardId = resolvePlacement(layout.system.subBoards,
          { x: patch.x ?? label.x, y: patch.y ?? label.y }, label.boardId, message.boardId);
        if (!boardId) return;
        patch.boardId = boardId;
      }
      const updates = Object.fromEntries(Object.entries(patch)
        .map(([field, value]) => [`system.labels.${message.labelId}.${field}`, value]));
      await layout.update(updates);
      return;
}

export async function handleRemoveLabel(shared, message, senderUserId) {
      const layout = layoutPage(shared);
      if (!layout) return;
      if (!isSafeLabelId(message.labelId) || !hasOwnEntry(layout.system.labels, message.labelId)) return;
      const label = own(layout.system.labels, message.labelId);
      if (label.noteId && !unlockedOrReject(label.noteId, senderUserId)) return;
      const ids = label.noteId && stampUrl(label.stamp)
        ? attachedStampIds(layout.system.labels, label.noteId).filter(isSafeLabelId)
        : [message.labelId];
      await layout.update(Object.fromEntries(ids.map(id => [`system.labels.-=${id}`, null])));
      return;
}
