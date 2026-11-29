/**
 * Editor status chrome.
 *
 * R4 removed the floating horizontal note toolbar, the Profile helper and the untitled
 * add-title ghost. Selected-note controls are the canvas right-side column
 * (`scripts/app/selection-bar.mjs`). This module now only builds the compact writer /
 * autosave status row that sits outside the paper.
 */

function button({ className, label, action }) {
  const element = document.createElement("button");
  element.type = "button";
  element.className = className;
  element.dataset.action = action;
  element.textContent = label;
  // Keeping the caret/selection in the textarea is required even though the button itself
  // still receives click and keyboard activation.
  element.addEventListener("mousedown", event => event.preventDefault());
  return element;
}

/**
 * Secondary row: writer identity on the left, autosave status/actions on the right.
 */
export function createSecondaryRow({ t }) {
  const element = document.createElement("div");
  element.className = "jn-editor-subrow";

  const writer = document.createElement("span");
  writer.className = "jn-editor-writer";
  writer.textContent = t("JN.Editor.EditingYou");

  const status = document.createElement("span");
  status.className = "jn-editor-status";
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const text = document.createElement("span");
  text.className = "jn-editor-status-text";
  const actions = document.createElement("span");
  actions.className = "jn-editor-status-actions";
  status.append(text, actions);

  element.append(writer, status);

  return {
    element,
    statusElement: status,
    setStatus({ text: label, state = "idle", actions: buttons = [] } = {}) {
      status.dataset.state = state;
      // Routine Saved/Saving churn is intentionally not announced; failures, lock changes
      // and terminal states are the only status messages screen readers should receive.
      const announce = ["saveFailed", "storageUnavailable", "rejected", "forced", "leaseLost", "denied"]
        .includes(state);
      status.setAttribute("aria-live", announce ? "polite" : "off");
      text.textContent = label ?? "";
      actions.replaceChildren();
      for (const entry of buttons) {
        const control = button({
          className: "jn-editor-status-action",
          label: entry.label,
          action: entry.id
        });
        control.dataset.action = entry.id;
        control.addEventListener("click", () => entry.onClick?.());
        actions.appendChild(control);
      }
    }
  };
}
