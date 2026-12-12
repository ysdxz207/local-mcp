import { existsSync, readFileSync } from "node:fs";
import { CONTROL_SECURITY_SCHEMES, okResult, toolMeta } from "../core/protocol.js";

const DEFAULT_OV_CONF_PATH =
  "/Users/ysdmh/workspace/douyin-ego-agent/accounts/miaoyuyu/openviking/ov.conf";

let cachedConfKey = { path: "", key: "" };

export function normalizeOpenVikingMcpUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  const base = trimmed || "http://127.0.0.1:1933/mcp";
  const cleaned = base.replace(/\/+$/, "");
  return cleaned.endsWith("/mcp") ? cleaned : `${cleaned}/mcp`;
}

export function resolveOpenVikingApiKey(state) {
  const direct = String(state?.openVikingApiKey || "").trim();
  if (direct) return direct;

  const confPath = String(state?.openVikingConfPath || DEFAULT_OV_CONF_PATH).trim();
  if (!confPath || !existsSync(confPath)) return "";
  if (cachedConfKey.path === confPath && cachedConfKey.key) {
    return cachedConfKey.key;
  }
  try {
    const parsed = JSON.parse(readFileSync(confPath, "utf8"));
    const key = String(parsed?.server?.root_api_key || "").trim();
    if (key) {
      cachedConfKey = { path: confPath, key };
      return key;
    }
  } catch {}
  return "";
}

export function assertLockedSpaceUri(rawUri, state) {
  if (rawUri === undefined || rawUri === null || rawUri === "") return;
  const uri = String(rawUri).trim();
  if (!uri) return;
  if (!uri.startsWith("viking://")) {
    throw new Error(`Invalid OpenViking URI "${uri}": must start with "viking://".`);
  }
  if (state?.openVikingLockSpace === false) return;

  const lockedAccount = String(state?.openVikingAccount || "webcodex").trim() || "webcodex";
  const lockedUser = String(state?.openVikingUser || "ysdmh").trim() || "ysdmh";

  // Block explicit cross-user URIs such as viking://user/<other>/...
  const userMatch = uri.match(/^viking:\/\/user\/([^/?#]+)/i);
  if (userMatch) {
    const requestedUser = decodeURIComponent(userMatch[1]);
    if (requestedUser !== lockedUser) {
      throw new Error(
        `OpenViking space is locked to ${lockedAccount}/${lockedUser}; access to user "${requestedUser}" is denied.`
      );
    }
  }

  // Block explicit cross-account URIs if ever passed as viking://account/<other>/...
  const accountMatch = uri.match(/^viking:\/\/account\/([^/?#]+)/i);
  if (accountMatch) {
    const requestedAccount = decodeURIComponent(accountMatch[1]);
    if (requestedAccount !== lockedAccount) {
      throw new Error(
        `OpenViking space is locked to ${lockedAccount}/${lockedUser}; access to account "${requestedAccount}" is denied.`
      );
    }
  }
}

function parseSseJsonRpc(bodyText) {
  const lines = String(bodyText || "").split(/\r?\n/);
  let lastParsed = null;
  let dataLines = [];

  const flush = () => {
    if (dataLines.length === 0) return;
    const raw = dataLines.join("\n").trim();
    dataLines = [];
    if (!raw || raw === "[DONE]") return;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && (parsed.result !== undefined || parsed.error !== undefined)) {
        lastParsed = parsed;
      }
    } catch {}
  };

  for (const line of lines) {
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    } else if (line.trim() === "") {
      flush();
    }
  }
  flush();
  return lastParsed;
}

export async function callOpenVikingMcpTool(config, remoteToolName, toolArgs = {}) {
  const state = config.state;
  const endpoint = normalizeOpenVikingMcpUrl(state.openVikingUrl);
  const account = String(state.openVikingAccount || "webcodex").trim() || "webcodex";
  const user = String(state.openVikingUser || "ysdmh").trim() || "ysdmh";
  const apiKey = resolveOpenVikingApiKey(state);
  const timeoutMs = Math.min(Math.max(Number(state.openVikingTimeoutMs || 30000), 1000), 120000);

  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "x-openviking-account": account,
    "x-openviking-user": user,
  };
  if (apiKey) {
    headers["x-api-key"] = apiKey;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: `ov-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        method: "tools/call",
        params: {
          name: remoteToolName,
          arguments: toolArgs,
        },
      }),
      signal: controller.signal,
    });
  } catch (err) {
    const msg = err?.name === "AbortError"
      ? `OpenViking request timed out after ${timeoutMs}ms (${endpoint}).`
      : `Failed to connect to OpenViking at ${endpoint}: ${err?.message || String(err)}`;
    throw new Error(msg);
  } finally {
    clearTimeout(timer);
  }

  const contentType = String(res.headers.get("content-type") || "").toLowerCase();
  const rawBody = await res.text();

  if (!res.ok) {
    let detail = rawBody.slice(0, 500);
    try {
      const parsedErr = JSON.parse(rawBody);
      detail = parsedErr?.error?.message || parsedErr?.detail || detail;
    } catch {}
    throw new Error(`OpenViking HTTP ${res.status}: ${detail}`);
  }

  let rpc;
  if (contentType.includes("text/event-stream")) {
    rpc = parseSseJsonRpc(rawBody);
  } else {
    try {
      rpc = JSON.parse(rawBody);
    } catch {
      rpc = parseSseJsonRpc(rawBody);
    }
  }

  if (!rpc || typeof rpc !== "object") {
    throw new Error(`Invalid JSON-RPC response from OpenViking (${remoteToolName}).`);
  }
  if (rpc.error) {
    throw new Error(`OpenViking error (${rpc.error.code ?? "rpc"}): ${rpc.error.message || "Unknown error"}`);
  }

  const result = rpc.result || {};
  const blocks = Array.isArray(result.content) ? result.content : [];
  const textParts = blocks
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text);
  const text = textParts.join("\n").trim();

  if (result.isError) {
    throw new Error(text || `OpenViking tool "${remoteToolName}" returned an error.`);
  }

  const space = { account, user, locked: state.openVikingLockSpace !== false };
  const structured = {
    ok: true,
    space,
    tool: remoteToolName,
    ...(result.structuredContent !== undefined ? { data: result.structuredContent } : {}),
    text,
  };
  return okResult(text || JSON.stringify(structured), structured);
}

function stripUndefined(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export function createOpenVikingTools({ config, auth }) {
  const spaceLabel = () => {
    const account = String(config.state.openVikingAccount || "webcodex").trim() || "webcodex";
    const user = String(config.state.openVikingUser || "ysdmh").trim() || "ysdmh";
    return `${account}/${user}`;
  };

  return [
    {
      name: "ov_find",
      title: "OpenViking semantic find",
      description: `Fast semantic retrieval in OpenViking memory (locked to ${spaceLabel()}). Returns ranked memories, resources, and skills with URI, abstract, tags, and score.`,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: toolMeta("Searching OpenViking memory...", "OpenViking find complete.", CONTROL_SECURITY_SCHEMES),
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["query"],
        properties: {
          query: { type: "string", minLength: 1, description: "Semantic search query." },
          target_uri: { type: "string", description: "Optional viking:// scope (e.g. viking://~/memories/experiences)." },
          limit: { type: "integer", minimum: 1, maximum: 50 },
          min_score: { type: "number", minimum: 0, maximum: 1 },
          context_type: {
            anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
            description: "Filter by context type (e.g. memory, resource, skill).",
          },
          tags: { type: "array", items: { type: "string" } },
          read_content: { type: "boolean" },
          level: { type: "array", items: { type: "integer" } },
        },
      },
      handler: async (args, { authContext }) => {
        auth.requireReadAuth(authContext);
        assertLockedSpaceUri(args.target_uri, config.state);
        return callOpenVikingMcpTool(
          config,
          "find",
          stripUndefined({
            query: args.query,
            target_uri: args.target_uri,
            limit: args.limit,
            min_score: args.min_score,
            context_type: args.context_type,
            tags: args.tags,
            read_content: args.read_content,
            level: args.level,
          })
        );
      },
    },
    {
      name: "ov_search",
      title: "OpenViking deep search",
      description: `Context-aware search in OpenViking memory (locked to ${spaceLabel()}). Supports semantic/keyword/hybrid modes and context assembly.`,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: toolMeta("Running OpenViking search...", "OpenViking search complete.", CONTROL_SECURITY_SCHEMES),
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["query"],
        properties: {
          query: { type: "string", minLength: 1, description: "Search query." },
          search_type: { type: "string", enum: ["semantic", "keyword", "hybrid"] },
          target_uri: { type: "string", description: "Optional viking:// scope." },
          session_id: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 50 },
          min_score: { type: "number", minimum: 0, maximum: 1 },
          context_type: {
            anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
          },
          tags: { type: "array", items: { type: "string" } },
          mode: { type: "string", enum: ["list", "context"] },
          detail: { type: "string", enum: ["auto", "abstract", "overview", "full"] },
          purpose: { type: "string", enum: ["chat", "coding"] },
          max_tokens: { type: "integer", minimum: 64, maximum: 32000 },
          query_expansion: { type: "string", enum: ["off", "auto"] },
        },
      },
      handler: async (args, { authContext }) => {
        auth.requireReadAuth(authContext);
        assertLockedSpaceUri(args.target_uri, config.state);
        return callOpenVikingMcpTool(
          config,
          "search",
          stripUndefined({
            query: args.query,
            search_type: args.search_type,
            target_uri: args.target_uri,
            session_id: args.session_id,
            limit: args.limit,
            min_score: args.min_score,
            context_type: args.context_type,
            tags: args.tags,
            mode: args.mode,
            detail: args.detail,
            purpose: args.purpose,
            max_tokens: args.max_tokens,
            query_expansion: args.query_expansion,
          })
        );
      },
    },
    {
      name: "ov_read",
      title: "OpenViking read URI",
      description: `Read one or more viking:// files from OpenViking (locked to ${spaceLabel()}). Pass uri for one file or uris for multiple.`,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: toolMeta("Reading OpenViking memory...", "OpenViking read complete.", CONTROL_SECURITY_SCHEMES),
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          uri: { type: "string", description: "Single viking:// file URI." },
          uris: { type: "array", items: { type: "string" }, minItems: 1, description: "Multiple viking:// file URIs." },
          offset: { type: "integer", minimum: 0 },
          limit: { type: "integer" },
          raw: { type: "boolean" },
        },
      },
      handler: async (args, { authContext }) => {
        auth.requireReadAuth(authContext);
        if (args.uri && args.uris) {
          throw new Error("ov_read accepts either uri or uris, not both.");
        }
        if (!args.uri && (!Array.isArray(args.uris) || args.uris.length === 0)) {
          throw new Error("ov_read requires uri or uris.");
        }
        if (args.uri) assertLockedSpaceUri(args.uri, config.state);
        if (Array.isArray(args.uris)) {
          for (const item of args.uris) assertLockedSpaceUri(item, config.state);
        }
        return callOpenVikingMcpTool(
          config,
          "read",
          stripUndefined({
            uri: args.uri,
            uris: args.uris,
            offset: args.offset,
            limit: args.limit,
            raw: args.raw,
          })
        );
      },
    },
    {
      name: "ov_list",
      title: "OpenViking list directory",
      description: `List files and directories under a viking:// URI in OpenViking (locked to ${spaceLabel()}).`,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: toolMeta("Listing OpenViking directory...", "OpenViking list complete.", CONTROL_SECURITY_SCHEMES),
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          uri: { type: "string", description: "viking:// directory or file URI (default: viking://)." },
          recursive: { type: "boolean" },
          offset: { type: "integer", minimum: 0 },
          limit: { type: "integer", minimum: 1, maximum: 500 },
          sort_by: { type: "string", enum: ["name", "mtime"] },
          sort_order: { type: "string", enum: ["asc", "desc"] },
          tags: { type: "array", items: { type: "string" } },
          include_tags: { type: "boolean" },
        },
      },
      handler: async (args, { authContext }) => {
        auth.requireReadAuth(authContext);
        const uri = args.uri || "viking://";
        assertLockedSpaceUri(uri, config.state);
        return callOpenVikingMcpTool(
          config,
          "list",
          stripUndefined({
            uri,
            recursive: args.recursive,
            offset: args.offset,
            limit: args.limit,
            sort_by: args.sort_by,
            sort_order: args.sort_order,
            tags: args.tags,
            include_tags: args.include_tags,
          })
        );
      },
    },
    {
      name: "ov_remember",
      title: "OpenViking remember",
      description: `Submit messages or a note for OpenViking long-term memory extraction (locked to ${spaceLabel()}). Pass messages[] or shorthand content (defaults to role="user"; assistant-only payloads are normalized to user so OpenViking extracts them).`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: toolMeta("Saving to OpenViking memory...", "OpenViking memory submitted.", CONTROL_SECURITY_SCHEMES),
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          messages: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["role", "content"],
              properties: {
                role: { type: "string", enum: ["user", "assistant"] },
                content: { type: "string", minLength: 1 },
              },
            },
            description: "Conversation messages to extract into long-term memory.",
          },
          content: {
            type: "string",
            minLength: 1,
            description: "Shorthand single memory text (converted to a message entry).",
          },
          role: {
            type: "string",
            enum: ["user", "assistant"],
            description: "Role used with shorthand content (default: user; OpenViking requires user role for extraction).",
          },
          control_pin: { type: "string" },
        },
      },
      handler: async (args, { authContext }) => {
        auth.requireCapability("ALLOW_WRITES", config.state.allowWrites, args.control_pin, authContext);
        let messages = Array.isArray(args.messages) ? args.messages.map((m) => ({ role: m.role, content: m.content })) : null;
        if (!messages && typeof args.content === "string" && args.content.trim()) {
          messages = [{ role: args.role || "user", content: args.content.trim() }];
        }
        if (!messages || messages.length === 0) {
          throw new Error("ov_remember requires non-empty messages[] or content.");
        }
        // OpenViking skips memory extraction when a session has no user-role messages.
        if (!messages.some((m) => m.role === "user")) {
          messages = messages.map((m) => ({ ...m, role: "user" }));
        }
        return callOpenVikingMcpTool(config, "remember", { messages });
      },
    },
  ];
}
