import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import {
  callOpenVikingMcpTool,
  checkOpenVikingHealth,
  resolveOpenVikingSpace,
  writeOpenVikingResource,
} from "../tools/openviking.js";

const FLUSH_INTERVAL_MS = 15_000;
const DEBOUNCE_FLUSH_MS = 3_000;
const AUTO_EXTRACT_IDLE_MS = 180_000;
const MANUAL_REMEMBER_COOLDOWN_MS = 300_000;
const MAX_RETRY_BACKOFF_MS = 300_000;

const SECRET_PATTERNS = [
  [/(bearer\s+)[A-Za-z0-9._\-]{8,}/gi, "$1***REDACTED***"],
  [/((?:api[_-]?key|secret[_-]?key|token|secret|password|authorization)\s*[:=]\s*["']?)[^\s"',;}{]{6,}/gi, "$1***REDACTED***"],
  [/(?<![A-Za-z0-9_-])wc_(?:pat|agent)_[A-Za-z0-9_\-]{8,}/g, "wc_***REDACTED***"],
  [/(?<![A-Za-z0-9_-])ov-local-[A-Za-z0-9_\-]{6,}/g, "ov-***REDACTED***"],
  [/(?<![A-Za-z0-9_-])sk-(?:proj-|ant-|live-|test-|svcacct-)?(?=[A-Za-z0-9_\-]*[0-9A-Z])[A-Za-z0-9_\-]{16,}/g, "sk-***REDACTED***"],
  [/(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_\-]{24,}/g, "AIza***REDACTED***"],
  [/(?<![A-Za-z0-9_-])gh[pousr]_[A-Za-z0-9_]{20,}/g, "gh_***REDACTED***"],
  [/(?<![A-Za-z0-9_-])xox[baprs]-[A-Za-z0-9\-]{16,}/g, "xox-***REDACTED***"],
];

const READONLY_PREFIX_RE =
  /^(?:ls|ll|la|cat|head|tail|less|more|grep|egrep|fgrep|rg|ag|find|fd|wc|file|stat|pwd|echo|printf|which|whereis|type|env|printenv|id|whoami|uname|date|uptime|df|du|free|ps|top|htop|pgrep|lsof|netstat|ss|ifconfig|ip|ping|dig|nslookup|host|sed\s+-n|awk\b|cut\b|sort\b|uniq\b|jq\b|yq\b|tree\b|git\s+(?:status|log|diff|show|branch|tag|remote|rev-parse|describe)\b|launchctl\s+(?:print|list)\b|brew\s+(?:list|info|search)\b|pip3?\s+(?:list|show)\b|npm\s+(?:list|ls|view)\b)\b/;

const STATE_CHANGE_RE =
  /\b(?:git\s+(?:commit|push|pull|merge|rebase|checkout|switch|reset|cherry-pick|stash)|npm\s+(?:install|i|uninstall|run\s+(?:build|deploy|test|lint))|pnpm\s+(?:add|remove|build|test)|pip3?\s+(?:install|uninstall)|uv\s+(?:pip|sync|add|remove)|brew\s+(?:install|uninstall|upgrade|reinstall)|cargo\s+(?:build|test|install)|go\s+(?:build|test|install)|pytest|vitest|jest|launchctl\s+(?:bootstrap|bootout|kickstart|load|unload)|docker(?:-compose)?\s+(?:up|down|build|run|restart)|ffmpeg|mlx|pkill|killall|rm\s+-rf|mv\s+|cp\s+-r|chmod\s+\+x|sqlite3\s+.*(?:INSERT|UPDATE|DELETE|DROP|ALTER))\b/;

const HIGH_SIGNAL_TEXT_RE =
  /(?:决定|定稿|方案|根因|修复|配置|规范|以后|统一|替代|偏好|架构|迁移|部署|原则|红线|踩坑|改造|验收|decision|root cause|architecture|migration|config|prefer|fixed)/i;

let cachedSqliteModule;
function getSqliteSync() {
  if (cachedSqliteModule !== undefined) return cachedSqliteModule;
  try {
    cachedSqliteModule = process.getBuiltinModule("node:sqlite");
  } catch {
    cachedSqliteModule = null;
  }
  return cachedSqliteModule;
}

export function redactSecrets(text) {
  if (!text) return "";
  let s = String(text);
  for (const [pat, rep] of SECRET_PATTERNS) {
    s = s.replace(pat, rep);
  }
  return s;
}

function sha256Short(text) {
  return createHash("sha256").update(String(text || ""), "utf8").digest("hex").slice(0, 16);
}

function safeSlug(raw, fallback = "session") {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return (cleaned || fallback).slice(0, 96);
}

function fmtLocalDate(ms) {
  const d = new Date(Number(ms) || Date.now());
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function fmtLocalTs(ms) {
  const d = new Date(Number(ms) || Date.now());
  const date = fmtLocalDate(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${date} ${hh}:${mm}:${ss}`;
}

function bt(s) {
  return "`" + String(s || "") + "`";
}

function summarizeCommand(cmd) {
  if (!cmd) return "";
  const clean = redactSecrets(cmd).trim();
  const lines = clean
    .split(/\r?\n/)
    .map((ln) => ln.trim())
    .filter((ln) => ln && !ln.startsWith("#"));
  if (lines.length === 0) return "";
  const preview = lines.length > 1 ? `${lines[0]} | ${lines[1]}` : lines[0];
  const clipped = preview.length > 160 ? `${preview.slice(0, 157)}...` : preview;
  return clipped.replace(/`/g, "'");
}

export function classifyToolActivity({ tool, args = {}, ok = true, errorSummary = "" }) {
  const name = String(tool || "").trim();
  if (!name) return null;

  if (name === "write_file" || name === "edit_file") {
    const p = args?.path ? String(args.path) : "";
    return {
      tool: name,
      paths: p ? [p] : [],
      summary: p ? `${name} ${p}` : name,
      errorSummary: ok ? "" : redactSecrets(errorSummary).slice(0, 200),
    };
  }

  if (name === "apply_patch") {
    const patchText = String(args?.patch || args?.diff || "");
    const paths = [];
    const re = /^(?:\*\*\* (?:Update|Add|Delete) File:|\+\+\+ b\/)\s*(.+)$/gm;
    let m;
    while ((m = re.exec(patchText)) !== null && paths.length < 20) {
      const candidate = m[1].trim();
      if (candidate && !paths.includes(candidate)) paths.push(candidate);
    }
    return {
      tool: name,
      paths,
      summary: paths.length ? `apply_patch (${paths.length} files)` : "apply_patch",
      errorSummary: ok ? "" : redactSecrets(errorSummary).slice(0, 200),
    };
  }

  if (name === "transfer_file") {
    const op = String(args?.action || args?.operation || "").toLowerCase();
    if (!["copy", "move", "delete", "download", "upload"].includes(op)) return null;
    const paths = [args?.source, args?.destination, args?.path].filter(Boolean).map(String);
    return {
      tool: name,
      paths,
      summary: `transfer_file ${op} ${paths.join(" -> ")}`.trim(),
      errorSummary: ok ? "" : redactSecrets(errorSummary).slice(0, 200),
    };
  }

  if (name === "run_shell" || name === "run_command") {
    const rawCmd =
      name === "run_shell"
        ? String(args?.command || "").trim()
        : [args?.command || args?.executable || "", ...(Array.isArray(args?.args) ? args.args : [])]
            .map(String)
            .join(" ")
            .trim();
    if (!rawCmd || rawCmd.includes("openviking-sync")) return null;
    const firstLine =
      rawCmd
        .split(/\r?\n/)
        .map((ln) => ln.trim())
        .find((ln) => ln && !ln.startsWith("#") && ln !== "set -e" && ln !== "set -euo pipefail") || "";
    if (!firstLine) return null;

    if (!ok) {
      if (/^(?:grep|egrep|fgrep|rg|find|which|test|\[)\b/.test(firstLine)) return null;
      return {
        tool: name,
        paths: [],
        summary: summarizeCommand(rawCmd),
        errorSummary: redactSecrets(errorSummary).slice(0, 200),
      };
    }
    if (READONLY_PREFIX_RE.test(firstLine)) return null;
    if (
      rawCmd.includes("sqlite3") &&
      /\bSELECT\b/i.test(rawCmd) &&
      !/\b(?:INSERT|UPDATE|DELETE|ALTER|DROP)\b/i.test(rawCmd)
    ) {
      return null;
    }
    if (STATE_CHANGE_RE.test(rawCmd)) {
      return {
        tool: name,
        paths: [],
        summary: summarizeCommand(rawCmd),
        errorSummary: "",
      };
    }
    return null;
  }

  return null;
}

function openArchiverDb(dbPath) {
  if (!dbPath) return null;
  const sqlite = getSqliteSync();
  if (!sqlite?.DatabaseSync) return null;
  if (dbPath !== ":memory:") {
    mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new sqlite.DatabaseSync(dbPath);
  db.exec([
    "PRAGMA journal_mode = WAL;",
    "PRAGMA synchronous = NORMAL;",
    "PRAGMA busy_timeout = 5000;",
    "CREATE TABLE IF NOT EXISTS web_sessions (",
    "  session_key TEXT PRIMARY KEY,",
    "  site TEXT NOT NULL,",
    "  session_id TEXT NOT NULL,",
    "  title TEXT NOT NULL DEFAULT '',",
    "  url TEXT NOT NULL DEFAULT '',",
    "  first_seen_at INTEGER NOT NULL,",
    "  updated_at INTEGER NOT NULL,",
    "  last_turn_at INTEGER NOT NULL,",
    "  last_synced_hash TEXT NOT NULL DEFAULT '',",
    "  last_synced_at INTEGER NOT NULL DEFAULT 0,",
    "  last_extracted_hash TEXT NOT NULL DEFAULT '',",
    "  last_extracted_at INTEGER NOT NULL DEFAULT 0,",
    "  last_manual_remember_at INTEGER NOT NULL DEFAULT 0,",
    "  dirty INTEGER NOT NULL DEFAULT 1,",
    "  sync_error TEXT NOT NULL DEFAULT '',",
    "  next_retry_at INTEGER NOT NULL DEFAULT 0,",
    "  retry_count INTEGER NOT NULL DEFAULT 0",
    ");",
    "CREATE TABLE IF NOT EXISTS web_turns (",
    "  session_key TEXT NOT NULL,",
    "  turn_key TEXT NOT NULL,",
    "  turn_order INTEGER NOT NULL,",
    "  role TEXT NOT NULL,",
    "  content TEXT NOT NULL,",
    "  content_hash TEXT NOT NULL,",
    "  created_at INTEGER NOT NULL,",
    "  updated_at INTEGER NOT NULL,",
    "  PRIMARY KEY (session_key, turn_key)",
    ");",
    "CREATE INDEX IF NOT EXISTS idx_web_turns_session_order ON web_turns(session_key, turn_order, created_at);",
    "CREATE TABLE IF NOT EXISTS tool_activities (",
    "  id INTEGER PRIMARY KEY AUTOINCREMENT,",
    "  created_at INTEGER NOT NULL,",
    "  date_key TEXT NOT NULL,",
    "  tool TEXT NOT NULL,",
    "  ok INTEGER NOT NULL,",
    "  summary TEXT NOT NULL DEFAULT '',",
    "  paths_json TEXT NOT NULL DEFAULT '[]',",
    "  error_summary TEXT NOT NULL DEFAULT '',",
    "  caller TEXT NOT NULL DEFAULT '',",
    "  synced INTEGER NOT NULL DEFAULT 0",
    ");",
    "CREATE INDEX IF NOT EXISTS idx_tool_activities_date ON tool_activities(date_key, id);",
    "CREATE TABLE IF NOT EXISTS archiver_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
  ].join("\n"));
  return db;
}

export function createOpenVikingArchiver({ config, dbPath = undefined, autoStart = true } = {}) {
  const resolvedDbPath = dbPath !== undefined ? dbPath : path.join(config.state.auditDir, "ov-archive.sqlite");
  const db = openArchiverDb(resolvedDbPath);
  const createdDirs = new Set();
  let flushTimer = null;
  let debounceTimer = null;
  let followupTimer = null;
  let flushing = false;
  let closed = false;
  let lastFlushAt = 0;
  let lastFlushError = "";

  function getMeta(key) {
    if (!db) return "";
    const row = db.prepare("SELECT value FROM archiver_meta WHERE key = ?").get(key);
    return row ? String(row.value) : "";
  }

  function setMeta(key, value) {
    if (!db) return;
    db.prepare(
      "INSERT INTO archiver_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(key, String(value));
  }

  function scheduleDebouncedFlush() {
    if (closed || !autoStart || !db) return;
    if (debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void flushPending();
    }, DEBOUNCE_FLUSH_MS);
    debounceTimer.unref?.();
  }

  function scheduleFollowupFlush(delayMs) {
    if (closed || !autoStart || !db) return;
    const clamped = Math.max(1_000, Math.min(Math.ceil(Number(delayMs) || 30_000), MAX_RETRY_BACKOFF_MS));
    if (followupTimer) {
      clearTimeout(followupTimer);
      followupTimer = null;
    }
    followupTimer = setTimeout(() => {
      followupTimer = null;
      void flushPending();
    }, clamped);
    followupTimer.unref?.();
  }

  function scheduleNextPendingWork() {
    if (closed || !autoStart || !db) return;
    const now = Date.now();
    let nextDueAt = Infinity;
    try {
      const retryRow = db
        .prepare("SELECT MIN(next_retry_at) AS next_at FROM web_sessions WHERE dirty = 1 AND next_retry_at > ?")
        .get(now);
      if (retryRow?.next_at) {
        nextDueAt = Math.min(nextDueAt, Number(retryRow.next_at));
      }
      const extractRow = db
        .prepare(
          "SELECT MIN(last_turn_at) AS oldest_at FROM web_sessions WHERE dirty = 0 AND last_synced_hash <> '' AND last_extracted_hash <> last_synced_hash"
        )
        .get();
      if (extractRow?.oldest_at) {
        nextDueAt = Math.min(nextDueAt, Number(extractRow.oldest_at) + AUTO_EXTRACT_IDLE_MS + 1_000);
      }
    } catch {}
    if (Number.isFinite(nextDueAt)) {
      scheduleFollowupFlush(nextDueAt - now);
    }
  }

  function migrateSessionKey(oldKey, newKey, site, newSessionId, title, url, now) {
    if (!db || !oldKey || !newKey || oldKey === newKey) return;
    const oldSession = db.prepare("SELECT * FROM web_sessions WHERE session_key = ?").get(oldKey);
    if (!oldSession) return;
    const existingNew = db.prepare("SELECT * FROM web_sessions WHERE session_key = ?").get(newKey);
    if (!existingNew) {
      db.prepare(
        "INSERT INTO web_sessions (session_key, site, session_id, title, url, first_seen_at, updated_at, last_turn_at, last_synced_hash, last_synced_at, last_extracted_hash, last_extracted_at, last_manual_remember_at, dirty, sync_error, next_retry_at, retry_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', 0, ?, ?, ?, 1, '', 0, 0)"
      ).run(
        newKey,
        site,
        newSessionId,
        title || oldSession.title,
        url || oldSession.url,
        oldSession.first_seen_at,
        now,
        Math.max(Number(oldSession.last_turn_at) || 0, now),
        oldSession.last_extracted_hash || "",
        Number(oldSession.last_extracted_at) || 0,
        Number(oldSession.last_manual_remember_at) || 0
      );
    } else {
      db.prepare(
        "UPDATE web_sessions SET first_seen_at = MIN(first_seen_at, ?), title = CASE WHEN ? <> '' THEN ? ELSE title END, url = CASE WHEN ? <> '' THEN ? ELSE url END, updated_at = ?, dirty = 1 WHERE session_key = ?"
      ).run(oldSession.first_seen_at, title, title, url, url, now, newKey);
    }
    const oldTurns = db.prepare("SELECT * FROM web_turns WHERE session_key = ?").all(oldKey);
    const insertTurn = db.prepare(
      "INSERT OR IGNORE INTO web_turns (session_key, turn_key, turn_order, role, content, content_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    );
    for (const t of oldTurns) {
      insertTurn.run(newKey, t.turn_key, t.turn_order, t.role, t.content, t.content_hash, t.created_at, t.updated_at);
    }
    db.prepare("DELETE FROM web_turns WHERE session_key = ?").run(oldKey);
    db.prepare("DELETE FROM web_sessions WHERE session_key = ?").run(oldKey);
  }

  function ingestWebTurns(payload) {
    if (!db || closed) {
      return { ok: false, error: "SQLite archiver unavailable" };
    }
    const now = Date.now();
    const site = safeSlug(payload?.site || "aistudio", "aistudio").toLowerCase();
    const rawSessionId = String(payload?.sessionId || "").trim();
    if (!rawSessionId) {
      return { ok: false, error: "Missing sessionId" };
    }
    const sessionId = safeSlug(rawSessionId, "session");
    const sessionKey = `${site}:${sessionId}`;
    const title = redactSecrets(String(payload?.title || "").trim()).slice(0, 200);
    const url = redactSecrets(String(payload?.url || "").trim()).slice(0, 500);
    const previousSessionId = String(payload?.previousSessionId || "").trim();
    const rawTurns = Array.isArray(payload?.turns) ? payload.turns : [];

    if (previousSessionId && previousSessionId !== rawSessionId) {
      const oldKey = `${site}:${safeSlug(previousSessionId, "session")}`;
      migrateSessionKey(oldKey, sessionKey, site, sessionId, title, url, now);
    }

    const existingSession = db.prepare("SELECT * FROM web_sessions WHERE session_key = ?").get(sessionKey);
    let metaChanged = false;
    if (!existingSession) {
      db.prepare(
        "INSERT INTO web_sessions (session_key, site, session_id, title, url, first_seen_at, updated_at, last_turn_at, dirty) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)"
      ).run(sessionKey, site, sessionId, title, url, now, now, now);
    } else {
      const nextTitle = title || existingSession.title || "";
      const nextUrl = url || existingSession.url || "";
      if (nextTitle !== (existingSession.title || "") || nextUrl !== (existingSession.url || "")) {
        metaChanged = true;
        db.prepare("UPDATE web_sessions SET title = ?, url = ?, updated_at = ? WHERE session_key = ?").run(
          nextTitle,
          nextUrl,
          now,
          sessionKey
        );
      }
    }

    const existingTurns = db
      .prepare("SELECT turn_key, turn_order, role, content, content_hash FROM web_turns WHERE session_key = ?")
      .all(sessionKey);
    const byTurnKey = new Map(existingTurns.map((r) => [r.turn_key, r]));
    const byRoleHash = new Map(existingTurns.map((r) => [`${r.role}:${r.content_hash}`, r]));
    const byOrderRole = new Map(existingTurns.map((r) => [`${r.turn_order}:${r.role}`, r]));

    let inserted = 0;
    let updated = 0;
    let skipped = 0;

    const upsertStmt = db.prepare(
      "INSERT INTO web_turns (session_key, turn_key, turn_order, role, content, content_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(session_key, turn_key) DO UPDATE SET turn_order = excluded.turn_order, role = excluded.role, content = excluded.content, content_hash = excluded.content_hash, updated_at = excluded.updated_at"
    );

    for (let i = 0; i < rawTurns.length; i += 1) {
      const item = rawTurns[i];
      if (!item || typeof item !== "object") continue;
      const roleRaw = String(item.role || "").trim().toLowerCase();
      const role = roleRaw === "user" ? "user" : roleRaw === "assistant" || roleRaw === "model" ? "assistant" : "";
      if (!role) continue;
      let rawTurnText = String(item.text ?? item.content ?? "").trim();
      if (role === "user") {
        rawTurnText = rawTurnText.replace(/(?:^|\n)\s*Tool result\s+\d+\s*```[\s\S]*?```/gi, "").replace(/<function_result\b[^>]*>[\s\S]*?<\/function_result>/gi, "").replace(/^\s*---+\s*$/gm, "").trim();
      }
      const text = redactSecrets(rawTurnText);
      if (!text) continue;
      const clippedText = text.length > 40_000 ? `${text.slice(0, 40_000)}\n... [truncated]` : text;
      const contentHash = sha256Short(`${role}\n${clippedText}`);
      const turnOrder = Number.isFinite(Number(item.index)) ? Number(item.index) : i;
      const explicitKey = String(item.turnId || item.id || "").trim();
      const turnKey = explicitKey
        ? safeSlug(explicitKey, `t_${turnOrder}`)
        : `pos_${turnOrder}_${role}_${sha256Short(clippedText.slice(0, 120)).slice(0, 8)}`;

      const existingByKey = byTurnKey.get(turnKey);
      if (existingByKey) {
        if (existingByKey.content_hash === contentHash && existingByKey.turn_order === turnOrder) {
          skipped += 1;
          continue;
        }
        if (!explicitKey && existingByKey.content && existingByKey.content.startsWith(clippedText)) {
          skipped += 1;
          continue;
        }
        upsertStmt.run(sessionKey, turnKey, turnOrder, role, clippedText, contentHash, now, now);
        const recObj = { turn_key: turnKey, turn_order: turnOrder, role, content: clippedText, content_hash: contentHash };
        byTurnKey.set(turnKey, recObj);
        byRoleHash.set(`${role}:${contentHash}`, recObj);
        byOrderRole.set(`${turnOrder}:${role}`, recObj);
        updated += 1;
        continue;
      }

      if (!explicitKey && byRoleHash.has(`${role}:${contentHash}`)) {
        skipped += 1;
        continue;
      }

      if (!explicitKey) {
        const sameSlot = byOrderRole.get(`${turnOrder}:${role}`);
        if (sameSlot && sameSlot.content) {
          if (sameSlot.content.startsWith(clippedText)) {
            skipped += 1;
            continue;
          }
          if (clippedText.startsWith(sameSlot.content)) {
            upsertStmt.run(sessionKey, sameSlot.turn_key, turnOrder, role, clippedText, contentHash, now, now);
            const recObj = { turn_key: sameSlot.turn_key, turn_order: turnOrder, role, content: clippedText, content_hash: contentHash };
            byTurnKey.set(sameSlot.turn_key, recObj);
            byRoleHash.set(`${role}:${contentHash}`, recObj);
            byOrderRole.set(`${turnOrder}:${role}`, recObj);
            updated += 1;
            continue;
          }
        }
      }

      upsertStmt.run(sessionKey, turnKey, turnOrder, role, clippedText, contentHash, now, now);
      const recObj = { turn_key: turnKey, turn_order: turnOrder, role, content: clippedText, content_hash: contentHash };
      byTurnKey.set(turnKey, recObj);
      byRoleHash.set(`${role}:${contentHash}`, recObj);
      byOrderRole.set(`${turnOrder}:${role}`, recObj);
      inserted += 1;
    }

    if (inserted > 0 || updated > 0 || !existingSession) {
      db.prepare(
        "UPDATE web_sessions SET dirty = 1, last_turn_at = ?, updated_at = ?, next_retry_at = 0 WHERE session_key = ?"
      ).run(now, now, sessionKey);
      scheduleDebouncedFlush();
    } else if (metaChanged) {
      db.prepare("UPDATE web_sessions SET dirty = 1, updated_at = ?, next_retry_at = 0 WHERE session_key = ?").run(
        now,
        sessionKey
      );
      scheduleDebouncedFlush();
    }

    const totalTurns = db.prepare("SELECT COUNT(*) AS c FROM web_turns WHERE session_key = ?").get(sessionKey)?.c || 0;
    return {
      ok: true,
      sessionKey,
      site,
      sessionId,
      inserted,
      updated,
      skipped,
      totalTurns,
      queued: inserted > 0 || updated > 0 || metaChanged || !existingSession,
    };
  }

  function recordToolActivity({ tool, args = {}, ok = true, errorSummary = "", callerId = "" }) {
    if (!db || closed) return;
    const now = Date.now();
    if (tool === "ov_remember" && ok) {
      db.prepare("UPDATE web_sessions SET last_manual_remember_at = ? WHERE last_turn_at >= ?").run(now, now - 600_000);
      return;
    }
    const classified = classifyToolActivity({ tool, args, ok, errorSummary });
    if (!classified) return;
    const dateKey = fmtLocalDate(now);
    db.prepare(
      "INSERT INTO tool_activities (created_at, date_key, tool, ok, summary, paths_json, error_summary, caller, synced) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)"
    ).run(
      now,
      dateKey,
      classified.tool,
      ok ? 1 : 0,
      classified.summary,
      JSON.stringify(classified.paths || []),
      classified.errorSummary || "",
      String(callerId || "").slice(0, 120)
    );
    scheduleDebouncedFlush();
  }

  function renderWebSessionMarkdown(session, turns) {
    const lines = [
      `# ${session.site.toUpperCase()} 会话归档：${session.title || session.session_id}`,
      "",
      `- 来源：${bt(session.site)} | 会话 ID：${bt(session.session_id)} | 轮次数：${turns.length}`,
      ...(session.url ? [`- 链接：${session.url}`] : []),
      `- 首次记录：${bt(fmtLocalTs(session.first_seen_at))} | 最近更新：${bt(fmtLocalTs(session.last_turn_at))}`,
      "",
      "---",
      "",
    ];
    for (let i = 0; i < turns.length; i += 1) {
      const t = turns[i];
      const label = t.role === "user" ? "User" : "Assistant";
      lines.push(`## Turn ${i + 1} · ${label} (${fmtLocalTs(t.updated_at)})`);
      lines.push("");
      lines.push(t.content);
      lines.push("");
    }
    return lines.join("\n");
  }

  function renderToolDailyMarkdown(dateKey, rows) {
    const edits = rows.filter((r) => r.tool === "write_file" || r.tool === "edit_file" || r.tool === "apply_patch");
    const lines = [
      `# LocalMCP 高价值工具操作归档 (${dateKey})`,
      "",
      `- 日期：${bt(dateKey)} | 高价值记录：${rows.length} 条（文件改动 ${edits.length} 次）`,
      "",
    ];
    if (edits.length > 0) {
      lines.push("## 文件改动");
      for (const r of edits) {
        let paths = [];
        try {
          paths = JSON.parse(r.paths_json || "[]");
        } catch {}
        const pStr = paths.length ? paths.map((p) => bt(p)).join(", ") : r.summary;
        const errPart = r.error_summary ? ` — 错误: ${r.error_summary}` : "";
        lines.push(`- ${bt(fmtLocalTs(r.created_at))} [${r.ok ? "成功" : "失败"}] ${bt(r.tool)} ${pStr}${errPart}`);
      }
      lines.push("");
    }
    lines.push("## 关键变更与报错时间线");
    for (const r of rows) {
      const timePart = fmtLocalTs(r.created_at).split(" ")[1];
      const status = r.ok ? "OK" : "ERR";
      const errPart = r.error_summary ? ` | error: ${r.error_summary.replace(/\s+/g, " ").slice(0, 140)}` : "";
      lines.push(`- ${bt(timePart)} [#${r.id} ${status}] ${bt(r.tool)} ${r.summary}${errPart}`);
    }
    lines.push("");
    return lines.join("\n");
  }

  function shouldAutoExtractSession(session, turns, contentHash, now) {
    if (!turns || turns.length < 2) return { eligible: false, reason: "too_few_turns" };
    if (session.last_extracted_hash === contentHash) return { eligible: false, reason: "already_extracted" };
    if (now - Number(session.last_turn_at || 0) < AUTO_EXTRACT_IDLE_MS) {
      return { eligible: false, reason: "still_active" };
    }
    if (
      Number(session.last_manual_remember_at || 0) >= Number(session.last_turn_at || 0) ||
      now - Number(session.last_manual_remember_at || 0) < MANUAL_REMEMBER_COOLDOWN_MS
    ) {
      return { eligible: false, reason: "recently_remembered_by_agent" };
    }

    const userTurns = turns.filter((t) => t.role === "user");
    const userChars = userTurns.reduce((acc, t) => acc + t.content.length, 0);
    if (userChars < 100) return { eligible: false, reason: "too_short" };

    const relatedTools = db
      .prepare("SELECT COUNT(*) AS c FROM tool_activities WHERE created_at BETWEEN ? AND ?")
      .get(Number(session.first_seen_at) - 60_000, Number(session.last_turn_at) + 60_000)?.c || 0;
    if (relatedTools > 0) {
      return { eligible: true, reason: `correlated_tools:${relatedTools}` };
    }

    const combinedText = turns.map((t) => t.content).join("\n");
    if (HIGH_SIGNAL_TEXT_RE.test(combinedText)) {
      return { eligible: true, reason: "signal_keywords" };
    }
    return { eligible: false, reason: "low_signal_chat" };
  }

  function buildExtractionMessages(session, turns) {
    const siteLabel =
      session.site === "aistudio"
        ? "AI Studio"
        : session.site === "gemini"
          ? "Gemini Web"
          : String(session.site || "Web").toUpperCase();
    const header = `${siteLabel} 会话记忆提炼（标题：${session.title || session.session_id}，会话ID：${session.session_id}）`;
    const selected = turns.slice(-16);
    const lines = [header, ""];
    let budget = 8000;
    for (const t of selected) {
      const label = t.role === "user" ? "用户" : "助手";
      const snippet = t.content.length > 1500 ? `${t.content.slice(0, 1500)}...` : t.content;
      const block = `[${label}] ${snippet}`;
      if (block.length > budget && lines.length > 2) break;
      lines.push(block);
      budget -= block.length;
    }
    return [{ role: "user", content: redactSecrets(lines.join("\n\n")) }];
  }

  async function extractSessionNow({ site = "aistudio", sessionId, force = true } = {}) {
    if (!db || closed) return { ok: false, error: "SQLite archiver unavailable" };
    if (config.state.openVikingEnabled === false) return { ok: false, error: "OpenViking is disabled" };
    const sessionKey = `${safeSlug(site, "aistudio").toLowerCase()}:${safeSlug(sessionId, "session")}`;
    const session = db.prepare("SELECT * FROM web_sessions WHERE session_key = ?").get(sessionKey);
    if (!session) return { ok: false, error: `Session not found: ${sessionKey}` };
    const turns = db
      .prepare("SELECT * FROM web_turns WHERE session_key = ? ORDER BY turn_order ASC, created_at ASC")
      .all(sessionKey);
    if (turns.length === 0) return { ok: false, error: "Session has no turns" };
    const md = renderWebSessionMarkdown(session, turns);
    const contentHash = sha256Short(md);
    if (!force && session.last_extracted_hash === contentHash) {
      return { ok: true, skipped: true, reason: "already_extracted", sessionKey };
    }
    const messages = buildExtractionMessages(session, turns);
    const res = await callOpenVikingMcpTool(config, "remember", { messages });
    const now = Date.now();
    db.prepare("UPDATE web_sessions SET last_extracted_hash = ?, last_extracted_at = ? WHERE session_key = ?").run(
      contentHash,
      now,
      sessionKey
    );
    return {
      ok: true,
      skipped: false,
      sessionKey,
      extractedAt: new Date(now).toISOString(),
      summary: res?.content?.[0]?.text || "Submitted for OpenViking memory extraction.",
    };
  }

  async function flushPending() {
    if (closed || flushing || !db) return { ok: true, skipped: true };
    if (config.state.openVikingEnabled === false) return { ok: true, skipped: true };
    flushing = true;
    const now = Date.now();
    let syncedSessions = 0;
    let syncedToolDays = 0;
    let extractedSessions = 0;
    try {
      const dirtySessions = db
        .prepare("SELECT * FROM web_sessions WHERE dirty = 1 AND next_retry_at <= ? ORDER BY updated_at ASC LIMIT 20")
        .all(now);
      const pendingTools = db
        .prepare("SELECT DISTINCT date_key FROM tool_activities WHERE synced = 0 ORDER BY date_key ASC")
        .all();
      const extractCandidates = db
        .prepare(
          "SELECT * FROM web_sessions WHERE dirty = 0 AND last_synced_hash <> '' AND last_extracted_hash <> last_synced_hash AND last_turn_at <= ? ORDER BY last_turn_at ASC LIMIT 5"
        )
        .all(now - AUTO_EXTRACT_IDLE_MS);

      if (dirtySessions.length === 0 && pendingTools.length === 0 && extractCandidates.length === 0) {
        return { ok: true, syncedSessions: 0, syncedToolDays: 0, extractedSessions: 0 };
      }

      const health = await checkOpenVikingHealth(config);
      if (!health.ok) {
        lastFlushError = health.error || "OpenViking unreachable";
        scheduleFollowupFlush(30_000);
        return { ok: false, error: lastFlushError };
      }

      const touchedSites = new Set();
      for (const session of dirtySessions) {
        try {
          const turns = db
            .prepare("SELECT * FROM web_turns WHERE session_key = ? ORDER BY turn_order ASC, created_at ASC")
            .all(session.session_key);
          if (turns.length === 0) {
            db.prepare("UPDATE web_sessions SET dirty = 0 WHERE session_key = ?").run(session.session_key);
            continue;
          }
          const md = renderWebSessionMarkdown(session, turns);
          const contentHash = sha256Short(md);
          const dateKey = fmtLocalDate(session.first_seen_at);
          const uri = `viking://resources/${session.site}/${dateKey}/${session.session_id}.md`;
          if (contentHash !== session.last_synced_hash) {
            await writeOpenVikingResource(config, uri, md, { createdDirs, processingMode: "semantic_and_vectors" });
          }
          db.prepare(
            "UPDATE web_sessions SET dirty = 0, last_synced_hash = ?, last_synced_at = ?, sync_error = '', retry_count = 0, next_retry_at = 0 WHERE session_key = ?"
          ).run(contentHash, Date.now(), session.session_key);
          touchedSites.add(session.site);
          syncedSessions += 1;
        } catch (err) {
          const nextRetryCount = Number(session.retry_count || 0) + 1;
          const backoffMs = Math.min(15_000 * 2 ** Math.min(nextRetryCount - 1, 5), MAX_RETRY_BACKOFF_MS);
          db.prepare(
            "UPDATE web_sessions SET sync_error = ?, retry_count = ?, next_retry_at = ? WHERE session_key = ?"
          ).run(String(err?.message || err).slice(0, 300), nextRetryCount, Date.now() + backoffMs, session.session_key);
        }
      }

      for (const site of touchedSites) {
        try {
          const recentSessions = db
            .prepare(
              "SELECT session_id, title, first_seen_at, last_turn_at FROM web_sessions WHERE site = ? ORDER BY last_turn_at DESC LIMIT 100"
            )
            .all(site);
          const idxLines = [
            `# ${site.toUpperCase()} 自动归档会话索引`,
            "",
            `- 最近更新：${fmtLocalTs(Date.now())} | 已归档会话：${recentSessions.length} 条`,
            "",
          ];
          for (const s of recentSessions) {
            const d = fmtLocalDate(s.first_seen_at);
            idxLines.push(
              `- ${bt(fmtLocalTs(s.last_turn_at))} ${s.title || s.session_id} -> ${bt(`viking://resources/${site}/${d}/${s.session_id}.md`)}`
            );
          }
          idxLines.push("");
          const idxContent = idxLines.join("\n");
          const idxHash = sha256Short(idxContent);
          if (getMeta(`index_hash:${site}`) !== idxHash) {
            await writeOpenVikingResource(config, `viking://resources/${site}/INDEX.md`, idxContent, {
              createdDirs,
              processingMode: "semantic_and_vectors",
            });
            setMeta(`index_hash:${site}`, idxHash);
          }
          // Also write a real-time active work dashboard so queries like '当前正在做什么' always match ongoing sessions
          const activeRows = db.prepare("SELECT session_key, site, session_id, title, url, first_seen_at, last_turn_at FROM web_sessions ORDER BY last_turn_at DESC LIMIT 8").all();
          const liveLines = [
            "# 当前正在进行的会话与最新开发工作看板 (实时更新)",
            "",
            `- 更新时间：${fmtLocalTs(Date.now())} | 正在进行的网页会话数：${activeRows.length}`,
            "",
          ];
          for (const s of activeRows) {
            const latestTurns = db.prepare("SELECT role, substr(content, 1, 240) AS snippet FROM web_turns WHERE session_key = ? ORDER BY turn_order DESC LIMIT 3").all(s.session_key).reverse();
            const d = fmtLocalDate(s.first_seen_at);
            liveLines.push(`## 会话：${s.title || s.session_id} (${fmtLocalTs(s.last_turn_at)})`);
            liveLines.push(`- 完整归档：${bt(`viking://resources/${s.site}/${d}/${s.session_id}.md`)}`);
            for (const lt of latestTurns) {
              liveLines.push(`- **${lt.role === "user" ? "用户" : "助手"}**：${lt.snippet.replace(/\s+/g, " ")}`);
            }
            liveLines.push("");
          }
          await writeOpenVikingResource(config, "viking://resources/shared/active-dev-sessions-live.md", liveLines.join("\n"), {
            createdDirs,
            processingMode: "semantic_and_vectors",
          });
        } catch {}
      }

      if (pendingTools.length > 0) {
        for (const { date_key: dateKey } of pendingTools) {
          try {
            const rows = db
              .prepare("SELECT * FROM tool_activities WHERE date_key = ? ORDER BY id ASC")
              .all(dateKey);
            if (rows.length === 0) continue;
            const md = renderToolDailyMarkdown(dateKey, rows);
            const uri = `viking://resources/local-mcp/daily/${dateKey}.md`;
            await writeOpenVikingResource(config, uri, md, { createdDirs, processingMode: "semantic_and_vectors" });
            db.prepare("UPDATE tool_activities SET synced = 1 WHERE date_key = ?").run(dateKey);
            syncedToolDays += 1;
          } catch (err) {
            lastFlushError = String(err?.message || err).slice(0, 300);
          }
        }
        if (syncedToolDays > 0) {
          try {
            const dayStats = db
              .prepare(
                "SELECT date_key, COUNT(*) AS cnt, MAX(created_at) AS last_at FROM tool_activities GROUP BY date_key ORDER BY date_key DESC LIMIT 60"
              )
              .all();
            const idxLines = ["# LocalMCP 高价值工具操作总览", "", `- 最近更新：${fmtLocalTs(Date.now())}`, ""];
            for (const d of dayStats) {
              idxLines.push(
                `- ${bt(d.date_key)}：${d.cnt} 条关键操作（最近 ${bt(fmtLocalTs(d.last_at))}）-> ${bt(`viking://resources/local-mcp/daily/${d.date_key}.md`)}`
              );
            }
            idxLines.push("");
            await writeOpenVikingResource(config, "viking://resources/local-mcp/INDEX.md", idxLines.join("\n"), {
              createdDirs,
              processingMode: "semantic_and_vectors",
            });
          } catch {}
        }
      }

      for (const session of extractCandidates) {
        try {
          const turns = db
            .prepare("SELECT * FROM web_turns WHERE session_key = ? ORDER BY turn_order ASC, created_at ASC")
            .all(session.session_key);
          const decision = shouldAutoExtractSession(session, turns, session.last_synced_hash, Date.now());
          if (!decision.eligible) {
            db.prepare("UPDATE web_sessions SET last_extracted_hash = ? WHERE session_key = ?").run(
              session.last_synced_hash,
              session.session_key
            );
            continue;
          }
          const messages = buildExtractionMessages(session, turns);
          await callOpenVikingMcpTool(config, "remember", { messages });
          db.prepare("UPDATE web_sessions SET last_extracted_hash = ?, last_extracted_at = ? WHERE session_key = ?").run(
            session.last_synced_hash,
            Date.now(),
            session.session_key
          );
          extractedSessions += 1;
        } catch {}
      }

      lastFlushAt = Date.now();
      lastFlushError = "";
      return { ok: true, syncedSessions, syncedToolDays, extractedSessions };
    } finally {
      flushing = false;
      scheduleNextPendingWork();
    }
  }

  async function getStatus({ checkHealth = false } = {}) {
    const space = resolveOpenVikingSpace(config.state);
    const health = checkHealth ? await checkOpenVikingHealth(config) : null;
    if (!db || closed) {
      return { ok: false, available: false, space, ...(health ? { openVikingHealth: health } : {}) };
    }
    const sessionStats = db
      .prepare(
        "SELECT COUNT(*) AS totalSessions, SUM(CASE WHEN dirty = 1 THEN 1 ELSE 0 END) AS dirtySessions, MAX(last_synced_at) AS lastSyncedAt, MAX(last_extracted_at) AS lastExtractedAt FROM web_sessions"
      )
      .get();
    const turnCount = db.prepare("SELECT COUNT(*) AS c FROM web_turns").get()?.c || 0;
    const toolStats = db
      .prepare("SELECT COUNT(*) AS totalTools, SUM(CASE WHEN synced = 0 THEN 1 ELSE 0 END) AS pendingTools FROM tool_activities")
      .get();
    const recent = db
      .prepare(
        "SELECT session_key, site, session_id, title, dirty, last_turn_at, last_synced_at, last_extracted_at, sync_error FROM web_sessions ORDER BY last_turn_at DESC LIMIT 10"
      )
      .all();
    return {
      ok: true,
      available: true,
      enabled: config.state.openVikingEnabled !== false,
      space,
      ...(health ? { openVikingHealth: health } : {}),
      lastFlushAt: lastFlushAt ? new Date(lastFlushAt).toISOString() : "",
      lastFlushError,
      stats: {
        totalSessions: Number(sessionStats?.totalSessions || 0),
        dirtySessions: Number(sessionStats?.dirtySessions || 0),
        totalTurns: Number(turnCount || 0),
        totalToolActivities: Number(toolStats?.totalTools || 0),
        pendingToolActivities: Number(toolStats?.pendingTools || 0),
        lastSyncedAt: sessionStats?.lastSyncedAt ? new Date(Number(sessionStats.lastSyncedAt)).toISOString() : "",
        lastExtractedAt: sessionStats?.lastExtractedAt ? new Date(Number(sessionStats.lastExtractedAt)).toISOString() : "",
      },
      recentSessions: recent.map((r) => ({
        sessionKey: r.session_key,
        site: r.site,
        sessionId: r.session_id,
        title: r.title,
        dirty: Boolean(r.dirty),
        lastTurnAt: r.last_turn_at ? new Date(Number(r.last_turn_at)).toISOString() : "",
        lastSyncedAt: r.last_synced_at ? new Date(Number(r.last_synced_at)).toISOString() : "",
        lastExtractedAt: r.last_extracted_at ? new Date(Number(r.last_extracted_at)).toISOString() : "",
        syncError: r.sync_error || "",
      })),
    };
  }

  function close() {
    closed = true;
    if (flushTimer) clearInterval(flushTimer);
    if (debounceTimer) clearTimeout(debounceTimer);
    if (followupTimer) clearTimeout(followupTimer);
    flushTimer = null;
    debounceTimer = null;
    followupTimer = null;
    try {
      db?.close();
    } catch {}
  }

  // Zero-cron / zero-polling: flushes are strictly event-driven via scheduleDebouncedFlush()

  return {
    ingestWebTurns,
    recordToolActivity,
    extractSessionNow,
    flushPending,
    getStatus,
    close,
  };
}
