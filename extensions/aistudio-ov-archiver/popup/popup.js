"use strict";

const elBadge = document.getElementById("statusBadge");
const elServerUrl = document.getElementById("serverUrl");
const elSecretKey = document.getElementById("secretKey");
const elEnabled = document.getElementById("enabled");
const elAutoContinue = document.getElementById("autoContinue");
const elSaveBtn = document.getElementById("saveBtn");
const elPageInfo = document.getElementById("pageInfo");
const elSyncNowBtn = document.getElementById("syncNowBtn");
const elExtractBtn = document.getElementById("extractBtn");
const elActionMsg = document.getElementById("actionMsg");
const elServerInfo = document.getElementById("serverInfo");

let currentTabId = null;
let currentPageCtx = null;

function setMsg(text, kind = "") {
  elActionMsg.textContent = text || "";
  elActionMsg.className = `msg ${kind}`.trim();
}

function setBadge(text, kind = "") {
  elBadge.textContent = text;
  elBadge.className = `badge ${kind}`.trim();
}

function sendBg(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(resp || { ok: false });
    });
  });
}

function sendTab(tabId, msg) {
  return new Promise((resolve) => {
    if (!tabId) return resolve({ ok: false });
    chrome.tabs.sendMessage(tabId, msg, (resp) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(resp || { ok: false });
    });
  });
}

async function broadcastConfigToAiStudioTabs(config) {
  try {
    const tabs = await chrome.tabs.query({ url: "https://aistudio.google.com/*" });
    for (const t of tabs) {
      if (t.id) {
        chrome.tabs.sendMessage(t.id, { type: "CONFIG_UPDATED", config }, () => {
          void chrome.runtime.lastError;
        });
      }
    }
  } catch {}
}

function renderStatus(res) {
  const cfg = res?.config || {};
  elServerUrl.value = cfg.serverUrl || "http://127.0.0.1:25614";
  elSecretKey.value = cfg.secretKey || "";
  elEnabled.checked = cfg.enabled !== false;
  elAutoContinue.checked = cfg.autoContinue !== false;

  const srv = res?.serverStatus;
  const qLen = Number(res?.queueLength || 0);
  const last = res?.lastSync;

  if (srv?.ok && srv?.data?.ok) {
    const ovOk = srv.data.openVikingHealth?.ok !== false;
    setBadge(ovOk ? (qLen > 0 ? `待发 ${qLen}` : "已连接") : "OV 离线", ovOk ? (qLen > 0 ? "warn" : "ok") : "warn");
  } else {
    setBadge("连接失败", "err");
  }

  const lines = [];
  if (srv?.ok && srv?.data?.ok) {
    const d = srv.data;
    const st = d.stats || {};
    lines.push(`<strong>空间：</strong>${d.space?.account || "webcodex"}/${d.space?.user || "ysdmh"}`);
    lines.push(`<strong>已归档：</strong>${st.totalSessions || 0} 会话 / ${st.totalTurns || 0} 轮次`);
    lines.push(`<strong>工具轨迹：</strong>${st.totalToolActivities || 0} 条（待刷 ${st.pendingToolActivities || 0}）`);
  } else if (srv?.error) {
    lines.push(`<strong>服务端：</strong>${srv.error}`);
  }
  if (last?.at) {
    const t = new Date(last.at).toLocaleTimeString();
    lines.push(`<strong>最近上报：</strong>${t} ${last.ok ? `(${last.totalTurns || 0} 轮)` : `失败: ${last.error}`}`);
  }
  if (qLen > 0) {
    lines.push(`<strong>本地离线队列：</strong>${qLen} 个会话待重试`);
  }
  elServerInfo.innerHTML = lines.join("<br>") || "暂无状态";
}

async function refreshPageContext() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs?.[0];
  if (!tab || !String(tab.url || "").startsWith("https://aistudio.google.com/")) {
    currentTabId = null;
    currentPageCtx = null;
    elPageInfo.textContent = "当前标签页不是 Google AI Studio。";
    elSyncNowBtn.disabled = true;
    elExtractBtn.disabled = true;
    return;
  }
  currentTabId = tab.id;
  const ctx = await sendTab(tab.id, { type: "GET_PAGE_CONTEXT" });
  if (!ctx?.ok) {
    currentPageCtx = null;
    elPageInfo.textContent = "请刷新一次当前 AI Studio 页面以激活采集脚本。";
    elSyncNowBtn.disabled = true;
    elExtractBtn.disabled = true;
    return;
  }
  currentPageCtx = ctx;
  elSyncNowBtn.disabled = false;
  elExtractBtn.disabled = ctx.turnCount === 0;
  elPageInfo.innerHTML = [
    `<strong>当前会话：</strong>${ctx.title || "(未命名)"}`,
    `<strong>会话 ID：</strong>${ctx.sessionId}`,
    `<strong>已识别净轮次：</strong>${ctx.turnCount} 轮 ${ctx.generating ? "(生成中...)" : ""}`,
  ].join("<br>");
}

async function pushToggleChangeImmediate() {
  const nextCfg = {
    serverUrl: elServerUrl.value.trim() || "http://127.0.0.1:25614",
    secretKey: elSecretKey.value.trim(),
    enabled: elEnabled.checked,
    autoContinue: elAutoContinue.checked,
  };
  await broadcastConfigToAiStudioTabs(nextCfg);
  await sendBg({ type: "SAVE_CONFIG", config: nextCfg });
  setMsg(
    `实时生效：自动采集[${nextCfg.enabled ? "开" : "关"}] · 报错自动继续[${nextCfg.autoContinue ? "开" : "关"}]`,
    "ok"
  );
}

elEnabled.addEventListener("change", pushToggleChangeImmediate);
elAutoContinue.addEventListener("change", pushToggleChangeImmediate);

chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area === "local" && changes.config?.newValue) {
    const cfg = changes.config.newValue;
    if (cfg.enabled !== undefined) elEnabled.checked = Boolean(cfg.enabled);
    if (cfg.autoContinue !== undefined) elAutoContinue.checked = Boolean(cfg.autoContinue);
  }
});

elSaveBtn.addEventListener("click", async () => {
  elSaveBtn.disabled = true;
  setMsg("正在保存并验证连接...");
  const nextCfg = {
    serverUrl: elServerUrl.value.trim() || "http://127.0.0.1:25614",
    secretKey: elSecretKey.value.trim(),
    enabled: elEnabled.checked,
    autoContinue: elAutoContinue.checked,
  };
  await broadcastConfigToAiStudioTabs(nextCfg);
  const res = await sendBg({ type: "SAVE_CONFIG", config: nextCfg });
  const full = await sendBg({ type: "GET_STATUS" });
  renderStatus(full);
  elSaveBtn.disabled = false;
  if (res?.serverStatus?.ok) {
    setMsg("连接成功，配置已实时生效", "ok");
  } else {
    setMsg(res?.serverStatus?.error || "保存成功，但服务端连接失败", "err");
  }
});

elSyncNowBtn.addEventListener("click", async () => {
  if (!currentTabId) return;
  elSyncNowBtn.disabled = true;
  setMsg("正在采集并同步到 OpenViking...");
  const res = await sendTab(currentTabId, { type: "FORCE_CAPTURE" });
  const full = await sendBg({ type: "GET_STATUS" });
  renderStatus(full);
  await refreshPageContext();
  elSyncNowBtn.disabled = false;
  if (res?.ok) {
    setMsg(`已同步 ${res.turnCount || 0} 轮对话到 OpenViking`, "ok");
  } else {
    setMsg(res?.result?.error || res?.error || "同步失败", "err");
  }
});

elExtractBtn.addEventListener("click", async () => {
  if (!currentTabId || !currentPageCtx?.sessionId) return;
  elExtractBtn.disabled = true;
  setMsg("正在同步并提交 OpenViking 长期记忆提炼...");
  await sendTab(currentTabId, { type: "FORCE_CAPTURE" });
  const res = await sendBg({
    type: "EXTRACT_SESSION",
    site: "aistudio",
    sessionId: currentPageCtx.sessionId,
  });
  const full = await sendBg({ type: "GET_STATUS" });
  renderStatus(full);
  elExtractBtn.disabled = false;
  if (res?.ok && res?.data?.ok) {
    setMsg("已提交 OpenViking 长期记忆提炼", "ok");
  } else {
    setMsg(res?.error || res?.data?.error || "提炼请求失败", "err");
  }
});

(async function init() {
  const [statusRes] = await Promise.all([sendBg({ type: "GET_STATUS" }), refreshPageContext()]);
  renderStatus(statusRes);
})();
