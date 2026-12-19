/**
 * Shared provisional restore-destination control for the shared and private trash dialogs.
 *
 * Boards and their names are owner-editable data, so only locally valid named boards are
 * offered and every rendered id/name is escaped. A selected non-default value always produces
 * an explicit destination; it is never silently treated as the default original-board option.
 */
import { t } from "../i18n.mjs";
import { isRestorePlacementFailure } from "../board/restore-placement.mjs";
import { boardIdValid, validBoard, validBoardName } from "../visual-boards.mjs";

export const RESTORE_DESTINATION_LABEL_CLASS = "jn-trash-restore-to";
export const RESTORE_DESTINATION_SELECT_CLASS = "jn-trash-destination";

function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function escapeHTML(value) {
  const escape = globalThis.foundry?.utils?.escapeHTML;
  if (typeof escape === "function") return escape(String(value ?? ""));
  return String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}

/** Valid, named local boards sorted by name; duplicate names append the project ID prefix. */
export function restoreBoardChoices(subBoards) {
  if (!isRecord(subBoards)) return [];
  const choices = [];
  for (const [id, board] of Object.entries(subBoards)) {
    if (!boardIdValid(id) || !validBoard(board) || !validBoardName(board.name)) continue;
    const name = board.name.trim();
    choices.push({
      id,
      name,
      center: { x: board.x + board.width / 2, y: board.y + board.height / 2 }
    });
  }
  const nameCounts = new Map();
  for (const choice of choices) nameCounts.set(choice.name, (nameCounts.get(choice.name) ?? 0) + 1);
  return choices
    .map(choice => ({
      ...choice,
      label: choice.name
        + ((nameCounts.get(choice.name) ?? 0) > 1 ? ` · ${choice.id.slice(0, 6)}` : "")
    }))
    .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
}

/**
 * Build one labeled select for a trash dialog. `destinationFor` resolves the selected value
 * against the rendered option snapshot (so a stale selection stays explicit) while preferring
 * the current geometry of that same board when it still exists.
 */
export function createRestoreDestinationControl(subBoards, {
  translate = t,
  escape = escapeHTML
} = {}) {
  const renderedChoices = restoreBoardChoices(subBoards);
  const renderedById = new Map(renderedChoices.map(choice => [choice.id, choice]));
  const label = escape(translate("JN.Trash.RestoreTo"));
  const options = renderedChoices.map(choice =>
    `<option value="${escape(choice.id)}">${escape(choice.label)}</option>`).join("");
  const markup = `<label class="${RESTORE_DESTINATION_LABEL_CLASS}">
      <span>${label}</span>
      <select class="${RESTORE_DESTINATION_SELECT_CLASS}" name="trashRestoreDestination" aria-label="${label}">
        <option value="">${escape(translate("JN.Trash.OriginalBoard"))}</option>${options}
      </select>
    </label>`;
  return {
    choices: renderedChoices,
    markup,
    destinationFor(value, currentSubBoards = subBoards) {
      if (value === undefined || value === null || value === "") return null;
      const boardId = String(value);
      if (!renderedById.has(boardId)) {
        return { destination: { boardId, point: { x: Number.NaN, y: Number.NaN } } };
      }
      const current = restoreBoardChoices(currentSubBoards).find(choice => choice.id === boardId);
      const source = current ?? renderedById.get(boardId);
      return {
        destination: {
          boardId,
          point: { x: source.center.x, y: source.center.y }
        }
      };
    }
  };
}

/** Dialog-only failure notice; unrelated permission/storage failures return null. */
export function restoreFailureNoticeKey(reason, subBoards) {
  if (!isRestorePlacementFailure(reason) || reason === "conflict") return null;
  return restoreBoardChoices(subBoards).length > 0
    ? "JN.Trash.ChooseBoard" : "JN.Trash.NoBoard";
}
