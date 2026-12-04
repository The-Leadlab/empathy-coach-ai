/**
 * Netlify serverless function: same behavior as server/server.js /api/chat
 * Netlify dummy: LLM_PROVIDER=vault → private scale-to-zero host (VAULT_LLM_* + LoRA adapter name).
 * Until VAULT_LLM_API_URL is set, the existing Netlify fallback answers and RunPod is not booted.
 * Vercel keeps the default RunPod path for training.
 * - LLM_API_KEY = RunPod API key
 * - VLLM_API_URL = https://api.runpod.ai/v2/<endpoint-id>/openai/v1/chat/completions
 * - VLLM_MODEL = OPENAI_SERVED_MODEL_NAME_OVERRIDE (e.g. empathy-coach-qwen14)
 */
const DEFAULT_LLM_URL = "https://openrouter.ai/api/v1/chat/completions";

const { COACH_SYSTEM_PROMPT_TEXT } = require("../../skills/coachSystemPrompt.cjs");
const { buildProductionSystemPrompt } = require("../../skills/buildProductionSystemPrompt.cjs");
const {
  trimTrainerRules,
  trimExemplars,
  trimMessagesForContext,
  buildSamplingParams,
  fetchLlmWithRetries,
  userFacingLlmError,
  parseLlmErrorMessage,
  estimateMessagesTokens,
  isContextLengthError,
} = require("../../skills/llmChatHelpers.cjs");
const {
  parseRunPodEndpointId,
  extractReplyFromRunPodOutput,
  submitRunPodJob,
  pollRunPodJob,
  cancelRunPodJob,
  isRunPodTerminalFailure,
  useRunPodAsync,
  getRunPodHealth,
  countLiveWorkers,
  ensureRunPodWarm,
  presenceWarmRunPod,
  presenceCoolRunPod,
} = require("../../skills/runpodAsync.cjs");
const {
  fallbackConfigured,
  fallbackConfig,
  callFallbackChat,
  currentFallbackModel,
} = require("../../skills/fallbackLlm.cjs");
const {
  normalizeChatHistory,
  buildConversationMemoryBlock,
} = require("../../skills/conversationMemory.cjs");
const {
  stripThinking,
  contentFromChoice,
  finalizeCoachReply,
  prepareCoachTurn,
  runGuarded,
  mergeStateUpdate,
  templatedReply,
  withNoThink,
  withRegenerateReminder,
} = require("../../skills/coachReply.cjs");
const { coachLlmProvider, resolveVaultEndpoint } = require("../../skills/llmProvider.cjs");

const SYSTEM_PROMPT = {
  role: "system",
  content: COACH_SYSTEM_PROMPT_TEXT,
};

const {
  buildRegenerationUserPrompt,
  buildRegenerationSystemContent,
  extractExactTargetReply,
  formatTrainerRuleForPrompt,
} = require("../../skills/regenerationHelpers.cjs");

const NAME_JOURNEY_SYSTEM_PROMPT = {
  role: "system",
  content: `You generate short titles for coaching conversations (like ChatGPT chat titles).
Given excerpts from a user's messages, output ONLY a concise title: 3 to 7 words, sentence case, no quotes, no trailing punctuation, no explanation.
Capture the main topic or situation (work conflict, feedback anxiety, burnout, etc.).`,
};

const TRAINER_FEEDBACK_LIMIT = 25;
/** Live inference: denser Simon gold (July bar) without blowing 4k context. */
const INFERENCE_TRAINER_LIMIT = 12;
const INFERENCE_EXEMPLAR_LIMIT = 4;

async function fetchTrainerGlobalInstructions(limit = TRAINER_FEEDBACK_LIMIT) {
  const baseUrl = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "").replace(/\/$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!baseUrl || !key) {
    console.warn(
      "Trainer global standards skipped: set SUPABASE_SERVICE_ROLE_KEY and SUPABASE_URL on the chat host (Netlify). Without them, only Simon's Regenerate preview differs from other users.",
    );
    return "";
  }
  try {
    const url = `${baseUrl}/rest/v1/chat_feedback?select=feedback_text,created_at,apply_to_global_instructions&order=created_at.desc&limit=${limit}`;
    const res = await fetch(url, {
      headers: {
        apikey: key,
        Authorization: `Bearer ${key.trim()}`,
      },
    });
    if (!res.ok) {
      console.warn("Supabase chat_feedback fetch failed:", res.status);
      return "";
    }
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0) return "";
    const seen = new Set();
    const lines = [];
    for (const r of rows) {
      if (r.apply_to_global_instructions === false) continue;
      const text = typeof r.feedback_text === "string" ? r.feedback_text.trim() : "";
      if (!text || seen.has(text)) continue;
      const bullet = formatTrainerRuleForPrompt(text, 180);
      if (!bullet) continue; // exact-reply pastes → training export, not live prompt
      seen.add(text);
      lines.push(bullet);
    }
    if (lines.length === 0) {
      console.warn("No trainer feedback rows to inject (empty or all marked trainer-only).");
    }
    return lines.length ? lines.join("\n") : "";
  } catch (err) {
    console.warn("fetchTrainerGlobalInstructions:", err.message);
    return "";
  }
}

async function fetchStarredAssistantExemplars(limit = 8, truncateMax = 480) {
  const baseUrl = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "").replace(/\/$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!baseUrl || !key) return "";
  try {
    const url = `${baseUrl}/rest/v1/chat_messages?admin_quality_star=eq.true&role=eq.assistant&select=content,admin_starred_at&order=admin_starred_at.desc&limit=${limit}`;
    const res = await fetch(url, {
      headers: {
        apikey: key,
        Authorization: `Bearer ${key.trim()}`,
      },
    });
    if (!res.ok) {
      console.warn("Supabase starred messages fetch failed:", res.status);
      return "";
    }
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0) return "";
    const truncate = (s, max = truncateMax) => {
      const t = String(s || "")
        .trim()
        .replace(/\s+/g, " ");
      if (t.length <= max) return t;
      return `${t.slice(0, max)}…`;
    };
    return rows
      .map((r, i) => (typeof r.content === "string" && r.content.trim() ? `${i + 1}. ${truncate(r.content)}` : ""))
      .filter(Boolean)
      .join("\n");
  } catch (err) {
    console.warn("fetchStarredAssistantExemplars:", err.message);
    return "";
  }
}

async function buildChatSystemContent(
  possibleCrisisLanguage,
  journeyContext,
  history,
  forInference = true,
  latestUserMessage = "",
  turnInstruction = "",
) {
  const [rawTrainerRules, rawExemplars] = await Promise.all([
    fetchTrainerGlobalInstructions(forInference ? INFERENCE_TRAINER_LIMIT : TRAINER_FEEDBACK_LIMIT),
    fetchStarredAssistantExemplars(forInference ? INFERENCE_EXEMPLAR_LIMIT : 8, forInference ? 280 : 480),
  ]);
  const trainerRules = forInference ? trimTrainerRules(rawTrainerRules, 12, 140) : rawTrainerRules;
  const exemplars = forInference ? trimExemplars(rawExemplars, 4, 200) : rawExemplars;
  const conversationMemory = buildConversationMemoryBlock(history, forInference ? 1000 : 2200);
  let content = buildProductionSystemPrompt({
    trainerRules,
    exemplars,
    journeyContext,
    conversationMemory,
    forInference,
    latestUserMessage,
    turnInstruction,
  });
  if (possibleCrisisLanguage) {
    content += `\n# Context for this turn\nThe user's latest message may mention suicide, dying, or self-harm (sometimes as a figure of speech). Follow the crisis language protocol above with extra care.\n`;
  }
  return content;
}

exports.handler = async (event) => {
  const apiKey = process.env.LLM_API_KEY;
  const url = process.env.VLLM_API_URL || DEFAULT_LLM_URL;
  const endpointId = parseRunPodEndpointId(url);

  if (event.httpMethod === "DELETE") {
    const jobId = event.queryStringParameters?.jobId;
    if (!jobId) {
      return { statusCode: 400, body: JSON.stringify({ error: "jobId query parameter is required." }) };
    }
    if (!apiKey?.trim() || !endpointId) {
      return { statusCode: 503, body: JSON.stringify({ error: "RunPod cancel is not configured." }) };
    }
    const cancelled = await cancelRunPodJob(endpointId, apiKey, jobId);
    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cancelled }),
    };
  }

  if (event.httpMethod === "GET") {
    const jobId = event.queryStringParameters?.jobId;
    const waitedMs = Number(event.queryStringParameters?.waitedMs) || 0;
    if (!jobId) {
      return { statusCode: 400, body: JSON.stringify({ error: "jobId query parameter is required." }) };
    }
    if (!apiKey?.trim() || !endpointId) {
      return {
        statusCode: 503,
        body: JSON.stringify({ error: "RunPod polling is not configured." }),
      };
    }
    const { fallbackAfterMs } = fallbackConfig();
    try {
      const data = await pollRunPodJob(endpointId, apiKey, jobId);
      const status = data.status || "UNKNOWN";
      if (status === "COMPLETED") {
        const q = event.queryStringParameters || {};
        const guard = {
          jsonMode: q.json === "1",
          phaseOne: q.intake === "1",
          element: q.el || null,
          crisis: q.crisis === "1",
          feelingsKnown: q.feel === "1",
        };
        const out = finalizeCoachReply(extractReplyFromRunPodOutput(data.output), guard);
        if (out.rejected) {
          console.warn("RunPod reply rejected:", out.rejected, "attempt", q.attempt || "1");
          // First rejection: client resubmits once with a stricter reminder; then fallback / template.
          const body =
            q.attempt === "2"
              ? { status, fallback: true, guardRejected: true }
              : { status, regenerate: true };
          return { statusCode: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
        }
        return {
          statusCode: 200,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status, reply: out.reply, stateUpdate: out.stateUpdate, provider: "runpod" }),
        };
      }
      if (isRunPodTerminalFailure(status)) {
        const err =
          typeof data.error === "string"
            ? parseLlmErrorMessage(data.error, 400)
            : "The coach could not start. Please try again.";
        const canFallback = fallbackConfigured();
        return {
          statusCode: canFallback ? 200 : 502,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            status,
            error: err,
            fallback: canFallback,
          }),
        };
      }
      if (waitedMs >= fallbackAfterMs && fallbackConfigured()) {
        // Groq answers this turn; leave the RunPod job running so the worker stays warm.
        return {
          statusCode: 200,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status, warming: true, fallback: true, keepJob: true }),
        };
      }
      return {
        statusCode: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status, warming: true }),
      };
    } catch (err) {
      console.error("RunPod poll error:", err.message);
      return {
        statusCode: 502,
        body: JSON.stringify({
          status: "FAILED",
          error: "Still connecting to the coach — keep waiting or try again shortly.",
          retryable: true,
          fallback: fallbackConfigured(),
        }),
      };
    }
  }

  if (event.httpMethod !== "POST") {
    return { statusCode: 405, body: JSON.stringify({ error: "Method not allowed" }) };
  }

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return { statusCode: 400, body: JSON.stringify({ error: "Invalid JSON" }) };
  }

  if (body?.mode === "cancel" && body?.jobId) {
    if (!apiKey?.trim() || !endpointId) {
      return { statusCode: 503, body: JSON.stringify({ error: "RunPod cancel is not configured." }) };
    }
    const cancelled = await cancelRunPodJob(endpointId, apiKey, body.jobId);
    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cancelled }),
    };
  }

  // Admin monitor: RunPod worker/queue snapshot (no secrets).
  if (body?.mode === "llm_status") {
    const providerMode = coachLlmProvider();
    if (providerMode === "vault") {
      return {
        statusCode: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          live: false,
          provider: "vault",
          reason: "vault_mode",
          checkedAt: new Date().toISOString(),
        }),
      };
    }
    if (!apiKey?.trim() || !endpointId || !useRunPodAsync(url)) {
      return {
        statusCode: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          live: false,
          provider: providerMode,
          reason: "runpod_not_configured",
          checkedAt: new Date().toISOString(),
        }),
      };
    }
    try {
      const health = await getRunPodHealth(endpointId, apiKey);
      const workers = health?.workers || {};
      const jobs = health?.jobs || {};
      const liveCount = countLiveWorkers(health);
      return {
        statusCode: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          live: liveCount > 0,
          provider: liveCount > 0 ? "runpod" : "cold",
          endpointId,
          model: process.env.VLLM_MODEL || "empathy-coach-qwen14",
          workers: {
            ready: workers.ready || 0,
            idle: workers.idle || 0,
            running: workers.running || 0,
            initializing: workers.initializing || 0,
            throttled: workers.throttled || 0,
            unhealthy: workers.unhealthy || 0,
          },
          jobs: {
            inQueue: jobs.inQueue || 0,
            inProgress: jobs.inProgress || 0,
            completed: jobs.completed || 0,
            failed: jobs.failed || 0,
          },
          checkedAt: new Date().toISOString(),
        }),
      };
    } catch (err) {
      return {
        statusCode: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          live: false,
          provider: "error",
          reason: err.message || "health_failed",
          checkedAt: new Date().toISOString(),
        }),
      };
    }
  }

  // Site leave: drop workers.min → 0 so the GPU can scale to zero (Louise presence).
  if (body?.mode === "cool") {
    if (coachLlmProvider() === "vault" || !apiKey?.trim() || !endpointId || !useRunPodAsync(url)) {
      return {
        statusCode: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cooling: false, skipped: true, reason: "runpod_not_configured" }),
      };
    }
    try {
      const ok = await presenceCoolRunPod(endpointId, apiKey);
      console.log("RunPod presence cool workers.min=0:", ok, body?.reason || "");
      return {
        statusCode: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cooling: true,
          workersMin: 0,
          ok,
          provider: "runpod",
          reason: body?.reason || null,
        }),
      };
    } catch (err) {
      console.warn("RunPod cool mode failed:", err.message);
      return {
        statusCode: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cooling: false, error: "cool_failed" }),
      };
    }
  }

  // Site open / journey: workers.min=1 + warm kick before the user types.
  if (body?.mode === "warm") {
    if (coachLlmProvider() === "vault" || !apiKey?.trim() || !endpointId || !useRunPodAsync(url)) {
      return {
        statusCode: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ warming: false, skipped: true, reason: "runpod_not_configured" }),
      };
    }
    try {
      let workersUp = false;
      try {
        workersUp = countLiveWorkers(await getRunPodHealth(endpointId, apiKey)) > 0;
      } catch (_) {
        /* health optional */
      }
      const jobId = await presenceWarmRunPod(endpointId, apiKey);
      console.log(
        "RunPod presence warm workers.min=1:",
        jobId || (workersUp ? "(already live)" : "(queued/skip)"),
        body?.reason || "",
      );
      if (workersUp) {
        return {
          statusCode: 200,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            warming: false,
            alreadyWarm: true,
            workersMin: 1,
            provider: "runpod",
            reason: body?.reason || null,
          }),
        };
      }
      return {
        statusCode: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          warming: true,
          jobId: jobId || null,
          workersMin: 1,
          provider: "runpod",
          reason: body?.reason || null,
        }),
      };
    } catch (err) {
      console.warn("RunPod warm mode failed:", err.message);
      return {
        statusCode: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ warming: false, error: "warm_failed" }),
      };
    }
  }

  const preferFallback = body?.provider === "fallback";
  const mode =
    body?.mode === "regenerate" ? "regenerate" : body?.mode === "name_journey" ? "name_journey" : "chat";
  const { userMessage, chatHistory, regenerationContext, conversationSnippet } = body;

  let messages = [];
  let turn = null;
  if (mode === "name_journey") {
    const snippet = typeof conversationSnippet === "string" ? conversationSnippet.trim() : "";
    if (!snippet) {
      return { statusCode: 400, body: JSON.stringify({ error: "conversationSnippet is required for name_journey mode." }) };
    }
    messages = [
      NAME_JOURNEY_SYSTEM_PROMPT,
      { role: "user", content: snippet },
    ];
  } else if (mode === "regenerate") {
    if (!regenerationContext?.originalUserMessage || !regenerationContext?.previousAssistantReply) {
      return {
        statusCode: 400,
        body: JSON.stringify({ error: "regenerationContext.originalUserMessage and previousAssistantReply are required." }),
      };
    }
    // When Simon pastes the exact reply, never send it through the LoRA — it ignores feedback and leaks instructions.
    const exactTarget = extractExactTargetReply(regenerationContext?.feedbackList);
    if (exactTarget) {
      return {
        statusCode: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reply: exactTarget, provider: "feedback-exact", stateUpdate: null, phaseOne: null }),
      };
    }
    const [rawTrainerRules, rawExemplars] = await Promise.all([
      fetchTrainerGlobalInstructions(INFERENCE_TRAINER_LIMIT),
      fetchStarredAssistantExemplars(INFERENCE_EXEMPLAR_LIMIT, 280),
    ]);
    const regenContent = buildRegenerationSystemContent({
      trainerRules: rawTrainerRules,
      exemplars: rawExemplars,
      journeyContext: body?.journeyContext,
      regenerationContext,
      chatHistory: regenerationContext?.chatHistory,
      forInference: true,
    });
    messages = [
      { role: "system", content: regenContent },
      { role: "user", content: buildRegenerationUserPrompt(regenerationContext) },
    ];
    messages = trimMessagesForContext(messages, { reserveOutputTokens: 450 });
  } else {
    if (!userMessage || typeof userMessage !== "string") {
      return { statusCode: 400, body: JSON.stringify({ error: "userMessage is required and must be a string." }) };
    }
    const history = normalizeChatHistory(chatHistory, userMessage);
    turn = prepareCoachTurn({
      mode,
      journeyContext: body?.journeyContext,
      possibleCrisisLanguage: body?.possibleCrisisLanguage,
      history,
      userMessage,
    });
    // In intake, code picks the element; drop the client's regex-based hint so the prompt has one instruction.
    // When the user just confirmed the Reflective Handshake, mark Phase Two in this turn's prompt.
    let journeyContext = turn.phaseOne
      ? { ...body.journeyContext, phaseOneNextElement: null, askedPhaseOneElements: null }
      : body?.journeyContext;
    if (turn.phaseOne?.handshakeConfirmed) {
      journeyContext = {
        ...journeyContext,
        phaseOneConfirmed: true,
        phaseOneStep: 3,
        platformPhase: 2,
        phaseOneNextElement: null,
        askedPhaseOneElements: null,
      };
    }
    const systemContent = await buildChatSystemContent(
      !!body?.possibleCrisisLanguage,
      journeyContext,
      history,
      true,
      userMessage,
      turn.turnInstruction,
    );
    messages = [{ role: "system", content: systemContent }, ...history, { role: "user", content: userMessage }];
    messages = trimMessagesForContext(messages, { reserveOutputTokens: 450 });
  }
  if (mode === "regenerate") {
    const regenHistory = Array.isArray(body?.chatHistory) ? body.chatHistory : [];
    turn = prepareCoachTurn({
      mode,
      possibleCrisisLanguage: body?.possibleCrisisLanguage,
      history: regenHistory,
      userMessage: body?.userMessage || body?.regenerationContext?.originalUserMessage,
      journeyContext: body?.journeyContext,
    });
  }
  const guard = turn?.guard ?? null;
  if (guard && body?.guardAttempt === 2) messages = withRegenerateReminder(messages);

  const provider = coachLlmProvider();
  const isRunPod = url.includes("runpod.ai");
  const timeoutMs = Number(process.env.VLLM_TIMEOUT_MS) || (isRunPod ? 180000 : 60000);
  const sampling = buildSamplingParams(mode, { summaryTurn: turn?.phaseOne?.asking === "summary" });

  const okReply = (out, replyProvider) => ({
    statusCode: 200,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      reply: out.reply,
      provider: replyProvider,
      stateUpdate: out.stateUpdate ?? null,
      phaseOne: turn?.phaseOne ? mergeStateUpdate(turn.phaseOne, out.stateUpdate) : null,
      protocolState: turn?.protocolState ?? null,
    }),
  });
  const templateReply = () => {
    console.warn("Using templated coach reply, element=", guard?.element, "crisis=", !!guard?.crisis);
    return okReply(
      {
        reply: templatedReply({
          element: guard?.element,
          crisis: guard?.crisis,
          captured: turn?.phaseOne?.captured,
          protocolState: guard?.protocolState || turn?.protocolState,
          handshakeClarify: !!(turn?.phaseOne?.handshakeClarify || guard?.handshakeClarify),
        }),
      },
      "template",
    );
  };

  // Hard gates: never trust soft dummy/Groq on Handshake binary (Simon Dec 2 weekly).
  if (mode === "chat" && turn?.phaseOne?.handshakeConfirmed) {
    console.log("Short-circuit Handshake gate=1 → Phase Two Goal template");
    return templateReply();
  }
  if (mode === "chat" && turn?.phaseOne?.handshakeClarify) {
    console.log("Short-circuit Handshake gate=0 → clarify template");
    return templateReply();
  }
  if (mode === "chat" && turn?.phaseOne?.asking === "summary") {
    console.log("Short-circuit Reflective Handshake template");
    return templateReply();
  }

  // After a bare rating answer ("Seven." / "70%"), skip the LLM and ask the next map element
  // deterministically — soft dummy/Groq replies were derailing mid-map (Louise Dec 2).
  const priorAsking = body?.journeyContext?.phaseOneState?.asking;
  if (
    mode === "chat" &&
    turn?.phaseOne &&
    (priorAsking === "responseStrength" || priorAsking === "strength") &&
    turn.phaseOne.asking !== priorAsking &&
    ((priorAsking === "responseStrength" && turn.phaseOne.captured?.responseStrength != null) ||
      (priorAsking === "strength" && turn.phaseOne.captured?.strength != null))
  ) {
    console.log(
      "Short-circuit after rating capture: prior=",
      priorAsking,
      "next=",
      turn.phaseOne.asking,
    );
    return templateReply();
  }

  /** Fallback provider. After a guard rejection it gets one attempt, then the deterministic template. */
  const runFallback = async (cancelJobId, afterGuardRejection = false, providerName = "fallback") => {
    if (!fallbackConfigured()) {
      if (guard && afterGuardRejection) return templateReply();
      return {
        statusCode: 503,
        body: JSON.stringify({
          error: "The coach is unavailable right now. Please try again shortly.",
          retryable: true,
        }),
      };
    }
    if (cancelJobId && endpointId && apiKey?.trim()) {
      await cancelRunPodJob(endpointId, apiKey, cancelJobId);
    }
    try {
      if (!guard) {
        const reply = stripThinking(await callFallbackChat(messages, sampling));
        console.log("Fallback LLM reply, mode=", mode, "chars=", reply.length, "model=", currentFallbackModel());
        if (!reply) throw new Error("empty fallback reply");
        return okReply({ reply }, providerName);
      }
      const generate = (isRetry) =>
        callFallbackChat(isRetry || afterGuardRejection ? withRegenerateReminder(messages) : messages, sampling);
      const out = await runGuarded(generate, guard, afterGuardRejection ? 1 : 2);
      console.log("Fallback LLM reply, mode=", mode, "ok=", !!out, "model=", currentFallbackModel());
      return out ? okReply(out, providerName) : templateReply();
    } catch (err) {
      console.error("Fallback LLM error:", err.message);
      if (guard && afterGuardRejection) return templateReply();
      return {
        statusCode: 502,
        body: JSON.stringify({
          error: "The coach is unavailable right now. Please try again.",
          retryable: true,
        }),
      };
    }
  };

  // Client re-POSTs with provider:"fallback" after poll signals fallback:true
  if (preferFallback) {
    return runFallback(typeof body?.cancelJobId === "string" ? body.cancelJobId : null, !!body?.guardRejected);
  }

  // Journey titles: prefer fast fallback so cold GPUs don't block naming
  if (mode === "name_journey" && fallbackConfigured()) {
    return runFallback(null);
  }

  // Trainer "Regenerate from feedback": LoRA often ignores scripted feedback — use Groq for rewrites.
  if (mode === "regenerate" && fallbackConfigured()) {
    return runFallback(null);
  }

  const vault = provider === "vault" ? resolveVaultEndpoint() : null;
  // Prefer live RunPod when vault is selected but not ready — soft Groq "dummy" was
  // derailing Phase One mid-map (Louise: "Seven." → "starting fresh").
  const vaultReady = !!(vault && vault.ready);
  if (provider === "vault" && !vaultReady) {
    if (isRunPod && apiKey?.trim()) {
      console.warn("Vault not ready — using RunPod for live coach instead of soft dummy.");
    } else {
      console.log("Vault host unset; Netlify fallback is the dummy coach (RunPod left for training).");
      return runFallback(null, false, "dummy");
    }
  }

  if ((!apiKey || apiKey.trim() === "") && !vaultReady) {
    if (fallbackConfigured()) {
      return runFallback(null);
    }
    console.error(
      "LLM not connected: LLM_API_KEY is not set in Netlify environment variables (use your RunPod API key). Redeploy after saving.",
    );
    return {
      statusCode: 503,
      body: JSON.stringify({ error: "Avatar is currently unavailable. (API key not configured.)" }),
    };
  }
  const requestUrl = vaultReady ? vault.apiUrl : url;
  const requestKey = vaultReady ? vault.apiKey : apiKey;
  const model =
    (vaultReady && vault?.model) ||
    process.env.VLLM_MODEL ||
    (isRunPod ? "empathy-coach-qwen14" : "meta-llama/llama-3.2-3b-instruct:free");

  // Prefer live 14B when workers are up. Async /run has been sitting in queue while the
  // OpenAI HTTP path still serves — so warm traffic uses sync; cold uses /run + poll.
  // Vault mode never calls this — training endpoint stays idle.
  let runpodWorkersUp = false;
  if (provider !== "vault" && endpointId && apiKey?.trim() && useRunPodAsync(url)) {
    try {
      runpodWorkersUp = countLiveWorkers(await getRunPodHealth(endpointId, apiKey)) > 0;
    } catch (err) {
      console.warn("RunPod health unavailable:", err.message);
    }
    if (!runpodWorkersUp && mode === "chat") {
      try {
        const warmId = await ensureRunPodWarm(endpointId, apiKey);
        if (warmId) console.log("RunPod warm kick on first/cold turn:", warmId);
      } catch (err) {
        console.warn("RunPod warm kick failed:", err.message);
      }
    }
  }

  if (
    provider === "runpod" &&
    (mode === "chat" || mode === "regenerate") &&
    useRunPodAsync(url) &&
    endpointId &&
    !runpodWorkersUp
  ) {
    try {
      // Hard-guarantee fit before async submit (no mid-job retry path).
      if (estimateMessagesTokens(messages) > 3400) {
        messages = trimMessagesForContext(messages, {
          aggressive: true,
          minHistoryMessages: 0,
          reserveOutputTokens: 450,
        });
      }
      const jobId = await submitRunPodJob(endpointId, apiKey, messages, sampling);
      console.log("RunPod async job submitted:", jobId, "estTokens=", estimateMessagesTokens(messages));
      return {
        statusCode: 202,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          warming: true,
          jobId,
          provider: "runpod",
          guard,
          phaseOne: turn?.phaseOne ?? null,
          protocolState: turn?.protocolState ?? null,
        }),
      };
    } catch (err) {
      console.error("RunPod async submit failed, using fallback if configured:", err.message);
      if (fallbackConfigured()) {
        return runFallback(null);
      }
      return {
        statusCode: 502,
        body: JSON.stringify({
          error: "The coach could not start. Please try again.",
          retryable: true,
        }),
      };
    }
  }

  if (mode === "chat" || mode === "regenerate") {
    console.log(
      "LLM request:",
      "mode=",
      mode,
      "provider=",
      provider,
      "model=",
      model,
      "estTokens=",
      estimateMessagesTokens(messages),
    );
  }

  const post = (msgs) =>
    fetch(requestUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${requestKey.trim()}`,
      },
      body: JSON.stringify({
        model,
        messages: withNoThink(msgs),
        ...sampling,
        // vLLM (RunPod) only; generic OpenAI-compatible hosts may reject unknown fields.
        ...(provider === "runpod" ? { chat_template_kwargs: { enable_thinking: false } } : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

  /** One primary completion with cold-start retries and one context-length re-trim. Returns raw text. */
  const requestPrimary = async (msgs) => {
    let { res, attempts } = await fetchLlmWithRetries(() => post(msgs), { isRunPod: vault ? false : isRunPod });
    if (!res.ok) {
      let errText = await res.text();
      if (isContextLengthError(errText) && (mode === "chat" || mode === "regenerate")) {
        console.warn("Context length error — retrying with aggressive trim. est was", estimateMessagesTokens(msgs));
        msgs = trimMessagesForContext(msgs, { aggressive: true, minHistoryMessages: 0, reserveOutputTokens: 450 });
        res = await post(msgs);
        attempts += 1;
        if (!res.ok) errText = await res.text();
      }
      if (!res.ok) {
        console.error(
          "LLM error:",
          res.status,
          "attempts:",
          attempts,
          "URL:",
          requestUrl,
          "model:",
          model,
          "estTokens:",
          estimateMessagesTokens(msgs),
          "body:",
          errText.slice(0, 1200),
        );
        const err = new Error(parseLlmErrorMessage(errText, res.status));
        err.status = res.status;
        throw err;
      }
    }
    const data = await res.json();
    return contentFromChoice(data.choices?.[0]);
  };

  try {
    const replyProvider = vaultReady ? "vault" : isRunPod ? "runpod" : "direct";
    if (!guard) {
      return okReply({ reply: stripThinking(await requestPrimary(messages)) }, replyProvider);
    }
    const out = await runGuarded(
      (isRetry) => requestPrimary(isRetry ? withRegenerateReminder(messages) : messages),
      guard,
    );
    if (out) return okReply(out, replyProvider);
    return runFallback(null, true);
  } catch (err) {
    console.error("Error connecting to LLM:", err.message);
    // Mid Phase One: prefer deterministic template over soft Groq dummy resets.
    if (
      turn?.phaseOne &&
      guard?.element &&
      guard.element !== "situation" &&
      ["responseStrength", "strength", "rule", "belief", "summary", "coping", "trigger"].includes(
        guard.element,
      )
    ) {
      console.warn("Primary LLM failed mid Phase One — using template for element=", guard.element);
      return templateReply();
    }
    if (fallbackConfigured()) {
      return runFallback(null, false, provider === "vault" ? "dummy" : "fallback");
    }
    if (err.status) {
      return {
        statusCode: err.status === 429 ? 429 : 502,
        body: JSON.stringify({
          error: err.message,
          retryable: err.status === 503 || err.status === 504 || err.status === 524,
        }),
      };
    }
    return {
      statusCode: 502,
      body: JSON.stringify({ error: "Avatar is currently unavailable. (Network or server error.)" }),
    };
  }
};
