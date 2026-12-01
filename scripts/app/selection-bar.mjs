/**
 * Selected-note control column façade.
 *
 * The implementation lives in `./selection-bar/` (model, view, popover
 * controller, bounded write queue and composition). This path stays the public
 * import for hosts and tests.
 */

export {
  createSelectionBar,
  createSelectionBar as default
} from "./selection-bar/index.mjs";
