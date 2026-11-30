import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = name => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
const manifest = JSON.parse(read("module.json"));
const packageJson = JSON.parse(read("package.json"));
const script = read("tools/package-stylized.sh");

test("module and package versions agree with the manifest download URL", () => {
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/, "module.json needs a release version");
  assert.equal(packageJson.version, manifest.version, "package.json and module.json versions differ");
  assert.equal(
    manifest.download,
    `https://github.com/nmorozov539-wq/Journalinator/releases/download/`
      + `v${manifest.version}/Journalinator-v${manifest.version}.zip`,
    "module.json download URL must match the current version"
  );
  assert.equal(
    manifest.manifest,
    "https://github.com/nmorozov539-wq/Journalinator/releases/latest/download/module.json",
    "the manifest installer URL stays on the latest release"
  );
});

test("the packaging script excludes design archive and screenshot directories", () => {
  for (const directory of ["archive", "screenshots"]) {
    const path = `$MODULE_DIR/docs/appearance-api/${directory}`;
    assert.match(
      script,
      new RegExp(`^rm -rf "${path.replace(/[$/]/g, "\\$&")}"$`, "m"),
      `tools/package-stylized.sh must remove ${path} from the module archive`
    );
  }
});

test("the packaging script still excludes tests, node_modules, source maps and old dist", () => {
  assert.doesNotMatch(script, /cp[^\n]*\bnode_modules\b/, "node_modules must not be copied");
  assert.doesNotMatch(script, /cp[^\n]*\/tests\b/, "tests must not be copied");
  assert.doesNotMatch(script, /cp[^\n]*\/dist\b/, "the stale dist tree must not be copied");
  assert.match(script, /find "\$MODULE_DIR" -name '\*\.map' -delete/, "source maps must be removed");
  assert.match(
    script,
    /cp -a "\$ROOT\/scripts" "\$ROOT\/styles" "\$ROOT\/lang" "\$ROOT\/assets" "\$MODULE_DIR\/"/,
    "the runtime scripts, styles, lang and assets directories must still ship"
  );
});
