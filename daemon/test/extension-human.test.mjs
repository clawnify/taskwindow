/**
 * Wonder tests for extension/tools/human.js and its wiring into computer.js
 * (run in Node with the chrome.* mock).
 *
 * The properties that matter are not "does it look human" — that is
 * unfalsifiable — but the two things a caller's correctness rests on:
 * a humanised action must land on exactly the coordinates and deltas that were
 * asked for, and it must reach the page as many events rather than one, since
 * that is the whole reason the mode exists.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL, fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { makeChrome } from "./chrome-mock.js";

const here = dirname(fileURLToPath(import.meta.url));
const TOOLS = join(here, "..", "..", "extension", "tools");

let loadCount = 0;
async function load(mock) {
  globalThis.chrome = mock.chrome;
  mock.storage.set("separateWindow", false);
  const bust = `?t=${++loadCount}`;
  const tabs = await import(pathToFileURL(join(TOOLS, "tabs.js")).href);
  const human = await import(pathToFileURL(join(TOOLS, "human.js")).href + bust);
  const computer = await import(pathToFileURL(join(TOOLS, "computer.js")).href + bust);
  return { ...tabs, human, computer: computer.computer };
}

async function session(mock) {
  const api = await load(mock);
  const created = await api.tabsCreate({ url: "https://example.com", task: "Wonder", longRunning: false });
  return { ...api, token: created.data.sessionToken, tabId: created.data.id };
}

const mouse = (mock, type) =>
  mock.cdp.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === type);

/* --------------------------------------------------------------- geometry */

test("movePath ends exactly on the target, however much it wandered on the way", async () => {
  const { human } = await load(makeChrome());
  for (let i = 0; i < 200; i++) {
    const from = { x: Math.random() * 1200, y: Math.random() * 800 };
    const to = { x: Math.round(Math.random() * 1200), y: Math.round(Math.random() * 800) };
    const path = human.movePath(from, to, { targetWidth: 1 + Math.random() * 200 });
    const last = path[path.length - 1];
    assert.equal(last.x, to.x, "the jitter belongs in the path, not the destination");
    assert.equal(last.y, to.y);
    assert.ok(path.length >= 4 && path.length <= 34, `bounded step count, got ${path.length}`);
    assert.ok(path.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y) && p.dt > 0));
  }
});

test("movePath leaves the straight line and does not repeat one fixed angle", async () => {
  const { human } = await load(makeChrome());
  const from = { x: 100, y: 100 };
  const to = { x: 900, y: 500 };
  // 600 paths, not 60. The midpoint's direction falls in ten common buckets
  // 95% of the time and in a few rare ones otherwise, so 60 paths showed 10 or
  // fewer distinct directions in 6% of runs and failed a release by chance. At
  // 600 that is less than one run in a trillion.
  const PATHS = 600;
  let bowed = 0;
  const angles = new Set();
  for (let i = 0; i < PATHS; i++) {
    const path = human.movePath(from, to, { targetWidth: 20 });
    const mid = path[Math.floor(path.length / 2)];
    // Perpendicular distance of the midpoint from the straight line.
    const off = Math.abs((to.y - from.y) * mid.x - (to.x - from.x) * mid.y + to.x * from.y - to.y * from.x) /
      Math.hypot(to.x - from.x, to.y - from.y);
    if (off > 2) bowed++;
    angles.add(Math.round(Math.atan2(mid.y - from.y, mid.x - from.x) * 40));
  }
  assert.ok(bowed > PATHS * (5 / 6), `paths should curve, only ${bowed}/${PATHS} did`);
  assert.ok(angles.size > 10, `directions should spread, saw ${angles.size} distinct`);
});

test("movePath decelerates into the target rather than arriving at full speed", async () => {
  const { human } = await load(makeChrome());
  const path = human.movePath({ x: 0, y: 0 }, { x: 800, y: 0 }, { targetWidth: 200 });
  const step = (i) => Math.hypot(path[i].x - path[i - 1].x, path[i].y - path[i - 1].y);
  const mid = step(Math.floor(path.length / 2));
  const end = step(path.length - 1);
  assert.ok(mid > end * 2, `minimum-jerk peaks in the middle: mid ${mid.toFixed(1)} vs end ${end.toFixed(1)}`);
});

/* ----------------------------------------------------------------- scroll */

test("scrollPlan splits unevenly but its deltas sum to exactly what was asked", async () => {
  const { human } = await load(makeChrome());
  let multi = 0;
  let equalSlices = 0;
  for (let i = 0; i < 300; i++) {
    const dy = Math.round((Math.random() - 0.5) * 4000);
    const dx = Math.round((Math.random() - 0.5) * 400);
    const plan = human.scrollPlan(dx, dy);
    const sy = plan.reduce((a, b) => a + b.dy, 0);
    const sx = plan.reduce((a, b) => a + b.dx, 0);
    assert.ok(Math.abs(sy - dy) < 1e-9, `dy must be exact: asked ${dy}, planned ${sy}`);
    assert.ok(Math.abs(sx - dx) < 1e-9, `dx must be exact: asked ${dx}, planned ${sx}`);
    assert.ok(plan.every((b) => b.speed >= 650 && b.speed <= 1150 && b.pauseMs > 0));
    if (plan.length > 1) {
      multi++;
      const sizes = plan.map((b) => Math.abs(b.dy));
      if (Math.max(...sizes) === Math.min(...sizes)) equalSlices++;
    }
  }
  assert.ok(multi > 200, `long scrolls should break up, only ${multi}/300 did`);
  // Counted over the run, not asserted on every plan: two bursts round to
  // exactly half each about once in 60,000 plans, which failed 0.4% of runs.
  assert.ok(equalSlices <= 5, `bursts must not be equal slices, ${equalSlices}/${multi} were`);
});

test("a human scroll reaches the page as several gestures, with Chrome's inverted sign", async () => {
  const mock = makeChrome();
  const { computer, token, tabId } = await session(mock);
  mock.cdp.length = 0;

  const res = await computer({ action: "scroll", human: true, dy: 1600, x: 400, y: 300, tabId, sessionToken: token });

  const gestures = mock.cdp.filter((c) => c.method === "Input.synthesizeScrollGesture");
  assert.ok(gestures.length >= 2, `expected several bursts, got ${gestures.length}`);
  assert.equal(mouse(mock, "mouseWheel").length, 0, "the jumbo single wheel event is what we are replacing");
  const travelled = gestures.reduce((a, g) => a + g.params.yDistance, 0);
  assert.ok(
    Math.abs(travelled + 1600) < 1e-6,
    `yDistance is positive-is-up, so scrolling down 1600 must total -1600, got ${travelled}`
  );
  assert.ok(gestures.every((g) => g.params.preventFling === true), "fling would make the landing offset unpredictable");
  assert.match(res.text, /human burst/);
});

test("a scroll below the floor stays a single plain event", async () => {
  const mock = makeChrome();
  const { computer, token, tabId } = await session(mock);
  mock.cdp.length = 0;
  await computer({ action: "scroll", human: true, dy: 40, x: 400, y: 300, tabId, sessionToken: token });
  assert.equal(mock.cdp.filter((c) => c.method === "Input.synthesizeScrollGesture").length, 0);
  assert.equal(mouse(mock, "mouseWheel").length, 1, "a 40px nudge is a nudge for a hand too");
});

/* ------------------------------------------------------------------ click */

test("a human click approaches over many moves and presses on the exact pixel", async () => {
  const mock = makeChrome();
  const { computer, token, tabId } = await session(mock);
  mock.cdp.length = 0;

  await computer({ action: "left_click", human: true, x: 640, y: 420, targetWidth: 90, tabId, sessionToken: token });

  const moves = mouse(mock, "mouseMoved");
  assert.ok(moves.length >= 5, `the pointer must travel, got ${moves.length} moves`);
  const last = moves[moves.length - 1].params;
  assert.deepEqual([last.x, last.y], [640, 420], "it settles on the requested pixel before pressing");
  const down = mouse(mock, "mousePressed");
  const up = mouse(mock, "mouseReleased");
  assert.equal(down.length, 1);
  assert.equal(up.length, 1);
  assert.deepEqual([down[0].params.x, down[0].params.y], [640, 420]);
  // Ordering: every move precedes the press.
  assert.ok(
    mock.cdp.findIndex((c) => c.params?.type === "mousePressed") >
      mock.cdp.findLastIndex((c) => c.params?.type === "mouseMoved" && c.params.x === 640 && c.params.y === 420) - 1
  );
});

test("the next click starts from where the last one left the pointer", async () => {
  const mock = makeChrome();
  const { computer, human, token, tabId } = await session(mock);
  await computer({ action: "left_click", x: 100, y: 100, tabId, sessionToken: token });
  mock.cdp.length = 0;
  await computer({ action: "left_click", human: true, x: 900, y: 600, tabId, sessionToken: token });
  const first = mouse(mock, "mouseMoved")[0].params;
  assert.ok(
    Math.hypot(first.x - 100, first.y - 100) < 200,
    `a humanised move should continue from (100,100), started at (${first.x}, ${first.y})`
  );
  void human;
});

test("a double click keeps both presses inside the OS double-click window", async () => {
  const mock = makeChrome();
  const { computer, token, tabId } = await session(mock);
  mock.cdp.length = 0;
  const started = Date.now();
  await computer({ action: "double_click", human: true, x: 300, y: 200, tabId, sessionToken: token });
  const presses = mouse(mock, "mousePressed");
  assert.equal(presses.length, 2);
  assert.deepEqual(presses.map((p) => p.params.clickCount), [1, 2]);
  assert.ok(Date.now() - started < 3000, "a humanised double click is still a double click, not a pause");
});

/* ------------------------------------------------------------------- type */

test("human typing sends real per-character key events, not a bulk insert", async () => {
  const mock = makeChrome();
  const { computer, token, tabId } = await session(mock);
  mock.cdp.length = 0;

  const res = await computer({ action: "type", human: true, text: "ab c", tabId, sessionToken: token });

  assert.equal(mock.cdp.filter((c) => c.method === "Input.insertText").length, 0, "insertText fires no key events at all");
  const keys = mock.cdp.filter((c) => c.method === "Input.dispatchKeyEvent");
  assert.equal(keys.length, 8, "four characters, keyDown + keyUp each");
  assert.deepEqual(
    keys.filter((k) => k.params.type === "keyDown").map((k) => k.params.text),
    ["a", "b", " ", "c"]
  );
  assert.deepEqual(
    keys.filter((k) => k.params.type === "keyDown").map((k) => k.params.code),
    ["KeyA", "KeyB", "Space", "KeyC"]
  );
  assert.match(res.text, /real key events/);
});

test("punctuation is sent as its own key, never as an editing key (#40)", async () => {
  const mock = makeChrome();
  const { computer, token, tabId } = await session(mock);
  mock.cdp.length = 0;

  await computer({ action: "type", human: true, text: "a.#(A", tabId, sessionToken: token });

  const downs = mock.cdp.filter((c) => c.method === "Input.dispatchKeyEvent" && c.params.type === "keyDown");
  assert.deepEqual(
    downs.map((k) => [k.params.text, k.params.code, k.params.windowsVirtualKeyCode, k.params.modifiers]),
    [["a", "KeyA", 65, 0], [".", "Period", 190, 0], ["#", "Digit3", 51, 8], ["(", "Digit9", 57, 8], ["A", "KeyA", 65, 8]]
  );
});

test("no printable ASCII character maps to an editing or navigation key", async () => {
  const { usKey } = await import(pathToFileURL(join(TOOLS, "keys.js")).href);
  // Backspace, Tab, Enter, Escape, PageUp…ArrowDown, Insert, Delete: keys
  // Chrome acts on by vk alone, whatever text the event carries.
  const editing = new Set([8, 9, 13, 27, 33, 34, 35, 36, 37, 38, 39, 40, 45, 46]);
  for (let c = 32; c <= 126; c++) {
    const ch = String.fromCharCode(c);
    const { code, vk } = usKey(ch);
    assert.ok(code, `${JSON.stringify(ch)} has a physical key`);
    assert.ok(c === 32 || !editing.has(vk), `${JSON.stringify(ch)} must not be sent as vk ${vk}`);
  }
  assert.deepEqual(usKey("é"), { code: "", vk: 0, shift: false }, "off-layout characters ride on text alone");
});

test('a single-character "key" presses that key, so "." is not Delete', async () => {
  const mock = makeChrome();
  const { computer, token, tabId } = await session(mock);
  mock.cdp.length = 0;

  await computer({ action: "key", key: ".", tabId, sessionToken: token });

  const down = mock.cdp.find((c) => c.method === "Input.dispatchKeyEvent" && c.params.type === "keyDown");
  assert.equal(down.params.code, "Period");
  assert.equal(down.params.windowsVirtualKeyCode, 190);
  assert.equal(down.params.text, ".");
});

test('a key named by its code ("Period", "KeyA") presses that key', async () => {
  const mock = makeChrome();
  const { computer, token, tabId } = await session(mock);
  mock.cdp.length = 0;

  await computer({ action: "key", key: "Period", tabId, sessionToken: token });
  await computer({ action: "key", key: "Control+KeyA", tabId, sessionToken: token });

  const downs = mock.cdp.filter((c) => c.method === "Input.dispatchKeyEvent" && c.params.type === "keyDown");
  assert.deepEqual(
    downs.map((k) => [k.params.key, k.params.code, k.params.windowsVirtualKeyCode, k.params.modifiers]),
    [[".", "Period", 190, 0], ["a", "KeyA", 65, 2]]
  );
});

test("double and triple clicks are left clicks, so they select the word and the field (#44)", async () => {
  for (const human of [false, true]) {
    const mock = makeChrome();
    const { computer, token, tabId } = await session(mock);
    for (const [action, clicks] of [["double_click", 2], ["triple_click", 3]]) {
      mock.cdp.length = 0;
      await computer({ action, human, x: 300, y: 200, tabId, sessionToken: token });
      const presses = mouse(mock, "mousePressed");
      assert.deepEqual(
        presses.map((p) => [p.params.button, p.params.buttons, p.params.clickCount]),
        Array.from({ length: clicks }, (_, i) => ["left", 1, i + 1]),
        `${action} with human: ${human}`
      );
      assert.ok(mouse(mock, "mouseReleased").every((r) => r.params.button === "left"));
    }
  }
});

async function keyDowns(os, keys) {
  const mock = makeChrome();
  mock.flags.os = os;
  const { computer, token, tabId } = await session(mock);
  mock.cdp.length = 0;
  for (const key of keys) await computer({ action: "key", key, tabId, sessionToken: token });
  return mock.cdp
    .filter((c) => c.method === "Input.dispatchKeyEvent" && c.params.type !== "keyUp")
    .map((c) => c.params);
}

test("on macOS, select all and undo send their editing command with the key (#41)", async () => {
  const keys = ["Meta+a", "Control+a", "Control+A", "Meta+z", "Control+Shift+z", "Meta+Backspace", "Meta+ArrowLeft"];
  const downs = await keyDowns("mac", keys);
  assert.deepEqual(
    downs.map((d) => [d.code, d.modifiers, d.commands]),
    [
      ["KeyA", 4, ["selectAll"]],
      ["KeyA", 2, ["selectAll"]], // what an agent means by Ctrl+A; the page still sees Control
      ["KeyA", 2, ["selectAll"]],
      ["KeyZ", 4, ["undo"]],
      ["KeyZ", 10, ["redo"]],
      ["Backspace", 4, ["deleteToBeginningOfLine"]],
      ["ArrowLeft", 4, ["moveToLeftEndOfLine"]],
    ]
  );
});

test("copy, cut and paste never reach the user's clipboard", async () => {
  const downs = await keyDowns("mac", ["Meta+c", "Meta+x", "Meta+v", "Control+c", "Control+v"]);
  assert.equal(downs.length, 5);
  assert.ok(downs.every((d) => d.commands === undefined), JSON.stringify(downs.map((d) => d.commands)));
});

test("off macOS no commands are sent: Chrome's own key table does the editing", async () => {
  const downs = await keyDowns("linux", ["Control+a", "Meta+a", "Control+z"]);
  assert.ok(downs.every((d) => d.commands === undefined));
});

test('"Control+A" presses Control and A, not Control+Shift+A', async () => {
  const [down] = await keyDowns("linux", ["Control+A"]);
  assert.deepEqual([down.key, down.code, down.modifiers], ["a", "KeyA", 2]);
});

test("an emoji is typed as one key, not two lone surrogates", async () => {
  const mock = makeChrome();
  const { computer, token, tabId } = await session(mock);
  mock.cdp.length = 0;

  await computer({ action: "type", human: true, text: "a😀b", tabId, sessionToken: token });

  const downs = mock.cdp.filter((c) => c.method === "Input.dispatchKeyEvent" && c.params.type === "keyDown");
  assert.deepEqual(downs.map((k) => k.params.text), ["a", "😀", "b"]);
});

test("typing more than a human would type becomes a paste, and says so", async () => {
  const mock = makeChrome();
  const { computer, human, token, tabId } = await session(mock);
  mock.cdp.length = 0;
  const long = "x".repeat(human.PASTE_THRESHOLD + 1);

  const res = await computer({ action: "type", human: true, text: long, tabId, sessionToken: token });

  assert.equal(mock.cdp.filter((c) => c.method === "Input.dispatchKeyEvent").length, 0);
  assert.equal(mock.cdp.filter((c) => c.method === "Input.insertText").length, 1);
  assert.match(res.text, /as a paste/);
});

test("typePlan keeps a long string inside the time budget", async () => {
  const { human } = await load(makeChrome());
  const plan = human.typePlan("y".repeat(human.PASTE_THRESHOLD), { budgetMs: 4000 });
  assert.equal(plan.mode, "keys");
  const total = plan.keys.reduce((a, k) => a + k.delayMs + k.hold, 0);
  assert.ok(total <= 4001, `budget respected, planned ${Math.round(total)}ms`);
  assert.ok(new Set(plan.keys.map((k) => k.delayMs)).size > 50, "intervals must vary, not tick");
});

/* ------------------------------------------------------------------- idle */

test("idle drifts the cursor and leaves the scroll offset exactly where it was", async () => {
  const mock = makeChrome();
  const { computer, token, tabId } = await session(mock);
  mock.cdp.length = 0;

  const res = await computer({ action: "idle", human: true, dy: 45, tabId, sessionToken: token });

  assert.ok(mouse(mock, "mouseMoved").length >= 2, "the cursor should wander");
  assert.equal(mouse(mock, "mousePressed").length, 0, "idle never clicks anything");
  const gestures = mock.cdp.filter((c) => c.method === "Input.synthesizeScrollGesture");
  const net = gestures.reduce((a, g) => a + g.params.yDistance, 0);
  assert.ok(Math.abs(net) < 1e-6, `the jiggle must net to zero, ended ${net} off`);
  assert.match(res.text, /returned to the same offset/);
});

test("without human:true nothing changes", async () => {
  const mock = makeChrome();
  const { computer, token, tabId } = await session(mock);
  mock.cdp.length = 0;
  await computer({ action: "left_click", x: 50, y: 60, tabId, sessionToken: token });
  await computer({ action: "scroll", dy: 2000, x: 10, y: 10, tabId, sessionToken: token });
  await computer({ action: "type", text: "hello", tabId, sessionToken: token });
  assert.equal(mouse(mock, "mouseMoved").length, 1);
  assert.equal(mouse(mock, "mouseWheel").length, 1);
  assert.equal(mock.cdp.filter((c) => c.method === "Input.insertText").length, 1);
  assert.equal(mock.cdp.filter((c) => c.method === "Input.synthesizeScrollGesture").length, 0);
});

test("a Chromium without the experimental gesture command still scrolls, in ticks", async () => {
  const mock = makeChrome();
  const { computer, token, tabId } = await session(mock);
  const real = mock.chrome.debugger.sendCommand;
  mock.chrome.debugger.sendCommand = async (src, method, params) => {
    if (method === "Input.synthesizeScrollGesture") throw new Error("'Input.synthesizeScrollGesture' wasn't found");
    return real(src, method, params);
  };
  mock.cdp.length = 0;

  await computer({ action: "scroll", human: true, dy: 900, x: 400, y: 300, tabId, sessionToken: token });

  const wheels = mouse(mock, "mouseWheel");
  assert.ok(wheels.length >= 5, `expected a tick loop, got ${wheels.length} wheel events`);
  const total = wheels.reduce((a, w) => a + w.params.deltaY, 0);
  assert.ok(Math.abs(total - 900) < 1, `ticks must still sum to the requested delta, got ${total}`);
});

/* ---------------------------------------------------------- drawn cursor */

const shown = (mock, op) =>
  mock.messages.filter((m) => m.msg?.type === "taskwindow:indicator" && m.msg.op === op).map((m) => m.msg);

test("the drawn cursor retraces the real pointer's path and dips on the real press", async () => {
  const mock = makeChrome();
  const { computer, token, tabId } = await session(mock);
  mock.cdp.length = 0;
  mock.messages.length = 0;

  await computer({ action: "left_click", human: true, x: 640, y: 420, targetWidth: 90, tabId, sessionToken: token });

  const real = mouse(mock, "mouseMoved").map((c) => [c.params.x, c.params.y]);
  const drawn = shown(mock, "move").map((m) => [m.x, m.y]);
  assert.deepEqual(drawn, real, "one drawn step per real move, in order, and no jump to the target ahead of them");
  assert.ok(shown(mock, "move").every((m) => Number.isFinite(m.ms)), "each step says how long to follow it");
  const presses = shown(mock, "press");
  assert.equal(presses.length, 1);
  assert.deepEqual([presses[0].x, presses[0].y], [640, 420]);
  const kinds = mock.messages.map((m) => m.msg.op);
  assert.ok(kinds.indexOf("press") > kinds.lastIndexOf("move"), "the press comes after the cursor arrives");
  assert.equal(kinds[0], "focus", "the indicator is injected before the first step");
});

test("idle drift moves the drawn cursor along with the real one", async () => {
  const mock = makeChrome();
  const { computer, token, tabId } = await session(mock);
  mock.cdp.length = 0;
  mock.messages.length = 0;

  await computer({ action: "idle", tabId, sessionToken: token });

  const real = mouse(mock, "mouseMoved").map((c) => [c.params.x, c.params.y]);
  assert.ok(real.length >= 2);
  assert.deepEqual(shown(mock, "move").map((m) => [m.x, m.y]), real);
  assert.equal(shown(mock, "press").length, 0);
});

test("a plain click still sends one glide marked as a click and no per-step moves", async () => {
  const mock = makeChrome();
  const { computer, token, tabId } = await session(mock);
  mock.messages.length = 0;

  await computer({ action: "left_click", x: 50, y: 60, tabId, sessionToken: token });
  await new Promise((r) => setTimeout(r, 0)); // the plain indicator call is fire-and-forget

  const moves = shown(mock, "move");
  assert.equal(moves.length, 1);
  assert.deepEqual([moves[0].x, moves[0].y, moves[0].click, moves[0].ms], [50, 60, true, undefined]);
  assert.equal(shown(mock, "press").length, 0);
});

/* ------------------------------------------------------------------ aim */

test("aimOffset stays small: a checkbox moves a pixel or three, a button a few more, never near an edge", async () => {
  const { human } = await load(makeChrome());
  const cases = [
    { rect: { left: 92, top: 92, width: 16, height: 16 }, at: [100, 100], capX: 3.2, capY: 3 }, // checkbox
    { rect: { left: 481, top: 17, width: 404, height: 32 }, at: [683, 33], capX: 6, capY: 3 }, // search box
    { rect: { left: 10, top: 10, width: 6, height: 6 }, at: [13, 13], capX: 1.2, capY: 1.2 }, // tiny
  ];
  for (const { rect, at, capX, capY } of cases) {
    let moved = 0;
    for (let i = 0; i < 3000; i++) {
      const p = human.aimOffset(at[0], at[1], rect);
      // Rounding to whole pixels can add up to half a pixel to the cap.
      assert.ok(Math.abs(p.x - at[0]) <= capX + 0.5 && Math.abs(p.y - at[1]) <= capY + 0.5, `(${p.x}, ${p.y}) strayed from (${at})`);
      const exact = p.x === at[0] && p.y === at[1];
      if (!exact) {
        moved++;
        assert.ok(p.x >= rect.left + 2 && p.x <= rect.left + rect.width - 2, `x ${p.x} too close to the edge`);
        assert.ok(p.y >= rect.top + 2 && p.y <= rect.top + rect.height - 2, `y ${p.y} too close to the edge`);
      }
    }
    if (rect.width >= 16) assert.ok(moved > 1500, `a ${rect.width}px control should usually be pressed off-centre, moved ${moved}/3000`);
  }
});

/** The page's answers to pageAim: the control's box, then whether the moved point still hits it. */
function pageWith(mock, rect, sameControl) {
  const calls = [];
  mock.hooks.script = (func, args) => {
    if (func.name !== "pageAim") return undefined;
    calls.push(args);
    return args[2] == null ? rect : sameControl;
  };
  return calls;
}

test("a human click presses slightly off the point, on the same control, and the cursor goes there too", async () => {
  const mock = makeChrome();
  const { computer, token, tabId } = await session(mock);
  const calls = pageWith(mock, { left: 481, top: 17, width: 404, height: 32 }, true);
  let off = 0;
  for (let i = 0; i < 12; i++) {
    mock.cdp.length = 0;
    mock.messages.length = 0;
    const res = await computer({ action: "left_click", human: true, x: 683, y: 33, targetWidth: 404, tabId, sessionToken: token });
    const down = mouse(mock, "mousePressed")[0].params;
    const up = mouse(mock, "mouseReleased")[0].params;
    const moves = mouse(mock, "mouseMoved");
    const last = moves[moves.length - 1].params;
    assert.ok(Math.abs(down.x - 683) <= 6.5 && Math.abs(down.y - 33) <= 3.5, `pressed at (${down.x}, ${down.y})`);
    assert.deepEqual([up.x, up.y], [down.x, down.y], "release where it pressed");
    assert.deepEqual([last.x, last.y], [down.x, down.y], "the pointer settles on the press point");
    assert.deepEqual(shown(mock, "press").map((m) => [m.x, m.y]), [[down.x, down.y]], "the drawn press is where the real one was");
    if (down.x !== 683 || down.y !== 33) {
      off++;
      assert.match(res.text, new RegExp(`pressed at \\(${down.x}, ${down.y}\\) on the same element`));
    }
  }
  assert.ok(off >= 6, `most presses on a wide box land off-centre, got ${off}/12`);
  assert.ok(calls.some((a) => a[2] != null), "a moved point is checked against the page before use");
});

test("if the moved point would land on something else, the click goes exactly where asked", async () => {
  const mock = makeChrome();
  const { computer, token, tabId } = await session(mock);
  pageWith(mock, { left: 481, top: 17, width: 404, height: 32 }, false);
  for (let i = 0; i < 8; i++) {
    mock.cdp.length = 0;
    const res = await computer({ action: "left_click", human: true, x: 683, y: 33, tabId, sessionToken: token });
    const down = mouse(mock, "mousePressed")[0].params;
    assert.deepEqual([down.x, down.y], [683, 33]);
    assert.doesNotMatch(res.text, /pressed at/);
  }
});

test("where the spot itself matters (the page answers null), the click goes exactly where asked", async () => {
  const mock = makeChrome();
  const { computer, token, tabId } = await session(mock);
  pageWith(mock, null, true);
  mock.cdp.length = 0;
  await computer({ action: "left_click", human: true, x: 300, y: 200, tabId, sessionToken: token });
  const down = mouse(mock, "mousePressed")[0].params;
  assert.deepEqual([down.x, down.y], [300, 200]);
});

/* --------------------------------------------------------------- scroll report */

/** The page's answers to pageScroll: "before" returns `chainLength`; each "read" takes the next reading (the last repeats). */
function scrollPage(mock, chainLength, readings) {
  const calls = [];
  mock.hooks.script = (func, args) => {
    if (func.name !== "pageScroll") return undefined;
    const phase = args[4];
    calls.push(phase);
    if (phase === "before") return chainLength;
    const i = calls.filter((p) => p === "read").length - 1;
    return readings[Math.min(i, readings.length - 1)];
  };
  return calls;
}

test("a scroll that moved the full distance reads as before", async () => {
  const mock = makeChrome();
  const { computer, token, tabId } = await session(mock);
  scrollPage(mock, 1, [{ dx: 0, dy: 1200, atEnd: false }]);
  const res = await computer({ action: "scroll", human: true, dy: 1200, x: 700, y: 500, tabId, sessionToken: token });
  assert.match(res.text, /^scrolled \(0, 1200\) at \(700, 500\) in \d human bursts?$/);
});

test("a scroll that hit the end says how far it really went, so the agent scrolls again", async () => {
  const mock = makeChrome();
  const { computer, token, tabId } = await session(mock);
  scrollPage(mock, 1, [{ dx: 0, dy: 187, atEnd: true }]);
  const res = await computer({ action: "scroll", human: false, dy: 3000, x: 700, y: 500, tabId, sessionToken: token });
  assert.match(res.text, /^scrolled \(0, 187\) of the \(0, 3000\) asked at \(700, 500\): reached the end/);
  assert.match(res.text, /scroll again/);
});

test("the report waits for a still-animating scroll to settle before reading it", async () => {
  const mock = makeChrome();
  const { computer, token, tabId } = await session(mock);
  const calls = scrollPage(mock, 1, [
    { dx: 0, dy: 300, atEnd: false },
    { dx: 0, dy: 700, atEnd: false },
    { dx: 0, dy: 980, atEnd: false },
    { dx: 0, dy: 1000, atEnd: false },
  ]);
  const res = await computer({ action: "scroll", human: false, dy: 1000, x: 700, y: 500, tabId, sessionToken: token });
  assert.equal(res.text, "scrolled (0, 1000) at (700, 500)", "the mid-animation readings are not the answer");
  assert.ok(calls.filter((p) => p === "read").length >= 5, "it keeps reading until the position holds still");
});

test("over a frame the page cannot see into, the scroll reports what was asked, as before", async () => {
  const mock = makeChrome();
  const { computer, token, tabId } = await session(mock);
  const calls = scrollPage(mock, null, [{ dx: 0, dy: 0, atEnd: true }]);
  const res = await computer({ action: "scroll", human: false, dy: 500, x: 300, y: 300, tabId, sessionToken: token });
  assert.equal(res.text, "scrolled (0, 500) at (300, 300)");
  assert.deepEqual(calls, ["before"], "no readings without a chain to read");
});

/* --------------------------------------------------------------- typing time */

test("per-key round trips come out of the typing pauses, not on top of the budget", async () => {
  const mock = makeChrome();
  const { human, token, tabId } = await session(mock);
  void token;
  mock.flags.cdpLatencyMs = 10; // two commands per key: ~20ms of overhead each, ~0.8s for 40 keys
  const text = "the quick brown fox jumps over the lazy";
  const start = Date.now();
  const typed = await human.humanType(tabId, text, { budgetMs: 1500 });
  const took = Date.now() - start;
  assert.equal(typed.keys, text.length);
  assert.equal(mock.cdp.filter((c) => c.params?.type === "keyDown").length, text.length, "every character still a real key");
  assert.ok(took < 1850, `typing should land near its 1.5s budget, took ${took}ms (the old plan took budget + overhead, ~2.3s)`);
});

/* --------------------------------------------------------------- wording */

test("a one-step move says 'point', not 'points'", async () => {
  const mock = makeChrome();
  const { computer, token, tabId } = await session(mock);
  await computer({ action: "left_click", human: false, x: 482, y: 96, tabId, sessionToken: token });
  const res = await computer({ action: "left_click", human: true, x: 482, y: 125, tabId, sessionToken: token });
  assert.match(res.text, /approached over 1 point\)/);
  const moved = await computer({ action: "mouse_move", human: true, x: 490, y: 130, tabId, sessionToken: token });
  assert.match(moved.text, /along 1 point$/);
});

/* ----------------------------------------------------- background budgets */

test("computer screenshot and clicks temporarily wake rendering and stop it afterwards", async () => {
  const mock = makeChrome();
  const real = mock.chrome.debugger.sendCommand;
  mock.chrome.debugger.sendCommand = async (src, method, params) => {
    await real(src, method, params);
    if (method === "Page.getLayoutMetrics") {
      return {
        cssLayoutViewport: { clientWidth: 1280, clientHeight: 800 },
        cssVisualViewport: { pageX: 0, pageY: 0 },
        cssContentSize: { width: 1280, height: 800 },
      };
    }
    if (method === "Page.captureScreenshot") return { data: "" };
    return {};
  };
  const { computer, token, tabId } = await session(mock);
  mock.cdp.length = 0;

  await computer({ action: "screenshot", tabId, sessionToken: token });
  const shotMethods = mock.cdp.map((c) => c.method);
  assert.ok(shotMethods.indexOf("Page.startScreencast") >= 0);
  assert.ok(shotMethods.indexOf("Page.startScreencast") < shotMethods.indexOf("Page.captureScreenshot"));
  assert.ok(shotMethods.indexOf("Page.captureScreenshot") < shotMethods.indexOf("Page.stopScreencast"));

  mock.cdp.length = 0;
  await computer({ action: "left_click", human: true, x: 400, y: 300, tabId, sessionToken: token });
  const clickMethods = mock.cdp.map((c) => c.method);
  assert.ok(clickMethods.indexOf("Page.startScreencast") >= 0);
  assert.ok(clickMethods.indexOf("Page.startScreencast") < clickMethods.indexOf("Input.dispatchMouseEvent"));
  assert.ok(clickMethods.lastIndexOf("Input.dispatchMouseEvent") < clickMethods.indexOf("Page.stopScreencast"));
});

test("glideTo and humanClick trim slow round trips to their wall-clock budget and still land on target", async () => {
  const mock = makeChrome();
  const { human, tabId } = await session(mock);
  human.noteCursor(tabId, 50, 50);
  mock.flags.cdpLatencyMs = 80; // 30 raw steps would take ~2.4s+; budget caps it tightly
  mock.cdp.length = 0;
  mock.messages.length = 0;

  const start = Date.now();
  const hit = await human.humanClick(tabId, {
    x: 950, y: 650, button: "left", buttons: 1, clicks: 1, targetWidth: 24, budgetMs: 250,
  });
  const took = Date.now() - start;

  const moves = mouse(mock, "mouseMoved");
  const lastMove = moves[moves.length - 1].params;
  const down = mouse(mock, "mousePressed")[0].params;
  const up = mouse(mock, "mouseReleased")[0].params;
  assert.ok(moves.length >= 2 && moves.length <= 8, `trimmed slow glide, sent ${moves.length} moves`);
  assert.equal(hit.moves, moves.length, "micro-dwell skipped once budget is spent");
  assert.deepEqual([lastMove.x, lastMove.y], [950, 650], "trimmed glide still lands on exact target");
  assert.deepEqual([down.x, down.y], [950, 650]);
  assert.deepEqual([up.x, up.y], [950, 650]);
  assert.deepEqual(
    shown(mock, "move").map((m) => [m.x, m.y]),
    moves.map((c) => [c.params.x, c.params.y]),
    "drawn cursor stays 1:1 with real moves"
  );
  assert.ok(took < 1100, `budgeted slow click should finish fast, took ${took}ms`);
});

test("fallback wheelTicks respects its time budget while preserving the exact total delta", async () => {
  const mock = makeChrome();
  const { human, tabId } = await session(mock);
  const real = mock.chrome.debugger.sendCommand;
  mock.chrome.debugger.sendCommand = async (src, method, params) => {
    if (method === "Input.synthesizeScrollGesture") throw new Error("not found");
    return real(src, method, params);
  };
  mock.flags.cdpLatencyMs = 80;
  mock.cdp.length = 0;

  const start = Date.now();
  await human.humanScroll(tabId, { x: 400, y: 300, dx: 0, dy: 2400, budgetMs: 300 });
  const took = Date.now() - start;

  const wheels = mouse(mock, "mouseWheel");
  const total = wheels.reduce((a, w) => a + w.params.deltaY, 0);
  assert.ok(Math.abs(total - 2400) < 0.05, `total scroll delta must stay exact, got ${total}`);
  assert.ok(took < 2000, `budgeted fallback scroll should stay well under 2s, took ${took}ms`);
});

test("fallback wheelTicks collapses remaining bursts into one wheel event once the scroll deadline expires", async () => {
  const mock = makeChrome();
  const { human, tabId } = await session(mock);
  const real = mock.chrome.debugger.sendCommand;
  let gestures = 0;
  mock.chrome.debugger.sendCommand = async (src, method, params) => {
    if (method === "Input.synthesizeScrollGesture") {
      gestures++;
      await new Promise((r) => setTimeout(r, 120));
      throw new Error("not found");
    }
    return real(src, method, params);
  };
  mock.cdp.length = 0;

  await human.humanScroll(tabId, { x: 400, y: 300, dx: 0, dy: 2400, budgetMs: 80 });

  const wheels = mouse(mock, "mouseWheel");
  assert.equal(gestures, 1, "unsupported gesture is not retried for remaining bursts");
  assert.equal(wheels.length, 1, "expired fallback collapses remaining bursts into one wheel event");
  const total = wheels.reduce((a, w) => a + w.params.deltaY, 0);
  assert.ok(Math.abs(total - 2400) < 0.05, `total scroll delta stays exact, got ${total}`);
});

test("gif_record starts its duration clock after withRendering finishes setup", async () => {
  const mock = makeChrome();
  mock.chrome.runtime.getContexts = async () => [{ contextType: "OFFSCREEN_DOCUMENT" }];
  const frames = [];
  mock.chrome.runtime.sendMessage = async (msg) => {
    if (msg.op === "frame") frames.push(msg.data);
    if (msg.op === "finish") return { ok: true, data: "R0lG", frames: frames.length, width: 100, height: 100 };
    return { ok: true };
  };
  const real = mock.chrome.debugger.sendCommand;
  mock.chrome.debugger.sendCommand = async (src, method, params) => {
    if (method === "Page.startScreencast") await new Promise((r) => setTimeout(r, 180));
    await real(src, method, params);
    if (method === "Page.captureScreenshot") return { data: "frame" };
    return {};
  };
  const { token, tabId } = await session(mock);
  const { gifRecord } = await import(pathToFileURL(join(TOOLS, "gif.js")).href + `?t=${++loadCount}`);

  const res = await gifRecord({ tabId, sessionToken: token, duration: 0.15, fps: 10 });
  assert.ok(res.data.frames >= 1, `setup longer than duration must still capture frames, got ${res.data.frames}`);
});

test("gif_record keeps one screencast on normal frames and reattaches if detached between frames", async () => {
  const mock = makeChrome();
  let onDetach;
  mock.chrome.debugger.onDetach.addListener = (fn) => (onDetach = fn);
  mock.chrome.runtime.getContexts = async () => [{ contextType: "OFFSCREEN_DOCUMENT" }];
  const frames = [];
  mock.chrome.runtime.sendMessage = async (msg) => {
    if (msg.op === "frame") frames.push(msg.data);
    if (msg.op === "finish") return { ok: true, data: "R0lG", frames: frames.length, width: 100, height: 100 };
    return { ok: true };
  };
  let shots = 0;
  const real = mock.chrome.debugger.sendCommand;
  const { token, tabId } = await session(mock);
  const cdp = await import(pathToFileURL(join(TOOLS, "cdp.js")).href);
  mock.chrome.debugger.sendCommand = async (src, method, params) => {
    await real(src, method, params);
    if (method === "Page.captureScreenshot") {
      shots++;
      if (shots === 1) cdp.dropTabState(tabId); // simulate Chrome detaching between frame 1 and frame 2
      return { data: `frame-${shots}` };
    }
    return {};
  };
  const { gifRecord } = await import(pathToFileURL(join(TOOLS, "gif.js")).href + `?t=${++loadCount}`);

  const res = await gifRecord({ tabId, sessionToken: token, duration: 0.25, fps: 10 });
  assert.ok(res.data.frames >= 2, `recording recovered after mid-GIF detach, got ${res.data.frames} frames`);
  void onDetach;
});

test("humanIdle caps slow wander stops to its time budget", async () => {
  const mock = makeChrome();
  const { human, tabId } = await session(mock);
  human.noteCursor(tabId, 200, 200);
  mock.flags.cdpLatencyMs = 80;
  mock.cdp.length = 0;

  const start = Date.now();
  const stops = await human.humanIdle(tabId, { budgetMs: 250 });
  const took = Date.now() - start;

  assert.ok(stops >= 1 && stops <= 4);
  assert.ok(took < 1400, `budgeted slow idle should finish quickly, took ${took}ms`);
});
