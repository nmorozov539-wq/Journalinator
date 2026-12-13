/*
 * Small, dependency-free helpers for the disposable two-player lab runner.
 *
 * This file is test-tooling only. It is never imported by the shipping module.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

/** Shipping entries that must match between the checkout and the served lab copy. */
export const MODULE_TREE_ENTRIES = Object.freeze([
  "scripts",
  "lang",
  "styles",
  "assets",
  "module.json"
]);

const WALK_IGNORES = new Set([".git", "node_modules", ".DS_Store"]);

export function randomId(bytes = 8) {
  return crypto.randomBytes(bytes).toString("hex");
}

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function nowIso() {
  return new Date().toISOString();
}

export function sanitizeName(value) {
  return String(value).replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 120)
    || "unnamed";
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

/** Sort object keys recursively so ownership maps compare independently of insertion order. */
export function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

export function canonicalJson(value) {
  return JSON.stringify(canonical(value));
}

function walkFiles(root, absolute, out, symlinks) {
  let stat;
  try {
    stat = fs.lstatSync(absolute);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) {
    const rel = path.relative(root, absolute).split(path.sep).join("/");
    let target = null;
    try {
      target = fs.readlinkSync(absolute);
    } catch {
      // Keep the null target so the mismatch is visible in the report.
    }
    symlinks.push({ path: rel, target });
    // A symlink is hashed by the content it resolves to; the link target is reported separately.
    try {
      if (fs.statSync(absolute).isDirectory()) {
        for (const child of fs.readdirSync(absolute).sort()) {
          if (WALK_IGNORES.has(child)) continue;
          walkFiles(root, path.join(absolute, child), out, symlinks);
        }
        return;
      }
    } catch {
      return;
    }
  } else if (stat.isDirectory()) {
    for (const child of fs.readdirSync(absolute).sort()) {
      if (WALK_IGNORES.has(child)) continue;
      walkFiles(root, path.join(absolute, child), out, symlinks);
    }
    return;
  } else if (!stat.isFile()) {
    return;
  }
  out.push(absolute);
}

/**
 * Hash the shipping portions of a module tree. The hash covers relative path, byte length and
 * content. Symlink targets are recorded so a copied tree and a symlinked tree can be compared
 * deliberately rather than by accident.
 */
export function hashTree(root, entries = MODULE_TREE_ENTRIES) {
  const resolvedRoot = path.resolve(root);
  const files = [];
  const symlinks = [];
  for (const entry of entries) {
    const absolute = path.join(resolvedRoot, entry);
    if (!fs.existsSync(absolute)) continue;
    walkFiles(resolvedRoot, absolute, files, symlinks);
  }
  files.sort();
  const tree = crypto.createHash("sha256");
  const perFile = {};
  for (const file of files) {
    const rel = path.relative(resolvedRoot, file).split(path.sep).join("/");
    const bytes = fs.readFileSync(file);
    const digest = crypto.createHash("sha256").update(bytes).digest("hex");
    perFile[rel] = digest;
    tree.update(rel);
    tree.update("\0");
    tree.update(String(bytes.length));
    tree.update("\0");
    tree.update(bytes);
  }
  return {
    root: resolvedRoot,
    realPath: fs.realpathSync(resolvedRoot),
    hash: tree.digest("hex"),
    fileCount: files.length,
    perFile,
    symlinks
  };
}

/** Return missing, extra and content-changed paths between two hashTree results. */
export function diffTrees(left, right) {
  const leftPaths = new Set(Object.keys(left.perFile));
  const rightPaths = new Set(Object.keys(right.perFile));
  const missing = [...leftPaths].filter(file => !rightPaths.has(file));
  const extra = [...rightPaths].filter(file => !leftPaths.has(file));
  const changed = [...leftPaths].filter(file => rightPaths.has(file)
    && left.perFile[file] !== right.perFile[file]);
  return { missing, extra, changed, equal: !missing.length && !extra.length && !changed.length };
}

/** Copy only the shipping entries from a checkout/worktree into the disposable lab module. */
export function syncModuleEntries(source, target, entries = MODULE_TREE_ENTRIES) {
  fs.mkdirSync(target, { recursive: true });
  for (const entry of entries) {
    const from = path.join(source, entry);
    const to = path.join(target, entry);
    if (!fs.existsSync(from)) {
      throw new Error(`module source is missing ${entry}: ${from}`);
    }
    fs.rmSync(to, { recursive: true, force: true });
    fs.cpSync(from, to, { recursive: true, force: true, dereference: false });
  }
}

/** Materialize a tracked git ref as a clean source tree for a reproducible run. */
export function snapshotGitRef(repository, ref, destination) {
  const archive = execFileSync("git", ["-C", repository, "archive", ref], {
    maxBuffer: 512 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"]
  });
  fs.rmSync(destination, { recursive: true, force: true });
  fs.mkdirSync(destination, { recursive: true });
  execFileSync("tar", ["-x", "-C", destination], {
    input: archive,
    maxBuffer: 512 * 1024 * 1024,
    stdio: ["pipe", "ignore", "pipe"]
  });
  return destination;
}

export function gitResolve(directory, ref) {
  try {
    return execFileSync("git", ["-C", directory, "rev-parse", `${ref}^{commit}`], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]
    }).trim();
  } catch {
    return null;
  }
}

export function gitInfo(directory) {
  const run = args => {
    try {
      return execFileSync("git", ["-C", directory, ...args], {
        encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]
      }).trim();
    } catch {
      return null;
    }
  };
  return {
    commit: run(["rev-parse", "HEAD"]),
    branch: run(["branch", "--show-current"]),
    status: run(["status", "--porcelain"]),
    describe: run(["describe", "--always", "--dirty"])
  };
}

export function fileSha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

export function textSha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

export function tail(file, maxBytes = 16000) {
  try {
    const stat = fs.statSync(file);
    const start = Math.max(0, stat.size - maxBytes);
    const fd = fs.openSync(file, "r");
    const buffer = Buffer.alloc(stat.size - start);
    fs.readSync(fd, buffer, 0, buffer.length, start);
    fs.closeSync(fd);
    return buffer.toString("utf8");
  } catch {
    return "";
  }
}

/** Minimal URL helper for the lab's local-only server. */
export function urlFor(baseUrl, pathname) {
  return new URL(pathname, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`).toString();
}
