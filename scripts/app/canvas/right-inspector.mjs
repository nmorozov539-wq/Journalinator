/** Compact selection rail with one bounded, left-opening control panel. */
import { t } from '../../i18n.mjs';

/**
 * One authoritative shell for every module-owned right-edge panel: the selected-note
 * column, its popovers, the link inspector, the Layer panel and the stamp picker.
 *
 * Geometry is measured in viewport CSS pixels from the canvas content rectangle (the native
 * application title bar is outside it). Panels prefer 230px, stay inside a 300px right band,
 * open to the left of their trigger and clamp into the content area. Only one panel is active
 * at a time; Esc, an outside pointer-down or the owning trigger closes it.
 */
export function createRightInspector(host) {
  const doc = host.root.ownerDocument;
  const panel = doc.createElement('aside');
  panel.className = 'jn-right-inspector';
  panel.style.top = '54px';
  panel.setAttribute('aria-label', t('JN.Inspector.Title'));
  panel.innerHTML = '<div class="jn-inspector-scroll"></div>';
  const body = panel.querySelector('.jn-inspector-scroll');
  body.append(host.selectionBar.element, host.floatingToolbar, host.floatingPopover);
  host.root.append(panel);
  const surface = doc.createElement('div');
  surface.className = 'jn-canvas-viewport';
  surface.append(host.backgroundLayer, host.world);
  host.root.prepend(surface);
  host.canvasViewport = surface;

  const PREFERRED_WIDTH = 230;
  const BAND = 300;
  const GAP = 6;
  const MARGIN = 8;
  const MAX_HEIGHT = 450;

  let signature = '';
  let active = null;
  const anchors = new Map();
  let panelObserver = null;

  const visualScale = (element, rect) => {
    const parent = element?.offsetParent ?? element?.parentElement ?? null;
    if (!parent || !rect) return { x: 1, y: 1 };
    const x = parent.offsetWidth > 0 && rect.width > 0 ? rect.width / parent.offsetWidth : 1;
    const y = parent.offsetHeight > 0 && rect.height > 0 ? rect.height / parent.offsetHeight : 1;
    return { x: x || 1, y: y || 1 };
  };

  /**
   * Position and bound one panel. Width/height limits are resolved against the canvas content
   * rectangle, then converted through the containing block's transform scale so a scaled
   * Foundry application still produces viewport-pixel limits.
   */
  const positionPanel = (trigger, el) => {
    if (!trigger || !el) return;
    anchors.set(el, trigger);
    if (el.hidden || el.style.display === 'none' || !el.isConnected) return;
    const area = host.root.getBoundingClientRect();
    if (!(area.width > 0) || !(area.height > 0)) return;
    const button = trigger.getBoundingClientRect();
    const parent = el.offsetParent ?? el.parentElement;
    const parentRect = parent?.getBoundingClientRect?.() ?? area;
    const scale = visualScale(el, parentRect);

    const areaWidth = area.width;
    const areaHeight = area.height;
    const width = Math.max(0, Math.min(PREFERRED_WIDTH, areaWidth - MARGIN * 2));
    const heightCap = Math.max(0, Math.min(
      MAX_HEIGHT,
      Math.floor(areaHeight / 2),
      areaHeight - MARGIN * 2
    ));

    // Re-measure from the current CSS width every time so a narrow-canvas clamp never sticks.
    el.style.width = `${width / scale.x}px`;
    el.style.minWidth = '0';
    el.style.maxWidth = `${width / scale.x}px`;
    el.style.maxHeight = `${heightCap / scale.y}px`;
    const rect = el.getBoundingClientRect();

    const bandLeft = area.right - BAND;
    const leftLimit = Math.max(area.left + MARGIN, bandLeft);
    let left = button.left - rect.width - GAP;
    left = Math.max(leftLimit, Math.min(left, area.right - rect.width - MARGIN));
    const minTop = area.top + MARGIN;
    const maxTop = Math.max(minTop, area.bottom - rect.height - MARGIN);
    const top = Math.max(minTop, Math.min(button.top, maxTop));

    const parentLeft = parentRect?.left ?? area.left;
    const parentTop = parentRect?.top ?? area.top;
    el.style.left = `${(left - parentLeft) / scale.x}px`;
    el.style.right = 'auto';
    el.style.top = `${(top - parentTop) / scale.y}px`;
    el.style.bottom = 'auto';
  };

  const layout = () => {
    for (const [el, trigger] of anchors) {
      if (!el.isConnected || !trigger?.isConnected) { anchors.delete(el); continue; }
      positionPanel(trigger, el);
    }
  };

  const release = owner => {
    if (active?.owner !== owner) return false;
    anchors.delete(active.panel);
    active = null;
    panelObserver?.disconnect();
    return true;
  };

  const closeActive = ({ restoreFocus = false } = {}) => {
    const entry = active;
    if (!entry) return false;
    anchors.delete(entry.panel);
    active = null;
    panelObserver?.disconnect();
    try { entry.close?.({ restoreFocus }); } catch { /* owner teardown is best effort */ }
    if (restoreFocus) {
      const target = entry.trigger;
      try { target?.focus?.({ preventScroll: true }); } catch { /* focus is best effort */ }
    }
    return true;
  };

  const activate = (owner, { panel: element, trigger, close } = {}) => {
    if (!element) return false;
    // The note column swaps between its own popovers. It has already closed the previous
    // one, so replacing the active entry must not call back into its own close function.
    if (active && active.owner !== owner) closeActive();
    else if (active?.panel && active.panel !== element) anchors.delete(active.panel);
    active = { owner, panel: element, trigger, close };
    anchors.set(element, trigger);
    panelObserver?.disconnect();
    panelObserver?.observe(element);
    positionPanel(trigger, element);
    return true;
  };

  const outsideDismiss = event => {
    if (!active) return;
    const target = event.target;
    if (active.panel?.contains?.(target) || active.trigger?.contains?.(target)) return;
    closeActive();
  };
  const escapeDismiss = event => {
    if (event.key !== 'Escape' || event.isComposing || !active) return;
    event.preventDefault();
    event.stopPropagation();
    closeActive({ restoreFocus: true });
  };
  doc.addEventListener('pointerdown', outsideDismiss, true);
  doc.addEventListener('keydown', escapeDismiss, true);

  const reset = () => {
    closeActive();
    host.selectionBar.collapseSections();
    host.inspector.closePopover();
    host.contextMenuController?.close?.();
    for (const group of body.querySelectorAll('details')) group.open = false;
  };

  /**
   * Kept as a harmless public seam. Selecting or opening a control never pans the canvas.
   */
  const ensureVisible = () => {};

  const update = () => {
    host.layers.updateControl();
    const kind = host.selectedLinkId && !host.floatingToolbar.hidden ? 'link'
      : host.selectionBar.getSelectedIds().length && !host.selectionBar.element.hidden ? 'note' : '';
    const next = kind ? `${kind}:${host.selectedLinkId ?? host.selectionBar.getSelectedIds().join(',')}` : '';
    const changed = next !== signature;
    const wasHidden = panel.hidden;
    signature = next;
    panel.hidden = !kind;
    // Hidden panels and an unchanged open selection must not force geometry reads. Container
    // and panel resize/toggle handlers still re-layout when their own dimensions change.
    if (!kind) {
      if (!wasHidden) reset();
      return;
    }
    if (!changed && !wasHidden) return;
    reset();
    layout();
  };
  for (const type of ['pointerdown', 'dblclick', 'wheel', 'contextmenu']) {
    panel.addEventListener(type, event => event.stopPropagation());
  }
  const change = () => {
    layout();
  };
  panel.addEventListener('jn-inspector-change', change);
  panel.addEventListener('toggle', change, true);
  body.addEventListener('scroll', change, { passive: true });
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(change) : null;
  resize?.observe(host.root);
  resize?.observe(panel);
  panelObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(change) : null;
  panel.hidden = true;
  return {
    element: panel,
    update,
    ensureVisible,
    positionPanel,
    layout,
    activate,
    release,
    closeActive,
    isActive: owner => active?.owner === owner,
    get activeOwner() { return active?.owner ?? null; },
    destroy() {
      closeActive();
      resize?.disconnect();
      panelObserver?.disconnect();
      panelObserver = null;
      doc.removeEventListener('pointerdown', outsideDismiss, true);
      doc.removeEventListener('keydown', escapeDismiss, true);
      active = null;
      anchors.clear();
    }
  };
}
