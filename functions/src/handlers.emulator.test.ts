// Integration tests against the real Firestore emulator — exercises actual
// reads/writes/transactions/batches, not just the pure math in
// settlement.test.ts. Run via `npm run test:emulator` (wraps this file with
// `firebase emulators:exec`); excluded from the default `vitest run` (see
// vitest.config.ts) since a bare `npx vitest run` has no emulator to talk to.

import { Timestamp } from "firebase-admin/firestore";
import { beforeEach, describe, expect, it } from "vitest";
import {
  advanceAfterVoidHandler,
  recomputeLeaderboard,
  settlePlayHandler,
  topUpBustedPlayersHandler,
  undoLastSettlementHandler,
} from "./handlers";
import { buildSettlementPlan, clampStakeToBalance, computeSettlement, ledgerDocId } from "./settlement";
import { clearFirestoreEmulator, getTestFirestore } from "./emulator-test-utils";
import type { Game, LedgerEntry, Leaderboard, Play, Player } from "./types";

const db = getTestFirestore();
const GAME_ID = "test-game";

function ts(millis: number): Timestamp {
  return Timestamp.fromMillis(millis);
}

async function seedGame(overrides: Partial<Game> = {}): Promise<void> {
  const game: Game = {
    status: "live",
    config: {
      lockWindowSeconds: 10,
      grubstake: 1000,
      minStake: 1,
      buckets: { run: ["loss", "0", "1", "2", "3", "4", "5+"], pass: ["interception", "sack", "0", "16+"] },
      bustedTopUp: false,
    },
    currentPlayId: "0001",
    period: "Q1",
    operatorUids: ["operator-1"],
    ...overrides,
  };
  await db.doc(`games/${GAME_ID}`).set(game);
}

async function seedPlayer(uid: string, balance: number): Promise<void> {
  const player: Player = {
    displayName: uid,
    balance,
    stats: { typeBets: 0, typeCorrect: 0, typeWrong: 0, resultCorrect: 0 },
  };
  await db.doc(`games/${GAME_ID}/players/${uid}`).set(player);
}

async function seedPlay(playId: string, play: Partial<Play>): Promise<void> {
  await db.doc(`games/${GAME_ID}/plays/${playId}`).set({
    state: "open",
    openedAt: ts(0),
    ...play,
  });
}

async function seedWager(
  playId: string,
  playerUid: string,
  typePick: "run" | "pass",
  bucketPick: string,
  typeStake: number,
  resultStake: number,
  placedAtMillis: number,
): Promise<void> {
  await db.doc(`games/${GAME_ID}/plays/${playId}/wagers/${playerUid}-${placedAtMillis}`).set({
    playerUid,
    typePick,
    bucketPick,
    typeStake,
    resultStake,
    placedAt: ts(placedAtMillis),
  });
}

async function getPlayer(uid: string): Promise<Player> {
  const snap = await db.doc(`games/${GAME_ID}/players/${uid}`).get();
  return snap.data() as Player;
}

async function getPlay(playId: string): Promise<Play> {
  const snap = await db.doc(`games/${GAME_ID}/plays/${playId}`).get();
  return snap.data() as Play;
}

async function getGame(): Promise<Game> {
  const snap = await db.doc(`games/${GAME_ID}`).get();
  return snap.data() as Game;
}

async function getLedgerEntries(playId: string): Promise<LedgerEntry[]> {
  const snap = await db.collection(`games/${GAME_ID}/ledger`).where("playId", "==", playId).get();
  return snap.docs.map((d) => d.data() as LedgerEntry);
}

async function getLeaderboard(): Promise<Leaderboard | undefined> {
  const snap = await db.doc(`games/${GAME_ID}/public/leaderboard`).get();
  return snap.data() as Leaderboard | undefined;
}

beforeEach(async () => {
  await clearFirestoreEmulator();
});

describe("settlePlayHandler", () => {
  it("settles the DESIGN.md §4.3 worked example end-to-end", async () => {
    const SNAP_MILLIS = 100_000;
    await seedGame();
    await seedPlayer("A", 1000);
    await seedPlayer("B", 1000);
    await seedPlayer("C", 1000);
    await seedPlayer("D", 1000);
    await seedPlay("0001", {
      state: "locked",
      snapAt: ts(SNAP_MILLIS),
      result: { type: "run", bucket: "3" },
    });
    // All placed well before the 10s cutoff.
    await seedWager("0001", "A", "run", "3", 100, 0, SNAP_MILLIS - 20_000);
    await seedWager("0001", "B", "run", "1", 50, 0, SNAP_MILLIS - 20_000);
    await seedWager("0001", "C", "pass", "0", 200, 0, SNAP_MILLIS - 20_000);
    await seedWager("0001", "D", "pass", "sack", 50, 0, SNAP_MILLIS - 20_000);

    await settlePlayHandler(db, GAME_ID, "0001");

    expect((await getPlayer("A")).balance).toBe(1000 - 100 + 266);
    expect((await getPlayer("B")).balance).toBe(1000 - 50 + 133);
    expect((await getPlayer("C")).balance).toBe(1000 - 200);
    expect((await getPlayer("D")).balance).toBe(1000 - 50);

    const play = await getPlay("0001");
    expect(play.state).toBe("settled");
    expect(play.settlement?.typePool).toBe(400);
    expect(play.settlement?.typeWinners).toBe(2);

    const nextPlay = await getPlay("0002");
    expect(nextPlay.state).toBe("open");
    expect((await getGame()).currentPlayId).toBe("0002");

    const ledger = await getLedgerEntries("0001");
    expect(ledger).toHaveLength(4);
    expect(ledger.find((e) => e.playerUid === "A")?.delta).toBe(166);
    expect(ledger.find((e) => e.playerUid === "C")?.delta).toBe(-200);

    // DESIGN.md §8: recomputed as part of settlement.
    const leaderboard = await getLeaderboard();
    expect(leaderboard?.topBalance[0].uid).toBe("A");
    expect(leaderboard?.topBalance[0].balance).toBe(1166);
    expect(leaderboard?.accuracy.mode).toBe("top5"); // only 4 players total, well under the perfect-count threshold
    expect(leaderboard?.accuracy.entries?.map((e) => e.uid).sort()).toEqual(["A", "B", "C", "D"]);
    expect(leaderboard?.accuracy.entries?.find((e) => e.uid === "A")?.wrong).toBe(0);
    expect(leaderboard?.accuracy.entries?.find((e) => e.uid === "C")?.wrong).toBe(1);
  });

  it("excludes a wager revision placed after the retroactive cutoff", async () => {
    const SNAP_MILLIS = 100_000;
    await seedGame();
    await seedPlayer("A", 1000);
    await seedPlay("0001", {
      state: "locked",
      snapAt: ts(SNAP_MILLIS),
      result: { type: "run", bucket: "3" },
    });
    // First (valid) pick, then a late change after the cutoff that must not count.
    await seedWager("0001", "A", "run", "3", 100, 0, SNAP_MILLIS - 20_000);
    await seedWager("0001", "A", "pass", "sack", 999, 0, SNAP_MILLIS - 1_000); // inside 10s window, after cutoff

    await settlePlayHandler(db, GAME_ID, "0001");

    // The late revision must not apply — A's counted stake is still the
    // first (run/3) pick, which wins solo (degenerate case: stake back).
    expect((await getPlayer("A")).balance).toBe(1000);
  });

  it("refuses to settle a play out of sequence", async () => {
    await seedGame({ currentPlayId: "0002" });
    await seedPlay("0001", { state: "open" }); // previous play never settled or voided
    await seedPlay("0002", {
      state: "locked",
      snapAt: ts(100_000),
      result: { type: "run", bucket: "0" },
    });

    // Logged and skipped rather than thrown: the trigger retries on throw,
    // and nothing it could do on a retry would make this play settleable.
    await settlePlayHandler(db, GAME_ID, "0002");
    expect((await getPlay("0002")).state).toBe("locked");
    expect(await getLedgerEntries("0002")).toHaveLength(0);
  });

  it("is idempotent — calling it twice on an already-settled play is a no-op", async () => {
    await seedGame();
    await seedPlayer("A", 1000);
    await seedPlay("0001", {
      state: "locked",
      snapAt: ts(100_000),
      result: { type: "run", bucket: "0" },
    });
    await seedWager("0001", "A", "run", "0", 100, 0, 80_000);

    await settlePlayHandler(db, GAME_ID, "0001");
    const balanceAfterFirst = (await getPlayer("A")).balance;

    await settlePlayHandler(db, GAME_ID, "0001");
    expect((await getPlayer("A")).balance).toBe(balanceAfterFirst);
  });

  it("recovers a play stuck in 'settling' (simulated crash mid-settlement) without double-paying", async () => {
    await seedGame();
    await seedPlayer("A", 1000);
    await seedPlayer("B", 1000);
    await seedPlay("0001", {
      state: "settling", // as if a prior invocation claimed it and then died
      snapAt: ts(100_000),
      result: { type: "run", bucket: "0" },
    });
    await seedWager("0001", "A", "run", "0", 100, 0, 80_000); // wins
    await seedWager("0001", "B", "pass", "0", 100, 0, 80_000); // loses

    // Simulate that A's payout was already committed by the dead attempt
    // (deterministic ledger doc, absolute balance, incremented stats) but
    // B's was not — a batch.commit() landed for A before the crash.
    await db.doc(`games/${GAME_ID}/players/A`).update({
      balance: 1100,
      "stats.typeBets": 1,
      "stats.typeCorrect": 1,
    });
    await db.doc(`games/${GAME_ID}/ledger/0001_A`).set({
      delta: 100,
      balanceAfter: 1100,
      reason: "settlement",
      playerUid: "A",
      playId: "0001",
      createdAt: ts(50_000),
    });

    await settlePlayHandler(db, GAME_ID, "0001");

    // A must not be paid or scored a second time; B's payout must still land.
    const playerA = await getPlayer("A");
    expect(playerA.balance).toBe(1100);
    expect(playerA.stats.typeBets).toBe(1);
    const playerB = await getPlayer("B");
    expect(playerB.balance).toBe(900);
    expect(playerB.stats.typeBets).toBe(1);
    expect(playerB.stats.typeWrong).toBe(1);
    expect((await getPlay("0001")).state).toBe("settled");
    expect((await getLedgerEntries("0001")).length).toBe(2);
  });
});

describe("advanceAfterVoidHandler", () => {
  it("opens the next play and advances currentPlayId, with no money movement", async () => {
    await seedGame({ currentPlayId: "0001" });
    await seedPlayer("A", 1000);
    await seedPlay("0001", { state: "voided" });

    await advanceAfterVoidHandler(db, GAME_ID, "0001");

    expect((await getPlay("0002")).state).toBe("open");
    expect((await getGame()).currentPlayId).toBe("0002");
    expect((await getPlayer("A")).balance).toBe(1000);
  });

  it("is idempotent — a second call after currentPlayId already advanced is a no-op", async () => {
    await seedGame({ currentPlayId: "0001" });
    await seedPlay("0001", { state: "voided" });

    await advanceAfterVoidHandler(db, GAME_ID, "0001");
    await advanceAfterVoidHandler(db, GAME_ID, "0001"); // currentPlayId is now "0002", not "0001"

    expect((await getGame()).currentPlayId).toBe("0002");
  });
});

describe("undoLastSettlementHandler", () => {
  async function settleASimplePlay() {
    await seedGame({ currentPlayId: "0001", operatorUids: ["op-1"] });
    await seedPlayer("A", 1000);
    await seedPlayer("B", 1000);
    await seedPlay("0001", {
      state: "locked",
      snapAt: ts(100_000),
      result: { type: "run", bucket: "0" },
    });
    await seedWager("0001", "A", "run", "0", 100, 0, 80_000);
    await seedWager("0001", "B", "pass", "0", 100, 0, 80_000);
    await settlePlayHandler(db, GAME_ID, "0001");
  }

  it("reverses balances and stats, and rewinds currentPlayId to the corrected play", async () => {
    await settleASimplePlay();
    const balanceABeforeUndo = (await getPlayer("A")).balance;
    const balanceBBeforeUndo = (await getPlayer("B")).balance;
    // Sanity: settlement actually moved money for both players.
    expect(balanceABeforeUndo).not.toBe(1000);
    expect(balanceBBeforeUndo).not.toBe(1000);

    const result = await undoLastSettlementHandler(db, GAME_ID, "0001", "op-1");
    expect(result.undone).toBe(2);

    expect((await getPlayer("A")).balance).toBe(1000);
    expect((await getPlayer("B")).balance).toBe(1000);
    expect((await getPlayer("A")).stats.typeBets).toBe(0);

    const play = await getPlay("0001");
    expect(play.state).toBe("locked");
    expect(play.result).toBeUndefined();
    expect(play.settlement?.reversedBy).toBeTruthy();

    expect((await getGame()).currentPlayId).toBe("0001");

    // DESIGN.md §8: recomputed after undo too, since stats reverted.
    const leaderboard = await getLeaderboard();
    expect(leaderboard?.accuracy.entries?.every((e) => e.wrong === 0)).toBe(true);
  });

  it("rejects a non-operator", async () => {
    await settleASimplePlay();
    await expect(undoLastSettlementHandler(db, GAME_ID, "0001", "not-an-operator")).rejects.toThrow(
      /Only operators/,
    );
  });

  it("rejects undoing an already-undone play", async () => {
    await settleASimplePlay();
    await undoLastSettlementHandler(db, GAME_ID, "0001", "op-1");
    await expect(undoLastSettlementHandler(db, GAME_ID, "0001", "op-1")).rejects.toThrow(/not in a settled state/);
  });

  it("rejects undoing when a later play has already progressed", async () => {
    await settleASimplePlay();
    await db.doc(`games/${GAME_ID}/plays/0002`).update({ state: "locked", snapAt: ts(200_000) });

    await expect(undoLastSettlementHandler(db, GAME_ID, "0001", "op-1")).rejects.toThrow(/already progressed/);
  });

  it("reverses stats using the counted (pre-cutoff) wager, not whatever revision is latest", async () => {
    // A's counted pick (run/"0", placed well before the cutoff) wins; A then
    // changes their mind to pass/"sack" *after* the cutoff but before SNAP —
    // legal (the play is still "open" until SNAP), and that later revision is
    // what stands as "latest" even though it never counted for scoring.
    await seedGame({ currentPlayId: "0001", operatorUids: ["op-1"] });
    await seedPlayer("A", 1000);
    await seedPlay("0001", {
      state: "locked",
      snapAt: ts(100_000), // cutoff = 100_000 - 10_000 = 90_000
      result: { type: "run", bucket: "0" },
    });
    await seedWager("0001", "A", "run", "0", 100, 0, 80_000); // counted: correct pick
    await seedWager("0001", "A", "pass", "sack", 100, 0, 95_000); // latest, but after cutoff: doesn't count

    await settlePlayHandler(db, GAME_ID, "0001");
    const settled = await getPlayer("A");
    expect(settled.stats.typeCorrect).toBe(1); // scored on the counted (run) pick
    expect(settled.stats.resultCorrect).toBe(1);

    await undoLastSettlementHandler(db, GAME_ID, "0001", "op-1");

    const undone = await getPlayer("A");
    expect(undone.balance).toBe(1000);
    expect(undone.stats.typeBets).toBe(0);
    expect(undone.stats.typeCorrect).toBe(0);
    expect(undone.stats.typeWrong).toBe(0);
    expect(undone.stats.resultCorrect).toBe(0);
  });

  it("recomputes the public leaderboard doc to reflect the reversed stats", async () => {
    await settleASimplePlay();
    await undoLastSettlementHandler(db, GAME_ID, "0001", "op-1");

    const leaderboard = await getLeaderboard();
    expect(leaderboard?.topBalance.find((e) => e.uid === "A")?.balance).toBe(1000);
    expect(leaderboard?.topBalance.find((e) => e.uid === "B")?.balance).toBe(1000);
    expect(leaderboard?.accuracy.entries?.every((e) => e.wrong === 0)).toBe(true);
  });
});

// Regression tests for REVIEW.md #1-#3 and #11: settlement generations, the
// undo claim, stored settlement plans, and the reporting-penalty floor.
describe("settlement generations and undo claims", () => {
  async function seedSimplePlay(balanceA = 100) {
    await seedGame({ currentPlayId: "0001", operatorUids: ["op-1"] });
    await seedPlayer("A", balanceA);
    await seedPlayer("B", 1000);
    await seedPlay("0001", { state: "locked", snapAt: ts(100_000), result: { type: "run", bucket: "0" } });
    await seedWager("0001", "A", "pass", "0", balanceA, 0, 80_000); // loses
    await seedWager("0001", "B", "run", "0", 100, 0, 80_000); // wins
  }

  it("re-settles after undo with fresh ledger entries, and can be undone again (#1)", async () => {
    await seedSimplePlay();
    await settlePlayHandler(db, GAME_ID, "0001");
    expect((await getPlayer("A")).balance).toBe(0);
    expect((await getPlayer("B")).balance).toBe(1100);

    await undoLastSettlementHandler(db, GAME_ID, "0001", "op-1");
    expect((await getPlayer("A")).balance).toBe(100);
    expect((await getPlayer("B")).balance).toBe(1000);
    expect((await getPlay("0001")).settlementGen).toBe(1);

    // Operator re-enters the (corrected) result.
    await db.doc(`games/${GAME_ID}/plays/0001`).update({ result: { type: "pass", bucket: "0" } });
    await settlePlayHandler(db, GAME_ID, "0001");
    expect((await getPlay("0001")).state).toBe("settled");
    expect((await getPlayer("A")).balance).toBe(200);
    expect((await getPlayer("B")).balance).toBe(900);
    const statsA = (await getPlayer("A")).stats;
    expect(statsA.typeBets).toBe(1);
    expect(statsA.typeCorrect).toBe(1);
    expect(statsA.typeWrong).toBe(0);
    expect((await db.doc(`games/${GAME_ID}/ledger/${ledgerDocId("0001", "A", 1)}`).get()).exists).toBe(true);

    // A second undo reverses only generation 1.
    await undoLastSettlementHandler(db, GAME_ID, "0001", "op-1");
    expect((await getPlayer("A")).balance).toBe(100);
    expect((await getPlayer("B")).balance).toBe(1000);
    expect((await getPlayer("A")).stats.typeBets).toBe(0);
    expect((await getPlay("0001")).settlementGen).toBe(2);
  });

  it("reverses a settlement once when two undos race (#2)", async () => {
    await seedSimplePlay();
    await settlePlayHandler(db, GAME_ID, "0001");

    const results = await Promise.allSettled([
      undoLastSettlementHandler(db, GAME_ID, "0001", "op-1"),
      undoLastSettlementHandler(db, GAME_ID, "0001", "op-1"),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await getPlayer("A")).balance).toBe(100);
    expect((await getPlayer("B")).balance).toBe(1000);
  });

  it("resumes an interrupted undo without reversing anything twice (#2)", async () => {
    await seedSimplePlay();
    await settlePlayHandler(db, GAME_ID, "0001");
    // Simulate an undo that claimed the play and reversed only A before dying.
    await db.doc(`games/${GAME_ID}/plays/0001`).update({ state: "undoing" });
    await db.doc(`games/${GAME_ID}/players/A`).update({ balance: 100, "stats.typeBets": 0, "stats.typeWrong": 0 });
    await db.doc(`games/${GAME_ID}/ledger/0001_A_undo`).set({
      delta: 100,
      balanceAfter: 100,
      reason: "undo",
      playerUid: "A",
      playId: "0001",
      createdAt: ts(1),
      gen: 0,
    });

    await undoLastSettlementHandler(db, GAME_ID, "0001", "op-1");
    expect((await getPlayer("A")).balance).toBe(100);
    expect((await getPlayer("A")).stats.typeBets).toBe(0);
    expect((await getPlayer("B")).balance).toBe(1000);
    expect((await getPlay("0001")).state).toBe("locked");
  });

  it("recovery replays the stored plan instead of re-clamping post-payout balances (#3)", async () => {
    await seedSimplePlay(1000); // A stakes all 1000 on the loser
    // The dead attempt claimed the play, stored its plan from the
    // pre-settlement balances, and paid A (to 0) before dying.
    const counted = new Map([
      ["A", clampStakeToBalance({ playerUid: "A", typePick: "pass", bucketPick: "0", typeStake: 1000, resultStake: 0 }, 1000)],
      ["B", clampStakeToBalance({ playerUid: "B", typePick: "run", bucketPick: "0", typeStake: 100, resultStake: 0 }, 1000)],
    ]);
    const plan = buildSettlementPlan("0001", 0, 90_000, computeSettlement(counted, { type: "run", bucket: "0" }), []);
    await db.doc(`games/${GAME_ID}/plays/0001`).update({ state: "settling", settlementGen: 0 });
    await db.doc(`games/${GAME_ID}/plays/0001/settlementPlans/g0`).set(JSON.parse(JSON.stringify(plan)));
    await db.doc(`games/${GAME_ID}/players/A`).update({ balance: 0, "stats.typeBets": 1, "stats.typeWrong": 1 });
    await db.doc(`games/${GAME_ID}/ledger/0001_A`).set({
      delta: -1000,
      balanceAfter: 0,
      reason: "settlement",
      playerUid: "A",
      playId: "0001",
      createdAt: ts(1),
    });

    await settlePlayHandler(db, GAME_ID, "0001");
    expect((await getPlayer("B")).balance).toBe(2000); // 1000 − 100 + the full 1100 pool
    expect((await getPlayer("A")).balance).toBe(0);
    expect((await getPlay("0001")).state).toBe("settled");
    expect((await getGame()).currentPlayId).toBe("0002");
  });

  it("floors a reporting penalty at zero rather than taking a balance negative (#11)", async () => {
    await seedGame({
      currentPlayId: "0001",
      config: {
        lockWindowSeconds: 10,
        grubstake: 1000,
        minStake: 1,
        buckets: { run: ["0", "1"], pass: ["0"] },
        bustedTopUp: false,
        crowdMode: "live",
        reportingBonusCredits: 3,
      },
    });
    await seedPlayer("A", 100);
    await seedPlayer("B", 1000);
    await seedPlay("0001", { state: "locked", snapAt: ts(100_000), result: { type: "run", bucket: "0" } });
    await seedWager("0001", "A", "pass", "0", 100, 0, 80_000); // all-in on the loser
    await seedWager("0001", "B", "run", "0", 100, 0, 80_000); // a winner, so A's stake is actually lost
    // A's self-serving type report matches A's own losing wager → penalty.
    await db.doc(`games/${GAME_ID}/plays/0001/reports/r1`).set({
      playerUid: "A",
      phase: "type",
      value: "pass",
      reportedAt: ts(101_000),
    });

    await settlePlayHandler(db, GAME_ID, "0001");
    expect((await getPlayer("A")).balance).toBe(0);
    const reasons = (await getLedgerEntries("0001")).map((e) => e.reason);
    expect(reasons.filter((r) => r.startsWith("reporting"))).toEqual([]); // floored to zero: no entry
  });
});

describe("topUpBustedPlayersHandler (DESIGN.md §4.3)", () => {
  it("tops busted players back up once, and only when the game opts in", async () => {
    await seedGame({ currentPlayId: "0007", config: { ...(await defaultConfig()), bustedTopUp: true } });
    await seedPlayer("busted", 0);
    await seedPlayer("negative", -3);
    await seedPlayer("fine", 500);

    expect((await topUpBustedPlayersHandler(db, GAME_ID)).toppedUp).toBe(2);
    expect((await getPlayer("busted")).balance).toBe(100);
    expect((await getPlayer("negative")).balance).toBe(100);
    expect((await getPlayer("fine")).balance).toBe(500);
    const entry = (await db.doc(`games/${GAME_ID}/ledger/topup_half2_negative`).get()).data() as LedgerEntry;
    expect(entry).toMatchObject({ delta: 103, balanceAfter: 100, reason: "topup", playId: "0007" });

    // Idempotent: a retry, even after the balance drops again, pays nothing more.
    await db.doc(`games/${GAME_ID}/players/busted`).update({ balance: 0 });
    expect((await topUpBustedPlayersHandler(db, GAME_ID)).toppedUp).toBe(0);
    expect((await getPlayer("busted")).balance).toBe(0);
  });

  it("does nothing when bustedTopUp is off", async () => {
    await seedGame(); // bustedTopUp: false
    await seedPlayer("busted", 0);
    expect((await topUpBustedPlayersHandler(db, GAME_ID)).toppedUp).toBe(0);
    expect((await getPlayer("busted")).balance).toBe(0);
  });

  async function defaultConfig() {
    return (await import("./crowd/config")).defaultGameConfig();
  }
});

describe("recomputeLeaderboard (query-based)", () => {
  async function seedWithWrong(uid: string, balance: number, typeWrong: number) {
    await db.doc(`games/${GAME_ID}/players/${uid}`).set({
      displayName: uid,
      balance,
      stats: { typeBets: typeWrong, typeCorrect: 0, typeWrong, resultCorrect: 0 },
    });
  }

  it("shows a perfect-count banner while more than five players are perfect", async () => {
    await seedGame();
    for (let i = 0; i < 6; i++) await seedWithWrong(`p${i}`, 1000 + i, 0);
    await recomputeLeaderboard(db, GAME_ID);
    const board = await getLeaderboard();
    expect(board?.accuracy).toEqual({ mode: "perfect-count", perfectCount: 6 });
    expect(board?.topBalance[0]).toEqual({ uid: "p5", name: "p5", balance: 1005 });
  });

  it("shows the top five with a tie note at the boundary", async () => {
    await seedGame();
    const wrongs = [0, 1, 1, 2, 2, 2, 2];
    for (const [i, w] of wrongs.entries()) await seedWithWrong(`p${i}`, 1000, w);
    await recomputeLeaderboard(db, GAME_ID);
    const accuracy = (await getLeaderboard())?.accuracy;
    expect(accuracy?.mode).toBe("top5");
    expect(accuracy?.entries?.map((e) => e.wrong)).toEqual([0, 1, 1, 2, 2]);
    expect(accuracy?.tieNote).toBe("…and 4 tied at 2 wrong");
  });

  it("tolerates a player doc with no displayName", async () => {
    await seedGame();
    await db.doc(`games/${GAME_ID}/players/anon`).set({
      balance: 5000,
      stats: { typeBets: 0, typeCorrect: 0, typeWrong: 0, resultCorrect: 0 },
    });
    await recomputeLeaderboard(db, GAME_ID);
    expect((await getLeaderboard())?.topBalance[0]).toEqual({ uid: "anon", name: "", balance: 5000 });
  });
});
