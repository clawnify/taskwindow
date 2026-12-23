/**
 * The daemon↔extension bridge under a slow or dead extension — what the
 * morning after a laptop sleep looks like. A tool call the extension answers
 * late is logged (the work happened), a silent extension is dropped so tools
 * fail fast instead of waiting out their timeouts, and a tabs_create that times
 * out hands the agent the session token it minted so the retry can claim the
 * tab the first call opened.
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import WebSocket from "ws";
import { Bridge } from "../src/bridge.js";
import { registerTools } from "../src/tools.js";

const TOKEN = "t";

function logger() {
  const lines = [];
  return { lines, log: (...a) => lines.push(a.join(" ")), error: (...a) => lines.push(a.join(" ")) };
}

/** Daemon side of the bridge on an ephemeral port plus a raw WS "extension". */
async function bridgeWithExtension(t, opts = {}) {
  const log = logger();
  const bridge = new Bridge({ token: TOKEN, logger: log, ...opts });
  const server = http.createServer();
  bridge.start(server);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const ext = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${TOKEN}`);
  const calls = [];
  ext.on("message", (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === "tool_call") calls.push(msg);
  });
  await new Promise((r) => ext.on("open", r));
  ext.send(JSON.stringify({ type: "hello", protocol: 1, version: "test" }));
  t.after(() => {
    ext.close();
    bridge.stop();
    server.close();
  });
  return { bridge, ext, calls, log, port };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("a late answer to a timed-out call is logged, not lost in silence", async (t) => {
  const { bridge, ext, calls, log } = await bridgeWithExtension(t);
  const err = await bridge.sendTool("tabs_create", { url: "https://a.example" }, 50).catch((e) => e);
  assert.equal(err.code, "TIMEOUT");
  assert.match(err.message, /did not answer "tabs_create" within 0s/);
  assert.equal(calls.length, 1);

  ext.send(
    JSON.stringify({
      type: "tool_result",
      id: calls[0].id,
      ok: true,
      result: { data: { id: 7, timing: { createMs: 100, groupMs: 22_900 } } },
    })
  );
  await wait(50);
  const line = log.lines.find((l) => l.includes("tabs_create answered"));
  assert.ok(line, `expected a late-answer line, got:\n${log.lines.join("\n")}`);
  assert.match(line, /past its 0s timeout/);
  assert.match(line, /create 0\.1s, group 22\.9s/);
});

test("a silent extension is dropped so calls fail fast and status stops claiming it is connected", async (t) => {
  const { bridge, ext, log } = await bridgeWithExtension(t, { pingIntervalMs: 30, silenceMs: 80 });
  assert.equal(bridge.connected, true);
  // The extension keeps the transport open but its worker sends nothing.
  await wait(200);
  assert.equal(bridge.connected, false);
  assert.ok(log.lines.some((l) => /extension silent for \d+s — dropping/.test(l)), log.lines.join("\n"));
  await assert.rejects(() => bridge.sendTool("tabs_list", {}, 50), /not connected/);
  assert.equal(ext.readyState, WebSocket.CLOSED);
});

test("an extension that keeps pinging is kept", async (t) => {
  const { bridge, ext } = await bridgeWithExtension(t, { pingIntervalMs: 30, silenceMs: 80 });
  const pinger = setInterval(() => ext.send(JSON.stringify({ type: "ping" })), 20);
  t.after(() => clearInterval(pinger));
  await wait(200);
  assert.equal(bridge.connected, true);
});

/** registerTools against a stand-in MCP server: collect each tool's handler. */
function handlersFor(bridge) {
  const handlers = new Map();
  registerTools({ registerTool: (name, _meta, fn) => handlers.set(name, fn) }, { bridge, version: "0.0.0", logger: logger() });
  return handlers;
}

test("a first tabs_create carries a daemon-minted sessionToken, and a timeout names it for the retry", async () => {
  const sent = [];
  const bridge = {
    connected: true,
    lastHello: null,
    sendTool(tool, params) {
      sent.push({ tool, params });
      const err = new Error(`TaskWindow extension did not answer "${tool}" within 15s`);
      err.code = "TIMEOUT";
      return Promise.reject(err);
    },
  };
  const create = handlersFor(bridge).get("tabs_create");
  const res = await create({ url: "https://a.example", task: "Research competitors" });

  assert.equal(sent[0].tool, "tabs_create");
  const token = sent[0].params.sessionToken;
  assert.match(token, /^[0-9a-f-]{36}$/, "a UUID token was minted and forwarded");
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /did not answer "tabs_create" within 15s/);
  assert.ok(res.content[0].text.includes(`sessionToken "${token}"`), res.content[0].text);
  assert.match(res.content[0].text, /returns the tab the first call opened/);

  // An agent that already has a token keeps it.
  await create({ url: "https://a.example", task: "Research competitors", sessionToken: "mine" });
  assert.equal(sent[1].params.sessionToken, "mine");
});

test("other tools' timeouts warn against blind repeats; non-timeout errors pass through untouched", async () => {
  let fail;
  const bridge = { connected: true, lastHello: null, sendTool: () => Promise.reject(fail) };
  const handlers = handlersFor(bridge);

  fail = Object.assign(new Error('TaskWindow extension did not answer "computer" within 30s'), { code: "TIMEOUT" });
  const timedOut = await handlers.get("computer")({ action: "left_click", x: 1, y: 1, sessionToken: "s" });
  assert.match(timedOut.content[0].text, /within 30s\. Chrome may still complete the action; check the page/);

  fail = new Error("Access denied: tab 5 is not in your session's tab groups.");
  const denied = await handlers.get("computer")({ action: "left_click", x: 1, y: 1, sessionToken: "s" });
  assert.equal(denied.content[0].text, "Error: Access denied: tab 5 is not in your session's tab groups.");
});

/**
 * Two Chromes on one daemon. Each has its own tabs per session, like the real
 * extension: a tab id from the other Chrome is "Access denied", tabs_list is
 * empty, and tabs_create happily opens one.
 */
async function twoChromes(t, opts = {}) {
  const log = logger();
  const bridge = new Bridge({ token: TOKEN, logger: log, ...opts });
  const server = http.createServer();
  bridge.start(server);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `ws://127.0.0.1:${server.address().port}/ws?token=${TOKEN}`;
  const sockets = [];
  t.after(() => {
    for (const s of sockets) s.close();
    bridge.stop();
    server.close();
  });

  /** One Chrome profile; `profileId` undefined stands for an extension before 0.2.26. */
  function chromeProfile({ profileId, firstTab, allowAllTabs = false, mute = false }) {
    const tabs = new Map(); // tab id -> sessionToken
    const seen = [];
    let nextTab = firstTab;
    const answer = ({ tool, params }) => {
      if (tool === "tabs_create") {
        tabs.set(nextTab, params.sessionToken);
        return { result: { data: { id: nextTab }, text: `opened tab ${nextTab++} — sessionToken ${params.sessionToken}` } };
      }
      const mine = [...tabs].filter(([, token]) => token === params.sessionToken).map(([id]) => id);
      if (tool === "tabs_list") {
        // `allowAllTabs` lists every tab, but only the session's own carry a task.
        const listed = allowAllTabs ? [...tabs.keys(), firstTab + 50] : mine;
        return {
          result: {
            data: listed.map((id) => ({ id, task: mine.includes(id) ? "job" : undefined })),
            text: listed.join(",") || "no tabs in this session's groups yet",
          },
        };
      }
      if (!mine.includes(params.tabId)) return { error: `Access denied: tab ${params.tabId} is not in your session's tab groups.` };
      return { result: { text: `${tool} ok` } };
    };
    return {
      seen,
      async connect({ hello = true } = {}) {
        const ws = new WebSocket(url);
        sockets.push(ws);
        ws.on("message", (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.type !== "tool_call") return;
          seen.push(msg.tool);
          if (mute) return;
          const { result, error } = answer(msg);
          ws.send(JSON.stringify({ type: "tool_result", id: msg.id, ok: !error, result, error }));
        });
        await new Promise((r) => ws.on("open", r));
        const greet = async () => {
          ws.send(JSON.stringify({ type: "hello", protocol: 1, version: "test", profileId }));
          while (!bridge.lastHello) await wait(2);
        };
        if (hello) await greet();
        return { ws, greet };
      },
    };
  }

  const handlers = handlersFor(bridge);
  const call = async (name, args = {}) => {
    const res = await handlers.get(name)(args);
    return { isError: res.isError === true, text: res.content.map((c) => c.text).join("\n") };
  };
  /** Opens a tab and returns the session it belongs to. */
  const open = async () => (await call("tabs_create", { url: "https://a.example", task: "Job" })).text.match(/sessionToken (\S+)/)[1];
  return { bridge, chromeProfile, call, open };
}

test("a session never crosses into another Chrome profile, and resumes when its own comes back", async (t) => {
  const { chromeProfile, call, open } = await twoChromes(t);
  const a = chromeProfile({ profileId: "profile-a", firstTab: 10 });
  const b = chromeProfile({ profileId: "profile-b", firstTab: 90 });
  await a.connect();
  const sessionToken = await open();

  await b.connect();
  for (const [name, args] of [
    ["read_page", { tabId: 10 }],
    ["tabs_list", {}],
    ["tabs_create", { url: "https://a.example", task: "Job" }],
    ["browser_batch", { steps: [{ tool: "read_page", params: { tabId: 10 } }] }],
  ]) {
    const res = await call(name, { ...args, sessionToken });
    assert.equal(res.isError, true, name);
    assert.match(res.text, /The Chrome connection changed: .*another Chrome/, name);
    assert.doesNotMatch(res.text, /Access denied/, name);
  }
  assert.deepEqual(b.seen, [], "nothing reached the other Chrome");

  // The way on that the error names: a new session, in the Chrome connected now.
  const other = await open();
  assert.equal((await call("read_page", { tabId: 90, sessionToken: other })).isError, false);

  await a.connect();
  assert.equal((await call("read_page", { tabId: 10, sessionToken })).isError, false, "its own Chrome is back");
  assert.match((await call("read_page", { tabId: 90, sessionToken: other })).text, /The Chrome connection changed/);
});

test("another profile is told apart after a clean disconnect too", async (t) => {
  const { bridge, chromeProfile, call, open } = await twoChromes(t);
  const a = await chromeProfile({ profileId: "profile-a", firstTab: 10 }).connect();
  const sessionToken = await open();
  a.ws.close();
  while (bridge.connected) await wait(2);
  await chromeProfile({ profileId: "profile-b", firstTab: 90 }).connect();
  assert.match((await call("tabs_list", { sessionToken })).text, /The Chrome connection changed/);
});

test("the same profile reconnecting changes nothing, whether its old socket closed or not", async (t) => {
  const { bridge, chromeProfile, call, open } = await twoChromes(t);
  const a = chromeProfile({ profileId: "profile-a", firstTab: 10 });
  const first = await a.connect();
  const sessionToken = await open();
  first.ws.close();
  while (bridge.connected) await wait(2);
  await a.connect();
  assert.equal((await call("read_page", { tabId: 10, sessionToken })).isError, false, "after a clean close");
  await a.connect();
  assert.equal((await call("read_page", { tabId: 10, sessionToken })).isError, false, "after replacing its own socket");
});

test("a call that lands before the new connection said which Chrome it is does not reach it", async (t) => {
  const { chromeProfile, call, open } = await twoChromes(t);
  const a = chromeProfile({ profileId: "profile-a", firstTab: 10 });
  await a.connect();
  const sessionToken = await open();
  const again = await a.connect({ hello: false });
  const early = await call("read_page", { tabId: 10, sessionToken });
  assert.equal(early.isError, true);
  assert.match(early.text, /still connecting.*Retry/);
  await again.greet();
  assert.equal((await call("read_page", { tabId: 10, sessionToken })).isError, false);
});

test("a tab id that is wrong in a session's own Chrome is still an access error, and a failed call binds nothing", async (t) => {
  const { chromeProfile, call, open } = await twoChromes(t);
  const a = chromeProfile({ profileId: "profile-a", firstTab: 10 });
  const b = chromeProfile({ profileId: "profile-b", firstTab: 90 });
  await a.connect();
  const sessionToken = await open();
  assert.match((await call("read_page", { tabId: 11, sessionToken })).text, /^Error: Access denied: tab 11/);

  // A token the daemon has not seen (it restarted) must not stick to a Chrome
  // that only refused it or listed nothing: its tabs may be in the other one.
  await b.connect();
  await call("read_page", { tabId: 10, sessionToken: "from-before" });
  await call("tabs_list", { sessionToken: "from-before" });
  await a.connect();
  assert.doesNotMatch((await call("tabs_list", { sessionToken: "from-before" })).text, /The Chrome connection changed/);
});

for (const allowAllTabs of [false, true]) {
  test(`an extension that sends no profile id is asked whether it holds the session (allowAllTabs ${allowAllTabs})`, async (t) => {
    const { bridge, chromeProfile, call, open } = await twoChromes(t);
    const a = chromeProfile({ firstTab: 10, allowAllTabs });
    const b = chromeProfile({ firstTab: 90, allowAllTabs });
    const first = await a.connect();
    const sessionToken = await open();
    first.ws.close();
    while (bridge.connected) await wait(2);
    await a.connect();
    a.seen.length = 0;
    assert.equal((await call("read_page", { tabId: 10, sessionToken })).isError, false);
    assert.deepEqual(a.seen, ["read_page"], "a clean reconnect needs no asking");

    await b.connect();
    for (const [name, args] of [["read_page", { tabId: 10 }], ["read_page", { tabId: 10 }], ["tabs_list", {}], ["tabs_create", { url: "https://a.example", task: "Job" }]]) {
      assert.match((await call(name, { ...args, sessionToken })).text, /^Error: The Chrome connection changed/, name);
    }
    assert.deepEqual([...new Set(b.seen)], ["tabs_list"], "the other Chrome was asked, never acted in");

    await a.connect();
    a.seen.length = 0;
    assert.equal((await call("read_page", { tabId: 10, sessionToken })).isError, false, "its own Chrome is back");
    assert.equal((await call("read_page", { tabId: 10, sessionToken })).isError, false);
    assert.deepEqual(a.seen, ["tabs_list", "read_page", "read_page"], "asked once per takeover");
  });
}

test("a session from before the profile id is only followed into a Chrome that holds it", async (t) => {
  const { bridge, chromeProfile, call, open } = await twoChromes(t);
  const old = await chromeProfile({ firstTab: 10 }).connect();
  const sessionToken = await open();
  old.ws.close();
  while (bridge.connected) await wait(2);
  const other = chromeProfile({ profileId: "profile-b", firstTab: 90 });
  await other.connect();
  assert.match((await call("tabs_create", { url: "https://a.example", task: "Job", sessionToken })).text, /The Chrome connection changed/);
  assert.deepEqual(other.seen, ["tabs_list"]);
});

test("a Chrome that does not say whether it holds the session gets no call, and the error says so", async (t) => {
  const { chromeProfile, call, open } = await twoChromes(t, { askTimeoutMs: 40 });
  await chromeProfile({ firstTab: 10 }).connect();
  const sessionToken = await open();
  const mute = chromeProfile({ firstTab: 90, mute: true });
  await mute.connect();
  const res = await call("computer", { action: "left_click", x: 1, y: 1, sessionToken });
  assert.equal(res.isError, true);
  assert.match(res.text, /this call was not sent/);
  assert.doesNotMatch(res.text, /may still/);
  assert.deepEqual(mute.seen, ["tabs_list"]);
});

test("Chromes that keep taking over from each other are named in errors, tab listings and status", async (t) => {
  const { bridge, chromeProfile, call, open } = await twoChromes(t);
  const a = chromeProfile({ profileId: "profile-a", firstTab: 10 });
  const b = chromeProfile({ profileId: "profile-b", firstTab: 90 });
  const competing = /competing for this daemon \(\d+ takeovers in the last 60s\)/;
  const status = async () => JSON.parse((await call("taskwindow_status")).text);

  await a.connect();
  const sessionToken = await open();
  await b.connect();
  assert.equal((await status()).recovery, null, "one takeover is not a fight");
  assert.doesNotMatch((await call("tabs_list", { sessionToken })).text, competing);

  const last = await a.connect();
  assert.match((await status()).recovery, competing);
  assert.equal((await status()).extensionConnected, true);
  assert.match((await call("tabs_list", { sessionToken })).text, competing);
  assert.match((await call("tabs_create", { url: "https://a.example", task: "Job", sessionToken })).text, competing);
  assert.match((await call("read_page", { tabId: 99, sessionToken })).text, competing, "a tool error");
  assert.match((await call("browser_batch", { steps: [{ tool: "read_page", params: { tabId: 99 } }], sessionToken })).text, competing, "a batch error");
  assert.doesNotMatch((await call("read_page", { tabId: 10, sessionToken })).text, competing, "not on every answer");

  // Both gone: opening Chrome comes first, whatever happened a moment ago.
  last.ws.close();
  while (bridge.connected) await wait(2);
  assert.match((await status()).recovery, /^Open Chrome and enable TaskWindow/);
});

test("a Chrome redialling over a socket that went silent is not a takeover", async (t) => {
  const { bridge, chromeProfile, call } = await twoChromes(t);
  const a = chromeProfile({ firstTab: 10 });
  await a.connect();
  for (let i = 0; i < 2; i++) {
    bridge.lastExtMessage = Date.now() - 40_000; // two missed pings: what a laptop sleep leaves behind
    await a.connect();
  }
  assert.equal(JSON.parse((await call("taskwindow_status")).text).recovery, null);
});
