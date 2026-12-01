/**
 * Status-copy and status-action policy for the shared note editor.
 *
 * This module decides which localized message and which existing action buttons a session
 * state shows, and whether the source surface is read-only. It is pure: it returns keys and
 * action ids, so the editor keeps owning translation, DOM writes and button callbacks.
 */

export const STATUS_KEYS = {
  opening: "JN.Editor.Status.Opening",
  saved: "JN.Editor.Status.Saved",
  saving: "JN.Editor.Status.Saving",
  offline: "JN.Editor.Status.Offline",
  offlineSaved: "JN.Editor.Status.OfflineSaved",
  storageUnavailable: "JN.Editor.Status.StorageUnavailable",
  saveFailed: "JN.Editor.Status.SaveFailed",
  gmEnded: "JN.Editor.Status.GmEnded",
  leaseLost: "JN.Editor.Status.LeaseLost",
  locked: "JN.Editor.Status.Locked",
  conflictChanged: "JN.Editor.Status.ConflictChanged"
};

const TERMINAL_STATES = new Set(["closed", "disposed"]);
const READ_ONLY_STATES = new Set([
  "acquiring", "denied", "forced", "leaseLost", "closed", "disposed"
]);

/**
 * @param {Object} options
 * @param {string} [options.state]
 * @param {Object|null} [options.status] Session status object (`dirty`, `savedLocally`, `draftError`).
 * @param {boolean} [options.storageUnavailable]
 * @returns {{labelKey: string|null, visualState: string, actionIds: string[], readOnly: boolean}}
 */
export function statusPresentation({ state = "idle", status = null, storageUnavailable = false } = {}) {
  let labelKey = null;
  let visualState = state;
  let actionIds = [];

  if (state === "acquiring") {
    labelKey = STATUS_KEYS.opening;
  } else if (TERMINAL_STATES.has(state) || state === "idle") {
    labelKey = null;
  } else if (storageUnavailable) {
    labelKey = STATUS_KEYS.storageUnavailable;
    visualState = "storageUnavailable";
    actionIds = ["copy"];
  } else if (state === "forced") {
    labelKey = STATUS_KEYS.gmEnded;
    actionIds = ["close", "copy"];
  } else if (state === "leaseLost") {
    labelKey = STATUS_KEYS.leaseLost;
    actionIds = ["close", "copy"];
  } else if (state === "denied") {
    labelKey = STATUS_KEYS.locked;
    actionIds = ["close", "copy"];
  } else if (state === "offline") {
    labelKey = status?.savedLocally ? STATUS_KEYS.offlineSaved : STATUS_KEYS.offline;
    actionIds = ["close", "copy"];
  } else if (state === "rejected" || state === "conflict") {
    // A server rejection is not a storage failure. Only claim the storage-unavailable
    // copy when the recovery write itself failed; otherwise the draft (if any) is on
    // this device and Retry/Copy stay available. `status.error` keeps the reason.
    const persistenceFailed = storageUnavailable || status?.draftError === "unavailable";
    if (persistenceFailed) {
      labelKey = STATUS_KEYS.storageUnavailable;
      visualState = "storageUnavailable";
      actionIds = ["copy"];
    } else {
      labelKey = STATUS_KEYS.saveFailed;
      actionIds = ["retry", "copy"];
    }
  } else if (state === "saving" || status?.dirty) {
    labelKey = STATUS_KEYS.saving;
  } else if (state === "editing") {
    labelKey = STATUS_KEYS.saved;
  } else {
    labelKey = STATUS_KEYS.saveFailed;
    actionIds = status?.savedLocally ? ["retry", "copy"] : ["copy"];
  }

  return {
    labelKey,
    visualState,
    actionIds,
    readOnly: READ_ONLY_STATES.has(state)
  };
}
