import { applyVisualStyle } from './visual-style.mjs';
/** Use Chromium's top layer so a Foundry window cannot cover its detached type picker. */
export function mountOwnedPopup(element, parent) {
  applyVisualStyle(element);
  element.style.zIndex = '2147483000';
  element.style.margin = '0';
  element.style.right = 'auto';element.style.bottom = 'auto';
  parent.append(element);
  if (typeof element.showPopover === 'function') {
    try { element.setAttribute('popover', 'manual'); element.showPopover(); }
    catch { element.removeAttribute('popover'); }
  }
}
export function removeOwnedPopup(element) {
  if (typeof element.hidePopover === 'function') { try { element.hidePopover(); } catch {} }
  element.remove();
}
