import { and, eq, gte } from "drizzle-orm";
import { db, traderPositionsTable } from "@workspace/db";
import type {
  GateDecision,
  NormalizedSnapshot,
  Direction,
} from "./types.js";
import { MODE_CONFIGS, getActiveSession } from "./types.js";
import type { SettingsState, EquityBreakdown } from "./account.js";

export interface RuleEvalResult {
  passed: boolean;
  direction: Direction | null;
  entry: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  riskReward: number;
  atrAbs: number;
  gates: GateDecision[];
}

function extractMacroNumber(
  macroSummary: Record<string, unknown>,
  field: string,
  subField: string,
): number | null {
  const obj = macroSummary[field];
  if (typeof obj !== "object" || obj === null) return null;
  const val = (obj as Record<string, unknown>)[subField];
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

export async function evaluateRules(
  snapshot: NormalizedSnapshot,
  settings: SettingsState,
  equity: EquityBreakdown,
): Promise<RuleEvalResult> {
  const gates: GateDecision[] = [];

  const fail = (over: Partial<RuleEvalResult> = {}): RuleEvalResult => ({
    passed: false,
    direction: null,
    entry: null,
    stopLoss: null,
    takeProfit: null,
    riskReward: 0,
    atrAbs: 0,
    ...over,
    gates,
  });

  // ─── GATE 1: Execution mode must allow trading ───
  const execOn = settings.executionMode !== "OFF";
  gates.push({
    gate: "execution_mode_on",
    passed: execOn,
    reason: execOn
      ? `executionMode=${settings.executionMode}`
      : "executionMode=OFF — trading disabled",
  });
  if (!execOn) return fail();

  // ─── GATE 2: Source data live ───
  const sourceLive = snapshot.sourceStatus === "live";
  gates.push({
    gate: "source_live",
    passed: sourceLive,
    reason: sourceLive
      ? "intelligence source reporting live"
      : `source status degraded: ${snapshot.sourceStatus}`,
  });
  if (!sourceLive) return fail();

  // ─── GATE 3: Directional signal exists ───
  const hasDir =
    snapshot.signalDirection === "BUY" || snapshot.signalDirection === "SELL";
  gates.push({
    gate: "directional_signal",
    passed: hasDir,
    reason: hasDir
      ? `direction=${snapshot.signalDirection}`
      : "signal is NEUTRAL — no tradeable bias",
  });
  if (!hasDir) return fail();
  const direction = snapshot.signalDirection as Direction;

  // ─── GATE 4: Timing not in BUILDING phase ───
  const timingOk = snapshot.timingState !== "BUILDING";
  gates.push({
    gate: "timing_ready",
    passed: timingOk,
    reason: timingOk
      ? `timing=${snapshot.timingState ?? "n/a"}`
      : "timing=BUILDING — data pipeline warming, no entries allowed",
  });
  if (!timingOk) return fail();

  // ─── GATE 5: Source score minimum ───
  const scoreOk = snapshot.signalScore >= settings.minSourceScore;
  gates.push({
    gate: "source_score_min",
    passed: scoreOk,
    reason: scoreOk
      ? `score ${snapshot.signalScore.toFixed(3)} >= min ${settings.minSourceScore}`
      : `score ${snapshot.signalScore.toFixed(3)} below institutional floor ${settings.minSourceScore}`,
    value: snapshot.signalScore,
    threshold: settings.minSourceScore,
  });
  if (!scoreOk) return fail();

  // ─── GATE 6: Confidence threshold (mode-aware) ───
  const mode = MODE_CONFIGS[settings.tradingMode];
  const effectiveMinConf = mode.minConfidenceOverride ?? settings.minConfidence;
  const confOk = snapshot.signalConfidence >= effectiveMinConf;
  gates.push({
    gate: "confidence_threshold",
    passed: confOk,
    reason: confOk
      ? `confidence ${snapshot.signalConfidence.toFixed(2)} >= ${effectiveMinConf} [${settings.tradingMode}]`
      : `confidence ${snapshot.signalConfidence.toFixed(2)} below ${effectiveMinConf} for ${settings.tradingMode} mode`,
    value: snapshot.signalConfidence,
    threshold: effectiveMinConf,
  });
  if (!confOk) return fail();

  // ─── GATE 7: ATR sanity check ───
  const atrAbs = snapshot.atrAbs ?? 0;
  const atrPct = snapshot.atrPct ?? 0;
  const atrOk = atrAbs > 0 && atrPct > 0 && atrPct < 0.08;
  gates.push({
    gate: "atr_sane",
    passed: atrOk,
    reason: atrOk
      ? `ATR=${atrAbs.toFixed(2)} (${(atrPct * 100).toFixed(3)}%) — within normal range`
      : `ATR anomaly: abs=${atrAbs.toFixed(2)}, pct=${(atrPct * 100).toFixed(3)}% — market structure distorted`,
    value: atrPct,
  });
  if (!atrOk) return fail();

  // ─── GATE 8: COT speculator positioning — no crowded-trade entries ───
  const cot = snapshot.cotTilt;
  let cotOk = true;
  let cotReason = `COT tilt=${cot ?? "n/a"} — no extreme crowd alignment`;
  if (cot === "EXTREME_LONG" && direction === "BUY") {
    cotOk = false;
    cotReason = "COT EXTREME_LONG — specs crowded long, fade risk elevated, BUY blocked";
  } else if (cot === "EXTREME_SHORT" && direction === "SELL") {
    cotOk = false;
    cotReason = "COT EXTREME_SHORT — specs crowded short, squeeze risk elevated, SELL blocked";
  }
  gates.push({ gate: "cot_filter", passed: cotOk, reason: cotReason });
  if (!cotOk) return fail();

  // ─── GATE 9: VIX regime — no entries in extreme fear ───
  const vixValue = extractMacroNumber(snapshot.macroSummary, "vix", "value");
  const vixOk = vixValue === null || vixValue < settings.vixMaxThreshold;
  gates.push({
    gate: "vix_regime",
    passed: vixOk,
    reason: vixOk
      ? `VIX=${vixValue !== null ? vixValue.toFixed(2) : "n/a"} — within institutional tolerance ${settings.vixMaxThreshold}`
      : `VIX=${vixValue!.toFixed(2)} exceeds threshold ${settings.vixMaxThreshold} — risk-off regime, all entries blocked`,
    value: vixValue,
    threshold: settings.vixMaxThreshold,
  });
  if (!vixOk) return fail();

  // ─── GATE 10: VIX elevated — require higher confidence ───
  const vixElevated = vixValue !== null && vixValue >= 25;
  if (vixElevated) {
    const vixConfRequired = Math.min(settings.minConfidence + 0.12, 0.92);
    const vixConfOk = snapshot.signalConfidence >= vixConfRequired;
    gates.push({
      gate: "vix_elevated_confidence",
      passed: vixConfOk,
      reason: vixConfOk
        ? `VIX=${vixValue!.toFixed(2)} elevated — confidence ${snapshot.signalConfidence.toFixed(2)} meets raised bar ${vixConfRequired.toFixed(2)}`
        : `VIX=${vixValue!.toFixed(2)} elevated — need confidence ${vixConfRequired.toFixed(2)}, got ${snapshot.signalConfidence.toFixed(2)}`,
      value: snapshot.signalConfidence,
      threshold: vixConfRequired,
    });
    if (!vixConfOk) return fail();
  } else {
    gates.push({
      gate: "vix_elevated_confidence",
      passed: true,
      reason: `VIX=${vixValue !== null ? vixValue.toFixed(2) : "n/a"} — normal regime, standard confidence applies`,
    });
  }

  // ─── GATE 11: DXY alignment — USD strength vs gold direction ───
  const dxyChangePct = extractMacroNumber(snapshot.macroSummary, "dxy", "change_pct");
  const dxyChangePctAbs = dxyChangePct !== null ? Math.abs(dxyChangePct * 100) : null;
  let dxyOk = true;
  let dxyReason = `DXY change=${dxyChangePct !== null ? (dxyChangePct * 100).toFixed(3) + "%" : "n/a"}`;
  if (
    dxyChangePct !== null &&
    dxyChangePctAbs! >= settings.dxyMaxChangePct
  ) {
    if (dxyChangePct > 0 && direction === "BUY") {
      dxyOk = false;
      dxyReason = `DXY surging +${(dxyChangePct * 100).toFixed(3)}% — inverse gold pressure, BUY blocked (threshold ${settings.dxyMaxChangePct}%)`;
    } else if (dxyChangePct < 0 && direction === "SELL") {
      dxyOk = false;
      dxyReason = `DXY collapsing ${(dxyChangePct * 100).toFixed(3)}% — gold tailwind contradicts SELL (threshold -${settings.dxyMaxChangePct}%)`;
    } else {
      dxyReason = `DXY move ${(dxyChangePct * 100).toFixed(3)}% — directional alignment confirmed`;
    }
  }
  gates.push({ gate: "dxy_alignment", passed: dxyOk, reason: dxyReason, value: dxyChangePct });
  if (!dxyOk) return fail();

  // ─── GATE 12: News blackout — extreme event risk ───
  const newsCount = snapshot.newsHighImpactCount;
  const newsOk = newsCount <= settings.maxHighImpactNews;
  gates.push({
    gate: "news_blackout",
    passed: newsOk,
    reason: newsOk
      ? `${newsCount} high-impact events — within tolerance ${settings.maxHighImpactNews}`
      : `${newsCount} high-impact events exceed limit ${settings.maxHighImpactNews} — event risk too high`,
    value: newsCount,
    threshold: settings.maxHighImpactNews,
  });
  if (!newsOk) return fail();

  // ─── GATE 13: Trading session filter ───
  if (settings.sessionFilterEnabled && mode.sessionRequired) {
    const nowUtcHour = new Date().getUTCHours();
    const activeSession = getActiveSession(nowUtcHour);
    const sessionOk = activeSession !== null;
    gates.push({
      gate: "session_active",
      passed: sessionOk,
      reason: sessionOk
        ? `${activeSession!.name} session active (UTC ${nowUtcHour}:00) — institutional liquidity confirmed`
        : `UTC ${nowUtcHour}:00 — outside London/NY sessions, low liquidity, ${settings.tradingMode} entries blocked`,
      value: nowUtcHour,
    });
    if (!sessionOk) return fail();
  } else {
    const nowUtcHour = new Date().getUTCHours();
    gates.push({
      gate: "session_active",
      passed: true,
      reason: mode.sessionRequired
        ? "session filter disabled by settings"
        : `${settings.tradingMode} mode — session-independent strategy (UTC ${nowUtcHour}:00)`,
    });
  }

  // ─── GATE 14: Timing pressure alignment ───
  const pressure = snapshot.timingPressure ?? 0;
  const PRESSURE_THRESHOLD = 0.75;
  let pressureOk = true;
  let pressureReason = `timing pressure=${pressure.toFixed(2)} — no directional conflict`;
  if (pressure >= PRESSURE_THRESHOLD) {
    const timingState = snapshot.timingState ?? "";
    const bearishTiming = ["SELL_BIAS", "BEARISH", "DISTRIBUTION"].includes(timingState.toUpperCase());
    const bullishTiming = ["BUY_BIAS", "BULLISH", "ACCUMULATION"].includes(timingState.toUpperCase());
    if (bearishTiming && direction === "BUY") {
      pressureOk = false;
      pressureReason = `High pressure=${pressure.toFixed(2)} with timing=${timingState} — conflicts BUY direction`;
    } else if (bullishTiming && direction === "SELL") {
      pressureOk = false;
      pressureReason = `High pressure=${pressure.toFixed(2)} with timing=${timingState} — conflicts SELL direction`;
    } else {
      pressureReason = `Pressure=${pressure.toFixed(2)}, timing=${timingState} — aligned with ${direction}`;
    }
  }
  gates.push({
    gate: "timing_pressure_alignment",
    passed: pressureOk,
    reason: pressureReason,
    value: pressure,
    threshold: PRESSURE_THRESHOLD,
  });
  if (!pressureOk) return fail();

  // ─── GATE 15: Build entry / SL / TP using mode ATR multiplier ───
  const entry = snapshot.spot;
  const slDist = atrAbs * mode.atrMult;
  const tpDist = slDist * mode.rrTarget;
  const stopLoss =
    direction === "BUY" ? entry - slDist : entry + slDist;
  const takeProfit =
    direction === "BUY" ? entry + tpDist : entry - tpDist;
  const rr = mode.rrTarget;

  // ─── GATE 16: Risk/reward meets minimum ───
  const rrOk = rr >= settings.minRiskReward;
  gates.push({
    gate: "risk_reward_min",
    passed: rrOk,
    reason: rrOk
      ? `RR ${rr.toFixed(2)}:1 >= minimum ${settings.minRiskReward}:1 [${settings.tradingMode}]`
      : `RR ${rr.toFixed(2)}:1 below institutional minimum ${settings.minRiskReward}:1`,
    value: rr,
    threshold: settings.minRiskReward,
  });
  if (!rrOk) return fail();

  // ─── GATE 17: Daily loss cap ───
  const dailyLossCapAbs =
    -(settings.dailyLossCapPct / 100) * equity.account.startingBalance;
  const ddOk = equity.account.dailyPnl > dailyLossCapAbs;
  gates.push({
    gate: "daily_loss_cap",
    passed: ddOk,
    reason: ddOk
      ? `daily PnL ${equity.account.dailyPnl.toFixed(2)} above cap ${dailyLossCapAbs.toFixed(2)} (${settings.dailyLossCapPct}%)`
      : `DAILY LOSS CAP BREACHED: PnL ${equity.account.dailyPnl.toFixed(2)} <= ${dailyLossCapAbs.toFixed(2)} — trading halted for today`,
    value: equity.account.dailyPnl,
    threshold: dailyLossCapAbs,
  });
  if (!ddOk) return fail();

  // ─── GATE 18: Maximum drawdown protection ───
  const maxDdAbs = (settings.maxDrawdownPct / 100) * equity.account.startingBalance;
  const totalLoss = equity.account.startingBalance - equity.equity;
  const maxDdOk = totalLoss < maxDdAbs;
  gates.push({
    gate: "max_drawdown_protection",
    passed: maxDdOk,
    reason: maxDdOk
      ? `drawdown ${totalLoss.toFixed(2)} (${equity.drawdownPct.toFixed(2)}%) below max ${settings.maxDrawdownPct}%`
      : `MAX DRAWDOWN EXCEEDED: ${equity.drawdownPct.toFixed(2)}% >= ${settings.maxDrawdownPct}% — capital protection active`,
    value: equity.drawdownPct,
    threshold: settings.maxDrawdownPct,
  });
  if (!maxDdOk) return fail();

  // ─── GATE 19: Max open positions ───
  const openOk = equity.openPositions < settings.maxOpenPositions;
  gates.push({
    gate: "max_open_positions",
    passed: openOk,
    reason: openOk
      ? `open positions ${equity.openPositions} < max ${settings.maxOpenPositions}`
      : `max positions ${settings.maxOpenPositions} reached — concentration risk limit hit`,
    value: equity.openPositions,
    threshold: settings.maxOpenPositions,
  });
  if (!openOk) return fail();

  // ─── GATE 20: Max trades per day ───
  const todayStart = new Date(equity.account.dailyPnlResetAt);
  const todayRows = await db
    .select({ id: traderPositionsTable.id })
    .from(traderPositionsTable)
    .where(gte(traderPositionsTable.openedAt, todayStart));
  const tradesToday = todayRows.length;
  const tradesOk = tradesToday < settings.maxTradesPerDay;
  gates.push({
    gate: "max_trades_per_day",
    passed: tradesOk,
    reason: tradesOk
      ? `trades today ${tradesToday} < daily limit ${settings.maxTradesPerDay}`
      : `daily trade limit ${settings.maxTradesPerDay} reached — frequency cap enforced`,
    value: tradesToday,
    threshold: settings.maxTradesPerDay,
  });
  if (!tradesOk) return fail();

  // ─── GATE 21: No duplicate same-direction open position ───
  const sameDir = await db
    .select({ id: traderPositionsTable.id })
    .from(traderPositionsTable)
    .where(
      and(
        eq(traderPositionsTable.status, "OPEN"),
        eq(traderPositionsTable.side, direction),
      ),
    )
    .limit(1);
  const noDup = sameDir.length === 0;
  gates.push({
    gate: "no_duplicate_direction",
    passed: noDup,
    reason: noDup
      ? `no existing ${direction} position — entry allowed`
      : `${direction} position already open — same-direction duplication blocked`,
  });
  if (!noDup) return fail();

  return {
    passed: true,
    direction,
    entry,
    stopLoss,
    takeProfit,
    riskReward: rr,
    atrAbs,
    gates,
  };
}
