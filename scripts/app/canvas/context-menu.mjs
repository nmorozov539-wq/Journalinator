/**
 * Canvas context menu controller.
 *
 * Owns the note/label/stamp context menu markup, positioning, action semantics and the legacy
 * stamp colour/corner/artwork flow. The board double-click menu stays with the input controller
 * because it is gesture orchestration. It reads the host's public canvas state (`contextMenu`,
 * `root`, `layout`, `cardEls`, `readOnly`, `callbacks`, `viewport`) and calls documented seams:
 *
 *   host._warnReadOnly()                 read-only prompt
 *   host._openContextMenu(x, y, opts)    reopen as the stamp picker (card-stamp action)
 *   host.stamps.*                        stamp resolution/markup/write helpers
 */
import { t } from "../../i18n.mjs";
import { amberInkFilter } from "../../appearance/render/amber-art.mjs";
import {
  DEFAULT_STAMP_CORNER, isStampCorner, STAMP_COLORS, STAMP_CORNERS, STAMP_IDS, stampUrl
} from "../../stamps.mjs";
import { setExpanded } from "../ui-primitives.mjs";

export function createContextMenuController(host) {
  function closeContextMenu() {
    const noteId = host.contextMenu.dataset.noteId;
    if (noteId) host.stamps.cancelStampPreview?.(noteId);
    host.rightInspector?.release("stamp");
    if (host.contextMenu.classList.contains("jn-stamp-panel")) {
      setExpanded(host.selectionBar.element.querySelector('[data-action="stamp"]'), false);
    }
    host.contextMenu.style.display = "none";
    host.contextMenu.innerHTML = "";
    delete host.contextMenu.dataset.noteId;
    host.contextMenu.classList.remove("jn-stamp-panel");
  }

  function openContextMenu(clientX, clientY, { noteId, labelId, editStamp = false } = {}) {
    if (host.readOnly) return host._warnReadOnly();
    host.root.append(host.contextMenu);
    host.contextMenu.classList.remove("jn-stamp-panel");
    delete host.contextMenu.dataset.noteId;
    const point = host.viewport.toWorld(clientX, clientY);
    if (editStamp) labelId ??= host.cardEls.get(noteId)?.querySelector(".jn-card-stamps .jn-stamp")?.dataset.stampLabelId;
    const label = host.layout.labels?.[labelId];
    let corner = isStampCorner(label?.corner) ? label.corner : DEFAULT_STAMP_CORNER;
    let color = host.stamps.stampColor(label?.color);
    const stampColors = () => `<div class="jn-stamp-colors" role="group" aria-label="${t("JN.Stamp.Colors")}">
      ${Object.entries(STAMP_COLORS).map(([name, value]) => `<button type="button" data-stamp-color="${value}"
        aria-pressed="${value === color}" title="${t(`JN.Stamp.Color.${name}`)}" aria-label="${t(`JN.Stamp.Color.${name}`)}"
        style="--jn-swatch:${value}"></button>`).join("")}</div>`;
    const canonicalPicker = !!editStamp && !!noteId && host.stamps.canonicalStampPickerAvailable();
    let canonicalResolved = null;
    let legacyStampLabelId = null;
    let canonicalInk = null;
    let canonicalSize = null;
    if (canonicalPicker) {
      canonicalResolved = host.stamps.resolveStampAppearance(noteId);
      legacyStampLabelId = typeof canonicalResolved?.legacyLabelId === "string"
        ? canonicalResolved.legacyLabelId : null;
      // A still-present attached stamp label remains the visual source until the host removes
      // it; the picker may write through it so the first canonical edit keeps the artwork.
      if (!legacyStampLabelId && labelId && label?.noteId === noteId && stampUrl(label?.stamp)) {
        legacyStampLabelId = labelId;
      }
      canonicalInk = host.stamps.currentStampInk(canonicalResolved, legacyStampLabelId);
      canonicalSize = host.stamps.currentStampSize(canonicalResolved);
      host.contextMenu.innerHTML = host.stamps.canonicalStampPickerMarkup(
        canonicalResolved, legacyStampLabelId, { paper: host.stamps.notePaperColor?.(noteId) });
    } else if (editStamp && noteId) {
      host.contextMenu.innerHTML = `
        ${stampColors()}
        <div class="jn-stamp-corners" role="group" aria-label="${t("JN.Stamp.CornerPicker")}">
          <span>${t("JN.Stamp.CornerPicker")}</span>
          ${STAMP_CORNERS.map((value, index) => `<button type="button" data-stamp-corner="${value}"
            aria-pressed="${value === corner}" title="${t(`JN.Stamp.Corner.${value}`)}"
            aria-label="${t(`JN.Stamp.Corner.${value}`)}">${["↖", "↗", "↙", "↘"][index]}</button>`).join("")}
        </div>
        <div class="jn-stamp-picker" role="group" aria-label="${t("JN.Stamp.Add")}">
          ${STAMP_IDS.map(stamp => `<button type="button" data-stamp="${stamp}" title="${t(`JN.Stamp.${stamp}`)}"
            aria-pressed="${stamp === label?.stamp}"><img src="${stampUrl(stamp)}" alt="${t(`JN.Stamp.${stamp}`)}" draggable="false"></button>`).join("")}
        </div>
        ${labelId ? `<button type="button" data-action="remove-label">${t("JN.Stamp.Remove")}</button>` : ""}`;
    } else if (labelId) {
      const isStamp = !!stampUrl(label?.stamp);
      host.contextMenu.innerHTML = `
        ${isStamp ? stampColors() : `<button type="button" data-action="edit-label">${t("JN.Prompt.EditLabel")}</button>`}
        <button type="button" data-action="remove-label">${t(isStamp ? "JN.Stamp.Remove" : "JN.Common.Delete")}</button>`;
    } else if (noteId) {
      host.contextMenu.innerHTML = `
        <button type="button" data-action="card-stamp">${t("JN.Stamp.Add")}</button>
        `;
    } else host.contextMenu.innerHTML = `
      <button type="button" data-action="note">${t("JN.Context.NewNote")}</button>
    `;
    const rootRect = host.root.getBoundingClientRect();
    host.contextMenu.style.left = `${clientX - rootRect.left}px`;
    host.contextMenu.style.top = `${clientY - rootRect.top}px`;
    host.contextMenu.dataset.laserContext = JSON.stringify([noteId ?? null, labelId ?? null]);
    host.contextMenu.style.display = "flex";
    const menuRect = host.contextMenu.getBoundingClientRect();
    const left = Math.min(clientX - rootRect.left, rootRect.width - menuRect.width - 6);
    const top = Math.min(clientY - rootRect.top, rootRect.height - menuRect.height - 6);
    host.contextMenu.style.left = `${Math.max(6, left)}px`;
    host.contextMenu.style.top = `${Math.max(6, top)}px`;

    const hint = host.contextMenu.querySelector("[data-stamp-hint]");
    const removeButton = host.contextMenu.querySelector('[data-action="remove-stamp"]');
    const resetHint = () => {
      if (!hint) return;
      const selectedTile = host.contextMenu.querySelector(
        '[data-stamp-definition][aria-pressed="true"]');
      hint.textContent = selectedTile?.getAttribute("aria-label") || t("JN.Stamp.Hint");
    };
    if (canonicalPicker) {
      for (const tile of host.contextMenu.querySelectorAll("[data-stamp-definition]")) {
        const label = () => tile.getAttribute("aria-label") || t("JN.Stamp.Hint");
        tile.addEventListener("mouseenter", () => { if (hint) hint.textContent = label(); });
        tile.addEventListener("mouseleave", resetHint);
        tile.addEventListener("focus", () => { if (hint) hint.textContent = label(); });
        tile.addEventListener("blur", resetHint);
      }
    }

    host.contextMenu.querySelectorAll("button").forEach(button => {
      button.addEventListener("click", ev => {
        ev.stopPropagation();
        const action = button.dataset.action;
        if (action === "delete-private") {
          closeContextMenu();
          host.callbacks.onDeleteNote?.(noteId);
          return;
        }
        if (button.dataset.stampColor) {
          color = button.dataset.stampColor;
          if (labelId) host.callbacks.onStampColor?.(labelId, color);
          host.contextMenu.querySelectorAll("[data-stamp-color]").forEach(choice => {
            choice.setAttribute("aria-pressed", String(choice === button));
          });
          return;
        }
        if (button.dataset.stampDefinition) {
          const pendingLegacy = legacyStampLabelId;
          canonicalResolved = {
            ...(canonicalResolved ?? {}),
            enabled: true,
            definitionId: button.dataset.stampDefinition
          };
          if (canonicalInk) canonicalResolved.ink = { type: "literal", value: canonicalInk };
          if (canonicalSize) canonicalResolved.size = canonicalSize;
          host.stamps.updateCanonicalStamp(noteId, {
            enabled: true,
            definitionId: button.dataset.stampDefinition,
            ...(canonicalInk ? { ink: canonicalInk } : {}),
            ...(canonicalSize ? { size: canonicalSize } : {})
          }, pendingLegacy);
          if (pendingLegacy) legacyStampLabelId = null;
          host.contextMenu.querySelectorAll('[data-stamp-definition]').forEach(tile => {
            tile.setAttribute("aria-pressed", String(tile === button));
          });
          host.contextMenu.querySelector("[data-stamp-unavailable]")?.remove();
          if (removeButton) removeButton.hidden = false;
          resetHint();
          return;
        }
        if (button.dataset.stampSwatch) {
          const swatch = host.stamps.stampSwatchDefinitions()
            .find(entry => entry.definition.id === button.dataset.stampSwatch);
          if (swatch) {
            canonicalInk = swatch.color;
            host.stamps.updateCanonicalStamp(noteId, { ink: swatch.color }, legacyStampLabelId);
            host.contextMenu.querySelectorAll("[data-stamp-swatch]").forEach(choice => {
              choice.setAttribute("aria-pressed", String(choice === button));
            });
            // Every artwork preview uses the current ink; retint them together.
            host.contextMenu.querySelectorAll(".jn-stamp-art").forEach(art => {
              art.style.setProperty("--jn-stamp-ink", swatch.color);
              if (art.classList.contains('jn-stamp-art-wax')) art.style.filter = amberInkFilter(swatch.color);
            });
          }
          return;
        }
        if (action === "remove-stamp") {
          const pendingLegacy = legacyStampLabelId;
          host.stamps.updateCanonicalStamp(noteId, {
            enabled: false,
            definitionId: null,
            ...(canonicalInk ? { ink: canonicalInk } : {}),
            ...(canonicalSize ? { size: canonicalSize } : {})
          }, pendingLegacy);
          legacyStampLabelId = null;
          canonicalResolved = null;
          host.contextMenu.querySelectorAll('[data-stamp-definition]').forEach(tile => {
            tile.setAttribute("aria-pressed", "false");
          });
          host.contextMenu.querySelector("[data-stamp-unavailable]")?.remove();
          if (removeButton) removeButton.hidden = true;
          if (hint) hint.textContent = t("JN.Stamp.Hint");
          return;
        }
        if (action === "card-stamp") {
          host._openContextMenu(clientX, clientY, { noteId, editStamp: true });
          return;
        }
        if (button.dataset.stampCorner) {
          corner = button.dataset.stampCorner;
          if (labelId) host.callbacks.onStampCorner?.(labelId, corner);
          host.contextMenu.querySelectorAll("[data-stamp-corner]").forEach(choice => {
            choice.setAttribute("aria-pressed", String(choice === button));
          });
          return;
        }
        if (button.dataset.stamp) host.callbacks.onAttachStamp?.(noteId, button.dataset.stamp, color, corner);
        else if (action === "remove-label") host.callbacks.onRemoveLabel?.(labelId);
        else if (action === "edit-label") host.callbacks.onEditLabel(labelId);
        else if (action === "note") {
          host.callbacks.onCreateNoteAt?.(point.x, point.y, {});
        } else if (action === "label") host.callbacks.onAddLabelAt(point.x, point.y);
        closeContextMenu();
      });
    });

    const sizeInput = host.contextMenu.querySelector("[data-stamp-size]");
    const sizeOutput = host.contextMenu.querySelector("[data-stamp-size-value]");
    if (canonicalPicker && sizeInput) {
      let pendingSize = null;
      sizeInput.addEventListener("input", () => {
        const size = host.stamps.stampSize(sizeInput.value);
        canonicalSize = size;
        pendingSize = size;
        if (sizeOutput) sizeOutput.textContent = String(size);
        host.stamps.previewStampSize?.(noteId, size);
      });
      sizeInput.addEventListener("change", () => {
        const size = host.stamps.stampSize(sizeInput.value);
        canonicalSize = size;
        pendingSize = null;
        sizeInput.value = String(size);
        if (sizeOutput) sizeOutput.textContent = String(size);
        const result = host.stamps.updateCanonicalStamp(noteId, { size }, legacyStampLabelId);
        if (result?.then) {
          result.then(ok => {
            if (ok === false) host.stamps.cancelStampPreview?.(noteId);
          }).catch(() => host.stamps.cancelStampPreview?.(noteId));
        }
      });
      sizeInput.addEventListener("keydown", event => {
        if (event.key !== "Escape" || pendingSize === null) return;
        event.preventDefault();
        pendingSize = null;
        host.stamps.cancelStampPreview?.(noteId);
      });
    }
  }

  return { open: openContextMenu, close: closeContextMenu };
}
