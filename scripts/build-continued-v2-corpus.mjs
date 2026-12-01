#!/usr/bin/env node
/**
 * Build continued-SFT corpus for Qwen14B v2 (train on top of merged v1).
 * Includes: full old train_14b_gtm + 221 Simon (upsample) + gold_jul_nov + July hard-negatives.
 *
 *   node scripts/build-continued-v2-corpus.mjs
 */
import fs from "fs";
import path from "path";
import { createHash } from "crypto";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..");
const outDir = path.join(root, "data/sft/exports");
const OUT = path.join(outDir, "train_continued_v2.jsonl");

const OLD = path.join(root, "data/sft/train_14b_gtm.jsonl");
const SIMON = path.join(
  root,
  "data/sft/external/llm-training-old/TRANSFER-TO-MACBOOK-LLM-TRAINING/data/train_simon_feedback.jsonl",
);
const GOLD = path.join(outDir, "gold_jul_nov.jsonl");

const JULY_SYSTEM =
  "You are ShiftED empathy coach. One short question max. Plain language. Mirror first. Handshake before Goal. No clinical jargon.";

const SIMON_UPSAMPLE = 3; // extra weight on the 221 for continued nudge

function fp(messages) {
  const core = (messages || [])
    .filter((m) => m.role === "user" || m.role === "assistant")
    .map((m) => `${m.role}:${String(m.content || "").trim().slice(0, 240)}`)
    .join("|");
  return createHash("sha1").update(core).digest("hex");
}

function sanitize(messages) {
  const clean = [];
  for (const m of messages || []) {
    if (!m || (m.role !== "system" && m.role !== "user" && m.role !== "assistant")) continue;
    const content = String(m.content ?? "").trim();
    if (m.role !== "system" && !content) continue;
    clean.push({ role: m.role, content: content || " " });
  }
  return clean;
}

function ensureSystem(messages) {
  const m = sanitize(messages);
  if (!m.length) return null;
  if (m[0].role !== "system") m.unshift({ role: "system", content: JULY_SYSTEM });
  if (m.length < 3) return null;
  const hasUser = m.some((x) => x.role === "user");
  const hasAsst = m.some((x) => x.role === "assistant");
  if (!hasUser || !hasAsst) return null;
  return m;
}

function readJsonl(p) {
  if (!fs.existsSync(p)) return [];
  return fs
    .readFileSync(p, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function hardNegatives() {
  return [
    {
      _source: "hard_negative_corrected",
      messages: [
        { role: "system", content: JULY_SYSTEM },
        { role: "user", content: "My manager keeps ignoring my ideas in meetings." },
        {
          role: "assistant",
          content:
            "Being talked over like that can feel really demoralising. What usually happens in the moment when your idea gets skipped?",
        },
      ],
    },
    {
      _source: "hard_negative_corrected",
      messages: [
        { role: "system", content: JULY_SYSTEM },
        { role: "user", content: "I freeze whenever I have to give feedback." },
        {
          role: "assistant",
          content:
            "That freeze sounds really uncomfortable. What goes through your mind just before you go quiet?",
        },
      ],
    },
    {
      _source: "hard_negative_corrected",
      messages: [
        { role: "system", content: JULY_SYSTEM },
        { role: "user", content: "I snap at my partner after work and then feel awful." },
        {
          role: "assistant",
          content:
            "Snapping then feeling awful afterwards sounds exhausting. Can you walk me through what typically happens in those evenings, starting with what sets it off?",
        },
      ],
    },
  ];
}

function main() {
  const seen = new Set();
  const out = [];
  const counts = { old_14b: 0, simon_221: 0, gold: 0, hard_neg: 0, skipped: 0 };

  function add(row, tag) {
    const messages = ensureSystem(row.messages);
    if (!messages) {
      counts.skipped++;
      return;
    }
    const id = fp(messages);
    if (seen.has(id)) {
      counts.skipped++;
      return;
    }
    seen.add(id);
    out.push({
      messages,
      _source: tag,
      _export_type: row.export_type || row._export_type || tag,
    });
    counts[tag === "simon_221" ? "simon_221" : tag === "gold" ? "gold" : tag === "hard_neg" ? "hard_neg" : "old_14b"]++;
  }

  for (const row of readJsonl(OLD)) add(row, row._source || "old_14b");

  // Force-include all 221 Simon rows (even if already in old corpus) so continued
  // SFT re-exposes July speaking style. Dedup only within this Simon block.
  const simon = readJsonl(SIMON);
  const simonSeen = new Set();
  let simonAdded = 0;
  for (let u = 0; u < SIMON_UPSAMPLE; u++) {
    for (const row of simon) {
      const messages = ensureSystem(row.messages);
      if (!messages) {
        counts.skipped++;
        continue;
      }
      const id = fp(messages) + `::u${u}`;
      if (simonSeen.has(id)) continue;
      simonSeen.add(id);
      out.push({
        messages,
        _source: "simon_221",
        _export_type: row.export_type || row._export_type || "simon_221",
        _upsample: u,
      });
      simonAdded++;
    }
  }
  counts.simon_221 = simonAdded;

  for (const row of readJsonl(GOLD)) add(row, "gold");
  for (const row of hardNegatives()) add(row, "hard_neg");

  // Fix count bookkeeping: recount by _source
  const bySource = {};
  for (const r of out) bySource[r._source] = (bySource[r._source] || 0) + 1;

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(OUT, out.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const summary = {
    written_at: new Date().toISOString(),
    out: OUT,
    total: out.length,
    by_source: bySource,
    simon_file_lines: simon.length,
    simon_upsample: SIMON_UPSAMPLE,
    note: "Continued SFT on merged v1 — old 14b corpus + 221 Simon + gold + hard-negatives",
  };
  fs.writeFileSync(OUT.replace(/\.jsonl$/, ".summary.json"), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
}

main();
