import { privateStore } from "../store/private-store.mjs";
import { isPrivateDeskUser } from "../store/write-mode.mjs";
import { t } from "../i18n.mjs";
import { bindCurrentAppearanceRoot } from "./appearance-roots.mjs";

const { DialogV2 } = foundry.applications.api;
const esc = text => foundry.utils.escapeHTML(String(text ?? ""));
let activePrivateAdmin = null;
let activePrivateAdminDialog = null;

async function pickUser(title, users = [...game.users]) {
  const options = [...users]
    .filter(user => user && isPrivateDeskUser(user))
    .map(user => `<option value="${user.id}">${esc(user.name)}</option>`)
    .join("");
  if (!options) return null;
  return DialogV2.wait({
    window: { title },
    modal: true,
    content: `<select name="userId">${options}</select>`,
    buttons: [
      {
        action: "ok",
        label: t("JN.Common.OK"),
        default: true,
        callback: (event, button) => button.form.elements.userId.value
      },
      { action: "cancel", label: t("JN.Common.Close") }
    ],
    rejectClose: false
  });
}

export function openPrivateAdmin() {
  if (activePrivateAdmin) {
    try { activePrivateAdminDialog?.bringToTop?.(); } catch { /* best effort */ }
    return activePrivateAdmin;
  }
  activePrivateAdmin = (async () => {
    let cleanup = null;
    const bringFront = () => {
      try { activePrivateAdminDialog?.bringToTop?.(); } catch { /* best effort */ }
    };
    try {
      await DialogV2.wait({
        window: { title: t("JN.Private.AdminTitle") },
        position: { width: 700 },
        modal: true,
        classes: ["jn-pa-dialog"],
        content: `<div class="jn-pa-root"></div>`,
        buttons: [{ action: "close", label: t("JN.Common.Close"), default: true }],
        rejectClose: false,
        render: (event, dialog) => {
          cleanup?.();
          activePrivateAdminDialog = dialog;
          const dialogElement = dialog.element;
          const root = dialogElement.querySelector(".jn-pa-root");
          bindCurrentAppearanceRoot(
            globalThis.game?.journalinator?.appearance,
            root,
            globalThis.game?.user
          );
          const menu = document.createElement("div");
          menu.className = "jn-pa-menu";
          menu.setAttribute("role", "menu");
          menu.hidden = true;
          root.appendChild(menu);
          let draggedPageId = null;

          const closeMenu = () => {
            menu.hidden = true;
            menu.innerHTML = "";
          };
          const run = async job => {
            try {
              await job();
              closeMenu();
              render();
            } catch (err) {
              ui.notifications?.warn(err.message);
            }
          };

      const recipientUsers = () => [...game.users].filter(user => isPrivateDeskUser(user));

      const deskNoteCount = page => {
        try {
          const workspace = privateStore.read(page);
          return Object.keys(workspace.notes ?? {}).length + (workspace.trash?.length ?? 0);
        } catch {
          return 0;
        }
      };

      const showMenu = (page, clientX, clientY) => {
        if (!page) return;
        const stored = privateStore.isStored(page);
        const pendingUser = privateStore.flags(page).pendingOwnerUserId;
        const owner = privateStore.ownerId(page);
        const buttons = [];
        if (stored) {
          buttons.push(`<button type="button" data-act="rename">${t("JN.Private.Rename")}</button>`);
          buttons.push(`<button type="button" data-act="assign">${t("JN.Private.Assign")}</button>`);
          buttons.push(`<button type="button" data-act="delete">${t("JN.Common.Delete")}</button>`);
        } else if (pendingUser && !owner) {
          buttons.push(`<button type="button" data-act="cancel-offer">${t("JN.Private.CancelOffer")}</button>`);
        } else {
          return;
        }
        menu.innerHTML = buttons.join("");
        menu.hidden = false;
        const rect = root.getBoundingClientRect();
        const sx = root.offsetWidth ? rect.width / root.offsetWidth : 1;
        const sy = root.offsetHeight ? rect.height / root.offsetHeight : 1;
        menu.style.left = `${Math.max(4, Math.min((clientX - rect.left) / sx,
          root.clientWidth - menu.offsetWidth - 4))}px`;
        menu.style.top = `${Math.max(4, Math.min((clientY - rect.top) / sy,
          root.clientHeight - menu.offsetHeight - 4))}px`;
        menu.querySelectorAll("button").forEach(button => {
          button.addEventListener("click", () => {
            if (menu.hidden) return;
            closeMenu();
            const action = button.dataset.act;
            if (action === "rename") {
              run(async () => {
                const name = await DialogV2.prompt({
                  window: { title: t("JN.Private.Rename") },
                  modal: true,
                  content: `<input type="text" name="value" autofocus value="${esc(page.name)}" maxlength="100">`,
                  ok: { label: t("JN.Common.Save"), callback: (ev, ok) => ok.form.elements.value.value.trim() },
                  rejectClose: false
                });
                if (name) await privateStore.rename(page, name);
              });
            } else if (action === "assign") {
              run(async () => {
                const userId = await pickUser(t("JN.Private.AssignTitle"), recipientUsers());
                if (userId) await privateStore.assign(page, userId);
              });
            } else if (action === "cancel-offer") {
              run(async () => {
                if (pendingUser) await privateStore.decline(page, pendingUser);
              });
            } else if (action === "delete") {
              run(async () => {
                if (!privateStore.isStored(page)) return;
                const notes = deskNoteCount(page);
                if (notes > 0) {
                  const confirmed = await DialogV2.wait({
                    window: { title: t("JN.Private.StoredDeleteWarningTitle") },
                    modal: true,
                    content: `<p>${esc(t("JN.Private.StoredDeleteWarning", { name: page.name, count: notes }))}</p>`,
                    buttons: [
                      { action: "delete", label: t("JN.Private.StoredDeleteConfirm"), default: false },
                      { action: "cancel", label: t("JN.Common.Cancel"), default: true }
                    ],
                    rejectClose: false
                  });
                  if (confirmed !== "delete") return;
                }
                await privateStore.remove(page);
              });
            }
          });
        });
      };

      const drawArrows = () => {
        const rows = root.querySelector(".jn-pa-rows");
        const svg = root.querySelector(".jn-pa-links");
        if (!rows || !svg || !rows.clientWidth || !rows.clientHeight) return;
        const base = rows.getBoundingClientRect();
        svg.setAttribute("viewBox", `0 0 ${rows.clientWidth} ${rows.clientHeight}`);
        const sx = rows.offsetWidth ? base.width / rows.offsetWidth : 1;
        const sy = rows.offsetHeight ? base.height / rows.offsetHeight : 1;
        const arrows = [];
        const addArrow = (player, desk, color, dashed) => {
          if (!player || !desk) return;
          const from = player.getBoundingClientRect();
          const to = desk.getBoundingClientRect();
          const x1 = (from.right - base.left) / sx + 2;
          const y1 = (from.top - base.top + from.height / 2) / sy;
          const x2 = (to.left - base.left) / sx - 2;
          const y2 = (to.top - base.top + to.height / 2) / sy;
          const dx = x2 - x1;
          const dy = y2 - y1;
          const length = Math.hypot(dx, dy);
          if (length < 4) return;
          const ux = dx / length;
          const uy = dy / length;
          const tip = 7;
          const bx = x2 - ux * tip;
          const by = y2 - uy * tip;
          const half = 4;
          const p1x = bx - uy * half;
          const p1y = by + ux * half;
          const p2x = bx + uy * half;
          const p2y = by - ux * half;
          const dash = dashed ? ` stroke-dasharray="4 5"` : "";
          arrows.push(`<line x1="${x1}" y1="${y1}" x2="${bx}" y2="${by}"
            stroke="${esc(color)}" stroke-width="1.5"${dash} />
            <polygon points="${x2},${y2} ${p1x},${p1y} ${p2x},${p2y}" fill="${esc(color)}" />`);
        };
        for (const party of root.querySelectorAll(".jn-pa-party")) {
          const user = game.users.get(party.dataset.userId);
          const color = user?.color ?? "#8d8d97";
          const player = party.querySelector(".jn-pa-player");
          const active = party.querySelector(".jn-pa-journal.is-assigned");
          const pending = party.querySelector(".jn-pa-journal.is-pending");
          addArrow(player, active, color, false);
          addArrow(player, pending, color, true);
        }
        svg.innerHTML = arrows.join("");
      };

      const clearDragState = () => {
        root.querySelectorAll(".is-dragging, .is-drop-target").forEach(element => {
          element.classList.remove("is-dragging", "is-drop-target");
        });
      };

      const resize = typeof ResizeObserver === "function"
        ? new ResizeObserver(() => drawArrows()) : null;

      function deskRow(page, kind) {
        const classes = ["jn-pa-row", "jn-pa-journal", `is-${kind}`];
        if (kind === "stored") classes.push("jn-pa-stored");
        const icon = kind === "pending" ? "fa-hourglass-half" : "fa-lock";
        const badge = kind === "pending"
          ? `<small class="jn-pa-badge">${t("JN.Private.PendingLabel")}</small>` : "";
        const menuButton = kind === "assigned" ? "" : `
          <button type="button" class="jn-pa-menu-button" aria-label="${esc(t("JN.Private.JournalMenu"))}">
            <i class="fa-solid fa-ellipsis-vertical" aria-hidden="true"></i></button>`;
        return `<div class="${classes.join(" ")}" data-id="${esc(page.id)}" data-kind="${kind}"
          ${kind === "stored" ? `draggable="true"` : ""} title="${esc(page.name)}">
          <i class="fa-solid ${icon}" aria-hidden="true"></i>
          <span class="jn-pa-name">${esc(page.name)}</span>
          ${badge}${menuButton}
        </div>`;
      }

      function render() {
        const users = recipientUsers();
        const pages = privateStore.pages();
        const activeByUser = new Map();
        const pendingByUser = new Map();
        const stored = [];
        for (const page of pages) {
          const flags = privateStore.flags(page);
          const owner = privateStore.ownerId(page);
          const pending = flags.pendingOwnerUserId;
          if (flags.state === "active" && owner && users.some(user => user.id === owner)) {
            activeByUser.set(owner, page);
          } else if (flags.state === "pending" && pending && users.some(user => user.id === pending)) {
            pendingByUser.set(pending, page);
          } else if (privateStore.isStored(page)) {
            stored.push(page);
          }
        }
        stored.sort((a, b) => a.name.localeCompare(b.name));

        const parties = users.map(user => {
          const active = activeByUser.get(user.id) ?? null;
          const pending = pendingByUser.get(user.id) ?? null;
          const empty = !active;
          return `<div class="jn-pa-party${empty ? " jn-pa-empty-slot" : ""}" data-user-id="${esc(user.id)}">
            <div class="jn-pa-player${empty ? " jn-pa-empty" : ""}" data-user-id="${esc(user.id)}">
              <span class="jn-pa-color" style="background:${esc(user.color ?? "#8d8d97")}"></span>
              <span class="jn-pa-name">${esc(user.name)}</span>
            </div>
            <div class="jn-pa-desk-slot" data-user-id="${esc(user.id)}">
              ${active ? deskRow(active, "assigned") : `<div class="jn-pa-desk-empty">${t("JN.Private.NoJournal")}</div>`}
              ${pending ? deskRow(pending, "pending") : ""}
            </div>
          </div>`;
        }).join("");

        const storedMarkup = stored.length
          ? `<div class="jn-pa-stored-list">${stored.map(page => deskRow(page, "stored")).join("")}</div>`
          : `<div class="jn-pa-stored-empty">${t("JN.Private.AdminEmpty")}</div>`;

        root.innerHTML = `
          <p class="journalinator-meta">${t("JN.Private.AdminHint")}</p>
          <div class="jn-pa-scroll"><div class="jn-pa-rows">
            <div class="jn-pa-headings">
              <div class="jn-pa-heading">${t("JN.Private.Players")}</div>
              <div class="jn-pa-heading">${t("JN.Private.Journals")}</div>
            </div>
            <svg class="jn-pa-links" aria-hidden="true"></svg>
            ${parties}
          </div></div>
          <div class="jn-pa-storage">
            <div class="jn-pa-heading">${t("JN.Private.Unassigned")}</div>
            ${storedMarkup}
          </div>
          <div class="jn-pa-footer">
            <button type="button" class="jn-private-admin-create">${t("JN.Private.CreateForPlayer")}</button>
          </div>`;
        root.appendChild(menu);
        bind();
        resize?.disconnect();
        resize?.observe(root.querySelector(".jn-pa-rows"));
        const frame = globalThis.requestAnimationFrame ?? (cb => setTimeout(cb, 0));
        frame(() => { if (root.isConnected) drawArrows(); });
      }

      function bind() {
        root.querySelector(".jn-private-admin-create")?.addEventListener("click", () => {
          run(async () => { await privateStore.createStored(); });
        });
        root.querySelectorAll(".jn-pa-journal").forEach(row => {
          const page = privateStore.findById(row.dataset.id);
          if (!page) return;
          row.querySelector(".jn-pa-menu-button")?.addEventListener("click", event => {
            event.stopPropagation();
            const rect = event.currentTarget.getBoundingClientRect();
            showMenu(page, rect.left, rect.bottom);
          });
          if (row.dataset.kind === "stored") {
            row.addEventListener("dragstart", event => {
              draggedPageId = page.id;
              row.classList.add("is-dragging");
              try {
                event.dataTransfer?.setData("text/plain", page.id);
                if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
              } catch { /* best effort */ }
            });
            row.addEventListener("dragend", () => {
              draggedPageId = null;
              clearDragState();
            });
          }
        });
        root.querySelectorAll(".jn-pa-party").forEach(party => {
          party.addEventListener("dragover", event => {
            if (!draggedPageId) return;
            event.preventDefault();
            try { if (event.dataTransfer) event.dataTransfer.dropEffect = "move"; } catch { /* ignore */ }
            party.classList.add("is-drop-target");
          });
          party.addEventListener("dragleave", event => {
            if (event.relatedTarget && party.contains(event.relatedTarget)) return;
            party.classList.remove("is-drop-target");
          });
          party.addEventListener("drop", event => {
            event.preventDefault();
            const pageId = draggedPageId
              || (() => { try { return event.dataTransfer?.getData("text/plain"); } catch { return ""; } })();
            const userId = party.dataset.userId;
            draggedPageId = null;
            clearDragState();
            const page = pageId ? privateStore.findById(pageId) : null;
            if (!page || !userId || !privateStore.isStored(page)) return;
            run(() => privateStore.assign(page, userId));
          });
        });
      }

          const onPointerDown = event => {
            const doc = dialogElement.ownerDocument ?? globalThis.document;
            const target = event.target;
            if (!menu.hidden && !menu.contains(target)
                && !event.target?.closest?.(".jn-pa-menu-button")) closeMenu();
          };
          const onKeyDown = event => {
            if (event.key !== "Escape" || menu.hidden) return;
            event.preventDefault();
            event.stopPropagation();
            closeMenu();
          };
          const doc = dialogElement.ownerDocument ?? globalThis.document;
          doc?.addEventListener?.("pointerdown", onPointerDown, true);
          doc?.addEventListener?.("keydown", onKeyDown, true);
          let bringTimer = null;
          let disposed = false;
          cleanup = () => {
            if (disposed) return;
            disposed = true;
            closeMenu();
            resize?.disconnect();
            if (bringTimer !== null) globalThis.clearTimeout(bringTimer);
            bringTimer = null;
            doc?.removeEventListener?.("pointerdown", onPointerDown, true);
            doc?.removeEventListener?.("keydown", onKeyDown, true);
            if (activePrivateAdminDialog === dialog) activePrivateAdminDialog = null;
          };
          if (typeof dialog.addEventListener === "function") {
            dialog.addEventListener("close", () => cleanup?.());
          }
          render();
          bringFront();
          bringTimer = globalThis.setTimeout(() => {
            bringTimer = null;
            if (dialog?.element?.isConnected !== false) bringFront();
          }, 0);
          bringTimer?.unref?.();
        }
      });
    } finally {
      cleanup?.();
      cleanup = null;
      activePrivateAdminDialog = null;
      activePrivateAdmin = null;
    }
  })();
  return activePrivateAdmin;
}
