import { WebSocketServer } from "ws";
import { randomUUID } from "node:crypto";

const PROTOCOL_VERSION = 1;

/**
 * Bridges MCP tool calls to the TaskWindow Chrome extension over WebSocket.
 *
 * The extension dials in as a WS client (ws://127.0.0.1:<port>/ws?token=...);
 * tool calls go out as {type:"tool_call", id, tool, params} and come back as
 * {type:"tool_result", id, ok, ...}. Token is checked at handshake time.
 */
const SLOW_ANSWER_MS = 5_000; // log tool calls the extension took longer than this
const EXPIRED_TTL_MS = 10 * 60_000; // how long a timed-out call is remembered, to name a late answer
const LIVE_MS = 30_000; // heard from this recently (it pings every 20s) = a live Chrome, not a dead socket
const TAKEOVER_WINDOW_MS = 60_000; // two takeovers within this = Chromes competing for the daemon
const MAX_SESSIONS = 1000; // least recently used sessions are forgotten past this

const sessionOf = (params) => (typeof params?.sessionToken === "string" ? params.sessionToken.trim() : "");

export class Bridge {
  /**
   * `pingIntervalMs` / `silenceMs`: the extension sends an application-level
   * ping every 20s, so 65s without any message from it means its end of the
   * socket is dead (a laptop sleep can leave it half-open, readyState still
   * OPEN). `askTimeoutMs`: how long a Chrome has to say whether it holds a
   * session. Tests shrink all three.
   */
  constructor({ token, logger = console, pingIntervalMs = 25_000, silenceMs = 65_000, askTimeoutMs = 10_000 }) {
    this.token = token;
    this.logger = logger;
    this.ext = null; // active extension WebSocket
    this.pending = new Map(); // tool_call id -> {resolve, reject, timer, tool, sentAt, session}
    this.expired = new Map(); // tool_call id -> {tool, sentAt, timeoutMs}: timed out, answer may still come
    this.lastHello = null;
    this.lastExtMessage = 0;
    // The connected Chrome: {profileId, takeovers}. profileId comes with its
    // hello (null before that, and from an extension older than 0.2.26);
    // takeovers is how many there had been when it connected.
    this.chrome = null;
    this.sessions = new Map(); // sessionToken -> the `chrome` its tabs are in
    this.takeovers = 0; // connections that replaced one still in use, ever
    this.takeoverTimes = []; // when, within TAKEOVER_WINDOW_MS
    this.wss = null;
    this.pingIntervalMs = pingIntervalMs;
    this.silenceMs = silenceMs;
    this.askTimeoutMs = askTimeoutMs;
  }

  start(httpServer) {
    this.wss = new WebSocketServer({ server: httpServer, path: "/ws" });

    this.wss.on("connection", (ws, req) => {
      const url = new URL(req.url, "http://localhost");
      const token = url.searchParams.get("token");
      if (token !== this.token) {
        ws.close(4401, "invalid or missing token");
        return;
      }

      // Single active extension connection: newest wins.
      if (this.ext && this.ext !== ws) {
        this.logger.log("[bridge] replacing existing extension connection");
        // A Chrome redialling closes its old socket or had lost it, so one that
        // is open and was heard from lately belongs to another Chrome. Counted
        // whatever its profileId: a copied profile carries the same one.
        const now = Date.now();
        if (this.ext.readyState === 1 && now - this.lastExtMessage < LIVE_MS) {
          this.takeovers++;
          this.takeoverTimes = [...this.#recentTakeovers(), now];
        }
        this.#failAllPending(new Error("TaskWindow extension connection changed"));
        try {
          this.ext.close(4000, "superseded by a new extension connection");
        } catch {}
      }
      this.ext = ws;
      this.connectionId = randomUUID();
      this.chrome = { profileId: null, takeovers: this.takeovers };
      this.lastHello = null;
      this.lastExtMessage = Date.now();

      ws.on("message", (raw) => this.#onMessage(ws, raw));
      ws.on("close", () => {
        if (this.ext === ws) {
          this.ext = null;
          this.connectionId = null;
          this.lastHello = null;
          this.logger.log("[bridge] extension disconnected");
          this.#failAllPending(new Error("TaskWindow extension disconnected"));
        }
      });
      ws.on("error", () => {});
    });

    // Ping to keep the MV3 service worker alive, and drop a socket whose
    // extension has gone silent: otherwise `connected` stays true, every tool
    // call waits out its full timeout, and status reports a healthy extension
    // while the popover says "not connected".
    this.pingTimer = setInterval(() => {
      if (this.ext && this.ext.readyState === 0 /* CONNECTING */) return;
      if (this.ext && this.ext.readyState === 1 && Date.now() - this.lastExtMessage > this.silenceMs) {
        this.logger.log(
          `[bridge] extension silent for ${Math.round((Date.now() - this.lastExtMessage) / 1000)}s — dropping the stale connection`
        );
        try {
          this.ext.terminate();
        } catch {}
        return;
      }
      for (const client of this.wss.clients) {
        if (client.readyState === 1 /* OPEN */) client.ping();
      }
    }, this.pingIntervalMs);
  }

  stop() {
    clearInterval(this.pingTimer);
    this.#failAllPending(new Error("daemon shutting down"));
    if (this.ext) try { this.ext.close(); } catch {}
    if (this.wss) try { this.wss.close(); } catch {}
  }

  get connected() {
    return !!this.ext && this.ext.readyState === 1 /* OPEN */;
  }

  #recentTakeovers() {
    return this.takeoverTimes.filter((at) => Date.now() - at < TAKEOVER_WINDOW_MS);
  }

  /** A warning while several Chromes keep taking the connection from each other, else null. */
  get contention() {
    const count = this.#recentTakeovers().length;
    if (count < 2) return null;
    return (
      `Warning: two Chrome instances or profiles with TaskWindow are competing for this daemon (${count} takeovers in the last ` +
      `${TAKEOVER_WINDOW_MS / 1000}s), so a call can reach either one. Tell the user: keep TaskWindow enabled in only one of them, ` +
      "and turn it off in the other or close that Chrome (a headless Chrome on this machine counts too)."
    );
  }

  #bindSession(token, chrome) {
    if (!token) return;
    this.sessions.delete(token); // re-inserting keeps the map in order of use
    this.sessions.set(token, chrome);
    if (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value);
  }

  /** Is the Chrome connected now the one `token`'s tabs are in, last seen as `own`? */
  async #holdsSession(token, own) {
    if (own.profileId) return own.profileId === this.chrome.profileId;
    // The session dates from an extension that sent no profile id. If this one
    // sends none either and nothing took the connection over in between, it is
    // taken for the same Chrome reconnecting; otherwise ask it: tabs_list puts
    // a task on the tabs in the session's own groups only.
    if (this.chrome.profileId || own.takeovers !== this.chrome.takeovers) {
      const { data } = await this.#send("tabs_list", { sessionToken: token }, this.askTimeoutMs).catch((err) => {
        if (err.code !== "TIMEOUT") throw err;
        throw new Error("Chrome did not say in time whether it holds this session's tabs; this call was not sent. Retry it in a moment.");
      });
      if (!Array.isArray(data) || !data.some((tab) => tab.task)) return false;
    }
    this.#bindSession(token, this.chrome);
    return true;
  }

  /**
   * Send a tool call to the extension and await its result.
   * Returns the extension's result object ({text?, image?, data?}).
   *
   * A call whose session has its tabs in another Chrome than the one connected
   * now is refused. Sent anyway, it would act in the wrong browser, or come
   * back as "Access denied", which reads as a wrong tab id.
   */
  async sendTool(tool, params, timeoutMs = 30_000) {
    if (!this.connected) {
      throw new Error(
        "TaskWindow extension is not connected. Open Chrome with the extension enabled (check its options page shows Connected)."
      );
    }
    const session = sessionOf(params);
    const own = this.sessions.get(session);
    if (own && own !== this.chrome) {
      if (!this.lastHello) {
        throw new Error("Chrome is still connecting to TaskWindow; this call was not sent. Retry it in a moment.");
      }
      if (!(await this.#holdsSession(session, own))) {
        throw new Error(
          "The Chrome connection changed: this session's tabs are in another Chrome instance or profile than the one connected now, " +
            "so this call was not sent. The session works again when its own Chrome reconnects. To work in the Chrome connected now " +
            "(its logins may differ), start a new session there: call tabs_create without a sessionToken."
        );
      }
    }
    return this.#send(tool, params, timeoutMs);
  }

  #send(tool, params, timeoutMs) {
    const session = sessionOf(params);
    const id = randomUUID();
    const sentAt = Date.now();
    const chrome = this.chrome;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        for (const [k, v] of this.expired) if (Date.now() - v.sentAt > EXPIRED_TTL_MS) this.expired.delete(k);
        this.expired.set(id, { tool, sentAt, timeoutMs });
        if (tool === "tabs_create") this.#bindSession(session, chrome); // its tab may still open there
        const err = new Error(`TaskWindow extension did not answer "${tool}" within ${Math.round(timeoutMs / 1000)}s`);
        err.code = "TIMEOUT";
        reject(err);
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, tool, sentAt, session });
      this.ext.send(JSON.stringify({ type: "tool_call", id, tool, params }));
    });
  }

  #onMessage(ws, raw) {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (ws !== this.ext) return;
    this.lastExtMessage = Date.now();
    switch (msg.type) {
      case "hello":
        this.lastHello = msg;
        this.chrome.profileId = typeof msg.profileId === "string" && msg.profileId ? msg.profileId : null;
        this.logger.log(`[bridge] extension connected (protocol ${msg.protocol}, ${msg.version || "?"}, ${msg.userAgent || "unknown chrome"})`);
        break;
      case "ping":
        ws.send(JSON.stringify({ type: "pong" }));
        break;
      case "pong":
        break;
      case "tool_result": {
        const entry = this.pending.get(msg.id);
        if (!entry) {
          // The extension did the work; nobody is waiting any more. Say so —
          // "did not answer" alone reads as a dead extension, and the tab or
          // click this answer describes really happened.
          const late = this.expired.get(msg.id);
          if (late) {
            this.expired.delete(msg.id);
            this.logger.log(
              `[bridge] ${late.tool} answered ${((Date.now() - late.sentAt) / 1000).toFixed(1)}s after it was sent — ` +
                `past its ${Math.round(late.timeoutMs / 1000)}s timeout, so the caller already got an error${this.#timing(msg)}`
            );
          }
          return;
        }
        clearTimeout(entry.timer);
        this.pending.delete(msg.id);
        const elapsed = Date.now() - entry.sentAt;
        if (elapsed > SLOW_ANSWER_MS) {
          this.logger.log(`[bridge] ${entry.tool} answered after ${(elapsed / 1000).toFixed(1)}s${this.#timing(msg)}`);
        }
        // tabs_list answers in any Chrome, so it says nothing about where the session's tabs are.
        if (msg.ok && entry.tool !== "tabs_list") this.#bindSession(entry.session, this.chrome);
        if (msg.ok) entry.resolve(msg.result ?? {});
        else entry.reject(new Error(msg.error || `extension tool "${entry.tool}" failed`));
        break;
      }
      default:
        break;
    }
  }

  /** Per-phase timing a handler reported (tabs_create does), for the slow/late log lines. */
  #timing(msg) {
    const timing = msg.result?.data?.timing;
    if (!timing || typeof timing !== "object") return "";
    const parts = Object.entries(timing).map(([k, v]) => `${k.replace(/Ms$/, "")} ${(v / 1000).toFixed(1)}s`);
    return parts.length ? ` (${parts.join(", ")})` : "";
  }

  #failAllPending(err) {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }
}

export { PROTOCOL_VERSION };
