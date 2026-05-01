import { and, desc, eq } from "drizzle-orm";
import { db, modelsTable } from "@workspace/db";
import { logger } from "../logger.js";
import type {
  AiVote,
  Direction,
  NormalizedSnapshot,
} from "./types.js";

const AI_TIMEOUT_MS = 12_000;

function buildPrompt(snapshot: NormalizedSnapshot, proposedDirection: Direction): string {
  const macro = snapshot.macroSummary as Record<string, unknown>;
  const vix = (macro.vix as Record<string, unknown> | null)?.value ?? "n/a";
  const dxy = (macro.dxy as Record<string, unknown> | null)?.value ?? "n/a";
  const dxyChg = (macro.dxy as Record<string, unknown> | null)?.change_pct;
  const yield10 = (macro.yield_10y as Record<string, unknown> | null)?.value ?? "n/a";
  const yieldChg = (macro.yield_10y as Record<string, unknown> | null)?.change_pct;

  const drivers = snapshot.drivers.slice(0, 5).map((d) => `  - ${d}`).join("\n");

  return `You are a member of an institutional gold (XAU/USD) trading risk committee.
Your task: vote on whether the proposed trade direction is supported by the structured data.
Rules:
  1. Vote ONLY on the data provided. Never invent or extrapolate.
  2. If data is insufficient or ambiguous → vote NEUTRAL.
  3. Return ONLY a single JSON object on one line. No prose. No markdown.

MARKET DATA
  spot: ${snapshot.spot}
  atr_pct: ${((snapshot.atrPct ?? 0) * 100).toFixed(4)}%
  timing_state: ${snapshot.timingState ?? "n/a"}
  timing_pressure: ${snapshot.timingPressure ?? 0}

UPSTREAM SIGNAL
  direction: ${snapshot.signalDirection}
  confidence: ${snapshot.signalConfidence.toFixed(3)}
  score: ${snapshot.signalScore.toFixed(4)}
  proposed_trade: ${proposedDirection}

MACRO
  DXY: ${dxy} (Δ ${dxyChg !== null && typeof dxyChg === "number" ? (dxyChg * 100).toFixed(3) + "%" : "n/a"})
  10Y Yield: ${yield10} (Δ ${yieldChg !== null && typeof yieldChg === "number" ? (yieldChg * 100).toFixed(3) + "%" : "n/a"})
  VIX: ${vix}

POSITIONING
  COT speculator tilt: ${snapshot.cotTilt ?? "n/a"}
  High-impact news: ${snapshot.newsHighImpactCount}

MARKET DRIVERS
${drivers}

Respond with exactly one JSON object — no other text:
{"vote":"BUY|SELL|NEUTRAL","reason":"<= 150 chars, cite specific data points only>"}`;
}

interface RawAi {
  vote?: string;
  reason?: string;
}

function parseVote(text: string): RawAi | null {
  const cleaned = text.trim();
  const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return null;
  try {
    const obj = JSON.parse(jsonMatch[0]) as RawAi;
    if (typeof obj.vote !== "string") return null;
    return obj;
  } catch {
    return null;
  }
}

interface ChatModel {
  id: string;
  name: string;
  endpoint: string;
}

async function pickActiveChatModels(n: number): Promise<ChatModel[]> {
  const rows = await db
    .select({
      id: modelsTable.id,
      name: modelsTable.name,
      endpoint: modelsTable.endpoint,
    })
    .from(modelsTable)
    .where(
      and(eq(modelsTable.status, "ACTIVE"), eq(modelsTable.type, "chat")),
    )
    .orderBy(desc(modelsTable.score))
    .limit(n);
  return rows;
}

async function callChatModel(
  model: ChatModel,
  prompt: string,
): Promise<{ text: string | null; latencyMs: number }> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), AI_TIMEOUT_MS);
  const start = Date.now();
  try {
    const body = {
      model: "auto",
      messages: [
        {
          role: "system",
          content:
            "You are a deterministic JSON-only risk committee AI. Output exactly one JSON object. No markdown, no prose, no explanation outside the JSON.",
        },
        { role: "user", content: prompt },
      ],
      temperature: 0,
      max_tokens: 150,
    };
    const res = await fetch(model.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const latencyMs = Date.now() - start;
    if (!res.ok) return { text: null, latencyMs };
    const data = (await res.json()) as Record<string, unknown>;
    const choices = data.choices as
      | Array<{ message?: { content?: string }; text?: string }>
      | undefined;
    let content: string | null = null;
    if (Array.isArray(choices) && choices.length > 0) {
      const c = choices[0]!;
      content = c.message?.content ?? c.text ?? null;
    } else if (typeof data.response === "string") {
      content = data.response;
    } else if (typeof data.output === "string") {
      content = data.output;
    }
    return { text: content, latencyMs };
  } catch {
    return { text: null, latencyMs: Date.now() - start };
  } finally {
    clearTimeout(t);
  }
}

export interface AiConfirmResult {
  votes: AiVote[];
  agreeCount: number;
  votersCount: number;
  passed: boolean;
}

export async function aiConfirm(
  snapshot: NormalizedSnapshot,
  ruleDirection: Direction,
  requiredAgreements: number,
): Promise<AiConfirmResult> {
  const desired = Math.max(requiredAgreements, 1);
  const models = await pickActiveChatModels(Math.max(desired, 2));
  if (models.length === 0) {
    logger.warn("trader.ai_confirm.no_models — proceeding without AI gate");
    return { votes: [], agreeCount: 0, votersCount: 0, passed: false };
  }

  const prompt = buildPrompt(snapshot, ruleDirection);
  const calls = models.map(async (m) => {
    const { text, latencyMs } = await callChatModel(m, prompt);
    let direction: AiVote["direction"] = "ABSTAIN";
    let rationale: string | null = null;
    if (text) {
      const parsed = parseVote(text);
      if (parsed) {
        const v = parsed.vote!.toUpperCase();
        if (v === "BUY" || v === "SELL" || v === "NEUTRAL") direction = v;
        rationale =
          typeof parsed.reason === "string" ? parsed.reason.slice(0, 160) : null;
      }
    }
    const agreed = direction === ruleDirection;
    const vote: AiVote = {
      modelId: m.id,
      modelName: m.name,
      direction,
      rationale,
      latencyMs,
      agreed,
    };
    return vote;
  });

  const votes = await Promise.all(calls);
  const agreeCount = votes.filter((v) => v.agreed).length;
  logger.info(
    {
      ruleDirection,
      voters: votes.length,
      agree: agreeCount,
      required: desired,
      passed: agreeCount >= desired,
    },
    "trader.ai_confirm",
  );
  return {
    votes,
    agreeCount,
    votersCount: votes.length,
    passed: agreeCount >= desired,
  };
}
