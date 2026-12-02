/** Shared, application-bounded right inspector. Collapse is explicit local UI state. */
import { t } from "../../i18n.mjs";

export function createRightInspector(host) {
  const doc = host.root.ownerDocument;
  const panel = doc.createElement("aside");
  panel.className = "jn-right-inspector";
  panel.setAttribute("aria-label", "Selection inspector");
  panel.innerHTML = `<header><b class="jn-inspector-title">${t("JN.Inspector.Title")}</b>
    <button type="button" class="jn-inspector-undo">${t("JN.Inspector.Undo")}</button>
    <button type="button" class="jn-inspector-toggle" aria-expanded="true">${t("JN.Inspector.Collapse")}</button></header>
    <div class="jn-inspector-scroll"></div>`;
  const body = panel.querySelector(".jn-inspector-scroll");
  body.append(host.selectionBar.element, host.floatingToolbar, host.floatingPopover);
  host.root.append(panel);
  const surface = doc.createElement("div");
  surface.className = "jn-canvas-viewport";
  surface.append(host.backgroundLayer, host.world);
  host.root.prepend(surface);
  host.canvasViewport = surface;
  let collapsed = false;
  let signature = "";
  let width = 0;
  const reset = () => { host.selectionBar.collapseSections(); host.inspector.closePopover(); };
  const ensureVisible = () => {
    if (collapsed || panel.hidden) return;
    const area = surface.getBoundingClientRect();
    if (!area.width || !area.height) return;
    const selected = host.selectedLinkId
      ? [...host.root.querySelectorAll("g[data-id], g[data-pin-link]")]
        .find(el => (el.dataset.id ?? el.dataset.pinLink) === host.selectedLinkId)
      : host.cardEls.get(host.editingNoteId ?? host.getSelectedNoteIds()[0]);
    if (!selected) return;
    const box = selected.getBoundingClientRect();
    const axis = (start, end, low, high) => start < low ? low - start : end > high ? Math.max(high - end, low - start) : 0;
    const dx = axis(box.left, box.right, area.left + 12, area.right - 12);
    const dy = axis(box.top, box.bottom, area.top + 12, area.bottom - 12);
    if (dx || dy) { host.view.x += dx; host.view.y += dy; host.viewport.applyTransform(); }
  };
  const update = () => {
    panel.querySelector(".jn-inspector-undo").disabled = !host.callbacks.canUndoAppearance?.();
    const kind = !host.floatingToolbar.hidden ? (host.selectedLinkId ? "JN.Inspector.Link" : "JN.Inspector.NewLinkDefaults")
      : !host.selectionBar.element.hidden ? "JN.Inspector.Note" : "";
    const next = kind ? `${kind}:${host.selectedLinkId ?? host.selectionBar.getSelectedIds().join(",")}` : "";
    const changed = next !== signature;
    signature = next;
    panel.hidden = !kind;
    panel.dataset.collapsed = String(collapsed);
    body.hidden = collapsed;
    panel.querySelector(".jn-inspector-title").textContent = t(kind || "JN.Inspector.Title");
    const toggle = panel.querySelector(".jn-inspector-toggle");
    toggle.textContent = t(collapsed ? "JN.Inspector.Open" : "JN.Inspector.Collapse");
    toggle.setAttribute("aria-expanded", String(!collapsed));
    const reserved = !kind ? 0 : collapsed ? 46 : Math.min(320, Math.max(220, host.root.clientWidth * .4));
    host.root.style.setProperty("--jn-inspector-width", `${reserved}px`);
    const resized = reserved !== width; width = reserved;
    if (changed) reset();
    if (changed || resized) ensureVisible();
  };
  panel.querySelector(".jn-inspector-toggle").onclick = () => { collapsed = !collapsed; reset(); update(); };
  panel.querySelector(".jn-inspector-undo").onclick = async () => {
    const undo = host.callbacks.onUndoAppearance;
    if (undo) await undo();
  };
  // The inspector owns its scroll and input; never start canvas gestures here.
  for (const type of ["pointerdown", "dblclick", "wheel", "contextmenu"]) {
    panel.addEventListener(type, event => event.stopPropagation());
  }
  panel.hidden = true;
  return { element: panel, update, ensureVisible };
}
