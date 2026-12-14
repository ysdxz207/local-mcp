(function () {
  "use strict";

  const DEBOUNCE_MS = 3500;
  const GENERATING_RECHECK_MS = 1500;
  const URL_POLL_MS = 1500;
  const ERROR_SCAN_INTERVAL_MS = 1200;
  const ERROR_RECOVERY_DELAY_MS = 2000;
  const ERROR_RECOVERY_COOLDOWN_MS = 6000;
  const MAX_AUTO_CONTINUE_RETRIES = 3;
  // STRICT exact match for standalone AI Studio error banner text (never match sentences mentioning the error!)
  const EXACT_INTERNAL_ERROR_RE = /^(?:(?:error|warning|error_outline|report_problem|info)\s*)*An internal error has occurred\.?(?:\s*(?:Please try again\.?|Retry))?$/i;
  const FENCE = "`" + "`" + "`";

  const sanitizer = globalThis.OVSanitizer;
  if (!sanitizer) return;

  const REMOVE_SELECTORS = [
    "ms-thought-chunk",
    ".thought-container",
    ".model-thought",
    ".thinking-container",
    "[class*='thought-']",
    "[class*='thinking-']",
    "ms-chat-turn-options",
    ".turn-footer",
    ".actions-container",
    ".turn-actions",
    ".author-label",
    ".role-label",
    ".code-block-header",
    "mat-expansion-panel-header",
    "button",
    "mat-icon",
    ".material-symbols-outlined",
    ".material-icons",
    "[id*='superassistant' i]",
    "[class*='superassistant' i]",
    "[data-mcp-tool]",
    "#ov-aistudio-pill",
    "script",
    "style",
    "noscript",
  ].join(",");

  const BLOCK_TAGS = new Set([
    "P", "DIV", "SECTION", "ARTICLE", "HEADER", "FOOTER", "LI", "UL", "OL",
    "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "TR", "TABLE", "PRE", "HR",
    "MS-TEXT-CHUNK", "MS-PROMPT-CHUNK", "MS-CMARK-NODE", "MS-CODE-BLOCK",
  ]);

  let currentUrl = location.href;
  let tempSessionId = createTempSessionId();
  let activeSessionId = resolveCurrentSessionId().sessionId;
  let pendingPreviousSessionId = "";
  let lastSentFingerprint = "";
  let lastCapturedPayload = null;
  let debounceTimer = null;
  let errorRecoveryTimer = null;
  let observer = null;

  let captureEnabled = true;
  let autoContinueEnabled = true;
  let autoContinueRetries = 0;
  let lastAutoContinueAt = 0;
  let handledErrorNodes = new WeakSet();
  let lastDomMutationAt = Date.now();
  const pageInitAt = Date.now();
  let initialTurnCountOnLoad = 0;
  const handledTurnAnomalies = new Set();
  let stuckToolResultSince = 0;
  let lastStuckToolSig = '';

  let pillEl = null;
  let pillStatusEl = null;
  let pillToggleInput = null;

  function createTempSessionId() {
    return "new_chat_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 7);
  }

  function resolveCurrentSessionId() {
    const info = sanitizer.extractAiStudioSessionInfo(location.href);
    if (info.sessionId) {
      return { sessionId: info.sessionId, isNewChat: false };
    }
    return { sessionId: tempSessionId, isNewChat: true };
  }

  function getCleanPageTitle() {
    return String(document.title || "")
      .replace(/\s*[|\-–—]\s*Google AI Studio\s*$/i, "")
      .trim();
  }

  function isVisible(el) {
    if (!el || typeof el.getBoundingClientRect !== "function") return false;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    const style = getComputedStyle(el);
    return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
  }

  function isGenerating() {
    const stopCandidates = document.querySelectorAll(
      "button[aria-label*='Stop' i], ms-run-button button.stoppable, .stop-button, button[aria-label*='停止']"
    );
    for (const btn of stopCandidates) {
      if (isVisible(btn)) return true;
    }
    const runBtns = document.querySelectorAll("ms-run-button button");
    for (const btn of runBtns) {
      if (!isVisible(btn)) continue;
      const txt = String(btn.textContent || "").trim().toLowerCase();
      if (txt === "stop" || txt.startsWith("stop ") || txt.includes("停止")) {
        return true;
      }
    }
    return false;
  }

  function detectTurnRole(turnEl) {
    const direct = turnEl.getAttribute("data-turn-role");
    if (direct) {
      const low = direct.toLowerCase();
      if (low.includes("user")) return "user";
      if (low.includes("model") || low.includes("assistant")) return "assistant";
    }
    const nested = turnEl.querySelector("[data-turn-role]");
    if (nested) {
      const low = String(nested.getAttribute("data-turn-role") || "").toLowerCase();
      if (low.includes("user")) return "user";
      if (low.includes("model") || low.includes("assistant")) return "assistant";
    }
    if (turnEl.querySelector(".user-prompt-container, .chat-turn-container.user") || turnEl.classList.contains("user")) {
      return "user";
    }
    if (turnEl.querySelector(".model-prompt-container, .chat-turn-container.model") || turnEl.classList.contains("model")) {
      return "assistant";
    }
    if (turnEl.querySelector("ms-thought-chunk, .thought-container") || /^Model\b/i.test(String(turnEl.textContent || "").trim())) {
      return "assistant";
    }
    return "";
  }

  function serializeNodeText(node, out) {
    if (!node) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const val = node.nodeValue;
      if (val) out.push(val);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const tag = node.tagName;
    if (tag === "BR") {
      out.push("\n");
      return;
    }
    if (tag === "PRE") {
      const codeEl = node.querySelector("code") || node;
      const langMatch = String(codeEl.className || "").match(/language-([a-zA-Z0-9_+-]+)/);
      const lang = langMatch ? langMatch[1] : "";
      const codeText = String(codeEl.textContent || "").replace(/^\n+|\n+$/g, "");
      if (codeText) {
        out.push("\n" + FENCE + lang + "\n" + codeText + "\n" + FENCE + "\n");
      }
      return;
    }
    if (tag === "LI") {
      out.push("\n- ");
      for (const child of node.childNodes) serializeNodeText(child, out);
      out.push("\n");
      return;
    }
    const isBlock = BLOCK_TAGS.has(tag);
    if (isBlock) out.push("\n");
    for (const child of node.childNodes) serializeNodeText(child, out);
    if (isBlock) out.push("\n");
  }

  function extractTurnText(turnEl) {
    const contentRoot =
      turnEl.querySelector(".user-prompt-container, .model-prompt-container") ||
      turnEl;
    const clone = contentRoot.cloneNode(true);

    const panels = clone.querySelectorAll("mat-expansion-panel");
    for (const panel of panels) {
      const header = panel.querySelector("mat-expansion-panel-header");
      const headerText = String(header?.textContent || "").trim();
      if (/(?:\bThoughts?\b|\bThinking\b|思考过程|展开思考)/i.test(headerText)) {
        panel.remove();
      }
    }

    const noiseNodes = clone.querySelectorAll(REMOVE_SELECTORS);
    for (const n of noiseNodes) n.remove();

    const parts = [];
    serializeNodeText(clone, parts);
    let outText = parts.join("").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    outText = outText.replace(/^(?:Model|User)\s*(?:[•·]\s*\d{1,2}:\d{2}\s*(?:AM|PM)?)?\s*(?:\n+|$)/i, "").trim();
    outText = outText.replace(/^(?:spark|auto_awesome)?\s*Thoughts?\s*(?:expand_more|expand_less|chevron_right)?\s*(?:\n+|$)/gim, "").trim();
    return outText;
  }

  function getTurnElements() {
    let turnEls = Array.from(document.querySelectorAll("ms-chat-turn"));
    if (turnEls.length === 0) {
      turnEls = Array.from(document.querySelectorAll("[data-turn-role]"));
    }
    return turnEls;
  }

  function scrapeTurns() {
    const turnEls = getTurnElements();
    const turns = [];
    for (let i = 0; i < turnEls.length; i += 1) {
      const el = turnEls[i];
      const role = detectTurnRole(el);
      if (!role) continue;
      const rawText = extractTurnText(el);
      if (!rawText) continue;
      const withoutErrBanner = role === "assistant"
        ? rawText.replace(/^\s*An internal error has occurred\.?\s*$/gim, "").trim()
        : rawText;
      const cleaned = sanitizer.cleanAiStudioTurnText(withoutErrBanner, role);
      if (cleaned.skip || !cleaned.text) continue;
      const domId = String(el.id || el.getAttribute("data-turn-id") || "").trim();
      turns.push({
        index: i,
        ...(domId ? { turnId: domId } : {}),
        role,
        text: cleaned.text,
      });
    }
    return turns;
  }

  function isExcludedErrorContext(el) {
    if (!el || !el.closest) return true;
    // CRITICAL: Exclude rendered Markdown reply content (ms-cmark-node, ul, ol, li, blockquote, pre, code)
    // so assistant replies discussing 'An internal error has occurred.' NEVER false-trigger!
    if (
      el.closest(
        "#ov-aistudio-pill, ms-cmark-node, .cmark-node, pre, code, blockquote, li, ul, ol, textarea, input, script, style, .user-prompt-container, [data-turn-role*='User' i]"
      )
    ) {
      return true;
    }
    const turn = el.closest("ms-chat-turn");
    if (turn) {
      if (detectTurnRole(turn) === "user") return true;
      const allTurns = getTurnElements();
      const idx = allTurns.indexOf(turn);
      // Only inspect the very last turn in the conversation
      if (idx !== -1 && idx < allTurns.length - 1) return true;
    }
    return false;
  }

  function findUnhandledInternalErrorTextNodes({ markAll = false } = {}) {
    if (!document.body) return [];
    const found = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const val = String(node.nodeValue || "").replace(/\s+/g, " ").trim();
      if (!val || val.length > 90 || !EXACT_INTERNAL_ERROR_RE.test(val)) continue;
      const parent = node.parentElement;
      if (!parent || isExcludedErrorContext(parent)) continue;
      const blockText = String(parent.textContent || "").replace(/\s+/g, " ").trim();
      if (!EXACT_INTERNAL_ERROR_RE.test(blockText)) continue;
      if (markAll) {
        handledErrorNodes.add(node);
        parent.setAttribute("data-ov-error-handled", "1");
        continue;
      }
      if (handledErrorNodes.has(node) || parent.getAttribute("data-ov-error-handled") === "1") {
        continue;
      }
      found.push({ node, parent });
    }
    return found;
  }

  function findPromptTextarea() {
    const all = Array.from(document.querySelectorAll("textarea:not([disabled]):not([readonly])")).filter(isVisible);
    if (all.length > 0) return all[all.length - 1];
    const editables = Array.from(document.querySelectorAll("[contenteditable='true']")).filter(isVisible);
    return editables.length > 0 ? editables[editables.length - 1] : null;
  }

  function getPromptInputValue(inputEl) {
    if (!inputEl) return "";
    return String(inputEl.tagName === "TEXTAREA" ? inputEl.value : inputEl.textContent || "");
  }

  function setPromptInputValue(inputEl, text) {
    if (!inputEl) return;
    inputEl.focus();
    if (inputEl.tagName === "TEXTAREA") {
      const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
      if (nativeSetter) {
        nativeSetter.call(inputEl, text);
      } else {
        inputEl.value = text;
      }
    } else {
      inputEl.textContent = text;
    }
    inputEl.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, data: text, inputType: "insertText" }));
    inputEl.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function findRunButton() {
    const runBtns = Array.from(
      document.querySelectorAll("ms-run-button button, run-button button, button.run-button")
    ).filter(isVisible);
    for (let i = runBtns.length - 1; i >= 0; i -= 1) {
      const btn = runBtns[i];
      if (btn.closest("ms-chat-turn")) continue;
      const label = String(btn.textContent || btn.getAttribute("aria-label") || "").trim().toLowerCase();
      if (!btn.disabled && !label.includes("rerun") && !label.includes("again")) {
        return btn;
      }
    }
    const allBtns = Array.from(document.querySelectorAll("button")).filter(isVisible);
    for (let i = allBtns.length - 1; i >= 0; i -= 1) {
      const btn = allBtns[i];
      if (btn.closest("ms-chat-turn") || btn.closest("#ov-aistudio-pill")) continue;
      const txt = String(btn.textContent || btn.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
      if (!btn.disabled && !/rerun|run\s+again/i.test(txt) && (/^Run\b/i.test(txt) || txt.startsWith("运行"))) {
        return btn;
      }
    }
    return null;
  }

  function findLastTurnRerunButton() {
    const turnEls = getTurnElements();
    if (turnEls.length === 0) return null;
    const t = turnEls[turnEls.length - 1];
    const btn =
      t.querySelector("button[aria-label*='Rerun' i], button[title*='Rerun' i]") ||
      Array.from(t.querySelectorAll("button")).find((b) => /rerun/i.test(String(b.textContent || b.getAttribute("aria-label") || "")));
    return btn && !btn.disabled && isVisible(btn) ? btn : null;
  }

  function triggerRunSubmit(inputEl) {
    setTimeout(() => {
      const runBtn = findRunButton();
      if (runBtn && !runBtn.disabled) {
        runBtn.click();
      }
      setTimeout(() => {
        if (!isGenerating() && inputEl && getPromptInputValue(inputEl).trim().length > 0) {
          const btn2 = findRunButton();
          if (btn2 && !btn2.disabled) btn2.click();
          inputEl.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, metaKey: true, ctrlKey: true, bubbles: true })
          );
        }
      }, 380);
    }, 220);
  }

  function submitOrContinuePrompt({ preferContinueText = true } = {}) {
    const inputEl = findPromptTextarea();
    if (!inputEl) return false;
    const currentVal = getPromptInputValue(inputEl);
    const trimmed = currentVal.trim();

    if (trimmed.includes("<function_result") || /^继续\b/.test(trimmed)) {
      let nextVal = currentVal;
      if (preferContinueText && trimmed.includes("<function_result") && !/^继续\b/.test(trimmed)) {
        nextVal = "继续\n\n" + currentVal.replace(/^\s+/, "");
      }
      setPromptInputValue(inputEl, nextVal);
      triggerRunSubmit(inputEl);
      return true;
    }

    if (trimmed.length === 0) {
      setPromptInputValue(inputEl, "继续");
      triggerRunSubmit(inputEl);
      return true;
    }

    return false;
  }

  function updatePillStatus(text, isAlert = false) {
    if (!pillStatusEl) return;
    pillStatusEl.textContent = text;
    pillStatusEl.style.color = isAlert ? "#fcd34d" : "#94a3b8";
  }

  function cancelPendingErrorRecovery() {
    if (errorRecoveryTimer) {
      clearTimeout(errorRecoveryTimer);
      errorRecoveryTimer = null;
    }
  }

  function applyLiveConfig(cfg) {
    if (!cfg || typeof cfg !== "object") return;
    if (cfg.enabled !== undefined) {
      captureEnabled = Boolean(cfg.enabled);
    }
    if (cfg.autoContinue !== undefined) {
      const nextVal = Boolean(cfg.autoContinue);
      autoContinueEnabled = nextVal;
      if (pillToggleInput) pillToggleInput.checked = nextVal;
      if (!nextVal) {
        cancelPendingErrorRecovery();
      }
      updatePillStatus(nextVal ? "自动继续: 已开启" : "自动继续: 已关闭", false);
    }
  }

  function detectTruncatedJsonlToolCall(rawTurnText, turnEl) {
    if (!rawTurnText) return false;
    const fullDomText = String(turnEl?.textContent || "");
    if (/Last run \d{4}/i.test(fullDomText)) return false;
    const starts = (rawTurnText.match(/"type"\s*:\s*"function_call_start"/g) || []).length;
    const ends = (rawTurnText.match(/"type"\s*:\s*"function_call_end"/g) || []).length;
    if (starts > ends) return true;
    const openIdx = rawTurnText.lastIndexOf(FENCE + "jsonl");
    if (openIdx !== -1 && !rawTurnText.slice(openIdx + 8).includes(FENCE)) return true;
    return false;
  }

  function hasVisibleNonThoughtBody(turnEl) {
    if (!turnEl) return false;
    const nodes = turnEl.querySelectorAll("ms-cmark-node, .cmark-node, pre, p");
    for (const n of nodes) {
      if (n.closest("ms-thought-chunk, .thought-container, .model-thought, .thinking-container, mat-expansion-panel")) {
        continue;
      }
      const txt = String(n.textContent || "").replace(/\s+/g, " ").trim();
      if (txt.length >= 2 && !/^An internal error has occurred\.?$/i.test(txt)) {
        return true;
      }
    }
    return false;
  }

  function inspectLatestTurnSilentAnomaly() {
    const now = Date.now();
    if (now - pageInitAt < 4500 || now - lastDomMutationAt < 3000) return null;
    const turnEls = getTurnElements();
    if (turnEls.length === 0) return null;
    const lastIdx = turnEls.length - 1;
    const lastEl = turnEls[lastIdx];
    if (detectTurnRole(lastEl) !== "assistant") return null;
    const rawText = extractTurnText(lastEl);
    const fullDomText = String(lastEl.textContent || "");
    const hasToolCard = /View raw|Attach File|Last run \d{4}/i.test(fullDomText);
    const hasBody = Boolean(rawText) || hasVisibleNonThoughtBody(lastEl);
    const hasThoughtBlock =
      Boolean(lastEl.querySelector("ms-thought-chunk, .thought-container, .model-thought, mat-expansion-panel")) &&
      /Thoughts?|思考过程/i.test(fullDomText);
    // Rule 1 (empty_body): ONLY trigger when Thought block exists AND literally zero non-thought body text exists
    if (!hasBody && !hasToolCard && hasThoughtBlock) {
      const sig = activeSessionId + ":empty:" + lastIdx;
      if (!handledTurnAnomalies.has(sig)) return { type: "empty_body", sig };
    }
    // Rule 2 (truncated_tool): unclosed ```jsonl or function_call_start without function_call_end
    if (rawText && detectTruncatedJsonlToolCall(rawText, lastEl)) {
      const sig = activeSessionId + ":trunc:" + lastIdx + ":" + rawText.length;
      if (!handledTurnAnomalies.has(sig)) return { type: "truncated_tool", sig };
    }
    return null;
  }

  function checkAndRecoverInternalError() {
    if (!autoContinueEnabled || isGenerating()) {
      stuckToolResultSince = 0;
      return;
    }
    const now = Date.now();
    const errorMatches = findUnhandledInternalErrorTextNodes({ markAll: false });
    const hasNewErrorNode = errorMatches.length > 0;
    if (hasNewErrorNode) {
      for (const m of errorMatches) {
        handledErrorNodes.add(m.node);
        m.parent.setAttribute("data-ov-error-handled", "1");
      }
    }
    const silentAnomaly = !hasNewErrorNode ? inspectLatestTurnSilentAnomaly() : null;
    const inputVal = getPromptInputValue(findPromptTextarea()).trim();
    let hasStrandedToolResult = false;
    if (inputVal.includes("<function_result") && inputVal.includes("</function_result>")) {
      const sig = inputVal.slice(0, 120) + ":" + inputVal.length;
      if (sig !== lastStuckToolSig) {
        lastStuckToolSig = sig;
        stuckToolResultSince = now;
      } else if (stuckToolResultSince > 0 && now - stuckToolResultSince >= 4000) {
        hasStrandedToolResult = true;
      }
    } else {
      stuckToolResultSince = 0;
      lastStuckToolSig = "";
    }
    if (!hasNewErrorNode && !silentAnomaly && !hasStrandedToolResult) return;
    if (autoContinueRetries >= MAX_AUTO_CONTINUE_RETRIES) {
      if (silentAnomaly) handledTurnAnomalies.add(silentAnomaly.sig);
      updatePillStatus("已达自愈上限(" + MAX_AUTO_CONTINUE_RETRIES + "次)", true);
      return;
    }
    if (now - lastAutoContinueAt < ERROR_RECOVERY_COOLDOWN_MS) return;
    if (silentAnomaly) handledTurnAnomalies.add(silentAnomaly.sig);
    stuckToolResultSince = now;
    const label = silentAnomaly?.type === "empty_body" ? "空回复停机" : silentAnomaly?.type === "truncated_tool" ? "工具块截断" : hasStrandedToolResult ? "结果未提交" : "报错中断";
    updatePillStatus("⚡ 检测到" + label + "，2秒后自愈 (" + (autoContinueRetries + 1) + "/" + MAX_AUTO_CONTINUE_RETRIES + ")...", true);
    cancelPendingErrorRecovery();
    errorRecoveryTimer = setTimeout(() => {
      errorRecoveryTimer = null;
      if (!autoContinueEnabled || isGenerating()) return;
      let triggered = false;
      const curInput = getPromptInputValue(findPromptTextarea()).trim();
      const turnEls = getTurnElements();
      const lastDomEl = turnEls.length > 0 ? turnEls[turnEls.length - 1] : null;
      let lastDomCleanText = "";
      if (lastDomEl && detectTurnRole(lastDomEl) === "assistant") {
        const raw = extractTurnText(lastDomEl).replace(/^\s*An internal error has occurred\.?\s*$/gim, "").trim();
        const c = sanitizer.cleanAiStudioTurnText(raw, "assistant");
        lastDomCleanText = c.skip ? "" : c.text;
      }
      const hasPartial = lastDomCleanText.length >= 12;

      if (silentAnomaly?.type === "truncated_tool") {
        const inputEl = findPromptTextarea();
        if (inputEl && !curInput) {
          setPromptInputValue(inputEl, "刚才的输出被截断了，请重新完整输出刚才未完成的工具调用代码块并继续。");
          triggerRunSubmit(inputEl);
          triggered = true;
        }
      } else if (curInput.includes("<function_result") || /^继续\b/.test(curInput)) {
        triggered = submitOrContinuePrompt({ preferContinueText: hasPartial });
      } else if (!hasPartial) {
        // Last turn has 0 body text (e.g. standalone 'An internal error has occurred.' or empty Thought turn):
        // Click its Rerun button directly without touching the user's input box draft!
        const rerunBtn = findLastTurnRerunButton();
        if (rerunBtn) {
          rerunBtn.click();
          triggered = true;
        } else {
          triggered = submitOrContinuePrompt({ preferContinueText: true });
        }
      } else {
        triggered = submitOrContinuePrompt({ preferContinueText: true });
      }

      if (triggered) {
        autoContinueRetries += 1;
        lastAutoContinueAt = Date.now();
        updatePillStatus("已自愈 (" + autoContinueRetries + "/" + MAX_AUTO_CONTINUE_RETRIES + ")", false);
      } else {
        updatePillStatus("输入框有草稿，已跳过覆盖", true);
      }
    }, ERROR_RECOVERY_DELAY_MS);
  }

  function mountFloatingPill() {
    if (document.getElementById("ov-aistudio-pill") || !document.body) return;
    const styleEl = document.createElement("style");
    styleEl.textContent = `
      #ov-aistudio-pill { position:fixed; right:18px; bottom:74px; z-index:2147483640; display:flex; align-items:center; gap:9px; padding:6px 12px; border-radius:999px; background:rgba(15,23,42,0.94); border:1px solid #334155; color:#f1f5f9; font-family:-apple-system,BlinkMacSystemFont,sans-serif; font-size:12px; box-shadow:0 4px 14px rgba(0,0,0,0.4); backdrop-filter:blur(6px); user-select:none; }
      #ov-aistudio-pill .ov-switch-wrap { display:flex; align-items:center; gap:6px; cursor:pointer; margin:0; color:#e2e8f0; font-weight:500; }
      #ov-aistudio-pill .ov-switch { position:relative; display:inline-block; width:34px; height:18px; margin:0; }
      #ov-aistudio-pill .ov-switch input { opacity:0; width:0; height:0; }
      #ov-aistudio-pill .ov-slider { position:absolute; cursor:pointer; inset:0; background:#475569; transition:.2s; border-radius:999px; }
      #ov-aistudio-pill .ov-slider:before { position:absolute; content:""; height:12px; width:12px; left:3px; bottom:3px; background:#fff; transition:.2s; border-radius:50%; }
      #ov-aistudio-pill .ov-switch input:checked + .ov-slider { background:#0284c7; }
      #ov-aistudio-pill .ov-switch input:checked + .ov-slider:before { transform:translateX(16px); }
    `;
    document.head.appendChild(styleEl);

    pillEl = document.createElement("div");
    pillEl.id = "ov-aistudio-pill";

    pillStatusEl = document.createElement("span");
    pillStatusEl.textContent = "OV归档";
    pillStatusEl.style.color = "#94a3b8";

    const wrap = document.createElement("label");
    wrap.className = "ov-switch-wrap";
    wrap.title = "实时开关：遇到真正的 An internal error has occurred. 报错横幅时自动继续（默认开启，上限3次）";

    const spanTxt = document.createElement("span");
    spanTxt.textContent = "报错自愈";

    const sw = document.createElement("span");
    sw.className = "ov-switch";

    pillToggleInput = document.createElement("input");
    pillToggleInput.type = "checkbox";
    pillToggleInput.checked = autoContinueEnabled;

    const slider = document.createElement("span");
    slider.className = "ov-slider";

    pillToggleInput.addEventListener("change", () => {
      const nextVal = pillToggleInput.checked;
      applyLiveConfig({ autoContinue: nextVal });
      try {
        chrome.runtime.sendMessage({
          type: "SAVE_CONFIG",
          config: { autoContinue: nextVal },
        });
      } catch {}
    });

    sw.appendChild(pillToggleInput);
    sw.appendChild(slider);
    wrap.appendChild(spanTxt);
    wrap.appendChild(sw);
    pillEl.appendChild(pillStatusEl);
    pillEl.appendChild(wrap);
    document.body.appendChild(pillEl);
  }

  function computeFingerprint(payload) {
    if (!payload) return "";
    const compactTurns = (payload.turns || []).map(
      (t) => t.index + "|" + t.role + "|" + t.text.length + "|" + t.text.slice(0, 64) + "|" + t.text.slice(-64)
    );
    return payload.sessionId + "::" + payload.title + "::" + compactTurns.join("||");
  }

  function buildPayload() {
    const resolved = resolveCurrentSessionId();
    activeSessionId = resolved.sessionId;
    const turns = scrapeTurns();
    return {
      site: "aistudio",
      sessionId: activeSessionId,
      ...(pendingPreviousSessionId && pendingPreviousSessionId !== activeSessionId
        ? { previousSessionId: pendingPreviousSessionId }
        : {}),
      title: getCleanPageTitle(),
      url: location.href,
      turns,
    };
  }

  function sendPayload(payload, { force = false } = {}) {
    if (!captureEnabled && !force) {
      return Promise.resolve({ ok: true, skipped: true, reason: "disabled" });
    }
    if (!payload || !Array.isArray(payload.turns) || payload.turns.length === 0) {
      return Promise.resolve({ ok: true, skipped: true, reason: "no_turns" });
    }
    const fp = computeFingerprint(payload);
    if (!force && fp === lastSentFingerprint) {
      return Promise.resolve({ ok: true, skipped: true, reason: "unchanged" });
    }
    lastSentFingerprint = fp;
    lastCapturedPayload = payload;
    if (payload.previousSessionId) {
      pendingPreviousSessionId = "";
    }
    if (findUnhandledInternalErrorTextNodes({ markAll: false }).length === 0) {
      autoContinueRetries = 0;
    }
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: "INGEST_TURNS", payload }, (resp) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          if (resp?.ok) {
            updatePillStatus("已归档 " + payload.turns.length + " 轮", false);
          }
          resolve(resp || { ok: true });
        });
      } catch (err) {
        resolve({ ok: false, error: String(err) });
      }
    });
  }

  function runCapture({ force = false } = {}) {
    if (!force && isGenerating()) {
      scheduleCapture(GENERATING_RECHECK_MS);
      return;
    }
    checkAndRecoverInternalError();
    const payload = buildPayload();
    if (payload.turns.length > 0) {
      lastCapturedPayload = payload;
      void sendPayload(payload, { force });
    }
  }

  function scheduleCapture(delayMs = DEBOUNCE_MS) {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      runCapture({ force: false });
    }, delayMs);
  }

  function handleUrlChange() {
    const nextUrl = location.href;
    if (nextUrl === currentUrl) return;
    const prevInfo = sanitizer.extractAiStudioSessionInfo(currentUrl);
    const nextInfo = sanitizer.extractAiStudioSessionInfo(nextUrl);
    currentUrl = nextUrl;

    if (prevInfo.isNewChat && !nextInfo.isNewChat && nextInfo.sessionId) {
      pendingPreviousSessionId = tempSessionId;
      activeSessionId = nextInfo.sessionId;
      lastSentFingerprint = "";
      scheduleCapture(1200);
      return;
    }

    if (lastCapturedPayload && lastCapturedPayload.turns.length > 0) {
      void sendPayload(lastCapturedPayload, { force: false });
    }
    if (nextInfo.isNewChat) {
      tempSessionId = createTempSessionId();
      activeSessionId = tempSessionId;
    } else {
      activeSessionId = nextInfo.sessionId;
    }
    pendingPreviousSessionId = "";
    lastSentFingerprint = "";
    lastCapturedPayload = null;
    autoContinueRetries = 0;
    initialTurnCountOnLoad = getTurnElements().length;
    findUnhandledInternalErrorTextNodes({ markAll: true });
    scheduleCapture(2500);
  }

  function hookHistory() {
    const origPush = history.pushState;
    const origReplace = history.replaceState;
    history.pushState = function (...args) {
      const r = origPush.apply(this, args);
      handleUrlChange();
      return r;
    };
    history.replaceState = function (...args) {
      const r = origReplace.apply(this, args);
      handleUrlChange();
      return r;
    };
    window.addEventListener("popstate", handleUrlChange);
    setInterval(handleUrlChange, URL_POLL_MS);
    setInterval(checkAndRecoverInternalError, ERROR_SCAN_INTERVAL_MS);
  }

  function startObserver() {
    if (observer) observer.disconnect();
    observer = new MutationObserver(() => {
      lastDomMutationAt = Date.now();
      scheduleCapture(DEBOUNCE_MS);
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }

  function syncConfigSetting() {
    try {
      chrome.storage?.local?.get(["config"], (res) => {
        if (res?.config) {
          applyLiveConfig(res.config);
        }
      });
      chrome.storage?.onChanged?.addListener((changes, area) => {
        if (area === "local" && changes.config?.newValue) {
          applyLiveConfig(changes.config.newValue);
        }
      });
    } catch {}
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      runCapture({ force: false });
    }
  });

  window.addEventListener("pagehide", () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    runCapture({ force: false });
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "CONFIG_UPDATED") {
      applyLiveConfig(msg.config);
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === "GET_PAGE_CONTEXT") {
      const payload = buildPayload();
      sendResponse({
        ok: true,
        site: payload.site,
        sessionId: payload.sessionId,
        title: payload.title,
        url: payload.url,
        turnCount: payload.turns.length,
        generating: isGenerating(),
        autoContinueEnabled,
        autoContinueRetries,
      });
      return;
    }
    if (msg.type === "FORCE_CAPTURE") {
      const payload = buildPayload();
      sendPayload({ ...payload, flush: true }, { force: true }).then((result) => {
        sendResponse({
          ok: Boolean(result?.ok),
          sessionId: payload.sessionId,
          title: payload.title,
          turnCount: payload.turns.length,
          result,
        });
      });
      return true;
    }
  });

  initialTurnCountOnLoad = getTurnElements().length;
  findUnhandledInternalErrorTextNodes({ markAll: true });
  mountFloatingPill();
  syncConfigSetting();
  hookHistory();
  startObserver();
  scheduleCapture(2500);
})();
