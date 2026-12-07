import test from "node:test";
import assert from "node:assert/strict";

let run = 0;
async function setup() {
  const attached = new Set();
  const calls = [];
  const messages = [];
  const gates = {};
  let event, detached;
  globalThis.chrome = {
    debugger: {
      async attach({ tabId }) {
        calls.push([tabId, "attach"]);
        await gates.attach;
        assert.equal(attached.has(tabId), false, "Chrome rejects a duplicate attachment");
        attached.add(tabId);
      },
      async detach({ tabId }) {
        calls.push([tabId, "detach"]);
        await gates.detach;
        if (gates.failDetach) throw new Error("detach failed");
        attached.delete(tabId);
        // Chrome does not emit onDetach for the extension's own detach().
      },
      async sendCommand({ tabId }, method) {
        assert.ok(attached.has(tabId), "commands require a live attachment");
        calls.push([tabId, method]);
        const custom = gates.onCommand?.(tabId, method);
        if (custom !== undefined) return custom;
        await gates.command;
        return {};
      },
      onEvent: { addListener(fn) { event = fn; } },
      onDetach: { addListener(fn) { detached = fn; } },
    },
    tabs: { async sendMessage(tabId, msg) { messages.push({ tabId, msg }); } },
  };
  const cdp = await import(`../../extension/tools/cdp.js?test=${++run}`);
  return { ...cdp, attached, calls, messages, gates, event, detached };
}

test("idle detach preserves captured logs and tabs, hides the indicator, and reattaches on demand", async () => {
  const c = await setup();
  await c.withDebugger(1, () => {});
  c.event({ tabId: 1 }, "Runtime.consoleAPICalled", { type: "log", timestamp: 123, args: [{ type: "string", value: "hello" }] });
  c.event({ tabId: 1 }, "Network.requestWillBeSent", { requestId: "a", request: { method: "GET", url: "https://example.com" } });
  await c.detachIdleDebuggers();
  assert.equal(c.ATTACHED.size, 0);
  assert.equal(c.attached.size, 0);
  assert.equal(c.getBuffers(1).console[0].text, "hello");
  assert.equal(c.getBuffers(1).network.size, 1);
  assert.deepEqual(c.messages, [{ tabId: 1, msg: { type: "taskwindow:indicator", op: "hide" } }]);
  await c.withDebugger(1, (id) => c.send(id, "Page.captureScreenshot"));
  assert.equal(c.calls.filter(([, m]) => m === "attach").length, 2);
  assert.equal(c.calls.filter(([, m]) => m === "Network.enable").length, 2);
  assert.equal(c.getBuffers(1).console.length, 1);
});

test("idle detach exempts rendering and retained viewport tabs; removing a tab clears its retention", async () => {
  const c = await setup();
  await c.ensureAttached(1);
  await c.keepRendering(2);
  await c.ensureAttached(3);
  c.retainDebugger(3);
  await c.detachIdleDebuggers();
  assert.deepEqual([...c.attached], [2, 3]);
  assert.deepEqual(c.calls.filter(([, m]) => m === "detach"), [[1, "detach"]]);
  c.dropTabState(2);
  c.attached.delete(2);
  await c.ensureAttached(2);
  await c.detachIdleDebuggers();
  assert.equal(c.attached.has(2), false, "a new tab cannot inherit a removed tab's rendering retention");
});

test("concurrent calls share attachment and wait until capture domains finish enabling", async () => {
  const c = await setup();
  let release;
  c.gates.command = new Promise((r) => { release = r; });
  const a = c.ensureAttached(1);
  await new Promise(setImmediate);
  let ran = false;
  const b = c.withDebugger(1, () => { ran = true; });
  await new Promise(setImmediate);
  assert.equal(ran, false);
  release();
  await Promise.all([a, b]);
  assert.equal(c.calls.filter(([, m]) => m === "attach").length, 1);
});

test("a call arriving during idle detach waits for it before reattaching the same tab", async () => {
  const c = await setup();
  await c.ensureAttached(1);
  let release;
  c.gates.detach = new Promise((r) => { release = r; });
  const cleanup = c.detachIdleDebuggers();
  let ran = false;
  const next = c.withDebugger(1, (id) => { ran = true; return c.send(id, "Page.captureScreenshot"); });
  await new Promise(setImmediate);
  assert.equal(ran, false);
  await c.withDebugger(2, () => {}); // another tab need not wait
  release();
  await Promise.all([cleanup, next]);
  assert.equal(c.attached.has(1), true);
});

test("a failed detach keeps attachment state so cleanup can retry", async () => {
  const c = await setup();
  await c.ensureAttached(1);
  c.gates.failDetach = true;
  assert.equal(await c.detachIdleDebuggers(), true, "request a retry");
  assert.ok(c.ATTACHED.has(1));
  c.gates.failDetach = false;
  assert.equal(await c.detachIdleDebuggers(), false);
  assert.equal(c.ATTACHED.has(1), false);
});

test("reconnection suppresses cached console replay without suppressing repeated new messages", async () => {
  const c = await setup();
  await c.ensureAttached(1);
  const entry = { type: "log", timestamp: 123, args: [{ type: "string", value: "hello" }] };
  c.event({ tabId: 1 }, "Runtime.consoleAPICalled", entry);
  c.event({ tabId: 1 }, "Runtime.consoleAPICalled", entry);
  await c.detachIdleDebuggers();
  c.gates.onCommand = (tabId, method) => {
    if (method !== "Runtime.enable") return;
    c.event({ tabId }, "Runtime.consoleAPICalled", entry);
    c.event({ tabId }, "Runtime.consoleAPICalled", entry);
  };
  await c.ensureAttached(1);
  assert.equal(c.getBuffers(1).console.length, 2, "cached copies were not added again");
  c.event({ tabId: 1 }, "Runtime.consoleAPICalled", { ...entry, timestamp: 124 });
  c.event({ tabId: 1 }, "Runtime.consoleAPICalled", entry);
  assert.equal(c.getBuffers(1).console.length, 4, "ordinary repeated messages are still captured");
});

test("withRendering starts a screencast for the call, stops it afterwards, and still allows idle detach", async () => {
  const c = await setup();
  const seen = await c.withRendering(1, async (tid) => {
    await c.send(tid, "Page.captureScreenshot");
    return tid;
  });
  assert.equal(seen, 1);
  const pageCalls = c.calls.filter(([id, m]) => id === 1 && m.startsWith("Page.")).map(([, m]) => m);
  assert.deepEqual(pageCalls, ["Page.enable", "Page.startScreencast", "Page.captureScreenshot", "Page.stopScreencast"]);
  await c.detachIdleDebuggers();
  assert.equal(c.attached.has(1), false, "temporary rendering does not retain the debugger");
});

test("withRendering leaves a permanent keepRendering tab painting and retained", async () => {
  const c = await setup();
  await c.keepRendering(1);
  c.calls.length = 0;
  await c.withRendering(1, (tid) => c.send(tid, "Page.captureScreenshot"));
  assert.deepEqual(c.calls, [[1, "Page.captureScreenshot"]], "no duplicate start and no stop on exit");
  await c.detachIdleDebuggers();
  assert.equal(c.attached.has(1), true, "permanent rendering still retains the debugger");
});

test("concurrent withRendering calls share one screencast and stop it only when the last finishes", async () => {
  const c = await setup();
  let releaseA, releaseB;
  const aDone = new Promise((r) => (releaseA = r));
  const bDone = new Promise((r) => (releaseB = r));
  const a = c.withRendering(1, () => aDone);
  const b = c.withRendering(1, () => bDone);
  await new Promise(setImmediate);
  assert.equal(c.calls.filter(([, m]) => m === "Page.startScreencast").length, 1);
  releaseA();
  await a;
  assert.equal(c.calls.filter(([, m]) => m === "Page.stopScreencast").length, 0, "still held by call B");
  releaseB();
  await b;
  assert.equal(c.calls.filter(([, m]) => m === "Page.stopScreencast").length, 1, "stopped once the last call ends");
});

test("keepRendering promoted mid-call prevents withRendering from stopping the screencast", async () => {
  const c = await setup();
  let release;
  const hold = new Promise((r) => (release = r));
  const call = c.withRendering(1, () => hold);
  await new Promise(setImmediate);
  await c.keepRendering(1);
  release();
  await call;
  assert.equal(c.calls.filter(([, m]) => m === "Page.startScreencast").length, 1, "reuses the active screencast");
  assert.equal(c.calls.filter(([, m]) => m === "Page.stopScreencast").length, 0, "permanent rendering stays active");
  await c.detachIdleDebuggers();
  assert.equal(c.attached.has(1), true);
});

test("a detach and reattach mid-call prevents the old call from stopping the new attachment's screencast", async () => {
  const c = await setup();
  let failOld;
  const oldCall = c.withRendering(1, () => new Promise((_, rej) => (failOld = rej)));
  await new Promise(setImmediate);
  c.attached.delete(1);
  c.detached({ tabId: 1 });

  let releaseNew;
  const newCall = c.withRendering(1, () => new Promise((r) => (releaseNew = r)));
  await new Promise(setImmediate);
  c.calls.length = 0;

  failOld(new Error("detached"));
  await assert.rejects(() => oldCall, /detached/);
  assert.equal(c.calls.filter(([, m]) => m === "Page.stopScreencast").length, 0, "old lease cannot stop the new attachment");

  releaseNew();
  await newCall;
  assert.equal(c.calls.filter(([, m]) => m === "Page.stopScreencast").length, 1);
});

test("withRendering falls back cleanly when Page.startScreencast fails and returns immediately if a dialog opens", async () => {
  const c = await setup();
  c.gates.onCommand = (_id, method) => {
    if (method === "Page.startScreencast") return Promise.reject(new Error("not supported"));
  };
  await c.withRendering(1, (tid) => c.send(tid, "Page.captureScreenshot"));
  assert.equal(c.calls.filter(([, m]) => m === "Page.captureScreenshot").length, 1);
  assert.equal(c.calls.filter(([, m]) => m === "Page.stopScreencast").length, 0, "no stop when start failed");

  // When a dialog opens inside fn, stopScreencast is never awaited behind the blocked renderer.
  c.gates.onCommand = (tabId, method) => {
    if (method === "Input.dispatchMouseEvent") {
      queueMicrotask(() => c.event({ tabId }, "Page.javascriptDialogOpening", { type: "confirm", message: "Sure?" }));
      return new Promise(() => {});
    }
    if (method === "Page.stopScreencast") return new Promise(() => {});
  };
  await assert.rejects(
    () => c.withRendering(1, (tid) => c.send(tid, "Input.dispatchMouseEvent")),
    /open a confirm dialog: "Sure\?"/
  );
});

test("keepRendering arriving while withRendering is still starting shares one start and keeps rendering", async () => {
  const c = await setup();
  let finishStart;
  c.gates.onCommand = (_id, method) => {
    if (method === "Page.startScreencast") return new Promise((r) => (finishStart = r));
  };
  const temp = c.withRendering(1, () => "done");
  await new Promise(setImmediate);
  const perm = c.keepRendering(1);
  await new Promise(setImmediate);
  assert.equal(c.calls.filter(([, m]) => m === "Page.startScreencast").length, 1, "shared pending start");

  finishStart({});
  await Promise.all([temp, perm]);
  assert.equal(c.calls.filter(([, m]) => m === "Page.stopScreencast").length, 0, "temp exit did not stop permanent rendering");
  await c.detachIdleDebuggers();
  assert.equal(c.attached.has(1), true);
});

test("a screencast start interrupted by a dialog is stopped when the underlying command later resolves", async () => {
  const c = await setup();
  let resolveStart;
  c.gates.onCommand = (tabId, method) => {
    if (method === "Page.startScreencast") {
      queueMicrotask(() => c.event({ tabId }, "Page.javascriptDialogOpening", { type: "alert", message: "Wait" }));
      return new Promise((r) => (resolveStart = r));
    }
  };
  await assert.rejects(() => c.withRendering(1, () => {}), /open an alert: "Wait"/);
  assert.equal(c.calls.filter(([, m]) => m === "Page.stopScreencast").length, 0);

  // Dialog closes and Chrome finishes the queued startScreencast: no lease remains, so stop it.
  c.event({ tabId: 1 }, "Page.javascriptDialogClosed", { result: true });
  c.gates.onCommand = null;
  resolveStart({});
  await new Promise(setImmediate);
  assert.equal(c.calls.filter(([, m]) => m === "Page.stopScreencast").length, 1, "late start cleaned up");
});

test("a failed Page.stopScreencast retries once and keeps tracking the capture if cleanup still fails", async () => {
  const c = await setup();
  let stopFails = 1;
  c.gates.onCommand = (_id, method) => {
    if (method === "Page.stopScreencast" && stopFails-- > 0) return Promise.reject(new Error("transient"));
  };
  await c.withRendering(1, () => {});
  await new Promise(setImmediate);
  assert.equal(c.calls.filter(([, m]) => m === "Page.stopScreencast").length, 2, "retried transient stop failure");

  // If both stop attempts fail on a retained tab, the capture stays tracked and
  // is reused + stopped cleanly on the next withRendering call.
  c.calls.length = 0;
  c.retainDebugger(1);
  stopFails = 2;
  await c.withRendering(1, () => {});
  await new Promise(setImmediate);
  assert.equal(c.calls.filter(([, m]) => m === "Page.stopScreencast").length, 2);

  c.calls.length = 0;
  stopFails = 0;
  await c.withRendering(1, () => {});
  await new Promise(setImmediate);
  assert.equal(c.calls.filter(([, m]) => m === "Page.startScreencast").length, 0, "reused still-running screencast");
  assert.equal(c.calls.filter(([, m]) => m === "Page.stopScreencast").length, 1, "stopped on next exit");
});

test("a new withRendering call settles an in-flight failed stop and reuses the still-running screencast", async () => {
  const c = await setup();
  let rejectStop;
  c.gates.onCommand = (_id, method) => {
    if (method === "Page.stopScreencast" && !rejectStop) {
      return new Promise((_, rej) => (rejectStop = rej));
    }
  };
  await c.withRendering(1, () => {});
  c.calls.length = 0;

  let ran = false;
  const next = c.withRendering(1, () => { ran = true; });
  await new Promise(setImmediate);
  assert.equal(ran, false, "waits for the in-flight stop before starting");

  rejectStop(new Error("stop failed"));
  await next;
  await new Promise(setImmediate);
  assert.equal(ran, true);
  assert.equal(c.calls.filter(([, m]) => m === "Page.startScreencast").length, 0, "reused the capture whose stop failed");
  assert.equal(c.calls.filter(([, m]) => m === "Page.stopScreencast").length, 1, "stopped cleanly when the next lease ended");
});
