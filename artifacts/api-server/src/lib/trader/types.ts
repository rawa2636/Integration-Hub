export type TradingMode = "SCALP" | "MID" | "DAILY" | "LONG";
export type ExecutionMode = "OFF" | "MANUAL" | "AUTO";
export type Direction = "BUY" | "SELL";
export type SignalDirection = Direction | "NEUTRAL";

export interface ModeConfig {
  name: TradingMode;
  timeframe: string;
  atrMult: number;
  rrTarget: number;
  updateIntervalSec: number;
  minConfidenceOverride: number | null;
  sessionRequired: boolean;
}

export const MODE_CONFIGS: Record<TradingMode, ModeConfig> = {
  SCALP: {
    name: "SCALP",
    timeframe: "M15",
    atrMult: 0.6,
    rrTarget: 1.5,
    updateIntervalSec: 60,
    minConfidenceOverride: 0.88,
    sessionRequired: true,
  },
  MID: {
    name: "MID",
    timeframe: "H4",
    atrMult: 1.3,
    rrTarget: 1.5,
    updateIntervalSec: 180,
    minConfidenceOverride: null,
    sessionRequired: true,
  },
  DAILY: {
    name: "DAILY",
    timeframe: "D1",
    atrMult: 1.8,
    rrTarget: 1.8,
    updateIntervalSec: 300,
    minConfidenceOverride: null,
    sessionRequired: false,
  },
  LONG: {
    name: "LONG",
    timeframe: "W1",
    atrMult: 2.5,
    rrTarget: 2.2,
    updateIntervalSec: 900,
    minConfidenceOverride: 0.80,
    sessionRequired: false,
  },
};

export const SOURCE_BASE_URL =
  process.env.GOLD_SOURCE_URL ??
  "https://source-bootstrap--wenat95130.replit.app";

export interface NormalizedSnapshot {
  fetchedAt: string;
  sourceStatus: string;
  symbol: string;
  spot: number;
  atrPct: number | null;
  atrAbs: number | null;
  signalDirection: SignalDirection;
  signalConfidence: number;
  signalScore: number;
  signalEntry: number | null;
  signalStopLoss: number | null;
  signalTakeProfits: number[];
  signalRiskReward: number | null;
  timingState: string | null;
  timingPressure: number | null;
  macroSummary: Record<string, unknown>;
  cotTilt: string | null;
  newsHighImpactCount: number;
  drivers: string[];
  rawPayload: unknown;
}

export interface GateDecision {
  gate: string;
  passed: boolean;
  reason: string;
  value?: number | null;
  threshold?: number | null;
}

export interface AiVote {
  modelId: string;
  modelName: string;
  direction: "BUY" | "SELL" | "NEUTRAL" | "ABSTAIN";
  rationale: string | null;
  latencyMs: number | null;
  agreed: boolean;
}

export interface TradingSession {
  name: string;
  openUtcHour: number;
  closeUtcHour: number;
}

export const GOLD_SESSIONS: TradingSession[] = [
  { name: "LONDON", openUtcHour: 7, closeUtcHour: 16 },
  { name: "NEW_YORK", openUtcHour: 13, closeUtcHour: 21 },
];

export function getActiveSession(utcHour: number): TradingSession | null {
  return GOLD_SESSIONS.find(
    (s) => utcHour >= s.openUtcHour && utcHour < s.closeUtcHour,
  ) ?? null;
}
