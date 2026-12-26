/**
 * Immutable appearance definition registry.
 *
 * Definitions are session registrations, not settings. JSON data is cloned and
 * deeply frozen; a note-renderer's executable callbacks stay in a private
 * runtime entry and are never part of the serializable envelope.
 */
import { KIND_DOMAINS, KINDS, SCHEMA_VERSION } from "./types.mjs";
import { cloneJson, deepFreeze, kindInDomain, validateDefinition } from "./schema.mjs";

function registryKey(kind, id) {
  return `${kind}\u0000${id}`;
}

function callbackEnvelope(definition) {
  if (definition.kind !== "note-renderer" || !definition.renderer) return null;
  const renderer = definition.renderer;
  if (!renderer || typeof renderer !== "object" || renderer.apiVersion !== 1) return null;
  const supports = typeof renderer.supports === "function" ? renderer.supports : null;
  if (!supports) return null;
  return {
    apiVersion: 1,
    supports,
    detect: typeof renderer.detect === "function" ? renderer.detect : null,
    render: typeof renderer.render === "function" ? renderer.render : null
  };
}

export function createRegistry() {
  const entries = new Map();
  const callbacks = new Map();
  const builtins = new Set();
  let revision = 0;

  /** Deterministic path, optionally filtered to one kind/domain before sorting. */
  function publicList({ kind = null, domain = null } = {}) {
    const definitions = [];
    for (const entry of entries.values()) {
      const definition = entry.definition;
      if (kind && definition.kind !== kind) continue;
      if (domain && !kindInDomain(definition.kind, domain)) continue;
      definitions.push(definition);
    }
    return definitions.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  const registry = {
    get revision() { return revision; },

    /**
     * Registers one definition. The optional `builtin` flag is registry policy
     * available only to the module's own built-in installer.
     */
    register(definition, { builtin = false } = {}) {
      const result = validateDefinition(definition);
      if (!result.ok) {
        const error = new Error(result.error.message);
        error.code = result.error.code;
        error.path = result.error.path;
        throw error;
      }
      const clean = result.value;
      if (!KINDS.includes(clean.kind)) throw new Error(`Journalinator: unknown appearance kind "${clean.kind}"`);
      const key = registryKey(clean.kind, clean.id);
      if (entries.has(key)) {
        const error = new Error(`Journalinator: definition "${clean.kind}:${clean.id}" is already registered`);
        error.code = "invalid";
        throw error;
      }
      const callbacksEntry = callbackEnvelope(definition);
      const frozen = deepFreeze(cloneJson(clean));
      revision += 1;
      entries.set(key, { definition: frozen, kind: clean.kind, id: clean.id, revision });
      if (callbacksEntry) callbacks.set(clean.id, Object.freeze(callbacksEntry));
      if (builtin) builtins.add(key);
      return frozen;
    },

    /** Removes a session definition. Built-ins and unknown ids return false. */
    unregister(kind, id) {
      const key = registryKey(kind, id);
      if (builtins.has(key) || !entries.has(key)) return false;
      entries.delete(key);
      // A swatch and a note-renderer may share an id (duplicates are rejected per kind).
      const rendererStillRegistered = [...entries.values()]
        .some(entry => entry.kind === "note-renderer" && entry.id === id);
      if (!rendererStillRegistered) callbacks.delete(id);
      revision += 1;
      return true;
    },

    get(kind, id) {
      return entries.get(registryKey(kind, id))?.definition ?? null;
    },

    list({ kind = null, domain = null } = {}) {
      if (kind && !KINDS.includes(kind)) return [];
      if (domain && !Object.values(KIND_DOMAINS).some(domains => domains.includes(domain))) return [];
      return publicList({ kind, domain });
    },

    /** Runtime-only callbacks for a note renderer; never serialized. */
    getRenderer(id) {
      return callbacks.get(id) ?? null;
    },

    has(kind, id) {
      return entries.has(registryKey(kind, id));
    },

    isBuiltin(kind, id) {
      return builtins.has(registryKey(kind, id));
    },

    /** Per-reference revision so unrelated registrations do not invalidate every key. */
    revisionFor(kind, id) {
      return entries.get(registryKey(kind, id))?.revision ?? 0;
    },

    listBuiltinIds(kind) {
      return [...builtins]
        .map(key => entries.get(key))
        .filter(entry => entry && (!kind || entry.kind === kind))
        .map(entry => entry.id)
        .sort();
    },

    /**
     * Replaces the complete session registry with a fresh set of built-ins.
     * Runtime initialization calls this once; tests may call it between cases.
     */
    reset() {
      if (!entries.size && !callbacks.size && !builtins.size) return;
      entries.clear();
      callbacks.clear();
      builtins.clear();
      revision += 1;
    },

    /** Defensive snapshot of serializable definitions (for diagnostics/tests). */
    snapshot() {
      return publicList();
    },

    get schemaVersion() { return SCHEMA_VERSION; }
  };

  return Object.freeze(registry);
}

/** Shared process registry used by the public facade. Tests may create their own. */
export const definitionRegistry = createRegistry();
