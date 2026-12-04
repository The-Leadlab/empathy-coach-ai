/**
 * Turns raw model output into the one user-facing coach reply.
 * Shared by netlify/functions/chat.js (RunPod async + sync + fallback) and server/server.js.
 */

const { naturalVoiceRejectReason, stripInstructionLeakPrefix } = require("./humanCoachVoice.cjs");
const {
  PHASE_ONE_ELEMENTS,
  resolveProtocolState,
  protocolStateTurnInstruction,
  PROTOCOL_STATES,
} = require("./coachProtocolStates.cjs");

const STOP_SEQUENCES = ["<think>", "\nUser:", "<|im_end|>"];

// ---------------------------------------------------------------------------
// Reasoning removal
// ---------------------------------------------------------------------------

/**
 * Removes Qwen3-style reasoning. Closed <think>…</think> blocks are dropped; an unclosed
 * <think> drops everything after it; a stray </think> means everything before it was reasoning.
 */
function stripThinking(text) {
  let out = String(text ?? "");
  out = out.replace(/<think>[\s\S]*?<\/think>/gi, "");
  const close = out.search(/<\/think>/i);
  if (close !== -1) out = out.slice(close + "</think>".length);
  const open = out.search(/<think>/i);
  if (open !== -1) out = out.slice(0, open);
  return out
    .replace(/<\|im_(start|end)\|>(assistant)?/gi, "")
    .replace(/\/no_think/gi, "")
    .trim();
}

/**
 * Streaming variant: emits only text outside <think> blocks. Holds back a possible partial tag
 * at the end of each chunk so a tag split across chunks never leaks. Until a think tag has been
 * seen, nothing is emitted (reasoning may arrive without its opening tag); a stream with no tags
 * at all is released by flush().
 */
function createThinkStreamFilter() {
  let buffer = "";
  let inThink = false;
  let released = false;

  const partialTagLength = (s, tag) => {
    for (let n = Math.min(tag.length - 1, s.length); n > 0; n--) {
      if (tag.toLowerCase().startsWith(s.slice(-n).toLowerCase())) return n;
    }
    return 0;
  };

  function push(chunk) {
    buffer += String(chunk ?? "");
    let emitted = "";
    for (;;) {
      if (inThink) {
        const end = buffer.toLowerCase().indexOf("</think>");
        if (end === -1) {
          buffer = buffer.slice(buffer.length - partialTagLength(buffer, "</think>"));
          return emitted;
        }
        buffer = buffer.slice(end + "</think>".length);
        inThink = false;
        continue;
      }
      const lower = buffer.toLowerCase();
      const start = lower.indexOf("<think>");
      const strayClose = lower.indexOf("</think>");
      if (strayClose !== -1 && (start === -1 || strayClose < start) && !released) {
        // Reasoning without an opening tag: discard everything before the close tag.
        buffer = buffer.slice(strayClose + "</think>".length);
        released = true;
        continue;
      }
      if (start !== -1) {
        emitted += buffer.slice(0, start);
        buffer = buffer.slice(start + "<think>".length);
        inThink = true;
        released = true;
        continue;
      }
      if (!released) return emitted;
      const hold = Math.max(partialTagLength(buffer, "<think>"), partialTagLength(buffer, "</think>"));
      emitted += buffer.slice(0, buffer.length - hold);
      buffer = buffer.slice(buffer.length - hold);
      return emitted;
    }
  }

  function flush() {
    const rest = inThink ? "" : buffer;
    buffer = "";
    return rest;
  }

  return { push, flush };
}

/** Assistant text from an OpenAI-style choice. Never returns reasoning / reasoning_content. */
function contentFromChoice(choice) {
  if (!choice) return "";
  const content = choice.message?.content ?? choice.text;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((p) => p && (!p.type || p.type === "text" || p.type === "output_text") && typeof p.text === "string")
      .map((p) => p.text)
      .join("");
  }
  return "";
}

// ---------------------------------------------------------------------------
// JSON output contract
// ---------------------------------------------------------------------------

/** Parses {"state_update":{…},"reply":"…"}; tolerates code fences and text around the object. */
function parseCoachJson(text) {
  const raw = String(text ?? "").replace(/```(?:json)?/gi, "");
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1));
    if (!parsed || typeof parsed.reply !== "string" || !parsed.reply.trim()) return null;
    return {
      reply: parsed.reply.trim(),
      stateUpdate: parsed.state_update && typeof parsed.state_update === "object" ? parsed.state_update : null,
    };
  } catch {
    return null;
  }
}

/** Salvages a user-facing question from reasoning-shaped text. */
function fallbackExtractReply(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return "";

  const replyField = raw.match(/"reply"\s*:\s*"((?:[^"\\]|\\.)+)"/);
  if (replyField) {
    try {
      return JSON.parse(`"${replyField[1]}"`).trim();
    } catch {
      // fall through
    }
  }

  const quoted = [...raw.matchAll(/["“]([^"“”]{8,400}\?)["”]/g)].map((m) => m[1].trim());
  if (quoted.length) return quoted[quoted.length - 1];

  const sentences = raw.match(/[^.!?\n]+[.!?]+/g)?.map((s) => s.trim()).filter(Boolean) ?? [raw];
  const clean = sentences.filter((s) => !isMetaText(s));
  const lastQuestion = clean.map((s, i) => [s, i]).filter(([s]) => s.endsWith("?")).pop();
  if (lastQuestion) {
    const i = lastQuestion[1];
    return clean.slice(Math.max(0, i - 1), i + 1).join(" ");
  }
  return clean.slice(-2).join(" ");
}

// ---------------------------------------------------------------------------
// Meta / third-person guard
// ---------------------------------------------------------------------------

const META_PATTERN =
  /We need to|The user|Phase (One|Two|Three|1|2|3)\b|Let's ask|\binstruction|system prompt|\bstate_update\b|Reflective Handshake|Step 1\.\d/i;
// Goal ladders in later phases legitimately say "Step 1" and "next step", so these only count during intake.
const INTAKE_ONLY_PATTERN = /\bStep \d|next step/i;
const THIRD_PERSON_PATTERN = /\b(the user|the client|user's|the coachee)\b/i;
/** Simon regression: goals / shared goals before handshake confirmation. */
const EARLY_GOAL_PATTERN =
  /\bshared goal\b|\bgoal when giving (?:the )?feedback\b|\bfeedback goal\b|\btarget outcome\b|\bmicro-?goal\b|\bladder of (?:at most )?\d*\s*steps\b|\bwhat would (?:a )?successful resolution\b|\bwhat(?:'s| is) (?:our |the )?(?:shared )?goal\b|\bwant to achieve (?:this|the) week\b|\bpinned a clear (?:deadline|goal)\b|\byour goal for this week\b|\bclear deadline\b.{0,40}\beach (?:day|afternoon)\b|\bsolid (?:target|goal)\b|\bgoal for this week\b/i;
/** Simon 21 Nov voice: re-interviewing feelings after coping is known. Reinforcement ("still feel the same?") is allowed. */
const FEELING_REASK_PATTERN =
  /\b(?:how (?:are|do|did|does) you feel\b|how (?:did|does) (?:that|this|it) (?:feel|make you feel)\b|what (?:emotion|feeling)s?\b|where (?:in your body|do you feel)\b|how did you feel about\b|what(?:'s| is) (?:coming up |showing up )?(?:for you )?emotionally\b|notice (?:in )?your body\b|in your body when\b|what(?:'s| is) (?:happening )?in your body\b)/i;
const FEELING_REINFORCE_OK =
  /\b(?:still feel|feel the same|same (?:about|way)|feel(?:ing)? (?:the )?same)\b/i;
const FEELING_DISCLOSED_RE =
  /\b(feel(?:ing|s)?|foggy|exhausted|guilt|shame|paralyz|anxious|anxiety|dread|crushing|heavy|furious|defeated|stuck|overwhelm)\b/i;
/** Simon Dec 2: horizontal surface-thought re-ask once a hot thought is already known. */
const THOUGHT_POP_REASK_RE =
  /\b(?:what(?:'s| is)|whats)\s+(?:the\s+)?(?:first\s+)?(?:thing|thought)\s+(?:that\s+)?(?:pops?|comes?|goes?)\s+(?:into|through|to)\s+(?:your\s+)?(?:mind|head)\b|\bpops?\s+into\s+your\s+(?:mind|head)\b|\bgoes?\s+through\s+your\s+mind\b|\bcomes?\s+to\s+(?:your\s+)?mind\b|\bwhat goes through your head\b/i;
/** Soft Groq/dummy reset mid Phase One map (Louise Dec 2: "starting fresh" after "Seven"). */
const MIDMAP_RESET_RE =
  /\bstarting fresh\b|\bmain thing you(?:'d| would) like to focus on\b|\bstory behind that (?:choice|number)\b|\bpicking a number\b|\bwhat(?:'s| is) (?:the main thing |on your mind )?(?:you(?:'d| would) like to focus on|right now|today)\b/i;

const PRE_GOAL_PROTOCOL = new Set([
  PROTOCOL_STATES.SCENARIO_EXTRACTION,
  PROTOCOL_STATES.MAP_CORE_COMPONENTS,
  PROTOCOL_STATES.FORMULATION_SUMMARY_CONFIRMATION,
]);

/** Hidden app tags are not shown to the user, so they are excluded from guard checks. */
function stripHiddenTags(text) {
  return String(text ?? "")
    .replace(/\[\[(PROGRESS|WORKBOOK)\]\][\s\S]*?\[\[\/\1\]\]/gi, "")
    .replace(/\[\[(PROGRESS|WORKBOOK)\]\][\s\S]*$/i, "")
    .trim();
}

function isMetaText(text, opts = {}) {
  const visible = stripHiddenTags(text);
  if (META_PATTERN.test(visible) || THIRD_PERSON_PATTERN.test(visible)) return true;
  return !!opts.phaseOne && INTAKE_ONLY_PATTERN.test(visible);
}

function isPreGoalTurn(opts = {}) {
  if (opts.phaseOne) return true;
  if (opts.protocolState && PRE_GOAL_PROTOCOL.has(opts.protocolState)) return true;
  return false;
}

const SUMMARY_VERIFY_RE =
  /\b(does (this|that)|fit|capture|sound(?:s)? (right|accurate|fair)|have i (got|heard)|is that (right|fair|accurate|how)|am i (hearing|getting)|does that (match|describe)|match what you(?:'re| are) seeing|accurately capture your situation)\b/i;
const SUMMARY_EXPLORATORY_RE =
  /\bwhat (happens|feels|makes|do you|would|part|usually|felt|evidence|specific)|how (do|does|did) you|what(?:'s| is) (one|the most|most|the first)|what(?:'s| is) the first thing\b/i;
/** Evidence / HCPR / reopen probes that must not appear after Handshake YES. */
const PHASE_TWO_PROBE_RE =
  /\bwhat evidence\b|\bevidence (?:do|have) you\b|\bwhat (?:specific )?part\b|\bwhat makes (?:it|that)\b|\bprove\b|\bchallenge that\b|\bversus just\b|\bkeep(?:s|ing)? you feeling\b/i;
const STRENGTH_ASK_RE = /0\s*(to|-|–)\s*100|how strongly|out of 100|per\s?cent|%\b/i;

/** True when the coach just offered a Reflective Handshake (map + verify), not a mid-map probe. */
function isHandshakeOffer(text) {
  const t = String(text ?? "").trim();
  if (t.length < 80 || !SUMMARY_VERIFY_RE.test(t)) return false;
  return /\b(thought|belief|rule|when you|trigger|scroll|laptop|panic|dread|strength|conviction|cycle|loop|map|hearing|respond)\b/i.test(
    t,
  );
}

/** Last interrogative sentence in a coach reply (for repeat detection). */
function extractLastQuestion(text) {
  const matches = String(text ?? "").match(/[^.!?\n]*\?/g);
  if (!matches || !matches.length) return "";
  return matches[matches.length - 1].trim();
}

function normalizeQuestion(q) {
  return String(q || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** True when the new question is the same or a close rephrase of the previous one. */
function isRepeatQuestion(currentReply, previousAssistantReply) {
  const cur = normalizeQuestion(extractLastQuestion(currentReply));
  const prev = normalizeQuestion(extractLastQuestion(previousAssistantReply));
  if (!cur || !prev || cur.length < 12 || prev.length < 12) return false;
  if (cur === prev) return true;
  if (cur.includes(prev) || prev.includes(cur)) return true;
  const a = new Set(cur.split(" ").filter((w) => w.length > 2));
  const b = new Set(prev.split(" ").filter((w) => w.length > 2));
  if (a.size < 3 || b.size < 3) return false;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter += 1;
  const union = a.size + b.size - inter;
  return union > 0 && inter / union >= 0.72;
}

/** Why a reply should be rejected, or null when it is fine to show. */
function rejectReason(reply, opts = {}) {
  const visible = stripHiddenTags(reply);
  if (!visible) return "empty";
  if (isMetaText(visible, opts)) return "meta";
  if (opts.phaseOne && opts.element !== "summary" && !visible.includes("?")) return "no_question";
  if (isPreGoalTurn(opts) && EARLY_GOAL_PATTERN.test(visible)) return "early_goal";
  if ((visible.match(/\?/g) || []).length > 1) return "multi_question";
  // Same question as last assistant turn (rephrase counts).
  if (opts.previousAssistantReply && isRepeatQuestion(visible, opts.previousAssistantReply)) {
    return "repeat_question";
  }
  // Reflective Handshake: must summarise + verify — never re-probe (Simon Turn 7 delay).
  if (opts.phaseOne && opts.element === "summary") {
    if (!SUMMARY_VERIFY_RE.test(visible)) {
      return "summary_not_handshake";
    }
  }
  // After handshake YES: must propose/lock a Goal — ban evidence / exploratory reopen (Simon Turn 10).
  if (
    opts.protocolState === PROTOCOL_STATES.GOAL_SETTING ||
    opts.protocolState === PROTOCOL_STATES.MICRO_STEPPING_AND_CONFIDENCE_CHECK
  ) {
    const lockedGoal =
      /\b(goal|objective|step\s*1|lock(?:ing|ed)?|comfortable (?:with|locking))\b/i.test(visible);
    if (
      !lockedGoal &&
      (SUMMARY_EXPLORATORY_RE.test(visible) || PHASE_TWO_PROBE_RE.test(visible) || /\?/.test(visible))
    ) {
      return "phase_two_still_probing";
    }
  }
  // Strength turn must ask 0–100 — not another exploratory probe.
  if (opts.phaseOne && opts.element === "strength" && !STRENGTH_ASK_RE.test(visible)) {
    return "strength_not_asked";
  }
  // Response Strength turn must ask 0–10 intensity.
  if (
    opts.phaseOne &&
    opts.element === "responseStrength" &&
    !/\b(0\s*(to|-|–)\s*10|out of\s*10|\/\s*10|how intense)\b/i.test(visible)
  ) {
    return "response_strength_not_asked";
  }
  // Never re-ask name once they already gave one.
  if (opts.nameKnown && /\bwhat should i call you\b|\bwhat(?:'s| is) your name\b/i.test(visible)) {
    return "name_reask";
  }
  // Simon Dec 2: once a hot thought is known, ban horizontal "what pops into your mind" re-asks.
  if (
    opts.phaseOne &&
    opts.triggerKnown &&
    opts.element !== "trigger" &&
    THOUGHT_POP_REASK_RE.test(visible)
  ) {
    return "thought_pop_reask";
  }
  // Mid-map soft resets from dummy/Groq ("starting fresh", "story behind that number").
  if (
    opts.phaseOne &&
    opts.element &&
    opts.element !== "situation" &&
    MIDMAP_RESET_RE.test(visible)
  ) {
    return "midmap_reset";
  }
  // Feelings already captured — ban a fresh feeling/body interview (except when asking coping, or brief reinforcement).
  if (
    opts.feelingsKnown &&
    opts.phaseOne &&
    opts.element !== "coping" &&
    opts.element !== "summary" &&
    FEELING_REASK_PATTERN.test(visible) &&
    !FEELING_REINFORCE_OK.test(visible)
  ) {
    return "feeling_reask";
  }
  // Stock invented scenarios the 14B sometimes invents mid-journey.
  if (/\b(?:10k|5k|half[- ]?marathon|race tomorrow)\b/i.test(visible)) return "invented_scenario";
  // Phase One: ban inventing tactics / role-reversals the user did not raise (Simon's eval case → "let him lead").
  if (
    opts.phaseOne &&
    opts.element !== "summary" &&
    /\blet (?:him|her|them|(?:the )?(?:staff|employee|person|colleague|team member))\b.{0,60}\blead\b|\blead the (?:conversation|meeting|discussion|review|evaluation)\b|\bstep back and let\b|\bif you (?:just )?(?:gave|handed|passed) (?:him|her|them) (?:the )?(?:lead|control)\b/i.test(
      visible,
    )
  ) {
    return "invented_tactic";
  }
  // Phase Two+: after a plan exists, do not interrogate for "first step" without writing the lock.
  const phaseTwoLock =
    opts.protocolState === PROTOCOL_STATES.GOAL_SETTING ||
    opts.protocolState === PROTOCOL_STATES.MICRO_STEPPING_AND_CONFIDENCE_CHECK ||
    opts.protocolState === PROTOCOL_STATES.PHASE_2_GATE_LOCKED;
  if (phaseTwoLock) {
    const reaskLocked =
      /\bwhat(?:'s| is) the first (?:concrete )?step\b/i.test(visible) ||
      /\bwhat(?:'s| is) the most (?:important|pressing) thing\b/i.test(visible) ||
      /\bwhat feels most (?:pressing|important)\b/i.test(visible);
    const wroteLock =
      /\bStep\s*[1-5]\b/i.test(visible) ||
      /\b(?:locked|locking) (?:in|the|your)\b/i.test(visible) ||
      /\b(?:short-term )?objective\b/i.test(visible) ||
      /\b(?:comfortable (?:with|locking)|lock that (?:as )?(?:the )?goal)\b/i.test(visible);
    if (reaskLocked && !wroteLock) return "reask_locked_step";
  }
  const voiceReject = naturalVoiceRejectReason(visible);
  if (voiceReject) return voiceReject;
  return null;
}

// ---------------------------------------------------------------------------
// Phase One state (tracked in code, not by the model)
// ---------------------------------------------------------------------------

const ELEMENT_FOCUS_PATTERNS = {
  situation: /what happened|describe|tell me (more )?about (the|a|one) (situation|moment|time)/i,
  trigger: /trigger|sets? (it|this) off|right before|spike|in the moment|first thought|pops up/i,
  rule: /\bif\b.{0,40}\bthen\b|(?:\ban? |\bthe |\byour )rule\b|assumption you|inner rule/i,
  belief: /what would (that )?(mean|happen|say)|fear (it|that) (would|says)|deeper (fear|worry|belief)|not good enough|belief (that|behind|driving)/i,
  // Belief Strength 0–100 — check after Response Strength so "0 to 10" is not mistaken for belief.
  strength: /how strongly|0\s*(to|-|–)\s*100|out of 100|belief strength|per ?cent/i,
  responseStrength:
    /how intense|response strength|wave of (?:dread|panic|anxiety)|0\s*(to|-|–)\s*10\b|out of 10|\/\s*10\b|distress (?:feel|rating|level)/i,
  coping: /body|feel in your|what (emotion|feeling)|where do you feel|what do you (do|tend to do)|avoid|cope|scroll|phone/i,
};

const REPEAT_COMPLAINT_RE =
  /\b(asked (this|that|the same|this question)|quite a few times|keep asking|already (told|said|answered|asked)|same question|repeating)\b/i;

function detectAskedElement(assistantText) {
  const text = String(assistantText ?? "");
  // Handshake verify beats incidental "triggers" wording inside a summary.
  if (isHandshakeOffer(text)) return "summary";
  // Compound "rule or belief" from the LoRA — treat as belief so we don't re-fill rule forever.
  if (/\brule\b.{0,20}\bbelief\b|\bbelief\b.{0,20}\brule\b/i.test(text)) {
    if (ELEMENT_FOCUS_PATTERNS.strength.test(text)) return "strength";
    return "belief";
  }
  // Ratings before open probes; Response Strength (0–10) before Belief Strength (0–100).
  for (const el of ["responseStrength", "strength", "coping", "trigger", "belief", "rule", "situation"]) {
    if (ELEMENT_FOCUS_PATTERNS[el].test(text)) return el;
  }
  return null;
}

/** Spoken digits from voice dictation ("nine", "seventy") → number string. */
const WORD_NUM_0_100 = {
  zero: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  ten: "10",
  eleven: "11",
  twelve: "12",
  thirteen: "13",
  fourteen: "14",
  fifteen: "15",
  sixteen: "16",
  seventeen: "17",
  eighteen: "18",
  nineteen: "19",
  twenty: "20",
  thirty: "30",
  forty: "40",
  fifty: "50",
  sixty: "60",
  seventy: "70",
  eighty: "80",
  ninety: "90",
  hundred: "100",
};

function normalizeSpokenNumbers(text) {
  let t = String(text ?? "");
  // "seventy five" / "seventy-five" → 75
  t = t.replace(
    /\b(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[\s-]+)(one|two|three|four|five|six|seven|eight|nine)\b/gi,
    (_, tens, ones) => String(Number(WORD_NUM_0_100[tens.toLowerCase()]) + Number(WORD_NUM_0_100[ones.toLowerCase()])),
  );
  t = t.replace(
    /\b(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred)\b/gi,
    (m) => WORD_NUM_0_100[m.toLowerCase()] ?? m,
  );
  return t;
}

/** True for short rating replies: "Seven.", "7", "70%", "about 80". */
function isBareRatingAnswer(text) {
  const t = normalizeSpokenNumbers(String(text ?? "").trim());
  if (!t) return false;
  return /^(?:about|around|roughly|maybe|nearly|like|id say|i'd say|i would say)?\s*(100|[1-9]?\d|10|[0-9])\s*%?\s*[.!]?\s*$/i.test(
    t,
  );
}

function parseStrength(text) {
  const t = normalizeSpokenNumbers(String(text ?? "").trim());
  if (!t) return null;
  // Explicit marker — always trusted (any length).
  // No trailing \b after "%": word-boundary fails at end of "70%" (Louise Dec 2 loop).
  const explicit = t.match(/\b(100|[1-9]?\d)\s*(?:%|percent\b|per cent\b|\/\s*100\b|out of 100\b)/i);
  if (explicit) return Number(explicit[1]);
  // Count nouns with bare numbers — "3 clients" is not a belief rating.
  if (/\b(clients?|hours?|days?|people|weeks?|months?|emails?|tasks?)\b/i.test(t)) return null;
  // Range answers: "85 or 90", "70-80" — prefer the last / higher end (often "right now").
  const range = t.match(/\b(100|[1-9]?\d)\s*(?:or|-|–|to)\s*(100|[1-9]?\d)\b/i);
  if (range) return Math.max(Number(range[1]), Number(range[2]));
  // Cued ratings in longer answers (Simon): "feels like a 100", "easily an 85", "I'd put it at 70".
  const cues = [
    ...t.matchAll(
      /\b(?:feels?(?:\s+like)?(?:\s+an?)?|easily(?:\s+an?)?|around|about|roughly|maybe|nearly|say|at|it's|its|is|like(?:\s+an?)?)\s+(?:an?\s+)?(100|[1-9]?\d)\b/gi,
    ),
  ];
  if (cues.length) return Number(cues[cues.length - 1][1]);
  // Short rating answers only: "80", "about 80", "I'd say 70".
  if (t.split(/\s+/).length > 8) return null;
  const soft = t.match(/^(?:about|around|roughly|maybe|nearly|like|id say|i'd say|i would say)?\s*(100|[1-9]?\d)\s*%?\s*[.!]?\s*$/i);
  if (soft) return Number(soft[1]);
  const about = t.match(/\b(?:about|around|roughly|maybe|nearly|say)\s+(100|[1-9]?\d)\b/i);
  if (about) return Number(about[1]);
  return null;
}

/** Response Strength / distress intensity on 0–10 (Simon Dual-Pillar). */
function parseResponseStrength(text) {
  const t = normalizeSpokenNumbers(String(text ?? "").trim());
  if (!t) return null;
  const slash = t.match(/\b(10|[0-9])\s*(?:\/\s*10|out of\s*10)\b/i);
  if (slash) return Number(slash[1]);
  const ofTen = t.match(/\b(10|[0-9])\s*(?:out of ten)\b/i);
  if (ofTen) return Number(ofTen[1]);
  if (/\b(clients?|hours?|days?|people|weeks?|months?|emails?|tasks?)\b/i.test(t)) return null;
  // Prefer explicit 0–10 cues; avoid grabbing belief % like 85/100.
  if (/\b(?:0\s*(?:to|-|–)\s*100|\/\s*100|out of 100|percent|per cent|%)\b/i.test(t) && !/\bout of\s*10\b|\b\/\s*10\b/i.test(t)) {
    return null;
  }
  const cued = t.match(
    /\b(?:easily|about|around|roughly|maybe|nearly|like|feels?(?:\s+like)?|it's|its|is|at)\s+(?:an?\s+)?(10|[0-9])\b/i,
  );
  if (cued) return Number(cued[1]);
  if (t.split(/\s+/).length > 12) return null;
  const soft = t.match(/^(?:about|around|roughly|maybe|nearly|like|id say|i'd say|i would say)?\s*(10|[0-9])\s*[.!]?\s*$/i);
  if (soft) return Number(soft[1]);
  return null;
}

function cleanCaptured(captured) {
  const out = {};
  if (!captured || typeof captured !== "object") return out;
  for (const el of PHASE_ONE_ELEMENTS) {
    const v = captured[el];
    if (el === "strength") {
      const n = typeof v === "number" ? v : parseStrength(v);
      if (Number.isFinite(n) && n >= 0 && n <= 100) out.strength = n;
    } else if (el === "responseStrength") {
      const n = typeof v === "number" ? v : parseResponseStrength(v);
      if (Number.isFinite(n) && n >= 0 && n <= 10) out.responseStrength = n;
    } else if (typeof v === "string" && v.trim()) {
      out[el] = v.trim().slice(0, 300);
    }
  }
  return out;
}

function hasHotThought(captured = {}) {
  return !!(
    (typeof captured.trigger === "string" && captured.trigger.trim()) ||
    (typeof captured.rule === "string" && captured.rule.trim()) ||
    (typeof captured.belief === "string" && captured.belief.trim())
  );
}

/** Strip hello / name intros so they never become the "When you …" situation slot. */
function stripRapportPrefix(text) {
  return String(text || "")
    .replace(/^\s*(hi|hello|hey|hiya)[,!.\s-]*/i, "")
    .replace(/^\s*(you can call me|call me|my name is|i'm|i am)\s+[\w'-]+[,!.\s-]*/i, "")
    .trim();
}

/** Short situation snippet from an opening dump — stop before ratings / help-asks. */
function extractSituationSnippet(text) {
  const cleaned = stripRapportPrefix(text);
  if (!cleaned) return "";
  const cut = cleaned.split(
    /\b\d{1,3}\s*%|\b\d{1,2}\s*\/\s*10\b|\bconviction\b|\bresponse strength\b|\bcan you help\b/i,
  )[0];
  return (cut || cleaned).trim().slice(0, 180);
}

function normSlot(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);
}

/** True when situation / thought / coping are real separate map pieces — not one pasted dump. */
function slotsAreDistinct(captured = {}) {
  const s = normSlot(captured.situation);
  const t = normSlot(captured.rule || captured.belief || captured.trigger);
  const c = normSlot(captured.coping);
  if (!s || !t || !c) return false;
  if (s === t || s === c || t === c) return false;
  // Same opening blob reused across slots (Lou Dec 4 regression).
  if (s.length >= 50 && t.length >= 50 && (s.includes(t.slice(0, 48)) || t.includes(s.slice(0, 48)))) {
    return false;
  }
  if (s.length >= 50 && c.length >= 50 && (s.includes(c.slice(0, 48)) || c.includes(s.slice(0, 48)))) {
    return false;
  }
  return true;
}

/**
 * Reflective Handshake only after Dual-Pillar structure is in place:
 * situation + hot thought + Downward Arrow (rule) + coping + Belief Strength,
 * with distinct slots (never one opening dump pasted into every field).
 */
function isHandshakeMapReady(captured = {}) {
  return !!(
    typeof captured.situation === "string" &&
    captured.situation.trim() &&
    typeof captured.trigger === "string" &&
    captured.trigger.trim() &&
    typeof captured.rule === "string" &&
    captured.rule.trim() &&
    typeof captured.strength === "number" &&
    captured.strength >= 0 &&
    typeof captured.coping === "string" &&
    captured.coping.trim() &&
    slotsAreDistinct(captured)
  );
}

function nextMissingElement(captured) {
  if (isHandshakeMapReady(captured)) return "summary";
  const missing = PHASE_ONE_ELEMENTS.find((el) => captured[el] === undefined);
  if (missing) return missing;
  // Every slot has text but it is not a real Dual-Pillar map yet — keep mapping vertically.
  return "rule";
}

/** Explicit Reflective Handshake confirmation (summary was just offered). */
const HANDSHAKE_CONFIRM_RE =
  /^\s*(yes|yeah|yep|yup|correct|exactly|right|true|sure|ok|okay|agreed|absolutely)\b|\b(mostly|pretty much|more or less|basically|largely)\s+(yes|yeah|yep|right|correct)\b|\b(yes|yeah|yep)\s*,?\s*(mostly|pretty much)?\b|\b(yes|yeah|yep)\b.{0,40}\b(does|it does|that's right|that is right|exactly|capture|sound|fit|move on)\b|\b(that's right|that is right|sounds right|you've got it|spot on|that's it|that captures|that describes|that works|move on)\b/i;

/** Binary gate 0 — map does not fit (Simon Dec 2 weekly: verification reject → clarify, don't reopen Phase One probes). */
const HANDSHAKE_REJECT_RE =
  /\b(not quite|not really|nope|missing|wrong|incorrect|doesn't fit|does not fit|not accurate|doesn't capture|does not capture)\b|^\s*no\b/i;

function isHandshakeReject(text) {
  const t = String(text ?? "").trim();
  if (!t) return false;
  // Prefer confirm when both signals appear ("yes but not quite the scroll part" stays reject).
  if (HANDSHAKE_REJECT_RE.test(t)) return true;
  return false;
}

function isHandshakeConfirm(text) {
  const t = String(text ?? "").trim();
  if (!t || isHandshakeReject(t)) return false;
  return HANDSHAKE_CONFIRM_RE.test(t);
}

/**
 * Advances Phase One state with the user's latest message, then picks the next element to ask.
 * `prior` comes from the last assistant message's stored metadata; if missing, it is rebuilt
 * from the visible history so older threads keep working.
 */
function advancePhaseOneState({ prior, history = [], userMessage = "", presentingChallenge = null }) {
  let captured = cleanCaptured(prior?.captured);
  let asking = typeof prior?.asking === "string" ? prior.asking : null;

  const record = (el, answerText) => {
    const text = String(answerText ?? "").trim();
    if (!el || !text || captured[el] !== undefined) return;
    if (el === "strength") {
      const n = parseStrength(text);
      if (n !== null) captured.strength = n;
    } else if (el === "responseStrength") {
      const n = parseResponseStrength(text);
      if (n !== null) captured.responseStrength = n;
    } else {
      captured[el] = text.slice(0, 300);
    }
  };

  if (!prior) {
    // Pair each earlier coach question with the user's next message.
    asking = null;
    for (const m of history) {
      if (m.role === "assistant") asking = detectAskedElement(m.content);
      else if (m.role === "user" && asking) {
        record(asking, m.content);
        asking = null;
      }
    }
  }

  const answer = String(userMessage ?? "").trim();
  if (presentingChallenge && captured.situation === undefined) {
    captured.situation = String(presentingChallenge).slice(0, 300);
  }

  const lastAssistantContent =
    [...(history || [])]
      .reverse()
      .find((m) => m && m.role === "assistant" && typeof m.content === "string")?.content || "";

  // Binary Handshake gate (Simon Dec 2 weekly): 1 = lock Phase Two; 0 = one clarify ask, stay on map.
  // Trust previous coach reply shape, not only sticky `asking` (model often offers map+verify while metadata lags).
  if (asking === "summary" || isHandshakeOffer(lastAssistantContent)) {
    if (isHandshakeConfirm(answer)) {
      captured = cleanCaptured(captured);
      return { captured, asking: "summary", handshakeConfirmed: true };
    }
    if (isHandshakeReject(answer)) {
      captured = cleanCaptured(captured);
      return { captured, asking: "summary", handshakeClarify: true };
    }
  }

  // User called out a re-ask — do not store the complaint as the answer; skip ahead.
  if (asking && asking !== "summary" && REPEAT_COMPLAINT_RE.test(answer)) {
    if (captured[asking] === undefined) {
      captured[asking] = "(already covered — user asked not to repeat)";
    }
    captured = cleanCaptured(captured);
    // Only jump to Handshake when Dual-Pillar structure is actually ready — not on raw fill count.
    return { captured, asking: nextMissingElement(captured) };
  }

  // Bare "Seven" / "7" / "70%" while asking rule/belief must not overwrite the cognitive slot.
  if ((asking === "rule" || asking === "belief") && isBareRatingAnswer(answer)) {
    if (captured.responseStrength === undefined) {
      const rs = parseResponseStrength(answer);
      if (rs !== null) captured.responseStrength = rs;
    } else if (captured.strength === undefined && parseStrength(answer) !== null) {
      const n = parseStrength(answer);
      // Only treat as Belief Strength when clearly 0–100 styled (%, or >= 10 while RS already set).
      if (n !== null && (/%|percent|per cent/i.test(answer) || n >= 10)) {
        captured.strength = n;
      }
    }
    captured = cleanCaptured(captured);
    return { captured, asking: nextMissingElement(captured) === "summary" ? "summary" : asking };
  }

  // Opening dump: capture a clean situation snippet only — do not paste the whole
  // greeting+metrics blob into trigger/coping or jump to Handshake (Lou Dec 4).
  const isEarlyMap =
    !asking || asking === "situation" || Object.keys(captured).length === 0;
  if (isEarlyMap && captured.situation === undefined && answer.split(/\s+/).length >= 8) {
    const snippet = extractSituationSnippet(answer);
    if (snippet) captured.situation = snippet;
  }

  record(asking, answer);
  if (captured.situation === undefined && answer.split(/\s+/).length >= 12) {
    captured.situation = extractSituationSnippet(answer) || answer.slice(0, 180);
  }
  // Rich trigger answers often already include body + coping (Tim/Simon eval case).
  // Never auto-copy the same opening dump into coping while still on situation.
  if (
    asking === "trigger" &&
    captured.coping === undefined &&
    /\b(chest|stomach|breath|tight|knot|dread|panic|scroll|phone|laptop|avoid|shut)\b/i.test(answer)
  ) {
    const copingText = extractSituationSnippet(answer) || answer.slice(0, 180);
    if (normSlot(copingText) !== normSlot(captured.situation)) {
      captured.coping = copingText;
    }
  }
  // Mid-map only: vacuum Response / Belief Strength from richer answers — not from the first dump.
  if (!isEarlyMap) {
    if (captured.responseStrength === undefined) {
      const rs = parseResponseStrength(answer);
      if (rs !== null && /\b(panic|dread|intense|distress|anxiety|\/\s*10|out of\s*10)\b/i.test(answer)) {
        captured.responseStrength = rs;
      }
    }
    if (captured.strength === undefined) {
      const n = parseStrength(answer);
      if (
        n !== null &&
        /\b(conviction|believe|belief|percent|per cent|%|\/\s*100|out of 100|undeniable)\b/i.test(answer)
      ) {
        captured.strength = n;
      }
    }
  }

  captured = cleanCaptured(captured);
  return { captured, asking: nextMissingElement(captured) };
}

/** Drop model slot fills that are just the opening dump pasted again (Lou Dec 4). */
function sanitizeModelCaptured(fromModel, codeCaptured) {
  const out = { ...fromModel };
  const situation = String(codeCaptured.situation || out.situation || "");
  const sitNorm = normSlot(situation);
  for (const key of ["trigger", "rule", "belief", "coping"]) {
    if (codeCaptured[key] !== undefined) continue;
    const slot = out[key];
    if (typeof slot !== "string" || !sitNorm) continue;
    const slotNorm = normSlot(slot);
    if (
      !slotNorm ||
      slotNorm === sitNorm ||
      (sitNorm.length >= 40 && slotNorm.includes(sitNorm.slice(0, 48))) ||
      (slotNorm.length >= 40 && sitNorm.includes(slotNorm.slice(0, 48)))
    ) {
      delete out[key];
    }
  }
  // First map turn: never vacuum Belief/Response Strength from model inventing a full map.
  const codeFilled = Object.keys(codeCaptured).filter((k) => codeCaptured[k] !== undefined).length;
  if (codeFilled <= 1 && !codeCaptured.rule && !codeCaptured.trigger) {
    delete out.strength;
    delete out.responseStrength;
  }
  return out;
}

/** Merges model-extracted elements into the code state without overwriting what code captured. */
function mergeStateUpdate(state, stateUpdate) {
  const codeCaptured = cleanCaptured(state?.captured);
  const fromModel = sanitizeModelCaptured(cleanCaptured(stateUpdate?.captured), codeCaptured);
  const captured = { ...fromModel, ...codeCaptured };
  // Recompute asking from merged capture so a sticky element cannot linger after fill.
  const asking = nextMissingElement(captured);
  const out = {
    captured,
    asking: state?.asking === "summary" || state?.handshakeConfirmed ? "summary" : asking,
  };
  // Preserve binary Handshake gate flags — stripping them left the client stuck re-offering summary.
  if (state?.handshakeConfirmed) out.handshakeConfirmed = true;
  if (state?.handshakeClarify) out.handshakeClarify = true;
  return out;
}

/** Phase One intake turns (map + Reflective Handshake summary) use the JSON contract. */
function isPhaseOneIntake(journeyContext, possibleCrisisLanguage) {
  if (possibleCrisisLanguage || !journeyContext || typeof journeyContext !== "object") return false;
  if ((journeyContext.platformPhase ?? 1) !== 1) return false;
  // Stay in intake through step 3 (summary/handshake). Only exit after explicit confirmation.
  if (journeyContext.phaseOneConfirmed) return false;
  if (journeyContext.sustainabilityPivotActive || journeyContext.architecturalBacktrackActive) return false;
  if (journeyContext.isResuming && journeyContext.activeMicroGoal) return false;
  return true;
}

const ELEMENT_ASK = {
  situation: "one concrete recent situation: what happened, who was there, when",
  trigger: "the first thought or image that shows up in that moment (before digging into deep rules)",
  coping:
    "how they are responding — emotion/body and what they do or avoid next (e.g. phone, scrolling) — Response Engine before cognitive rules",
  responseStrength:
    "Response Strength: how intense that physical/emotional wave feels in the moment, from 0 to 10",
  rule: "Downward Arrow (vertical): if that hot thought were true, what are they afraid that would mean about them — not a new surface thought",
  belief: "only if still thin: the self-evaluation underneath in their words — keep probing meaning, never re-ask what pops into their head",
  strength: "Belief Strength: how strongly they believe that thought/rule right now, from 0 to 100",
  summary:
    "Reflective Handshake: situation → thought/rule → Belief Strength → somatic/response → Response Strength → coping, then ask if it fits",
};

function buildHandshakeDraft(captured = {}) {
  const thought = captured.rule || captured.belief || captured.trigger;
  const situation =
    extractSituationSnippet(captured.situation || "") ||
    stripRapportPrefix(captured.situation || "") ||
    "that moment";
  const copingClean = stripRapportPrefix(captured.coping || "").slice(0, 120);
  // Refuse the Lou-style garbage draft when slots are still the same pasted dump.
  if (!slotsAreDistinct({ ...captured, situation, coping: copingClean || captured.coping })) {
    const bits = [];
    if (situation && situation !== "that moment") bits.push(`the situation is ${situation}`);
    if (thought) bits.push(`the thought that shows up is "${String(thought).slice(0, 120)}"`);
    if (copingClean) bits.push(`you respond by ${copingClean}`);
    if (typeof captured.responseStrength === "number") {
      bits.push(`that reaction hits around ${captured.responseStrength}/10`);
    }
    if (typeof captured.strength === "number" && captured.strength >= 10) {
      bits.push(`you rate that belief around ${captured.strength}/100`);
    }
    if (!bits.length) return "I've been mapping what you shared about this problem.";
    return `Here's what I'm hearing: ${bits.join("; ")}.`;
  }
  if (thought && (copingClean || captured.responseStrength != null || captured.strength != null)) {
    const beliefBit =
      typeof captured.strength === "number" && captured.strength >= 10
        ? ` with ${captured.strength}% conviction`
        : "";
    const responseBit =
      typeof captured.responseStrength === "number"
        ? ` with a response strength of ${captured.responseStrength}/10`
        : "";
    const copingBit = copingClean ? `, and ${copingClean} becomes your way to escape that panic` : "";
    const somaHint = copingClean ? "that reaction" : "intense distress";
    return `When you ${String(situation).slice(0, 120)}, your mind tells you ${String(thought).slice(0, 160)}${beliefBit}. That triggers ${somaHint}${responseBit}${copingBit}.`;
  }
  const bits = [];
  if (captured.situation) bits.push(`the situation is ${captured.situation}`);
  if (captured.trigger) bits.push(`the thought that shows up is "${captured.trigger}"`);
  if (captured.coping) bits.push(`you respond by ${captured.coping}`);
  if (typeof captured.responseStrength === "number") {
    bits.push(`that reaction hits around ${captured.responseStrength}/10`);
  }
  if (captured.rule) bits.push(`there's a sense that ${captured.rule}`);
  if (captured.belief) bits.push(`underneath sits "${captured.belief}"`);
  if (typeof captured.strength === "number" && captured.strength >= 10) {
    bits.push(`you rate that belief around ${captured.strength}/100`);
  }
  if (!bits.length) return "I've been mapping what you shared about this problem.";
  return `Here's what I'm hearing: ${bits.join("; ")}.`;
}

/** Appended to the system prompt on Phase One intake turns. */
function phaseOneTurnInstruction(state) {
  const captured = state.captured || {};
  const known = Object.entries(captured)
    .map(([k, v]) => `${k}: ${v}`)
    .join("; ");
  const asking = state.asking || "trigger";
  const thoughtKnown = hasHotThought(captured);
  const example =
    asking === "summary"
      ? `${buildHandshakeDraft(captured)} Does this capture how the cycle works for you — yes or no?`
      : asking === "strength"
        ? "On a scale from 0 to 100%, how strongly do you believe that thought when you're sitting with it?"
        : asking === "responseStrength"
          ? "When that panic hits, how intense does that physical wave of dread feel in that exact moment, from 0 to 10?"
          : asking === "coping"
            ? "When that thought shows up, what do you notice in your body, and what do you tend to do next?"
            : asking === "rule" || asking === "belief"
              ? "If that thought were true, what are you afraid that would mean about you?"
              : "When that moment starts, what's the first thought or urge that shows up?";

  const summaryHard =
    asking === "summary"
      ? `
SUMMARY / REFLECTIVE HANDSHAKE (mandatory this turn):
- Your reply MUST map: situation → demanding rule/hot thought (+ Belief Strength %) → somatic/emotional response (+ Response Strength 0–10) → coping escape — in their words.
- End with ONE binary verification question only (e.g. "Does this capture how the cycle works for you — yes or no?").
- HARD BAN: "what happens when…", "what feels most…", "what part of…", "what pops into your mind…", or any new probe about the last message.
- Do NOT open a new topic. Do NOT set a Goal yet — wait for their yes.
- After they confirm, the next turn MUST lock a Goal for this same problem — conceptualisation is finished.`
      : "";

  const antiLoopHard = thoughtKnown
    ? `
ANTI-LOOP / VERTICAL PROBE (mandatory — hot thought already known):
- HARD BAN: do NOT re-ask "what's the first thing that pops into your mind/head" or any close rephrase once a primary automatic thought is identified.
- After an automatic thought is named: go vertical with Downward Arrow ("If that were true, what are you afraid that would mean about you?") before asking Response Strength 0–10 — never solicit a new surface thought.
- Do not chase isolated last-message fragments (conviction %, past launches, relief) as a fresh intake opener.`
    : "";

  return `# This turn
Ask about: ${ELEMENT_ASK[asking] || ELEMENT_ASK.trigger}
Already known (do not ask again): ${known || "nothing yet"}
North Star: enrich the single presenting problem toward Handshake → Goal. Do not chase only the last message; never repeat your previous question.
${summaryHard}${antiLoopHard}

Hard rules for this reply:
- Ask ONLY the element above. Do not ask about rule/belief if the target is trigger, coping, or responseStrength.
- After coping is on the map: ask Downward Arrow / rule next — do NOT jump to Response Strength (0–10) until the demanding rule is named.
- Never re-ask anything listed under Already known, even with different wording.
- In your reflection, reuse at least two of the user's exact concrete nouns (phone, report, scroll, desk, guilt, shame, fog, timer, Instagram) — do not swap them for clinical labels.
- Stay locked on the single presenting problem — do not open a second scenario.
- Exactly one question mark in the whole reply. Never invent races, runs, hobbies, or events the user did not name.
- If coping/feelings/body are already known and you are deepening thoughts or rules/beliefs: do NOT reopen "how do you feel?" — brief "still feel the same?" is OK, then advance.
- Do not jump to core beliefs before situation, thought, emotion/body, and behaviour are on the table.
- If asking about trigger/thought and none is known yet: gather THEIR first thought — once named, never re-ask it; deepen meaning next.
- When Scenario + Hot Thought + Downward Arrow (rule) + Belief Strength + Coping are mapped as distinct slots: deliver Reflective Handshake now — do not keep probing. Never Handshake from one opening dump.
- Never invent a Tim scenario, panic-button framing, stock training story, or workplace facts they did not say.
- HARD BAN: inventing tactics or role-reversals the user did not raise (e.g. "what if you let them lead the conversation", "step back and let them take over"). Stay on the situation they named (e.g. delivering the evaluation / their dread at the file).
- HARD BAN: goals, shared goals, feedback goals, ladders, target outcomes — Reflective Handshake is not done yet.
- If the user volunteers a weekly goal early, briefly park it ("we can lock that after we check the map") and continue the element above — do not affirm or refine the goal yet.

# Output format (required)
Return only one JSON object, no other text:
{"state_update":{"phase":1,"step":"${asking === "summary" ? "1.3" : asking === "situation" ? "1.1" : "1.2"}","captured":{"trigger":"","rule":"","belief":"","strength":null,"coping":""}},"reply":"..."}
Fill "captured" only with what the user has actually said. "reply" is what the user sees: second person, warm, natural, ${asking === "summary" ? "a short Reflective Handshake summary then one verification question" : "1-3 sentences, a brief reflection then exactly one question"}. Never mention phases, steps, the user in the third person, or your plan.
Never end with "What feels most pressing about that for you right now?" or open with "You are noticing something real…".
Example reply: ${example}`;
}

/** Stricter reminder used for the single regeneration attempt. */
const REGENERATE_REMINDER = `# Your last draft was rejected
Write only what the coach says to the user: second person, 1-3 natural sentences, one fresh question.
No reasoning, no phase or step names, no third-person "the user".
Do not use stock lines like "What feels most pressing about that for you right now?" or "You are noticing something real…".
Do not invent tactics or "let them lead" scenarios. Stay on the element this turn asked for.`;

// ---------------------------------------------------------------------------
// Deterministic last-resort replies
// ---------------------------------------------------------------------------

const TEMPLATE_QUESTIONS = {
  situation: "Could you tell me about one recent moment when this happened — what happened, and who was there?",
  trigger: "When that moment starts, what's the first thought or urge that shows up?",
  coping: "When that thought shows up, what do you notice in your body, and what do you tend to do next?",
  responseStrength:
    "When that panic hits, how intense does that physical wave feel in that exact moment, from 0 to 10?",
  rule: "If that thought were true, what are you afraid that would mean about you?",
  belief: "What are you afraid that would say about you, in your own words?",
  strength: "On a scale from 0 to 100%, how strongly do you believe that thought right now?",
  summary: "Does this capture how the cycle works for you — yes or no?",
  handshakeClarify:
    "Which part doesn't fit yet — the trigger, the hot thought, what you do next, or how strong it feels?",
  general: "What feels most important for us to focus on next?",
};

const DOC_ANALYSIS_INSTRUCTION = `# This turn
The user uploaded a document for analysis. Do NOT continue Phase One intake questions (no rule/belief/strength loops).
Briefly summarise what matters from the document for their coaching situation, stay in their words, do not invent missing content or switch to a different person's case (e.g. Tim), and ask exactly one clear follow-up about how they want to use it.`;

const CRISIS_TEMPLATE =
  "I'm really sorry things feel this heavy. When you say that, do you mean you're having thoughts of ending your life, or is it more a way of saying how bad this feels right now?";

function templatedReply({ element, crisis, captured, protocolState, handshakeClarify } = {}) {
  if (crisis) return CRISIS_TEMPLATE;
  // Binary gate 0: verification failed — one clarifying ask, do not reopen exploratory Phase One.
  if (handshakeClarify) {
    return `Thanks for flagging that — I want the map to fit you. ${TEMPLATE_QUESTIONS.handshakeClarify}`;
  }
  // Binary gate 1 (YES) → Phase Two Goal lock — never fall back to a vague probe.
  if (
    protocolState === PROTOCOL_STATES.GOAL_SETTING ||
    protocolState === PROTOCOL_STATES.MICRO_STEPPING_AND_CONFIDENCE_CHECK
  ) {
    const loopHint =
      (typeof captured?.coping === "string" && captured.coping.trim()) ||
      (typeof captured?.situation === "string" && captured.situation.trim()) ||
      "";
    const objective = loopHint
      ? `interrupt that escape (${loopHint.slice(0, 80)}) so you finish the next block`
      : "interrupt the escape loop so you finish the next block";
    return `Thanks for confirming that map. For a short-term objective we can try: ${objective}. Are you comfortable locking that as the Goal, or want to tweak the wording?`;
  }
  if (protocolState === PROTOCOL_STATES.PHASE_2_GATE_LOCKED) {
    return `Locked — we'll keep the steps we wrote. When will you run the active step, and when should we check in?`;
  }
  if (element === "summary") {
    return `${buildHandshakeDraft(captured)} ${TEMPLATE_QUESTIONS.summary}`;
  }
  if (element === "strength") {
    return `Thanks for spelling that out. ${TEMPLATE_QUESTIONS.strength}`;
  }
  if (element === "responseStrength") {
    return `That reaction sounds intense. ${TEMPLATE_QUESTIONS.responseStrength}`;
  }
  if (element === "rule" || element === "belief") {
    return `That thought lands hard. ${TEMPLATE_QUESTIONS[element]}`;
  }
  return `Thank you for sharing that. ${TEMPLATE_QUESTIONS[element] || TEMPLATE_QUESTIONS.general}`;
}

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

/**
 * Raw model text → { reply, stateUpdate, rejected }.
 * `jsonMode` expects the JSON contract; otherwise plain text (which may carry hidden tags).
 */
function finalizeCoachReply(rawText, opts = {}) {
  const text = stripThinking(rawText);
  let reply = "";
  let stateUpdate = null;

  if (opts.jsonMode) {
    const parsed = parseCoachJson(text);
    if (parsed) {
      reply = parsed.reply;
      stateUpdate = parsed.stateUpdate;
    } else {
      reply = text.trim().startsWith("{") || isMetaText(text, opts) ? fallbackExtractReply(text) : text.trim();
    }
  } else {
    const tagStart = text.search(/\[\[(PROGRESS|WORKBOOK)\]\]/i);
    const visible = tagStart === -1 ? text : text.slice(0, tagStart);
    const hidden = tagStart === -1 ? "" : text.slice(tagStart).trim();
    reply = isMetaText(visible, opts) ? [fallbackExtractReply(visible), hidden].filter(Boolean).join("\n") : text.trim();
  }

  reply = stripInstructionLeakPrefix(reply);
  const reason = rejectReason(reply, opts);
  return { reply: reason ? "" : reply.trim(), stateUpdate, rejected: reason };
}

/** Backup for Qwen3-style templates that ignore chat_template_kwargs. */
function withNoThink(messages) {
  return messages.map((m, i) =>
    i === 0 && m.role === "system" && !/\/no_think/.test(m.content || "")
      ? { ...m, content: `${m.content}\n\n/no_think` }
      : m,
  );
}

function withRegenerateReminder(messages) {
  return messages.map((m, i) =>
    i === 0 && m.role === "system" ? { ...m, content: `${m.content}\n\n${REGENERATE_REMINDER}` } : m,
  );
}

/**
 * Decides, before the model runs, how this turn's reply is checked and (in Phase One intake)
 * which element to ask about.
 */
const HANDSHAKE_DONE_INSTRUCTION = `# This turn — binary Handshake gate = 1 (enter Phase Two)
The user just confirmed your Phase One summary (verification + acceptance). Do NOT re-summarize or ask if it captures things again. Do NOT probe evidence or reopen Phase One.
Affirm briefly, then move into Phase Two / Action Plan: propose a clear **short-term objective (Goal)** grounded in what they said (break the phone/scroll loop, finish the report, etc.), and ask if they are comfortable locking that objective.
Write the objective in plain locked language — do not only ask an open "what would success look like?" with no proposed lock.
If they already named steps or said "lock it" / "keep the plan" / "deal": restate Step 1… in writing, then ONE when/comfort question — never ask "what's the first step?" again.
This Goal becomes the North Star: later check-ins and pivots must return to it, not invent a new case.`;

const HANDSHAKE_CLARIFY_INSTRUCTION = `# This turn — binary Handshake gate = 0 (map not accepted)
The user said the Reflective Handshake does NOT fit. Stay in Phase One conceptualisation.
Ask ONE clarifying question about which map piece is wrong (trigger, hot thought, coping, or strength). Update only that piece.
HARD BAN: goals, evidence-testing, "what pops into your mind", starting a new scenario, or pretending they confirmed.`;

const RAPPORT_INTRO_INSTRUCTION = `# This turn — soft start (get to know them)
Do NOT start Phase One mapping, Hot Cross Bun, rules, beliefs, ladders, or goals yet.
Ask ONE simple question only (one question mark). Priority (skip anything they already answered):
1) Their name — prefer "What should I call you?" as the single ask
2) Only later turns: light check-in on what brought them here
Keep 1–2 short sentences + exactly one question. Do not ask name and preferred-name in the same reply.
HARD BAN: if they already gave a name (even a single word like "Lou"), do NOT ask "What should I call you?" again — greet them by that name and ask what brought them here.`;

const SOFT_ENTER_PHASE_ONE_INSTRUCTION = `# This turn — soft transition into coaching
You know them a little. Stay gentle. Acknowledge them by preferred name if known, then ask ONE soft question about the main challenge or situation they want help with.
Do not jump into rules, beliefs, body scans, or ladders yet.
Do NOT ask their name again.`;

function isDocumentAnalysisTurn(userMessage) {
  return /^\[Uploaded document for analysis:/i.test(String(userMessage ?? "").trim());
}

/** Rich opening challenge already — map it (July style); don't stall on name. */
function hasSubstantialPresentingProblem(userMessage) {
  const t = String(userMessage || "").trim();
  if (t.length < 80) return false;
  return /\b(stuck|scroll|phone|report|work|desk|feel|guilt|shame|anxious|paralyz|exhaust|furious|can't|cannot|don't know why|keep doing)\b/i.test(
    t,
  );
}

const NAME_ASK_RE = /\bwhat should i call you\b|\bwhat(?:'s| is) your name\b|\bwho am i (?:speaking|talking) (?:with|to)\b/i;
const NAME_EXPLICIT_RE =
  /\b(?:my name is|call me|you can call me|i'm|i am)\s+([A-Za-z][A-Za-z'-]{1,30})\b/i;
const BARE_NAME_RE = /^[A-Za-z][A-Za-z'-]{1,30}$/;

/** Preferred name from history + current message (including bare "Lou" after a name ask). */
function extractPreferredName(history = [], userMessage = "") {
  const msgs = [...(history || [])];
  if (userMessage) msgs.push({ role: "user", content: userMessage });
  let lastAssistant = "";
  let found = null;
  for (const m of msgs) {
    if (!m || typeof m.content !== "string") continue;
    if (m.role === "assistant") {
      lastAssistant = m.content;
      continue;
    }
    if (m.role !== "user") continue;
    const explicit = m.content.match(NAME_EXPLICIT_RE);
    if (explicit) {
      found = explicit[1];
      continue;
    }
    const bare = m.content.trim();
    if (BARE_NAME_RE.test(bare) && NAME_ASK_RE.test(lastAssistant)) {
      found = bare;
    }
  }
  return found;
}

/** First few turns: learn name / preferred address before clinical Phase One. */
function needsRapportIntro(journeyContext, history, userMessage) {
  if (!journeyContext || typeof journeyContext !== "object") return false;
  if (journeyContext.phaseOneConfirmed || journeyContext.presentingChallenge) return false;
  if ((journeyContext.phaseOneStep ?? 1) >= 2) return false;
  if (journeyContext.isResuming && journeyContext.activeMicroGoal) return false;
  const prior = journeyContext.phaseOneState;
  if (prior?.asking === "summary" || prior?.handshakeConfirmed) return false;
  const captured = prior?.captured && typeof prior.captured === "object" ? prior.captured : null;
  if (captured && Object.keys(captured).length >= 2) return false;
  // July / Simon: if they already poured out the problem, start conceptualisation now.
  if (hasSubstantialPresentingProblem(userMessage)) return false;
  // Name already known (including bare "Lou") — leave rapport; soft-enter / Phase One next.
  if (extractPreferredName(history, userMessage)) return false;
  const userTurns = (history || []).filter((m) => m?.role === "user").length + (userMessage ? 1 : 0);
  if (userTurns > 3) return false;
  return true;
}

function prepareCoachTurn({ mode, journeyContext, possibleCrisisLanguage, history, userMessage }) {
  const crisis = !!possibleCrisisLanguage;
  if (mode !== "chat" && mode !== "regenerate") {
    return { guard: null, phaseOne: null, turnInstruction: "", protocolState: null };
  }

  // PDF/transcript uploads are analysis turns — not protocol capture.
  if (mode === "chat" && isDocumentAnalysisTurn(userMessage)) {
    return {
      phaseOne: null,
      protocolState: null,
      turnInstruction: DOC_ANALYSIS_INSTRUCTION,
      guard: { jsonMode: false, phaseOne: false, element: null, crisis },
    };
  }

  const preferredName = extractPreferredName(history, userMessage);
  const nameKnown = !!preferredName;

  // Soft opener while GPU warms / first messages: name and simple rapport first.
  if (mode === "chat" && !crisis && needsRapportIntro(journeyContext, history, userMessage)) {
    return {
      phaseOne: null,
      protocolState: null,
      turnInstruction: RAPPORT_INTRO_INSTRUCTION,
      guard: { jsonMode: false, phaseOne: false, element: null, nameKnown: false, crisis },
      rapport: true,
    };
  }

  const phaseOne =
    mode === "chat" && isPhaseOneIntake(journeyContext, crisis)
      ? advancePhaseOneState({
          prior: journeyContext?.phaseOneState,
          history,
          userMessage,
          presentingChallenge: journeyContext?.presentingChallenge,
        })
      : null;

  if (phaseOne?.handshakeConfirmed) {
    const previousAssistantReply = [...(history || [])]
      .reverse()
      .find((m) => m && m.role === "assistant" && typeof m.content === "string")?.content;
    return {
      phaseOne: { ...phaseOne, handshakeConfirmed: true },
      protocolState: PROTOCOL_STATES.GOAL_SETTING,
      turnInstruction: HANDSHAKE_DONE_INSTRUCTION,
      guard: {
        jsonMode: false,
        phaseOne: false,
        element: null,
        protocolState: PROTOCOL_STATES.GOAL_SETTING,
        previousAssistantReply: previousAssistantReply || null,
        crisis,
      },
    };
  }

  if (phaseOne?.handshakeClarify) {
    const previousAssistantReply = [...(history || [])]
      .reverse()
      .find((m) => m && m.role === "assistant" && typeof m.content === "string")?.content;
    return {
      phaseOne: { ...phaseOne, handshakeClarify: true, asking: "summary" },
      protocolState: PROTOCOL_STATES.FORMULATION_SUMMARY_CONFIRMATION,
      turnInstruction: HANDSHAKE_CLARIFY_INSTRUCTION,
      guard: {
        jsonMode: false,
        phaseOne: true,
        element: "summary",
        handshakeClarify: true,
        protocolState: PROTOCOL_STATES.FORMULATION_SUMMARY_CONFIRMATION,
        previousAssistantReply: previousAssistantReply || null,
        crisis,
      },
    };
  }

  // Enrich context with live Phase One asking so protocol state resolves correctly mid-map.
  const ctxForProtocol = {
    ...(journeyContext || {}),
    phaseOneState: phaseOne || journeyContext?.phaseOneState || null,
  };
  if (phaseOne?.asking === "summary") {
    ctxForProtocol.phaseOneStep = 3;
  } else if (phaseOne && !ctxForProtocol.phaseOneConfirmed) {
    ctxForProtocol.phaseOneStep = Math.max(ctxForProtocol.phaseOneStep || 1, 2);
  }

  const protocolState = resolveProtocolState(ctxForProtocol);
  const stateInstruction = protocolStateTurnInstruction(protocolState, ctxForProtocol);
  const intakeInstruction = phaseOne ? phaseOneTurnInstruction(phaseOne) : "";
  const softEnter =
    (!phaseOne || phaseOne?.asking === "situation") && !(journeyContext?.presentingChallenge)
      ? SOFT_ENTER_PHASE_ONE_INSTRUCTION
      : "";
  const nameHint = nameKnown
    ? `Their preferred name is ${preferredName}. Address them by it; never ask "What should I call you?" again.`
    : "";
  const turnInstruction = [softEnter, nameHint, stateInstruction, intakeInstruction]
    .filter(Boolean)
    .join("\n\n");

  const capturedForFeel =
    phaseOne?.captured || journeyContext?.phaseOneState?.captured || null;
  const userBlob = [history, [{ role: "user", content: userMessage }]]
    .flat()
    .filter((m) => m && m.role === "user" && typeof m.content === "string")
    .map((m) => m.content)
    .join("\n");
  const feelingsKnown = !!(
    (typeof capturedForFeel?.coping === "string" && capturedForFeel.coping.trim()) ||
    FEELING_DISCLOSED_RE.test(userBlob)
  );
  const triggerKnown = hasHotThought(capturedForFeel || {});

  const previousAssistantReply = [...(history || [])]
    .reverse()
    .find((m) => m && m.role === "assistant" && typeof m.content === "string")?.content;

  return {
    phaseOne,
    protocolState,
    turnInstruction,
    preferredName: preferredName || null,
    guard: {
      jsonMode: !!phaseOne,
      phaseOne: !!phaseOne,
      element: phaseOne?.asking ?? null,
      protocolState,
      feelingsKnown,
      triggerKnown,
      nameKnown,
      previousAssistantReply: previousAssistantReply || null,
      crisis,
    },
  };
}

/**
 * Calls generate(isRetry) up to maxAttempts times (default: once plus one regeneration) and
 * returns the first reply that passes the guard, or null.
 * @param {(isRetry: boolean) => Promise<string>} generate
 */
async function runGuarded(generate, guard, maxAttempts = 2) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const out = finalizeCoachReply(await generate(attempt > 1), guard);
    if (!out.rejected) return out;
    console.warn("Coach reply rejected:", out.rejected, "attempt", attempt);
  }
  return null;
}

module.exports = {
  PHASE_ONE_ELEMENTS,
  PROTOCOL_STATES,
  resolveProtocolState,
  STOP_SEQUENCES,
  stripThinking,
  createThinkStreamFilter,
  contentFromChoice,
  parseCoachJson,
  fallbackExtractReply,
  isMetaText,
  rejectReason,
  extractLastQuestion,
  isRepeatQuestion,
  stripHiddenTags,
  detectAskedElement,
  advancePhaseOneState,
  mergeStateUpdate,
  nextMissingElement,
  hasHotThought,
  isHandshakeMapReady,
  isPhaseOneIntake,
  phaseOneTurnInstruction,
  REGENERATE_REMINDER,
  templatedReply,
  finalizeCoachReply,
  withNoThink,
  withRegenerateReminder,
  prepareCoachTurn,
  runGuarded,
  extractPreferredName,
  needsRapportIntro,
  parseResponseStrength,
  parseStrength,
  normalizeSpokenNumbers,
  isBareRatingAnswer,
  isHandshakeOffer,
  isHandshakeConfirm,
  isHandshakeReject,
};
