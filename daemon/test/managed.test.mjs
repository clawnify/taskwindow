import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertNotManaged, managedNotice, owningInstall } from "../src/service.js";

const tmp = () => mkdtempSync(join(tmpdir(), "taskwindow-managed-"));
const CLI = fileURLToPath(new URL("../src/index.js", import.meta.url));

test("no managed file means TaskWindow is its own to update", () => {
  const dir = tmp();
  assert.equal(managedNotice(dir), null);
  assert.doesNotThrow(() => assertNotManaged(dir));
});

test("a managed file's first line is the refusal, as one bounded printable line", () => {
  const dir = tmp();
  writeFileSync(join(dir, "managed"), "\n  Update the box in the Ateam app.\u001b[31m \nsecond line\n");
  assert.equal(managedNotice(dir), "Update the box in the Ateam app.[31m");
  assert.throws(() => assertNotManaged(dir), /another installer manages this TaskWindow.*Update the box in the Ateam app/);

  writeFileSync(join(dir, "managed"), "x".repeat(1000));
  assert.equal(managedNotice(dir).length, 300);

  writeFileSync(join(dir, "managed"), "");
  assert.equal(managedNotice(dir), "another installer manages this TaskWindow", "an empty file still marks it managed");
});

test("updates target the prefix of a global install", () => {
  assert.equal(owningInstall("/usr/local/lib/node_modules/taskwindow/src/index.js", { os: "linux" }).prefix, "/usr/local");
  assert.equal(
    owningInstall("/home/u/.nvm/versions/node/v22.1.0/lib/node_modules/taskwindow/src/index.js", { os: "linux" }).prefix,
    "/home/u/.nvm/versions/node/v22.1.0",
  );
  assert.equal(owningInstall("/opt/homebrew/lib/node_modules/taskwindow/src/index.js", { os: "darwin" }).prefix, "/opt/homebrew");
  assert.equal(owningInstall("C:/Users/u/AppData/Roaming/npm/node_modules/taskwindow/src/index.js", { os: "win32" }).prefix, "C:/Users/u/AppData/Roaming/npm");
});

test("a local install is refused: npm -g --prefix would add a copy nothing runs", () => {
  for (const self of [
    "/home/u/.ateam/browser/taskwindow/node_modules/taskwindow/src/index.js",
    "/home/u/project/node_modules/taskwindow/src/index.js",
    "/home/u/.npm/_npx/0123abcd/node_modules/taskwindow/src/index.js",
  ]) {
    assert.throws(() => owningInstall(self, { os: "linux" }), /is not a global npm install/, self);
  }
});

test("`taskwindow update` on a managed install refuses before touching npm or the daemon", () => {
  const home = tmp();
  const dir = join(home, ".taskwindow");
  mkdirSync(dir);
  writeFileSync(join(dir, "managed"), "To update it, update the box in the Ateam app.\n");
  // Should the guard regress, the update must still not reach npm or a real
  // service manager on the machine running the tests: no registry, and a PATH
  // with only node on it (no launchctl, systemctl or loginctl).
  const result = spawnSync(process.execPath, [CLI, "update"], {
    env: {
      PATH: dirname(process.execPath),
      HOME: home,
      TASKWINDOW_DIR: dir,
      TASKWINDOW_PORT: "1",
      TASKWINDOW_UPDATE_CHECK_URL: "http://127.0.0.1:1/",
    },
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /update failed: another installer manages this TaskWindow.*update the box in the Ateam app/);
  assert.doesNotMatch(result.stdout, /updating v/);
  assert.equal(existsSync(join(home, ".config", "systemd", "user", "taskwindow.service")), false);
});
