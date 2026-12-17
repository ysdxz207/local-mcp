import { okResult } from "../core/protocol.js";

const DEFAULT_MAX_OUTPUT_CHARS = 60_000;
const MIN_PER_CALL_CHARS = 800;

function extractResultText(result) {
  if (!result || typeof result !== "object") return "";
  if (Array.isArray(result.content) && result.content.length > 0) {
    const texts = result.content
      .filter((item) => item && typeof item === "object" && typeof item.text === "string")
      .map((item) => item.text);
    if (texts.length > 0) return texts.join("\n");
  }
  if (result.structuredContent !== undefined) {
    try {
      return JSON.stringify(result.structuredContent);
    } catch {}
  }
  return "";
}

function clipText(text, limit) {
  const s = String(text || "");
  if (s.length <= limit) return { text: s, truncated: false, originalLength: s.length };
  return {
    text: `${s.slice(0, Math.max(0, limit - 40))}\n...[truncated ${s.length - limit + 40} chars]`,
    truncated: true,
    originalLength: s.length,
  };
}

export function createBatchTools({ executeTool, isToolReadOnly }) {
  return [
    {
      name: "batch_tools",
      title: "Batch execute tools",
      description:
        "Run up to 20 LocalMCP tool calls in 1 round trip (parallel reads/searches/ov_* or sequential patch->test->reload) to avoid tool-step exhaustion.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        type: "object",
        properties: {
          calls: {
            type: "array",
            minItems: 1,
            maxItems: 20,
            description: "Ordered list of LocalMCP tool calls to execute in a single round trip.",
            items: {
              type: "object",
              properties: {
                id: { type: "string", description: "Optional step label." },
                tool: { type: "string", minLength: 1, description: "Target LocalMCP tool name (not batch_tools)." },
                arguments: { type: "object", description: "Arguments object for the target tool." },
              },
              required: ["tool"],
              additionalProperties: false,
            },
          },
          parallel: {
            type: "boolean",
            description:
              "Execute concurrently when all sub-calls are read-only (default: false; auto-forces sequential if any write tool is included).",
          },
          stopOnError: {
            type: "boolean",
            description: "In sequential mode, abort remaining steps after first error (default: true).",
          },
          maxOutputChars: {
            type: "integer",
            minimum: 2000,
            maximum: 160000,
            description: "Total character budget across all step outputs (default: 60000).",
          },
        },
        required: ["calls"],
        additionalProperties: false,
      },
      handler: async (args, { authContext }) => {
        const calls = Array.isArray(args?.calls) ? args.calls : [];
        const stopOnError = args?.stopOnError !== false;
        const maxOutputChars = Number.isFinite(Number(args?.maxOutputChars))
          ? Math.max(2000, Math.min(160000, Number(args.maxOutputChars)))
          : DEFAULT_MAX_OUTPUT_CHARS;
        const perCallBudget = Math.max(MIN_PER_CALL_CHARS, Math.floor(maxOutputChars / Math.max(1, calls.length)));

        const allReadOnly = calls.every((c) => isToolReadOnly(String(c?.tool || "")));
        const requestedParallel = Boolean(args?.parallel);
        const runParallel = requestedParallel && allReadOnly;
        const mode = runParallel
          ? "parallel"
          : requestedParallel && !allReadOnly
            ? "sequential_forced_for_writes"
            : "sequential";

        async function runOne(call, index) {
          const stepId = String(call?.id || `step_${index + 1}`);
          const toolName = String(call?.tool || "").trim();
          const toolArgs = call?.arguments && typeof call.arguments === "object" ? call.arguments : {};
          const started = Date.now();
          if (!toolName || toolName === "batch_tools") {
            return {
              id: stepId,
              index,
              tool: toolName,
              ok: false,
              durationMs: 0,
              error: toolName === "batch_tools" ? "Nested batch_tools is not allowed." : "Missing tool name.",
            };
          }
          const raw = await executeTool(toolName, toolArgs, authContext);
          const ok = !raw?.isError;
          const rawText = extractResultText(raw);
          const clipped = clipText(rawText, perCallBudget);
          return {
            id: stepId,
            index,
            tool: toolName,
            ok,
            durationMs: Date.now() - started,
            ...(ok ? { output: clipped.text } : { error: clipped.text || "Tool call failed." }),
            ...(clipped.truncated ? { truncated: true, originalLength: clipped.originalLength } : {}),
          };
        }

        const results = [];
        if (runParallel) {
          const settled = await Promise.all(calls.map((call, idx) => runOne(call, idx)));
          results.push(...settled);
        } else {
          let aborted = false;
          for (let i = 0; i < calls.length; i += 1) {
            const call = calls[i];
            if (aborted) {
              results.push({
                id: String(call?.id || `step_${i + 1}`),
                index: i,
                tool: String(call?.tool || "").trim(),
                ok: false,
                skipped: true,
                durationMs: 0,
                error: "Skipped due to previous error (stopOnError=true).",
              });
              continue;
            }
            const stepRes = await runOne(call, i);
            results.push(stepRes);
            if (!stepRes.ok && stopOnError) {
              aborted = true;
            }
          }
        }

        const succeeded = results.filter((r) => r.ok).length;
        const skipped = results.filter((r) => r.skipped).length;
        const failed = results.length - succeeded - skipped;
        const payload = {
          ok: failed === 0,
          mode,
          total: results.length,
          succeeded,
          failed,
          skipped,
          results,
        };
        return okResult(JSON.stringify(payload), payload);
      },
    },
  ];
}
