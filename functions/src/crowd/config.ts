// DESIGN.md §12.5 crowd tunables with their starting-guess defaults. All of
// these are per-game config, resolved here so pre-crowd game documents (which
// carry none of the fields) behave identically to crowdMode: "off".
//
// The numbers are explicitly calibration targets for the shadow-mode phase
// (PLAN.md CR-5, DESIGN.md §12.7) — change them there from data, not here
// from taste, and update DESIGN.md alongside.

import type { BucketConfig, CrowdMode, GameConfig } from "../types";

export interface CrowdConfig {
  crowdMode: CrowdMode;
  snapBurstWindowSeconds: number;
  snapBurstMinReports: number;
  /** Defaults to snapBurstWindowSeconds when unset. */
  momentBurstWindowSeconds: number;
  momentBurstMinReports: number;
  endGameGraceSeconds: number;
  joinWindowSeconds: number;
  typeVoteStableShare: number;
  voteStabilitySeconds: number;
  typeVoteTimeoutSeconds: number;
  resultVoteTimeoutSeconds: number;
  reportQuorumMin: number;
  reportQuorumShare: number;
  reportMarginAutoTrust: number;
  reportMarginSuspicious: number;
  reportingBonusCredits: number;
  passBucketAdjacency: string[][];
  passCategoricalBuckets: string[];
  stakeConcentrationCapFraction: number;
}

export const CROWD_DEFAULTS: CrowdConfig = {
  crowdMode: "off",
  snapBurstWindowSeconds: 2,
  snapBurstMinReports: 5,
  momentBurstWindowSeconds: 2,
  momentBurstMinReports: 3,
  endGameGraceSeconds: 120,
  joinWindowSeconds: 300,
  typeVoteStableShare: 0.8,
  voteStabilitySeconds: 3,
  typeVoteTimeoutSeconds: 20,
  resultVoteTimeoutSeconds: 40,
  reportQuorumMin: 15,
  reportQuorumShare: 0.6,
  reportMarginAutoTrust: 0.65,
  reportMarginSuspicious: 0.75,
  reportingBonusCredits: 3,
  passBucketAdjacency: [["sack", "scramble"]],
  passCategoricalBuckets: ["incomplete", "intercepted", "sack", "scramble"],
  stakeConcentrationCapFraction: 0.25,
};

/** DESIGN.md §6 default bucket labels — the one copy every creator uses. */
export const DEFAULT_BUCKETS: BucketConfig = {
  run: ["loss", "0", "1", "2", "3", "4", "5+"],
  pass: ["incomplete", "intercepted", "sack", "scramble", "<5", "5-7", "8-10", "11-15", "16-20", "21+"],
};

/** DESIGN.md §6 core game config defaults (scheduleGame, seed scripts). */
export function defaultGameConfig(): GameConfig {
  return {
    lockWindowSeconds: 10,
    grubstake: 1000,
    minStake: 1,
    buckets: { run: [...DEFAULT_BUCKETS.run], pass: [...DEFAULT_BUCKETS.pass] },
    bustedTopUp: true,
  };
}

/** DESIGN.md §4.3: credits a busted player is topped back up to at halftime. */
export const BUSTED_TOP_UP_CREDITS = 100;

type Check = (value: unknown) => boolean;

const isNumberIn = (min: number, max: number): Check => (v) =>
  typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
const isIntIn = (min: number, max: number): Check => (v) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const isShare: Check = (v) => typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 1;
const isLabelList: Check = (v) =>
  Array.isArray(v) && v.length > 0 && v.length <= 50 && v.every((b) => typeof b === "string" && b.length > 0 && b.length <= 40);

/**
 * Every key scheduleGame accepts in `config`, with its bounds. A key not
 * listed here is rejected: whatever a caller passes is stored on the game
 * document and later trusted by settlement and the crowd handlers.
 */
const CONFIG_CHECKS: Record<string, { check: Check; message: string }> = {
  lockWindowSeconds: { check: isNumberIn(5, 60), message: "lockWindowSeconds must be between 5 and 60." },
  grubstake: { check: isIntIn(1, 1_000_000), message: "grubstake must be a positive integer." },
  minStake: { check: isIntIn(1, 1_000_000), message: "minStake must be a positive integer." },
  bustedTopUp: { check: (v) => typeof v === "boolean", message: "bustedTopUp must be a boolean." },
  crowdMode: {
    check: (v) => v === "off" || v === "shadow" || v === "live",
    message: "crowdMode must be one of off, shadow, live.",
  },
  snapBurstWindowSeconds: { check: isNumberIn(0.1, 60), message: "snapBurstWindowSeconds must be between 0.1 and 60." },
  snapBurstMinReports: { check: isIntIn(1, 1000), message: "snapBurstMinReports must be an integer from 1 to 1000." },
  momentBurstWindowSeconds: {
    check: isNumberIn(0.1, 60),
    message: "momentBurstWindowSeconds must be between 0.1 and 60.",
  },
  momentBurstMinReports: { check: isIntIn(1, 1000), message: "momentBurstMinReports must be an integer from 1 to 1000." },
  endGameGraceSeconds: { check: isNumberIn(0, 3600), message: "endGameGraceSeconds must be between 0 and 3600." },
  joinWindowSeconds: { check: isIntIn(0, 7 * 24 * 3600), message: "joinWindowSeconds must be 0 to 7 days, in seconds." },
  typeVoteStableShare: { check: isShare, message: "typeVoteStableShare must be in (0, 1]." },
  voteStabilitySeconds: { check: isNumberIn(0, 300), message: "voteStabilitySeconds must be between 0 and 300." },
  typeVoteTimeoutSeconds: { check: isNumberIn(1, 600), message: "typeVoteTimeoutSeconds must be between 1 and 600." },
  resultVoteTimeoutSeconds: { check: isNumberIn(1, 600), message: "resultVoteTimeoutSeconds must be between 1 and 600." },
  reportQuorumMin: { check: isIntIn(1, 1000), message: "reportQuorumMin must be an integer from 1 to 1000." },
  reportQuorumShare: { check: isShare, message: "reportQuorumShare must be in (0, 1]." },
  reportMarginAutoTrust: { check: isShare, message: "reportMarginAutoTrust must be in (0, 1]." },
  reportMarginSuspicious: { check: isShare, message: "reportMarginSuspicious must be in (0, 1]." },
  reportingBonusCredits: { check: isIntIn(0, 1000), message: "reportingBonusCredits must be an integer from 0 to 1000." },
  passCategoricalBuckets: { check: isLabelList, message: "passCategoricalBuckets must be a list of bucket labels." },
  stakeConcentrationCapFraction: {
    check: isNumberIn(0.01, 1000),
    message: "stakeConcentrationCapFraction must be between 0.01 and 1000.",
  },
  // passBucketAdjacency is deliberately absent: it's a list of lists, which
  // Firestore can't store (no nested arrays), so it always resolves to the
  // CROWD_DEFAULTS value.
};

/**
 * Validates the `config` scheduleGame accepts from a caller (§12.10): every
 * key must be known and in bounds. Returns a human-readable reason, or null
 * if the partial config is acceptable to merge over the defaults.
 */
export function validateGameConfig(config: Partial<GameConfig>): string | null {
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    return "config must be an object.";
  }
  for (const [key, value] of Object.entries(config)) {
    if (key === "buckets") continue;
    const rule = CONFIG_CHECKS[key];
    if (!rule) return `Unknown or unsupported config key: ${key}.`;
    if (!rule.check(value)) return rule.message;
  }
  if (config.buckets !== undefined) {
    const { run, pass } = config.buckets ?? ({} as BucketConfig);
    if (!isLabelList(run)) return "buckets.run must be a non-empty array of strings.";
    if (!isLabelList(pass)) return "buckets.pass must be a non-empty array of strings.";
    if (Object.keys(config.buckets).some((k) => k !== "run" && k !== "pass")) {
      return "buckets may only contain run and pass.";
    }
  }
  const autoTrust = config.reportMarginAutoTrust ?? CROWD_DEFAULTS.reportMarginAutoTrust;
  const suspicious = config.reportMarginSuspicious ?? CROWD_DEFAULTS.reportMarginSuspicious;
  if (suspicious < autoTrust) return "reportMarginSuspicious must be >= reportMarginAutoTrust.";
  return null;
}

export function resolveCrowdConfig(config: GameConfig): CrowdConfig {
  return {
    crowdMode: config.crowdMode ?? CROWD_DEFAULTS.crowdMode,
    snapBurstWindowSeconds: config.snapBurstWindowSeconds ?? CROWD_DEFAULTS.snapBurstWindowSeconds,
    snapBurstMinReports: config.snapBurstMinReports ?? CROWD_DEFAULTS.snapBurstMinReports,
    momentBurstWindowSeconds:
      config.momentBurstWindowSeconds ?? config.snapBurstWindowSeconds ?? CROWD_DEFAULTS.momentBurstWindowSeconds,
    momentBurstMinReports: config.momentBurstMinReports ?? CROWD_DEFAULTS.momentBurstMinReports,
    endGameGraceSeconds: config.endGameGraceSeconds ?? CROWD_DEFAULTS.endGameGraceSeconds,
    joinWindowSeconds: config.joinWindowSeconds ?? CROWD_DEFAULTS.joinWindowSeconds,
    typeVoteStableShare: config.typeVoteStableShare ?? CROWD_DEFAULTS.typeVoteStableShare,
    voteStabilitySeconds: config.voteStabilitySeconds ?? CROWD_DEFAULTS.voteStabilitySeconds,
    typeVoteTimeoutSeconds: config.typeVoteTimeoutSeconds ?? CROWD_DEFAULTS.typeVoteTimeoutSeconds,
    resultVoteTimeoutSeconds: config.resultVoteTimeoutSeconds ?? CROWD_DEFAULTS.resultVoteTimeoutSeconds,
    reportQuorumMin: config.reportQuorumMin ?? CROWD_DEFAULTS.reportQuorumMin,
    reportQuorumShare: config.reportQuorumShare ?? CROWD_DEFAULTS.reportQuorumShare,
    reportMarginAutoTrust: config.reportMarginAutoTrust ?? CROWD_DEFAULTS.reportMarginAutoTrust,
    reportMarginSuspicious: config.reportMarginSuspicious ?? CROWD_DEFAULTS.reportMarginSuspicious,
    reportingBonusCredits: config.reportingBonusCredits ?? CROWD_DEFAULTS.reportingBonusCredits,
    passBucketAdjacency: config.passBucketAdjacency ?? CROWD_DEFAULTS.passBucketAdjacency,
    passCategoricalBuckets: config.passCategoricalBuckets ?? CROWD_DEFAULTS.passCategoricalBuckets,
    stakeConcentrationCapFraction:
      config.stakeConcentrationCapFraction ?? CROWD_DEFAULTS.stakeConcentrationCapFraction,
  };
}
