/**
 * Per-tab editor identity.
 *
 * The tab id names this tab's draft and is persisted in sessionStorage (never
 * localStorage), so a reload can reclaim the same tab's recovery draft. Page-session ids for
 * the lease are generated separately with `randomId("page-")`; this module owns both
 * generators. Exported from `app/editor.mjs` for existing callers and tests.
 */

export const TAB_SESSION_ID_KEY = "journalinator.editor.sessionId";
const MAX_SESSION_ID_LENGTH = 100;

let fallbackSequence = 0;

export function randomId(prefix = "") {
  const cryptoApi = globalThis.crypto;
  let body = "";
  if (cryptoApi?.randomUUID) {
    try {
      body = cryptoApi.randomUUID();
    } catch {
      body = "";
    }
  }
  if (!body && cryptoApi?.getRandomValues) {
    const bytes = new Uint8Array(16);
    cryptoApi.getRandomValues(bytes);
    body = [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
  }
  if (!body) {
    fallbackSequence += 1;
    body = `${Date.now().toString(36)}-${fallbackSequence.toString(36)}`;
  }
  return `${prefix}${body}`.slice(0, MAX_SESSION_ID_LENGTH);
}

function sessionStorageSafe() {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Per-tab id persisted in sessionStorage (never localStorage). The id names this tab's
 * draft and is reused when the lease is re-begun, so a reload can reclaim the same tab's
 * lease; it is not a fresh lease id.
 */
export function getTabSessionId(storage = sessionStorageSafe()) {
  try {
    const existing = storage?.getItem?.(TAB_SESSION_ID_KEY);
    if (typeof existing === "string" && existing && existing.length <= MAX_SESSION_ID_LENGTH) {
      return existing;
    }
    const id = randomId("tab-");
    storage?.setItem?.(TAB_SESSION_ID_KEY, id);
    return id;
  } catch {
    return randomId("tab-");
  }
}
