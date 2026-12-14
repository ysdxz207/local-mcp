"use strict";

const DEFAULT_CONFIG = {
  serverUrl: "http://127.0.0.1:25614",
  secretKey: "",
  enabled: true,
  autoContinue: true,
};

const ALARM_RETRY = "ov-archiver-retry";
const MAX_QUEUE_SIZE = 40;

let draining = false;

function normalizeBaseUrl(raw) {
  const s = String(raw || DEFAULT_CONFIG.serverUrl).trim().replace(/\/+$/, "");
  return s.replace(/\/mcp$/i, "");
}

function isLoopbackUrl(urlStr) {
  try {
    const u = new URL(normalizeBaseUrl(urlStr));
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]";
  } catch {
    return false;
  }
}

async function loadState() {
  const stored = await chrome.storage.local.get(["config", "pendingQueue", "lastSync"]);
  const config = {
    ...DEFAULT_CONFIG,
    ...(stored.config && typeof stored.config === "object" ? stored.config : {}),
  };
  config.serverUrl = normalizeBaseUrl(config.serverUrl);
  const pendingQueue = Array.isArray(stored.pendingQueue) ? stored.pendingQueue : [];
  const lastSync = stored.lastSync && typeof stored.lastSync === "object" ? stored.lastSync : null;
  return { config, pendingQueue, lastSync };
}

async function saveQueue(pendingQueue) {
  const trimmed = pendingQueue.slice(-MAX_QUEUE_SIZE);
  await chrome.storage.local.set({ pendingQueue: trimmed });
  if (trimmed.length > 0) {
    chrome.alarms.create(ALARM_RETRY, { periodInMinutes: 1 });
  } else {
    chrome.alarms.clear(ALARM_RETRY);
  }
}

async function setBadge(text, color) {
  try {
    await chrome.action.setBadgeText({ text: text || "" });
    if (color) await chrome.action.setBadgeBackgroundColor({ color });
  } catch {}
}

async function apiRequest(config, method, path, body = undefined) {
  const base = normalizeBaseUrl(config.serverUrl);
  const key = String(config.secretKey || "").trim();
  if (!key && !isLoopbackUrl(base)) {
    return { ok: false, status: 0, error: "非本机地址需配置 LocalMCP Secret Key" };
  }
  const headers = {
    "Content-Type": "application/json",
    ...(key ? { "x-secret-key": key, Authorization: `Bearer ${key}` } : {}),
  };
  try {
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const raw = await res.text();
    let data = null;
    try {
      data = raw ? JSON.parse(raw) : {};
    } catch {}
    if (!res.ok) {
      const detail = data?.error || raw.slice(0, 200) || `HTTP ${res.status}`;
      return { ok: false, status: res.status, error: detail, data };
    }
    return { ok: true, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, error: err?.message || String(err) };
  }
}

function coalesceIntoQueue(queue, payload) {
  const next = queue.filter((item) => item?.sessionId !== payload.sessionId);
  next.push({ ...payload, queuedAt: Date.now() });
  return next.slice(-MAX_QUEUE_SIZE);
}

async function drainQueue() {
  if (draining) return { ok: true, busy: true };
  draining = true;
  try {
    const { config, pendingQueue } = await loadState();
    if (!config.enabled || pendingQueue.length === 0) {
      return { ok: true, drained: 0, remaining: pendingQueue.length };
    }
    const remaining = [];
    let drained = 0;
    let lastSync = null;
    for (let i = 0; i < pendingQueue.length; i += 1) {
      const item = pendingQueue[i];
      const res = await apiRequest(config, "POST", "/api/ov-ingest/turns", item);
      if (res.ok) {
        drained += 1;
        lastSync = {
          ok: true,
          at: new Date().toISOString(),
          sessionId: item.sessionId,
          title: item.title || "",
          inserted: res.data?.inserted ?? 0,
          updated: res.data?.updated ?? 0,
          totalTurns: res.data?.totalTurns ?? (item.turns?.length || 0),
          error: "",
        };
      } else {
        lastSync = {
          ok: false,
          at: new Date().toISOString(),
          sessionId: item.sessionId,
          title: item.title || "",
          error: res.error || `HTTP ${res.status}`,
        };
        remaining.push(item, ...pendingQueue.slice(i + 1));
        break;
      }
    }
    await saveQueue(remaining);
    if (lastSync) {
      await chrome.storage.local.set({ lastSync });
    }
    if (remaining.length > 0) {
      await setBadge(String(remaining.length), "#d97706");
    } else {
      await setBadge("", "#16a34a");
    }
    return { ok: remaining.length === 0, drained, remaining: remaining.length, lastSync };
  } finally {
    draining = false;
  }
}

async function handleIngestTurns(payload) {
  const { config, pendingQueue } = await loadState();
  if (!config.enabled) {
    return { ok: true, skipped: true, reason: "disabled" };
  }
  if (!payload || !payload.sessionId || !Array.isArray(payload.turns) || payload.turns.length === 0) {
    return { ok: false, error: "Invalid turns payload" };
  }

  const res = await apiRequest(config, "POST", "/api/ov-ingest/turns", payload);
  if (res.ok) {
    const lastSync = {
      ok: true,
      at: new Date().toISOString(),
      sessionId: payload.sessionId,
      title: payload.title || "",
      inserted: res.data?.inserted ?? 0,
      updated: res.data?.updated ?? 0,
      totalTurns: res.data?.totalTurns ?? payload.turns.length,
      error: "",
    };
    await chrome.storage.local.set({ lastSync });
    if (pendingQueue.length > 0) {
      const cleaned = pendingQueue.filter((item) => item?.sessionId !== payload.sessionId);
      await saveQueue(cleaned);
      if (cleaned.length > 0) void drainQueue();
    }
    await setBadge("", "#16a34a");
    return { ok: true, data: res.data, lastSync };
  }

  const nextQueue = coalesceIntoQueue(pendingQueue, payload);
  await saveQueue(nextQueue);
  const lastSync = {
    ok: false,
    at: new Date().toISOString(),
    sessionId: payload.sessionId,
    title: payload.title || "",
    error: res.error || `HTTP ${res.status}`,
  };
  await chrome.storage.local.set({ lastSync });
  await setBadge(res.status === 401 ? "401" : String(nextQueue.length), res.status === 401 ? "#dc2626" : "#d97706");
  return { ok: false, error: lastSync.error, queued: nextQueue.length };
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm?.name === ALARM_RETRY) {
    void drainQueue();
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "INGEST_TURNS") {
    handleIngestTurns(msg.payload).then(sendResponse);
    return true;
  }

  if (msg.type === "GET_CONFIG") {
    loadState().then(({ config }) => sendResponse({ ok: true, config }));
    return true;
  }

  if (msg.type === "SAVE_CONFIG") {
    (async () => {
      const prev = await loadState();
      const nextConfig = {
        serverUrl: normalizeBaseUrl(msg.config?.serverUrl || prev.config.serverUrl),
        secretKey: String(msg.config?.secretKey ?? prev.config.secretKey).trim(),
        enabled: msg.config?.enabled !== undefined ? Boolean(msg.config.enabled) : prev.config.enabled,
        autoContinue:
          msg.config?.autoContinue !== undefined ? Boolean(msg.config.autoContinue) : prev.config.autoContinue,
      };
      await chrome.storage.local.set({ config: nextConfig });
      const statusRes = await apiRequest(nextConfig, "GET", "/api/ov-ingest/status");
      if (statusRes.ok) {
        await setBadge("", "#16a34a");
        if (nextConfig.enabled) void drainQueue();
      }
      sendResponse({ ok: true, config: nextConfig, serverStatus: statusRes });
    })();
    return true;
  }

  if (msg.type === "GET_STATUS") {
    (async () => {
      const { config, pendingQueue, lastSync } = await loadState();
      const serverStatus = await apiRequest(config, "GET", "/api/ov-ingest/status");
      sendResponse({
        ok: true,
        config,
        queueLength: pendingQueue.length,
        lastSync,
        serverStatus,
      });
    })();
    return true;
  }

  if (msg.type === "EXTRACT_SESSION") {
    (async () => {
      const { config } = await loadState();
      const res = await apiRequest(config, "POST", "/api/ov-ingest/extract", {
        site: msg.site || "aistudio",
        sessionId: msg.sessionId,
        force: true,
      });
      sendResponse(res);
    })();
    return true;
  }

  if (msg.type === "DRAIN_QUEUE") {
    drainQueue().then(sendResponse);
    return true;
  }
});
