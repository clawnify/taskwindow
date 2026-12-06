/**
 * Optional per-agent MCP registration, always explicit:
 *   taskwindow install --claude   → Claude Code
 *   taskwindow install --codex    → Codex
 *   taskwindow install --cursor   → Cursor
 *   taskwindow install --opencode    → OpenCode
 *   taskwindow install --openclaw    → OpenClaw
 *   taskwindow install --antigravity → Antigravity
 * Registered only when selected in the installer or explicitly requested.
 */
import { homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { existsSync, lstatSync, readlinkSync, readFileSync, writeFileSync, mkdirSync, rmSync, chmodSync, statSync, renameSync, realpathSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";

function commandExists(command) {
  try {
    execFileSync("which", [command], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

const CODEX_TASKWINDOW_SECTION = /^\[mcp_servers\.(?:taskwindow|"taskwindow")\][ \t]*(?:#[^\r\n]*)?\r?$/m;

export function codexConfigHasTaskWindow(contents) {
  return CODEX_TASKWINDOW_SECTION.test(contents);
}

export function addCodexAuthorization(contents, token) {
  const match = CODEX_TASKWINDOW_SECTION.exec(contents);
  if (!match) throw new Error("Codex did not create the taskwindow MCP server entry");
  const newline = contents.includes("\r\n") ? "\r\n" : "\n";
  const lineEnd = contents.indexOf("\n", match.index + match[0].length);
  const insertAt = lineEnd === -1 ? contents.length : lineEnd + 1;
  const prefix = lineEnd === -1 ? newline : "";
  const header = `http_headers = { Authorization = ${JSON.stringify(`Bearer ${token}`)} }${newline}`;
  return contents.slice(0, insertAt) + prefix + header + contents.slice(insertAt);
}

function codexConfigPath(homeDir, codexHome = process.env.CODEX_HOME) {
  return join(codexHome || join(homeDir, ".codex"), "config.toml");
}

// OpenClaw's own resolution, minus profiles: OPENCLAW_CONFIG_PATH wins, else
// openclaw.json in OPENCLAW_STATE_DIR (default ~/.openclaw).
function openClawConfigPath(homeDir, env = process.env) {
  if (env.OPENCLAW_CONFIG_PATH?.trim()) return env.OPENCLAW_CONFIG_PATH.trim();
  return join(env.OPENCLAW_STATE_DIR?.trim() || join(homeDir, ".openclaw"), "openclaw.json");
}

function antigravityConfigPath(homeDir) {
  return join(homeDir, ".gemini", "config", "mcp_config.json");
}

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

// Antigravity's mcp_config.json parser accepts UTF-8 BOM, // and /* */ comments,
// and trailing commas. Strip those outside string literals before JSON.parse.
function parseJsonc(raw) {
  const text = raw.replace(/^\uFEFF/, "");
  let stripped = "";
  let inString = false;
  let escape = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      stripped += ch;
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      stripped += ch;
    } else if (ch === "/" && next === "/") {
      i += 1;
      while (i + 1 < text.length && text[i + 1] !== "\n" && text[i + 1] !== "\r") i++;
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      if (i >= text.length) throw new SyntaxError("Unterminated block comment");
      stripped += " ";
      i += 1;
    } else {
      stripped += ch;
    }
  }
  let normalized = "";
  let prevToken = "";
  inString = false;
  escape = false;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (inString) {
      normalized += ch;
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') {
        inString = false;
        prevToken = '"';
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      normalized += ch;
    } else if (ch === ",") {
      let j = i + 1;
      while (j < stripped.length && /\s/.test(stripped[j])) j++;
      if ((stripped[j] === "}" || stripped[j] === "]") && prevToken && prevToken !== "{" && prevToken !== "[" && prevToken !== ",") {
        prevToken = ",";
        continue;
      }
      normalized += ch;
      prevToken = ",";
    } else {
      normalized += ch;
      if (!/\s/.test(ch)) prevToken = ch;
    }
  }
  return JSON.parse(normalized);
}

function readAntigravityConfig(path) {
  try {
    const raw = readFileSync(path, "utf8").trim();
    if (!raw) return {};
    const parsed = parseJsonc(raw);
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function resolveConfigTarget(path) {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) {
      try {
        return realpathSync(path);
      } catch {
        // Dangling symlink: write to the intended target so the link stays intact.
        return resolve(dirname(path), readlinkSync(path));
      }
    }
  } catch {}
  return path;
}

function writeJsonAtomic(path, data, mode = 0o600) {
  // Follow existing (and dangling) symlinks so dotfiles-managed configs stay linked.
  const target = resolveConfigTarget(path);
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.mcp_config.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", { mode });
    chmodSync(tmpPath, mode);
    renameSync(tmpPath, target);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

export function inspectAgents({ homeDir = homedir(), codexHome, hasCommand = commandExists, env = process.env } = {}) {
  const claudePath = join(homeDir, ".claude.json");
  const codexPath = codexConfigPath(homeDir, codexHome);
  const cursorPath = join(homeDir, ".cursor", "mcp.json");
  const openCodePath = join(homeDir, ".config", "opencode", "opencode.json");
  const antigravityPath = antigravityConfigPath(homeDir);
  const claude = readJson(claudePath);
  const cursor = readJson(cursorPath);
  const openCode = readJson(openCodePath);
  // OpenClaw writes plain JSON; a hand-edited JSON5 file reads as unconfigured.
  const openClaw = readJson(openClawConfigPath(homeDir, env));
  const antigravity = readAntigravityConfig(antigravityPath);
  const antigravityServer = isPlainObject(antigravity.mcpServers)
    ? antigravity.mcpServers.taskwindow
    : null;
  let codex = "";
  try {
    codex = readFileSync(codexPath, "utf8");
  } catch {}
  return [
    {
      id: "claude",
      label: "Claude Code",
      detected: hasCommand("claude") || existsSync(claudePath),
      configured: !!claude.mcpServers?.taskwindow,
    },
    {
      id: "codex",
      label: "Codex",
      detected: hasCommand("codex"),
      configured: codexConfigHasTaskWindow(codex),
    },
    {
      id: "cursor",
      label: "Cursor",
      detected: hasCommand("cursor") || existsSync(join(homeDir, ".cursor")),
      configured: !!cursor.mcpServers?.taskwindow,
    },
    {
      id: "opencode",
      label: "OpenCode",
      detected: hasCommand("opencode") || existsSync(join(homeDir, ".config", "opencode")),
      configured: !!openCode.mcp?.taskwindow,
    },
    {
      id: "openclaw",
      label: "OpenClaw",
      detected: hasCommand("openclaw") || existsSync(join(homeDir, ".openclaw")),
      configured: !!openClaw.mcp?.servers?.taskwindow,
    },
    {
      id: "antigravity",
      label: "Antigravity",
      detected:
        hasCommand("agy") ||
        hasCommand("antigravity") ||
        existsSync(join(homeDir, ".gemini", "config")) ||
        existsSync(join(homeDir, ".gemini", "antigravity")) ||
        existsSync(join(homeDir, ".gemini", "antigravity-cli")),
      configured: Boolean(
        isPlainObject(antigravityServer) &&
        antigravityServer.disabled !== true &&
        (antigravityServer.serverUrl || antigravityServer.url || antigravityServer.command)
      ),
    },
  ];
}

export function registerClaude({ port, token }) {
  try {
    // Replace an older registration, if any.
    execFileSync("claude", ["mcp", "remove", "taskwindow"], { stdio: "ignore" });
  } catch {}
  execFileSync(
    "claude",
    [
      "mcp", "add",
      "--transport", "http",
      "--scope", "user",
      "taskwindow",
      `http://127.0.0.1:${port}/mcp`,
      "--header", `Authorization: Bearer ${token}`,
    ],
    { stdio: "inherit" }
  );
  console.log("[taskwindow] registered in Claude Code (user scope: available in every repo)");
}

export function registerCodex(
  { port, token },
  { homeDir = homedir(), codexHome, execFile = execFileSync } = {}
) {
  const path = codexConfigPath(homeDir, codexHome);
  const existed = existsSync(path);
  const original = existed ? readFileSync(path, "utf8") : null;
  const originalMode = existed ? statSync(path).mode & 0o777 : null;
  const url = `http://127.0.0.1:${port}/mcp`;
  // Use the same config directory for the CLI and the header edit, even when
  // invoked from a project with its own MCP overrides.
  const options = { cwd: dirname(path), timeout: 15_000, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" };
  mkdirSync(dirname(path), { recursive: true });
  try {
    // Let Codex own its config-table creation/removal, then add the static
    // Authorization header its CLI does not currently expose as a flag.
    if (codexConfigHasTaskWindow(original || "")) {
      execFile("codex", ["mcp", "remove", "taskwindow"], options);
    }
    execFile(
      "codex",
      ["mcp", "add", "taskwindow", "--url", url],
      options
    );
    const configured = readFileSync(path, "utf8");
    // writeFile's mode applies only to newly created files.
    chmodSync(path, 0o600);
    writeFileSync(path, addCodexAuthorization(configured, token), { mode: 0o600 });
    const saved = JSON.parse(execFile("codex", ["mcp", "get", "taskwindow", "--json"], options));
    if (!saved.enabled || saved.transport?.type !== "streamable_http" ||
        saved.transport.url !== url || saved.transport.http_headers?.Authorization !== `Bearer ${token}`) {
      throw new Error("saved server does not match the requested connection");
    }
  } catch (err) {
    try {
      if (existed) {
        writeFileSync(path, original);
        chmodSync(path, originalMode);
      }
      else rmSync(path, { force: true });
    } catch (rollbackErr) {
      throw new Error(`Codex registration failed; restoring ${path} also failed: ${rollbackErr.code || "filesystem error"}`);
    }
    // CLI/config errors can include the complete config and its credentials.
    const reason = err.code === "ENOENT" ? "install the Codex CLI and ensure it is on PATH" : "check the Codex CLI and config.toml";
    throw new Error(`Codex registration failed (${reason}); original configuration restored`);
  }
  console.log(`[taskwindow] registered in Codex (${path}) — restart Codex to load the tools`);
}

export function registerCursor({ port, token }) {
  const path = join(homedir(), ".cursor", "mcp.json");
  let cfg = {};
  try {
    cfg = JSON.parse(readFileSync(path, "utf8"));
  } catch {}
  cfg.mcpServers = cfg.mcpServers || {};
  cfg.mcpServers.taskwindow = {
    url: `http://127.0.0.1:${port}/mcp`,
    headers: { Authorization: `Bearer ${token}` },
  };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(cfg, null, 2) + "\n");
  console.log(`[taskwindow] registered in Cursor (${path})`);
}

export function registerOpenCode({ port, token }) {
  const path = join(homedir(), ".config", "opencode", "opencode.json");
  let cfg = {};
  try {
    cfg = JSON.parse(readFileSync(path, "utf8"));
  } catch {}
  cfg.mcp = cfg.mcp || {};
  cfg.mcp.taskwindow = {
    type: "remote",
    url: `http://127.0.0.1:${port}/mcp`,
    enabled: true,
    headers: { Authorization: `Bearer ${token}` },
  };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(cfg, null, 2) + "\n");
  console.log(`[taskwindow] registered in OpenCode (${path})`);
}

const OPENCLAW_OPTIONS = { timeout: 60_000, stdio: ["pipe", "pipe", "pipe"], encoding: "utf8" };

export function registerOpenClaw({ port, token }, { execFile = execFileSync } = {}) {
  const url = `http://127.0.0.1:${port}/mcp`;
  // Without `transport`, OpenClaw falls back to SSE, which this daemon does not serve.
  const server = { url, transport: "streamable-http", headers: { Authorization: `Bearer ${token}` } };
  try {
    // `config patch` writes while a Gateway runs (newer `mcp set` refuses to)
    // and the Gateway hot-reloads mcp.* changes. stdin keeps the token out of
    // argv; --replace-path drops fields left over from an older entry.
    execFile("openclaw", ["config", "patch", "--stdin", "--replace-path", "mcp.servers.taskwindow"], {
      ...OPENCLAW_OPTIONS,
      input: JSON.stringify({ mcp: { servers: { taskwindow: server } } }),
    });
    const saved = JSON.parse(execFile("openclaw", ["mcp", "show", "taskwindow", "--json"], OPENCLAW_OPTIONS));
    if (saved.url !== url || saved.transport !== "streamable-http" ||
        saved.headers?.Authorization !== `Bearer ${token}`) {
      throw new Error("saved server does not match the requested connection");
    }
  } catch (err) {
    // CLI output can include the saved server, credentials and all.
    const reason = err.code === "ENOENT" ? "install the OpenClaw CLI and ensure it is on PATH" : "run openclaw mcp doctor taskwindow";
    throw new Error(`OpenClaw registration failed (${reason})`);
  }
  console.log("[taskwindow] registered in OpenClaw (mcp.servers.taskwindow) — the Gateway picks it up without a restart");
}

export function registerAntigravity({ port, token }, { homeDir = homedir() } = {}) {
  const path = antigravityConfigPath(homeDir);
  let cfg = {};
  if (existsSync(path)) {
    const raw = readFileSync(path, "utf8").replace(/^\uFEFF/, "").trim();
    if (raw) {
      try {
        cfg = parseJsonc(raw);
      } catch {
        throw new Error(`Antigravity registration failed (${path} is not valid JSON)`);
      }
      if (!isPlainObject(cfg)) {
        throw new Error(`Antigravity registration failed (${path} must contain a JSON object)`);
      }
    }
  }
  if (cfg.mcpServers === undefined) {
    cfg.mcpServers = {};
  } else if (!isPlainObject(cfg.mcpServers)) {
    throw new Error(`Antigravity registration failed (${path} has an invalid mcpServers field)`);
  }
  const existing = isPlainObject(cfg.mcpServers.taskwindow) ? { ...cfg.mcpServers.taskwindow } : {};
  delete existing.url;
  delete existing.command;
  delete existing.args;
  delete existing.env;
  const existingHeaders = isPlainObject(existing.headers)
    ? Object.fromEntries(Object.entries(existing.headers).filter(([key]) => key.toLowerCase() !== "authorization"))
    : {};
  cfg.mcpServers.taskwindow = {
    ...existing,
    serverUrl: `http://127.0.0.1:${port}/mcp`,
    headers: { ...existingHeaders, Authorization: `Bearer ${token}` },
    disabled: false,
  };
  writeJsonAtomic(path, cfg, 0o600);
  console.log(`[taskwindow] registered in Antigravity (${path})`);
}

export function unregisterAntigravity({ homeDir = homedir() } = {}) {
  const path = antigravityConfigPath(homeDir);
  if (!existsSync(path)) return;
  try {
    const raw = readFileSync(path, "utf8").replace(/^\uFEFF/, "").trim();
    if (!raw) return;
    const cfg = parseJsonc(raw);
    if (isPlainObject(cfg) && isPlainObject(cfg.mcpServers) && cfg.mcpServers.taskwindow) {
      delete cfg.mcpServers.taskwindow;
      const mode = statSync(path).mode & 0o777;
      writeJsonAtomic(path, cfg, mode);
      console.log("[taskwindow] removed from Antigravity");
    }
  } catch (err) {
    console.warn(`[taskwindow] could not remove from Antigravity (${path}): ${err.message}`);
  }
}

export function unregisterAgents({ port }) {
  try {
    execFileSync("claude", ["mcp", "remove", "taskwindow"], { stdio: "ignore" });
    console.log("[taskwindow] removed from Claude Code");
  } catch {}
  try {
    execFileSync("codex", ["mcp", "remove", "taskwindow"], { stdio: "ignore" });
    console.log("[taskwindow] removed from Codex");
  } catch {}
  try {
    const path = join(homedir(), ".cursor", "mcp.json");
    const cfg = JSON.parse(readFileSync(path, "utf8"));
    if (cfg.mcpServers?.taskwindow) {
      delete cfg.mcpServers.taskwindow;
      writeFileSync(path, JSON.stringify(cfg, null, 2) + "\n");
      console.log("[taskwindow] removed from Cursor");
    }
  } catch {}
  try {
    execFileSync("openclaw", ["config", "unset", "mcp.servers.taskwindow"], { stdio: "ignore", timeout: 60_000 });
    console.log("[taskwindow] removed from OpenClaw");
  } catch {}
  unregisterAntigravity();
}
