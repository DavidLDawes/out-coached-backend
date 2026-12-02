import { describe, expect, it } from "vitest";
import {
  adjacentPlayId,
  appliedDelta,
  buildSettlementPlan,
  clampStakeToBalance,
  computeSettlement,
  ledgerDocId,
  selectCountedWagers,
  settlePool,
  topUpDelta,
  type CountedWager,
  type WagerLike,
} from "./settlement";

function wager(
  playerUid: string,
  typePick: "run" | "pass",
  bucketPick: string,
  typeStake: number,
  resultStake: number,
): CountedWager {
  return { playerUid, typePick, bucketPick, typeStake, resultStake };
}

describe("settlePool — DESIGN.md §4.3 worked example", () => {
  it("splits the type pool pro-rata among winners, burning floor breakage", () => {
    const wagers = new Map<string, CountedWager>([
      ["A", wager("A", "run", "3", 100, 0)],
      ["B", wager("B", "run", "1", 50, 0)],
      ["C", wager("C", "pass", "0", 200, 0)],
      ["D", wager("D", "pass", "sack", 50, 0)],
    ]);

    const outcome = settlePool(
      wagers,
      (w) => w.typeStake,
      (w) => w.typePick === "run",
    );

    expect(outcome.pool).toBe(400);
    expect(outcome.winningStakes).toBe(150);
    expect(outcome.winnerCount).toBe(2);
    expect(outcome.payouts.get("A")).toBe(266);
    expect(outcome.payouts.get("B")).toBe(133);
    expect(outcome.payouts.get("C")).toBe(0);
    expect(outcome.payouts.get("D")).toBe(0);
    // 266 + 133 = 399 < 400 — the floor breakage is burned, never overpaid.
    expect((outcome.payouts.get("A") ?? 0) + (outcome.payouts.get("B") ?? 0)).toBeLessThan(
      outcome.pool,
    );
  });
});

describe("settlePool — edge cases", () => {
  it("pushes (refunds every stake) when nobody picked the winning side", () => {
    const wagers = new Map<string, CountedWager>([
      ["A", wager("A", "run", "3", 100, 0)],
      ["B", wager("B", "run", "1", 50, 0)],
    ]);

    const outcome = settlePool(
      wagers,
      (w) => w.typeStake,
      (w) => w.typePick === "pass",
    );

    expect(outcome.winningStakes).toBe(0);
    expect(outcome.payouts.get("A")).toBe(100);
    expect(outcome.payouts.get("B")).toBe(50);
  });

  it("degenerates to returning every stake when everyone wins", () => {
    const wagers = new Map<string, CountedWager>([
      ["A", wager("A", "run", "3", 100, 0)],
      ["B", wager("B", "run", "1", 50, 0)],
    ]);

    const outcome = settlePool(
      wagers,
      (w) => w.typeStake,
      (w) => w.typePick === "run",
    );

    expect(outcome.payouts.get("A")).toBe(100);
    expect(outcome.payouts.get("B")).toBe(50);
  });

  it("ignores players who staked 0 on this pool", () => {
    const wagers = new Map<string, CountedWager>([["A", wager("A", "run", "3", 0, 0)]]);
    const outcome = settlePool(
      wagers,
      (w) => w.typeStake,
      (w) => w.typePick === "run",
    );
    expect(outcome.pool).toBe(0);
    expect(outcome.payouts.size).toBe(0);
  });
});

describe("computeSettlement", () => {
  it("requires both type and bucket to match for a result-pool win (buckets aren't unique across types)", () => {
    // Both run and pass bucket lists contain "0" — a run pick of "0" must
    // NOT win when the actual result is pass/"0".
    const wagers = new Map<string, CountedWager>([
      ["A", wager("A", "run", "0", 10, 40)],
      ["B", wager("B", "pass", "0", 10, 60)],
    ]);

    const summary = computeSettlement(wagers, { type: "pass", bucket: "0" });

    const a = summary.players.find((p) => p.playerUid === "A")!;
    const b = summary.players.find((p) => p.playerUid === "B")!;
    expect(a.resultCorrect).toBe(false);
    expect(b.resultCorrect).toBe(true);
    expect(a.resultPayout).toBe(0);
    expect(b.resultPayout).toBe(100); // sole winner takes the whole result pool
  });

  it("computes net delta as payouts minus stakes", () => {
    const wagers = new Map<string, CountedWager>([["A", wager("A", "run", "3", 100, 50)]]);
    const summary = computeSettlement(wagers, { type: "run", bucket: "3" });
    const a = summary.players[0];
    // Sole participant in both pools -> wins everything back (degenerate case).
    expect(a.typePayout).toBe(100);
    expect(a.resultPayout).toBe(50);
    expect(a.delta).toBe(0);
  });
});

describe("selectCountedWagers — DESIGN.md §2.1 retroactive cutoff", () => {
  const CUTOFF = 10_000;

  function rev(playerUid: string, placedAtMillis: number, typeStake: number): WagerLike {
    return { playerUid, typePick: "run", bucketPick: "0", typeStake, resultStake: 0, placedAtMillis };
  }

  it("counts the latest revision at or before the cutoff, ignoring later ones", () => {
    const revisions = [
      rev("A", 1_000, 10),
      rev("A", 5_000, 20), // this one should count
      rev("A", 15_000, 999), // after cutoff — must not apply
    ];
    const counted = selectCountedWagers(revisions, CUTOFF);
    expect(counted.get("A")?.typeStake).toBe(20);
  });

  it("excludes a player whose first-ever revision is after the cutoff", () => {
    const revisions = [rev("A", 15_000, 10)];
    const counted = selectCountedWagers(revisions, CUTOFF);
    expect(counted.has("A")).toBe(false);
  });

  it("treats a revision exactly at the cutoff as counted (inclusive)", () => {
    const revisions = [rev("A", CUTOFF, 10)];
    const counted = selectCountedWagers(revisions, CUTOFF);
    expect(counted.get("A")?.typeStake).toBe(10);
  });
});

describe("clampStakeToBalance", () => {
  it("passes through when stakes already fit the balance", () => {
    const w = wager("A", "run", "0", 40, 40);
    expect(clampStakeToBalance(w, 100)).toEqual(w);
  });

  it("scales both stakes down proportionally when they exceed balance", () => {
    const w = wager("A", "run", "0", 60, 40);
    const clamped = clampStakeToBalance(w, 50);
    expect(clamped.typeStake + clamped.resultStake).toBe(50);
    expect(clamped.typeStake).toBe(30); // floor(60 * 50 / 100)
    expect(clamped.resultStake).toBe(20);
  });

  it("zeroes both stakes when balance is exhausted", () => {
    const w = wager("A", "run", "0", 10, 10);
    const clamped = clampStakeToBalance(w, 0);
    expect(clamped.typeStake).toBe(0);
    expect(clamped.resultStake).toBe(0);
  });
});

describe("adjacentPlayId", () => {
  it("increments and decrements preserving zero-padded width", () => {
    expect(adjacentPlayId("0007", 1)).toBe("0008");
    expect(adjacentPlayId("0007", -1)).toBe("0006");
  });

  it("returns null decrementing before the first play", () => {
    expect(adjacentPlayId("0001", -1)).toBeNull();
  });
});

describe("ledger generations and settlement plans", () => {
  it("keeps the original ledger ID shape for generation 0", () => {
    expect(ledgerDocId("0007", "uid1", 0)).toBe("0007_uid1");
    expect(ledgerDocId("0007", "uid1", 0, "reporting_type")).toBe("0007_uid1_reporting_type");
    expect(ledgerDocId("0007", "uid1", 2)).toBe("0007_g2_uid1");
    expect(ledgerDocId("0007", "uid1", 2, "reporting_result")).toBe("0007_g2_uid1_reporting_result");
  });

  it("orders settlement ops before reporting ops and floors only penalties", () => {
    const counted = new Map([
      ["a", { playerUid: "a", typePick: "run" as const, bucketPick: "0", typeStake: 10, resultStake: 0 }],
      ["b", { playerUid: "b", typePick: "pass" as const, bucketPick: "0", typeStake: 10, resultStake: 0 }],
    ]);
    const summary = computeSettlement(counted, { type: "run", bucket: "0" });
    const plan = buildSettlementPlan("0001", 1, 5_000, summary, [
      { uid: "b", delta: -3, reason: "reporting_penalty", pool: "type" },
      { uid: "a", delta: 3, reason: "reporting_bonus", pool: "type" },
    ]);
    expect(plan.ops.map((op) => [op.docId, op.reason, op.floorAtZero ?? false])).toEqual([
      ["0001_g1_a", "settlement", false],
      ["0001_g1_b", "settlement", false],
      ["0001_g1_b_reporting_type", "reporting_penalty", true],
      ["0001_g1_a_reporting_type", "reporting_bonus", false],
    ]);
    expect(plan.ops[0].statsInc).toEqual({ typeBets: 1, typeCorrect: 1, typeWrong: 0, resultCorrect: 1 });
    expect(plan.ops[1].statsInc).toEqual({ typeBets: 1, typeCorrect: 0, typeWrong: 1, resultCorrect: 0 });
    expect(plan).toMatchObject({ gen: 1, cutoffAtMillis: 5_000, typePool: 20, typeWinners: 1 });
  });

  it("appliedDelta floors penalties at the balance and computes top-ups", () => {
    expect(appliedDelta({ delta: -3, floorAtZero: true }, 10)).toBe(-3);
    expect(appliedDelta({ delta: -3, floorAtZero: true }, 1)).toBe(-1);
    expect(appliedDelta({ delta: -3, floorAtZero: true }, 0)).toBe(0);
    expect(appliedDelta({ delta: -50 }, 0)).toBe(-50);
    expect(appliedDelta({ delta: 0, topUpTo: 100 }, -3)).toBe(103);
    expect(appliedDelta({ delta: 0, topUpTo: 100 }, 5)).toBe(0);
    expect(topUpDelta(0, 100)).toBe(100);
  });

  it("breaks same-timestamp revision ties by revision ID, not input order", () => {
    const base = { playerUid: "a", typeStake: 1, resultStake: 0, placedAtMillis: 1_000 };
    const r1 = { ...base, typePick: "run" as const, bucketPick: "0", revisionId: "aaa" };
    const r2 = { ...base, typePick: "pass" as const, bucketPick: "0", revisionId: "bbb" };
    expect(selectCountedWagers([r1, r2], 2_000).get("a")?.typePick).toBe("pass");
    expect(selectCountedWagers([r2, r1], 2_000).get("a")?.typePick).toBe("pass");
  });
});
