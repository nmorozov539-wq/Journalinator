/**
 * Shared binder for personal-preset overflow submenus.
 *
 * Both the legacy pen preset list and the canonical link preset popover render the same
 * `.jn-link-preset-actions` markup on their rows. This owns only the menu mechanics: one open
 * submenu at a time, `aria-expanded` sync, swallowed trigger/action clicks and id dispatch.
 * Markup and persistence stay with each caller.
 */
import { setExpanded } from "./ui-primitives.mjs";

export function bindPresetActionMenus(host, { rename, remove } = {}) {
  const close = except => {
    host.querySelectorAll(".jn-link-preset-actions").forEach(actions => {
      if (actions === except) return;
      actions.hidden = true;
      setExpanded(actions.closest(".jn-link-preset-row")?.querySelector("[data-preset-more]"), false);
    });
  };
  host.querySelectorAll("[data-preset-more]").forEach(button => {
    button.onclick = event => {
      event.preventDefault();
      event.stopPropagation();
      const actions = button.closest(".jn-link-preset-row")?.querySelector(".jn-link-preset-actions");
      if (!actions) return;
      const open = actions.hidden;
      close(actions);
      actions.hidden = !open;
      setExpanded(button, open);
    };
  });
  host.querySelectorAll("[data-preset-rename]").forEach(button => {
    button.onclick = event => {
      event.preventDefault();
      event.stopPropagation();
      rename?.(button.dataset.presetRename);
    };
  });
  host.querySelectorAll("[data-preset-delete]").forEach(button => {
    button.onclick = event => {
      event.preventDefault();
      event.stopPropagation();
      remove?.(button.dataset.presetDelete);
    };
  });
}
