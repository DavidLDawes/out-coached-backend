import { describe, expect, it } from "vitest";
import { CROWD_DEFAULTS, resolveCrowdConfig, defaultGameConfig, validateGameConfig } from "./config";

describe("validateGameConfig", () => {
  it("accepts an empty partial config", () => {
    expect(validateGameConfig({})).toBeNull();
  });

  it("accepts a fully-specified valid config", () => {
    expect(
      validateGameConfig({
        lockWindowSeconds: 15,
        grubstake: 1000,
        minStake: 1,
        buckets: { run: ["0", "1"], pass: ["sack", "0"] },
      }),
    ).toBeNull();
  });

  it.each([4, 61, Number.NaN])("rejects lockWindowSeconds out of [5, 60]: %s", (v) => {
    expect(validateGameConfig({ lockWindowSeconds: v })).toMatch(/lockWindowSeconds/);
  });

  it.each([0, -1, 1.5])("rejects a non-positive-integer grubstake: %s", (v) => {
    expect(validateGameConfig({ grubstake: v })).toMatch(/grubstake/);
  });

  it.each([0, -1, 2.5])("rejects a non-positive-integer minStake: %s", (v) => {
    expect(validateGameConfig({ minStake: v })).toMatch(/minStake/);
  });

  it("rejects an empty run bucket list", () => {
    expect(validateGameConfig({ buckets: { run: [], pass: ["sack"] } })).toMatch(/buckets\.run/);
  });

  it("rejects an empty pass bucket list", () => {
    expect(validateGameConfig({ buckets: { run: ["0"], pass: [] } })).toMatch(/buckets\.pass/);
  });

  it("rejects a bucket list containing an empty string", () => {
    expect(validateGameConfig({ buckets: { run: ["0", ""], pass: ["sack"] } })).toMatch(/buckets\.run/);
  });
});

describe("validateGameConfig — crowd tunables and key whitelist", () => {
  it("accepts every crowd tunable at a sane value", () => {
    expect(
      validateGameConfig({
        crowdMode: "shadow",
        snapBurstWindowSeconds: 2,
        snapBurstMinReports: 5,
        momentBurstWindowSeconds: 3,
        momentBurstMinReports: 3,
        endGameGraceSeconds: 120,
        joinWindowSeconds: 300,
        typeVoteStableShare: 0.8,
        voteStabilitySeconds: 0,
        typeVoteTimeoutSeconds: 20,
        resultVoteTimeoutSeconds: 40,
        reportQuorumMin: 15,
        reportQuorumShare: 1,
        reportMarginAutoTrust: 0.65,
        reportMarginSuspicious: 0.75,
        reportingBonusCredits: 0,
        passCategoricalBuckets: ["sack"],
        stakeConcentrationCapFraction: 100,
        bustedTopUp: false,
      }),
    ).toBeNull();
  });

  it("rejects unknown keys, including passBucketAdjacency (Firestore can't store nested arrays)", () => {
    expect(validateGameConfig({ evil: true } as never)).toMatch(/Unknown or unsupported config key: evil/);
    expect(validateGameConfig({ passBucketAdjacency: [["a", "b"]] })).toMatch(/passBucketAdjacency/);
  });

  it.each([
    [{ crowdMode: "banana" }, /crowdMode/],
    [{ snapBurstMinReports: 0 }, /snapBurstMinReports/],
    [{ reportQuorumShare: -1 }, /reportQuorumShare/],
    [{ typeVoteStableShare: 1.5 }, /typeVoteStableShare/],
    [{ reportingBonusCredits: 2.5 }, /reportingBonusCredits/],
    [{ bustedTopUp: "yes" }, /bustedTopUp/],
    [{ reportMarginAutoTrust: 0.9, reportMarginSuspicious: 0.8 }, /reportMarginSuspicious/],
  ])("rejects %j", (config, message) => {
    expect(validateGameConfig(config as never)).toMatch(message);
  });

  it("rejects extra keys inside buckets", () => {
    expect(validateGameConfig({ buckets: { run: ["0"], pass: ["0"], kick: ["0"] } as never })).toMatch(/buckets/);
  });
});

describe("resolveCrowdConfig / defaultGameConfig", () => {
  it("falls back to the snap burst window for moments when no moment window is set", () => {
    const base = defaultGameConfig();
    expect(resolveCrowdConfig(base).momentBurstWindowSeconds).toBe(CROWD_DEFAULTS.momentBurstWindowSeconds);
    expect(resolveCrowdConfig({ ...base, snapBurstWindowSeconds: 4 }).momentBurstWindowSeconds).toBe(4);
    expect(
      resolveCrowdConfig({ ...base, snapBurstWindowSeconds: 4, momentBurstWindowSeconds: 6 }).momentBurstWindowSeconds,
    ).toBe(6);
  });

  it("returns a fresh copy each time", () => {
    const a = defaultGameConfig();
    a.buckets.run.push("mutated");
    expect(defaultGameConfig().buckets.run).not.toContain("mutated");
  });
});
