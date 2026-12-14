(function (root) {
  "use strict";

  const UI_NOISE_LINE_RE =
    /^(?:content_copy|download|expand_less|expand_more|thumb_up|thumb_down|more_vert|edit|refresh|code|Jsonl|json|Copy|Edit|Rerun this turn|Open options|Download code|Copy code to clipboard|Collapse code snippet|Thoughts?|Thinking|思考过程)$/i;

  function extractAiStudioSessionInfo(urlString) {
    try {
      const u = new URL(String(urlString || ""));
      const match = u.pathname.match(/\/(?:app\/)?prompts\/([^/?#]+)/i);
      if (!match) {
        return { sessionId: null, isNewChat: true };
      }
      const rawId = decodeURIComponent(match[1]).trim();
      if (!rawId || rawId.toLowerCase() === "new_chat" || rawId.toLowerCase() === "new") {
        return { sessionId: null, isNewChat: true };
      }
      return { sessionId: rawId, isNewChat: false };
    } catch {
      return { sessionId: null, isNewChat: true };
    }
  }

  function collapseJsonlToolCalls(text) {
    return String(text || "").replace(/```jsonl\s*[\s\S]*?```/gi, (block) => {
      if (!block.includes("function_call_start")) return block;
      const names = [];
      const re = /"type"\s*:\s*"function_call_start"[\s\S]*?"name"\s*:\s*"([^"]+)"/g;
      let m;
      while ((m = re.exec(block)) !== null) {
        if (m[1] && !names.includes(m[1])) names.push(m[1]);
      }
      if (names.length === 0) return "[Tool Call]";
      return `[Tool Call: ${names.join(", ")}]`;
    });
  }

  function stripSuperAssistantPrompt(text) {
    let s = String(text || "");
    // Remove full SuperAssistant injected tool block (from separator/banner through User request marker)
    s = s.replace(
      /(?:\n*---\n*)?\[SuperAssistant tools[^\]]*\][\s\S]*?(?:User request starts here:\s*|$)/gi,
      "\n"
    );
    // Remove any remaining <system>...</system> blocks
    s = s.replace(/<system>[\s\S]*?<\/system>/gi, "\n");
    return s;
  }

  function stripFunctionResults(text) {
    let s = String(text || "");
    let hadFunctionResult = false;
    s = s.replace(/(?:^|\n)\s*Tool result\s+\d+\s*```[\s\S]*?```/gi, () => { hadFunctionResult = true; return ""; });
    s = s.replace(/<function_result\b[^>]*>[\s\S]*?<\/function_result>/gi, () => {
      hadFunctionResult = true;
      return "";
    });
    // Also strip trailing bare horizontal rules left after removing function_result
    // Also strip SuperAssistant rendered visual Tool result cards (Tool result + call_id + code block)
    s = s.replace(/(?:^|\n)\s*Tool result\s+\d+\s*```[\s\S]*?```/gi, () => { hadFunctionResult = true; return ""; });
    if (/^\s*Tool result\s+\d+\b/i.test(s)) { hadFunctionResult = true; s = ""; }
    if (hadFunctionResult) {
      s = s.replace(/^\s*---+\s*$/gm, "").trim();
    }
    return { text: s, hadFunctionResult };
  }

  function stripLeadingTrailingUiNoise(text) {
    const lines = String(text || "").split(/\r?\n/);
    let start = 0;
    let end = lines.length - 1;
    while (start <= end && (!lines[start].trim() || UI_NOISE_LINE_RE.test(lines[start].trim()))) {
      start += 1;
    }
    while (end >= start && (!lines[end].trim() || UI_NOISE_LINE_RE.test(lines[end].trim()))) {
      end -= 1;
    }
    return lines.slice(start, end + 1).join("\n").replace(/^-[ \t]*\n+/gm, "- ").replace(/\n+([：:，,。；;])/g, "$1");
  }

  function cleanAiStudioTurnText(rawText, role) {
    let s = String(rawText || "").replace(/\r\n/g, "\n");
    const normalizedRole = String(role || "").toLowerCase();

    if (normalizedRole === "user") {
      s = stripSuperAssistantPrompt(s);
      const res = stripFunctionResults(s);
      s = res.text;
      s = stripLeadingTrailingUiNoise(s);
      s = s.replace(/\n{3,}/g, "\n\n").trim();
      // If a user turn was purely a tool-result bounce back, skip it cleanly.
      if (!s) {
        return { text: "", skip: true, reason: res.hadFunctionResult ? "tool_result_only" : "empty" };
      }
      return { text: s, skip: false };
    }

    // Assistant / model turn
    s = collapseJsonlToolCalls(s);
    s = stripLeadingTrailingUiNoise(s);
    s = s.replace(/\n{3,}/g, "\n\n").trim();
    if (!s) {
      return { text: "", skip: true, reason: "empty" };
    }
    // Skip turns that ONLY consist of collapsed tool call markers with no real explanation
    const withoutMarkers = s.replace(/\[Tool Call(?::[^\]]*)?\]/g, "").trim();
    if (!withoutMarkers) {
      return { text: "", skip: true, reason: "tool_call_only" };
    }
    return { text: s, skip: false };
  }

  const api = {
    extractAiStudioSessionInfo,
    cleanAiStudioTurnText,
    collapseJsonlToolCalls,
    stripSuperAssistantPrompt,
    stripFunctionResults,
  };

  root.OVSanitizer = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
