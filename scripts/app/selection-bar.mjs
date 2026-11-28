/**
 * Selected-note control column.
 *
 * R4 replaces the floating horizontal note toolbar with the existing right-side column
 * pattern used by the link inspector: small icon buttons at the canvas right edge, labels
 * appearing on hover/focus, and anchored popovers. The column owns only DOM/local state;
 * every mutation is a callback so JournalApp can use the existing short lease/write path.
 *
 * Offered controls: Edit, Add image (camera+), Appearance, Size/Auto, More
 * (History/Send/Copy/Delete). Layout is intentionally absent: presentation is inferred from
 * the Markdown body. The link column is a separate, unchanged surface.
 */

import { FONTS, PAPERS, resolveSkin, isPaper, isFont } from "../skins/registry.mjs";

function iconButton({ action, label, icon, className = "jn-note-control" }) {
  const element = document.createElement("button");
  element.type = "button";
  element.className = className;
  element.dataset.action = action;
  element.setAttribute("aria-label", label);
  element.setAttribute("title", label);
  const text = document.createElement("span");
  text.className = "jn-note-control-label";
  text.setAttribute("aria-hidden", "true");
  text.textContent = label;
  const glyph = document.createElement("i");
  glyph.className = `fa-solid ${icon}`;
  glyph.setAttribute("aria-hidden", "true");
  element.append(text, glyph);
  return element;
}

function menuButton({ label, action, role = "menuitem", pressed }) {
  const element = document.createElement("button");
  element.type = "button";
  element.className = "jn-selection-menu-item";
  element.dataset.action = action;
  element.setAttribute("role", role);
  if (typeof pressed === "boolean") element.setAttribute("aria-checked", String(pressed));
  element.textContent = label;
  return element;
}

export function createSelectionBar({
  t,
  onEdit,
  onAddImage,
  onAppearance,
  onAuto,
  onHistory,
  onSend,
  onCopy,
  onDelete,
  onChooseBackground
} = {}) {
  const element = document.createElement("div");
  element.className = "jn-note-controls";
  element.setAttribute("role", "toolbar");
  element.setAttribute("aria-orientation", "vertical");
  element.setAttribute("aria-label", t("JN.Selection.Toolbar"));
  element.hidden = true;

  const notice = document.createElement("div");
  notice.className = "jn-selection-notice";
  notice.setAttribute("role", "status");
  notice.hidden = true;

  const edit = iconButton({ action: "edit", label: t("JN.Selection.Edit"), icon: "fa-pen" });

  const image = iconButton({
    action: "image",
    label: t("JN.Selection.AddImage"),
    icon: "fa-camera"
  });
  const plus = document.createElement("span");
  plus.className = "jn-note-control-plus";
  plus.setAttribute("aria-hidden", "true");
  plus.textContent = "+";
  image.appendChild(plus);

  const appearanceWrap = document.createElement("div");
  appearanceWrap.className = "jn-note-control-wrap";
  const appearanceButton = iconButton({
    action: "appearance",
    label: t("JN.Selection.Appearance"),
    icon: "fa-palette"
  });
  appearanceButton.setAttribute("aria-haspopup", "dialog");
  appearanceButton.setAttribute("aria-expanded", "false");
  const appearancePopover = document.createElement("div");
  appearancePopover.className = "jn-note-popover jn-selection-popover jn-selection-appearance";
  appearancePopover.setAttribute("role", "dialog");
  appearancePopover.setAttribute("aria-label", t("JN.Selection.Appearance"));
  appearancePopover.hidden = true;
  appearanceWrap.append(appearanceButton, appearancePopover);

  const size = iconButton({ action: "size", label: t("JN.Selection.Size"), icon: "fa-up-right-and-down-left-from-center" });
  size.setAttribute("aria-pressed", "true");
  size.setAttribute("title", t("JN.Selection.UseAutomaticSizing"));
  size.setAttribute("aria-label", `${t("JN.Selection.Size")} — ${t("JN.Selection.UseAutomaticSizing")}`);

  const moreWrap = document.createElement("div");
  moreWrap.className = "jn-note-control-wrap";
  const moreButton = iconButton({
    action: "more",
    label: t("JN.Selection.More"),
    icon: "fa-ellipsis"
  });
  moreButton.setAttribute("aria-haspopup", "menu");
  moreButton.setAttribute("aria-expanded", "false");
  const moreMenu = document.createElement("div");
  moreMenu.className = "jn-note-popover jn-selection-popover jn-selection-more";
  moreMenu.setAttribute("role", "menu");
  moreMenu.hidden = true;
  moreWrap.append(moreButton, moreMenu);

  element.append(edit, image, appearanceWrap, size, moreWrap, notice);

  // --- Appearance rows ---------------------------------------------------------------
  const paperRow = document.createElement("div");
  paperRow.className = "jn-selection-row jn-selection-paper";
  paperRow.append(Object.assign(document.createElement("span"), {
    className: "jn-selection-row-label", textContent: t("JN.Skin.Paper")
  }));
  const paperGroup = document.createElement("div");
  paperGroup.className = "jn-selection-swatches";
  paperGroup.setAttribute("role", "radiogroup");
  paperGroup.setAttribute("aria-label", t("JN.Skin.Paper"));
  const paperButtons = new Map();
  for (const [id, paper] of Object.entries(PAPERS)) {
    const choice = menuButton({
      label: t(paper.labelKey), action: id, role: "radio", pressed: false
    });
    choice.className = "jn-selection-swatch";
    choice.dataset.paper = id;
    paperGroup.appendChild(choice);
    paperButtons.set(id, choice);
  }
  paperRow.appendChild(paperGroup);

  const fontRow = document.createElement("div");
  fontRow.className = "jn-selection-row jn-selection-font";
  fontRow.append(Object.assign(document.createElement("span"), {
    className: "jn-selection-row-label", textContent: t("JN.Skin.Font")
  }));
  const fontGroup = document.createElement("div");
  fontGroup.className = "jn-selection-fonts";
  fontGroup.setAttribute("role", "radiogroup");
  fontGroup.setAttribute("aria-label", t("JN.Skin.Font"));
  const fontButtons = new Map();
  for (const [id, font] of Object.entries(FONTS)) {
    const choice = menuButton({
      label: t(font.labelKey), action: id, role: "radio", pressed: false
    });
    choice.className = "jn-selection-font-choice";
    choice.dataset.font = id;
    fontGroup.appendChild(choice);
    fontButtons.set(id, choice);
  }
  fontRow.appendChild(fontGroup);

  const tornRow = document.createElement("label");
  tornRow.className = "jn-selection-row jn-selection-torn";
  const tornText = document.createElement("span");
  tornText.className = "jn-selection-row-label";
  tornText.textContent = t("JN.Skin.Torn");
  const tornInput = document.createElement("input");
  tornInput.type = "checkbox";
  tornInput.className = "jn-selection-torn-input";
  tornRow.append(tornText, tornInput);

  const backgroundRow = document.createElement("div");
  backgroundRow.className = "jn-selection-row jn-selection-background";
  backgroundRow.append(Object.assign(document.createElement("span"), {
    className: "jn-selection-row-label", textContent: t("JN.Skin.BackgroundImage")
  }));
  const backgroundActions = document.createElement("div");
  backgroundActions.className = "jn-selection-background-actions";
  const backgroundChoose = menuButton({
    label: t("JN.Skin.Choose"), action: "background-choose"
  });
  backgroundChoose.className = "jn-selection-background-choose";
  const backgroundRemove = menuButton({
    label: t("JN.Skin.Remove"), action: "background-remove"
  });
  backgroundRemove.className = "jn-selection-background-remove";
  backgroundActions.append(backgroundChoose, backgroundRemove);
  backgroundRow.appendChild(backgroundActions);

  appearancePopover.append(paperRow, fontRow, tornRow, backgroundRow);

  const historyItem = menuButton({ label: t("JN.Selection.History"), action: "history" });
  const sendItem = menuButton({ label: t("JN.Transfer.SendTo"), action: "send" });
  const copyItem = menuButton({ label: t("JN.Selection.Copy"), action: "copy" });
  const deleteItem = menuButton({ label: t("JN.Common.Delete"), action: "delete" });
  deleteItem.classList.add("jn-selection-delete");
  moreMenu.append(historyItem, sendItem, copyItem, deleteItem);

  let current = {
    ids: [], notes: [], lockedIds: [], readOnly: false, editingNoteId: null,
    cards: {}, signature: "none", open: null
  };

  const doc = () => element.ownerDocument ?? globalThis.document;
  let dismiss = null;
  let keydown = null;

  const removeDismiss = () => {
    if (dismiss) doc().removeEventListener("pointerdown", dismiss, true);
    if (keydown) doc().removeEventListener("keydown", keydown, true);
    dismiss = null;
    keydown = null;
  };

  const setOpen = open => {
    removeDismiss();
    current.open = open;
    appearancePopover.hidden = open !== "appearance";
    moreMenu.hidden = open !== "more";
    appearanceButton.setAttribute("aria-expanded", String(open === "appearance"));
    moreButton.setAttribute("aria-expanded", String(open === "more"));
    if (!open) return;
    const wrap = open === "appearance" ? appearanceWrap : moreWrap;
    dismiss = event => {
      if (wrap.contains(event.target) || element.contains(event.target)) return;
      setOpen(null);
    };
    keydown = event => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(null);
      (open === "appearance" ? appearanceButton : moreButton).focus({ preventScroll: true });
    };
    doc().addEventListener("pointerdown", dismiss, true);
    doc().addEventListener("keydown", keydown, true);
  };

  const getIds = () => current.ids;

  const renderAppearance = () => {
    const skins = current.notes.map(note => resolveSkin(note));
    const common = key => {
      const value = skins[0]?.[key];
      return skins.length > 0 && skins.every(skin => skin[key] === value) ? value : null;
    };
    const paper = common("paper");
    const font = common("font");
    for (const [id, choice] of paperButtons) {
      const checked = id === paper;
      choice.setAttribute("aria-checked", String(checked));
      choice.classList.toggle("is-selected", checked);
    }
    for (const [id, choice] of fontButtons) {
      const checked = id === font;
      choice.setAttribute("aria-checked", String(checked));
      choice.classList.toggle("is-selected", checked);
    }
    const torn = common("torn");
    tornInput.checked = torn === true;
    tornInput.indeterminate = torn === null;
    const background = common("backgroundImage");
    backgroundRemove.disabled = !background;
  };

  const renderDisabled = () => {
    const ids = getIds();
    const blocked = current.readOnly || current.lockedIds.length > 0;
    const editing = !!current.editingNoteId && ids.length === 1
      && ids[0] === current.editingNoteId;
    edit.disabled = current.readOnly || ids.length !== 1
      || (current.lockedIds.length > 0 && !editing);
    image.disabled = blocked || ids.length !== 1;
    appearanceButton.disabled = blocked;
    size.disabled = blocked;
    moreButton.disabled = ids.length === 0;
    for (const item of [historyItem, sendItem, copyItem, deleteItem]) item.disabled = blocked;
    historyItem.disabled = current.readOnly || ids.length !== 1;
    notice.hidden = !(blocked && (current.lockedIds.length > 0));
    if (!notice.hidden) {
      notice.textContent = current.readOnly
        ? t("JN.Selection.ReadOnly")
        : t("JN.Selection.LockedGroup");
    }
    edit.setAttribute("aria-disabled", String(edit.disabled));
    image.setAttribute("aria-disabled", String(image.disabled));
  };

  const renderAuto = () => {
    const modes = current.notes.map(note => current.cards?.[note._id]?.sizing?.mode === "manual"
      ? "manual" : "auto");
    const automatic = modes.length > 0 && modes.every(mode => mode === "auto");
    size.setAttribute("aria-pressed", String(automatic));
    size.classList.toggle("is-on", automatic);
    const label = automatic
      ? `${t("JN.Selection.Size")} — ${t("JN.Selection.Auto")}`
      : `${t("JN.Selection.Size")} — ${t("JN.Selection.UseAutomaticSizing")}`;
    size.setAttribute("aria-label", label);
    size.title = label;
  };

  const onClick = callback => event => {
    event.preventDefault();
    event.stopPropagation();
    if (callback) callback(getIds());
  };

  edit.addEventListener("click", onClick(() => {
    if (!edit.disabled) onEdit?.(current.ids[0]);
  }));
  image.addEventListener("click", onClick(() => {
    if (!image.disabled) onAddImage?.(current.ids);
  }));
  appearanceButton.addEventListener("click", event => {
    event.preventDefault();
    event.stopPropagation();
    if (appearanceButton.disabled) return;
    setOpen(current.open === "appearance" ? null : "appearance");
  });
  size.addEventListener("click", onClick(() => {
    if (size.disabled) return;
    if (size.getAttribute("aria-pressed") === "true") return;
    onAuto?.(current.ids);
  }));
  moreButton.addEventListener("click", event => {
    event.preventDefault();
    event.stopPropagation();
    if (moreButton.disabled) return;
    setOpen(current.open === "more" ? null : "more");
  });

  for (const [id, choice] of paperButtons) {
    choice.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      if (choice.disabled || !isPaper(id)) return;
      onAppearance?.(current.ids, { paper: id });
    });
  }
  for (const [id, choice] of fontButtons) {
    choice.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      if (choice.disabled || !isFont(id)) return;
      onAppearance?.(current.ids, { font: id });
    });
  }
  tornInput.addEventListener("change", () => {
    if (tornInput.disabled) return;
    onAppearance?.(current.ids, { torn: tornInput.checked });
  });
  backgroundChoose.addEventListener("click", event => {
    event.preventDefault();
    event.stopPropagation();
    if (backgroundChoose.disabled) return;
    onChooseBackground?.(current.ids);
  });
  backgroundRemove.addEventListener("click", event => {
    event.preventDefault();
    event.stopPropagation();
    if (backgroundRemove.disabled) return;
    onAppearance?.(current.ids, { backgroundImage: null });
  });

  historyItem.addEventListener("click", onClick(() => {
    if (historyItem.disabled) return;
    setOpen(null);
    onHistory?.(current.ids[0]);
  }));
  sendItem.addEventListener("click", onClick(() => {
    if (sendItem.disabled) return;
    setOpen(null);
    onSend?.(current.ids[0]);
  }));
  copyItem.addEventListener("click", onClick(() => {
    if (copyItem.disabled) return;
    setOpen(null);
    onCopy?.(current.ids);
  }));
  deleteItem.addEventListener("click", onClick(() => {
    if (deleteItem.disabled) return;
    setOpen(null);
    onDelete?.(current.ids);
  }));

  return {
    element,
    notice,
    buttons: { edit, image, appearance: appearanceButton, size, more: moreButton },
    update({ notes = [], lockedIds = [], readOnly = false, cards = {}, editingNoteId = null } = {}) {
      const ids = notes.map(note => note._id);
      const signature = [
        ids.join(","),
        lockedIds.join(","),
        readOnly ? "1" : "0",
        editingNoteId ?? "",
        notes.map(note => `${note.system?.layout ?? "plain"}|${JSON.stringify(note.system?.skin ?? null)}`).join(";"),
        ids.map(id => cards[id]?.sizing?.mode ?? "auto").join(",")
      ].join("::");
      const changed = signature !== current.signature;
      current = { ids, notes, lockedIds, readOnly, editingNoteId, cards, signature, open: current.open };
      element.dataset.noteId = ids.length === 1 ? ids[0] : "";
      if (changed && current.open) setOpen(null);
      renderAppearance();
      renderAuto();
      renderDisabled();
      if (!ids.length) {
        element.hidden = true;
        return false;
      }
      element.hidden = false;
      return true;
    },
    /** The column is anchored by CSS to the canvas right edge; kept for the canvas call seam. */
    position() {},
    hide() {
      setOpen(null);
      element.hidden = true;
    },
    isOpen() {
      return current.open !== null;
    },
    getSelectedIds() {
      return [...current.ids];
    }
  };
}

export default createSelectionBar;
