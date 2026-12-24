/**
 * Foundry v14 exposes the concrete class as `foundry.applications.apps.FilePicker.implementation`;
 * older builds use the same namespace without `.implementation`, or the legacy global. Keep all
 * three in the fallback chain so every image action stays reachable.
 */
function foundryFilePicker() {
  const FilePicker = globalThis.foundry?.applications?.apps?.FilePicker;
  return FilePicker?.implementation ?? FilePicker ?? globalThis.FilePicker ?? null;
}

const PICKER_OPEN_CLASS = "jn-file-picker-open";
let openPickerDepth = 0;

/**
 * Foundry's dark theme renders `.application .window-content` with `backdrop-filter: blur(4px)`
 * over a translucent window. While the world is paused that blurs the pause label behind the
 * native file browser. Scoped CSS removes the blur and makes the picker opaque only while a
 * picker opened by this module is active.
 */
function markFilePickerOpen() {
  openPickerDepth += 1;
  try { globalThis.document?.body?.classList?.add(PICKER_OPEN_CLASS); } catch { /* best effort */ }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    openPickerDepth = Math.max(0, openPickerDepth - 1);
    if (openPickerDepth > 0) return;
    try { globalThis.document?.body?.classList?.remove(PICKER_OPEN_CLASS); } catch { /* best effort */ }
  };
}

/**
 * FilePicker versions differ on whether closing the window invokes the `close` option. Wrap the
 * instance's own `close` method too so cancelling via the window button never leaves the body
 * class (and its opaque picker styling) behind.
 */
function bindPickerClose(picker, onClose) {
  if (!picker) return;
  for (const method of ["close", "destroy"]) {
    const original = picker[method];
    if (typeof original !== "function") continue;
    try {
      picker[method] = function (...args) {
        onClose();
        return original.apply(this, args);
      };
    } catch { /* non-writable method: the close option still covers normal closes */ }
  }
}

/** True while the native picker's rendered application is still attached to the page. */
function pickerElementOpen(picker) {
  const element = picker?.element ?? picker?.window?.element ?? null;
  return element?.isConnected === true;
}

/**
 * Opens Foundry's asset browser and resolves the picked Foundry image path, or null when the
 * picker is cancelled, closed, unavailable or fails. This is the direct-picker bridge used by
 * quick image actions; callers must still validate the returned value before storing it.
 *
 * @returns {Promise<string|null>}
 */
export function pickImagePath() {
  const Picker = foundryFilePicker();
  if (!Picker) return Promise.resolve(null);
  return new Promise(resolve => {
    let settled = false;
    let picker = null;
    const release = markFilePickerOpen();
    const finish = (value, releaseNow = true) => {
      if (releaseNow) release();
      if (settled) return;
      settled = true;
      if (!releaseNow && !pickerElementOpen(picker)) release();
      resolve(typeof value === "string" && value.trim() ? value.trim() : null);
    };
    try {
      picker = new Picker({
        type: "image",
        current: "",
        // If Foundry keeps the picker visible after the callback, its opacity stays until close.
        callback: path => finish(path, false),
        // Closing the native picker must settle the caller instead of leaving it waiting.
        close: () => finish(null)
      });
      bindPickerClose(picker, () => finish(null));
      if (typeof picker.browse === "function") picker.browse();
      else picker.render?.({ force: true });
    } catch (error) {
      console.error("Journalinator: could not open the file picker", error);
      finish(null);
    }
  });
}

/**
 * Opens Foundry's asset browser and writes the picked path into an input element.
 */
export function pickImage(input) {
  const Picker = foundryFilePicker();
  if (!Picker || !input) return;

  const release = markFilePickerOpen();
  let picker = null;
  try {
    const current = input.value?.trim() || "";
    picker = new Picker({
      type: "image",
      // An external URL is not a data path; start the browser at its last directory instead.
      current: /^https?:\/\//i.test(current) ? "" : current,
      callback: path => {
        if (!pickerElementOpen(picker)) release();
        input.value = path ?? "";
        input.dispatchEvent(new Event("change", { bubbles: true }));
        input.focus();
        input.select?.();
      },
      close: release
    });
    bindPickerClose(picker, release);
    if (typeof picker.browse === "function") picker.browse();
    else picker.render?.({ force: true });
  } catch (err) {
    release();
    console.error("Journalinator: could not open the file picker", err);
  }
}
