// The actual business logic behind each Cloud Function, separated from the
// trigger/event glue in index.ts so it can be exercised directly against
// the Firestore emulator in tests — no need to simulate CloudEvents or run
// the Functions emulator to test what these do to Firestore state.

import {
  CollectionReference,
  DocumentReference,
  FieldValue,
  Firestore,
  Timestamp,
} from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { logger } from "firebase-functions/v2";
import {
  adjacentPlayId,
  appliedDelta,
  buildSettlementPlan,
  clampStakeToBalance,
  computeSettlement,
  selectCountedWagers,
  type CountedWager,
  type LedgerOp,
  type ReportingOutcomeLike,
  type SettlementPlan,
  type WagerLike,
} from "./settlement";
import { buildAccuracy, computeTopBalance, TOP_ACCURACY_SIZE, TOP_BALANCE_SIZE } from "./leaderboard";
import { latestPerUid } from "./crowd/consensus";
import { BUSTED_TOP_UP_CREDITS, resolveCrowdConfig } from "./crowd/config";
import {
  evaluateResultReport,
  evaluateTypeReport,
  passLadderOf,
  type ResultDistanceContext,
} from "./crowd/reportingLedger";
import type {
  CrowdReport,
  Game,
  LeaderboardAccuracyEntry,
  LedgerEntry,
  LedgerEntryWrite,
  Play,
  Player,
  WagerRevision,
} from "./types";

/** Firestore's gRPC ALREADY_EXISTS status code. */
const ALREADY_EXISTS = 6;

/** Ops per ledger transaction: each op is one ledger create + at most one player update. */
const LEDGER_TX_CHUNK = 150;

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

/** Every wager revision on a play, in the shape the pure settlement math takes. */
export async function loadWagerRevisions(wagers: CollectionReference): Promise<WagerLike[]> {
  const snap = await wagers.get();
  return snap.docs.map((doc) => {
    const data = doc.data() as WagerRevision;
    return {
      playerUid: data.playerUid,
      typePick: data.typePick,
      bucketPick: data.bucketPick,
      typeStake: data.typeStake,
      resultStake: data.resultStake,
      placedAtMillis: data.placedAt.toMillis(),
      revisionId: doc.id,
    };
  });
}

function displayNameOf(data: Partial<Player> | undefined): string {
  return typeof data?.displayName === "string" ? data.displayName.slice(0, 100) : "";
}

/**
 * DESIGN.md §8 — recomputed after every settlement and every undo (stats
 * change either way). Built from three small queries plus two count
 * aggregations instead of a full players-collection scan, so its cost no
 * longer grows with the number of players in the game.
 */
export async function recomputeLeaderboard(firestore: Firestore, gameId: string): Promise<void> {
  const gameRef = firestore.doc(`games/${gameId}`);
  const players = gameRef.collection("players");

  const [topSnap, perfectAgg] = await Promise.all([
    players.orderBy("balance", "desc").limit(TOP_BALANCE_SIZE).get(),
    players.where("stats.typeWrong", "==", 0).count().get(),
  ]);
  const topBalance = computeTopBalance(
    topSnap.docs.map((doc) => {
      const data = doc.data() as Player;
      return { uid: doc.id, name: displayNameOf(data), balance: data.balance, typeWrong: data.stats?.typeWrong ?? 0 };
    }),
  );

  const perfectCount = perfectAgg.data().count;
  let top: LeaderboardAccuracyEntry[] = [];
  let totalAtBoundary = 0;
  if (perfectCount <= TOP_ACCURACY_SIZE) {
    const accSnap = await players.orderBy("stats.typeWrong", "asc").limit(TOP_ACCURACY_SIZE).get();
    top = accSnap.docs.map((doc) => {
      const data = doc.data() as Player;
      return { uid: doc.id, name: displayNameOf(data), wrong: data.stats.typeWrong };
    });
    if (top.length === TOP_ACCURACY_SIZE) {
      const boundary = top[TOP_ACCURACY_SIZE - 1].wrong;
      totalAtBoundary = (await players.where("stats.typeWrong", "==", boundary).count().get()).data().count;
    }
  }

  await gameRef.collection("public").doc("leaderboard").set({
    topBalance,
    accuracy: buildAccuracy(perfectCount, top, totalAtBoundary),
    updatedAt: FieldValue.serverTimestamp(),
  });

  logger.info("Leaderboard recomputed", { gameId, perfectCount });
}

/**
 * Applies ledger ops idempotently. Each chunk runs in one transaction that
 * reads the chunk's ledger docs and player docs first, skips any op whose
 * ledger doc already exists, and writes the rest as balance increments plus
 * ledger creates. Because the existence check and the writes commit
 * together, a retried or concurrent run can never apply the same op twice,
 * and balanceAfter is the player's real balance at that point.
 */
async function applyLedgerOps(
  firestore: Firestore,
  gameRef: DocumentReference,
  ops: LedgerOp[],
): Promise<{ applied: number; skipped: number }> {
  let applied = 0;
  let skipped = 0;
  for (const opsChunk of chunk(ops, LEDGER_TX_CHUNK)) {
    const result = await firestore.runTransaction(async (tx) => {
      const ledgerRefs = opsChunk.map((op) => gameRef.collection("ledger").doc(op.docId));
      const uids = [...new Set(opsChunk.map((op) => op.uid))];
      const playerRefs = uids.map((uid) => gameRef.collection("players").doc(uid));
      const [ledgerSnaps, playerSnaps] = await Promise.all([tx.getAll(...ledgerRefs), tx.getAll(...playerRefs)]);

      const balances = new Map(uids.map((uid, i) => [uid, (playerSnaps[i].data() as Player | undefined)?.balance ?? 0]));
      // Summed per player and field, so each player gets a single update.
      const increments = new Map<string, Map<string, number>>();
      const increment = (uid: string, field: string, by: number) => {
        if (by === 0) return;
        const fields = increments.get(uid) ?? new Map<string, number>();
        fields.set(field, (fields.get(field) ?? 0) + by);
        increments.set(uid, fields);
      };

      let chunkApplied = 0;
      let chunkSkipped = 0;
      opsChunk.forEach((op, i) => {
        if (ledgerSnaps[i].exists) {
          chunkSkipped += 1;
          return;
        }
        const balance = balances.get(op.uid) ?? 0;
        const delta = appliedDelta(op, balance);
        // A floored penalty or a top-up that would move nothing isn't worth an entry.
        if (delta === 0 && (op.floorAtZero || op.topUpTo !== undefined)) {
          chunkSkipped += 1;
          return;
        }
        balances.set(op.uid, balance + delta);
        increment(op.uid, "balance", delta);
        if (op.statsInc) {
          increment(op.uid, "stats.typeBets", op.statsInc.typeBets);
          increment(op.uid, "stats.typeCorrect", op.statsInc.typeCorrect);
          increment(op.uid, "stats.typeWrong", op.statsInc.typeWrong);
          increment(op.uid, "stats.resultCorrect", op.statsInc.resultCorrect);
        }
        const entry: LedgerEntryWrite = {
          delta,
          balanceAfter: balance + delta,
          reason: op.reason,
          playerUid: op.uid,
          playId: op.playId,
          createdAt: FieldValue.serverTimestamp(),
          gen: op.gen,
        };
        tx.create(ledgerRefs[i], entry);
        chunkApplied += 1;
      });
      for (const [uid, fields] of increments) {
        const update: Record<string, FieldValue> = {};
        for (const [field, by] of fields) if (by !== 0) update[field] = FieldValue.increment(by);
        if (Object.keys(update).length > 0) tx.update(gameRef.collection("players").doc(uid), update);
      }
      return { chunkApplied, chunkSkipped };
    });
    applied += result.chunkApplied;
    skipped += result.chunkSkipped;
  }
  return { applied, skipped };
}

/**
 * DESIGN.md §12.4 — the reporting-accuracy outcomes for a settling play:
 * rewards reporters who agreed with the official outcome, penalizes
 * self-serving disagreement (far miss matching the reporter's own wager).
 * Pure apart from reading the play's reports; the caller folds the result
 * into the settlement plan.
 */
async function computeReportingOutcomes(
  playRef: DocumentReference,
  game: Game,
  result: { type: "run" | "pass"; bucket: string },
  counted: Map<string, CountedWager>,
): Promise<ReportingOutcomeLike[]> {
  const crowd = resolveCrowdConfig(game.config);
  if (crowd.crowdMode !== "live") return [];
  const reportsSnap = await playRef.collection("reports").where("phase", "in", ["type", "result"]).get();
  if (reportsSnap.empty) return [];

  const reports = reportsSnap.docs.map((d) => d.data() as CrowdReport);
  const ctx: ResultDistanceContext = {
    runLadder: game.config.buckets.run,
    passLadder: passLadderOf(game.config.buckets.pass, crowd.passCategoricalBuckets),
    passCategorical: crowd.passCategoricalBuckets,
    adjacency: crowd.passBucketAdjacency,
  };

  const outcomes: ReportingOutcomeLike[] = [];
  for (const pool of ["type", "result"] as const) {
    const latest = latestPerUid(
      reports
        .filter((r) => r.phase === pool)
        .map((r) => ({ uid: r.playerUid, value: r.value, atMillis: r.reportedAt.toMillis() })),
    );
    for (const report of latest.values()) {
      const wager = counted.get(report.uid);
      // §12.6 eligibility: only reporters with an active stake on this pool.
      if (!wager || (pool === "type" ? wager.typeStake : wager.resultStake) <= 0) continue;
      const outcome =
        pool === "type"
          ? evaluateTypeReport(
              { uid: report.uid, reportedValue: report.value, wagerPick: wager.typePick },
              result.type,
              crowd.reportingBonusCredits,
            )
          : evaluateResultReport(
              { uid: report.uid, reportedValue: report.value, wagerPick: wager.bucketPick },
              result.bucket,
              result.type,
              ctx,
              crowd.reportingBonusCredits,
            );
      if (outcome && outcome.delta !== 0) outcomes.push({ ...outcome, pool });
    }
  }
  return outcomes;
}

/** Firestore can't store `undefined`; strip optional fields that are unset. */
function planToDoc(plan: SettlementPlan): Record<string, unknown> {
  return {
    ...plan,
    ops: plan.ops.map((op) => JSON.parse(JSON.stringify(op)) as Record<string, unknown>),
    createdAt: FieldValue.serverTimestamp(),
  };
}

/**
 * Loads this generation's settlement plan, or computes and stores it.
 * The plan is written before any money moves, with create() so two
 * concurrent runs agree on one plan. A recovered settlement therefore
 * replays the plan computed from the original, pre-settlement balances.
 */
async function loadOrCreateSettlementPlan(
  firestore: Firestore,
  gameRef: DocumentReference,
  playRef: DocumentReference,
  playId: string,
  play: Play,
  gen: number,
): Promise<SettlementPlan> {
  const planRef = playRef.collection("settlementPlans").doc(`g${gen}`);
  const existing = await planRef.get();
  if (existing.exists) return existing.data() as SettlementPlan;

  const game = (await gameRef.get()).data() as Game | undefined;
  if (!game) throw new Error(`Game ${gameRef.id} not found while settling ${playId}.`);
  if (!play.snapAt) throw new Error(`Play ${playId} has no snapAt; cannot compute cutoff.`);
  const result = play.result!;
  const cutoffAtMillis = play.snapAt.toMillis() - game.config.lockWindowSeconds * 1000;

  const revisions = await loadWagerRevisions(playRef.collection("wagers"));
  const counted = selectCountedWagers(revisions, cutoffAtMillis);
  const uids = [...counted.keys()];
  const playerSnaps =
    uids.length > 0 ? await firestore.getAll(...uids.map((uid) => gameRef.collection("players").doc(uid))) : [];
  const balances = new Map(uids.map((uid, i) => [uid, (playerSnaps[i].data() as Player | undefined)?.balance ?? 0]));

  const clamped = new Map<string, CountedWager>();
  for (const uid of uids) {
    const requested = counted.get(uid)!;
    const wager = clampStakeToBalance(requested, balances.get(uid)!);
    clamped.set(uid, wager);
    if (wager.typeStake !== requested.typeStake || wager.resultStake !== requested.resultStake) {
      logger.warn("settlePlayHandler: stake clamped to balance", {
        gameId: gameRef.id,
        playId,
        uid,
        requestedTypeStake: requested.typeStake,
        requestedResultStake: requested.resultStake,
        clampedTypeStake: wager.typeStake,
        clampedResultStake: wager.resultStake,
        balance: balances.get(uid),
      });
    }
  }

  const summary = computeSettlement(clamped, result);
  const reporting = await computeReportingOutcomes(playRef, game, result, clamped);
  const plan = buildSettlementPlan(playId, gen, cutoffAtMillis, summary, reporting);
  logger.info("settlePlayHandler: plan computed", {
    gameId: gameRef.id,
    playId,
    gen,
    result,
    revisionCount: revisions.length,
    countedCount: uids.length,
    typePool: plan.typePool,
    resultPool: plan.resultPool,
    typeWinners: plan.typeWinners,
    resultWinners: plan.resultWinners,
    reportingOutcomeCount: reporting.length,
  });

  try {
    await planRef.create(planToDoc(plan));
    return plan;
  } catch (error) {
    if ((error as { code?: number }).code !== ALREADY_EXISTS) throw error;
    // A concurrent run stored its plan first; use that one.
    return (await planRef.get()).data() as SettlementPlan;
  }
}

/**
 * DESIGN.md §6 settlement sequencing. Safe to call more than once for the
 * same play: index.ts invokes it on the "result newly recorded" transition
 * and (with retry enabled) again if an attempt fails.
 */
export async function settlePlayHandler(firestore: Firestore, gameId: string, playId: string): Promise<void> {
  const gameRef = firestore.doc(`games/${gameId}`);
  const playRef = gameRef.collection("plays").doc(playId);

  // Atomically claim the settlement: only one invocation can win the
  // locked -> settling transition. Also enforces CLAUDE.md rule #5 — a play
  // cannot settle before the previous one has settled or been voided.
  //
  // A play already in "settling" is resumed rather than skipped: a prior
  // attempt died between claiming and finishing. Every step after the claim
  // is idempotent (a stored plan, transactional exists-checked ledger
  // writes, a state-checked finalize), so re-running from "settling" is safe.
  const claim = await firestore.runTransaction(async (tx) => {
    const snap = await tx.get(playRef);
    const data = snap.data() as Play | undefined;
    if (data?.state === "settling") return { kind: "recovering" as const, play: data };
    if (!data || data.state !== "locked" || !data.result) return { kind: "skip" as const };

    const prevId = adjacentPlayId(playId, -1);
    if (prevId) {
      const prevSnap = await tx.get(gameRef.collection("plays").doc(prevId));
      const prev = prevSnap.data() as Play | undefined;
      if (prev && prev.state !== "settled" && prev.state !== "voided") {
        return { kind: "blocked" as const, prevId, prevState: prev.state };
      }
    }

    const gen = data.settlementGen ?? 0;
    tx.update(playRef, { state: "settling", settlementGen: gen });
    return { kind: "claimed" as const, play: { ...data, settlementGen: gen } };
  });
  if (claim.kind === "skip") {
    logger.info("settlePlayHandler: no-op (already claimed/settled or state moved on)", { gameId, playId });
    return;
  }
  if (claim.kind === "blocked") {
    // Not thrown: firestore.rules pins every play action to currentPlayId, so
    // this is unreachable in normal operation, and throwing would only make
    // the retrying trigger re-run it for days.
    logger.error("settlePlayHandler: refusing to settle out of sequence", {
      gameId,
      playId,
      prevId: claim.prevId,
      prevState: claim.prevState,
    });
    return;
  }
  const play = claim.play;
  const gen = play.settlementGen ?? 0;
  if (claim.kind === "recovering") {
    logger.warn("settlePlayHandler: resuming a play stuck in settling", { gameId, playId, gen });
  } else {
    logger.info("settlePlayHandler: claimed", { gameId, playId, gen });
  }

  const plan = await loadOrCreateSettlementPlan(firestore, gameRef, playRef, playId, play, gen);
  const { applied, skipped } = await applyLedgerOps(firestore, gameRef, plan.ops);
  if (skipped > 0) {
    logger.warn("settlePlayHandler: skipped ops already applied or floored to zero", { gameId, playId, skipped });
  }

  // Finalize atomically: mark settled, open the next play if it doesn't
  // exist (it can, after an undo — don't clobber it or its wagers), and
  // advance currentPlayId. A crash can no longer leave a settled play with
  // currentPlayId still pointing at it.
  const nextPlayId = adjacentPlayId(playId, 1)!;
  const nextPlayRef = gameRef.collection("plays").doc(nextPlayId);
  const finalized = await firestore.runTransaction(async (tx) => {
    const [playSnap, nextSnap] = await Promise.all([tx.get(playRef), tx.get(nextPlayRef)]);
    if ((playSnap.data() as Play | undefined)?.state !== "settling") return false;
    tx.update(playRef, {
      state: "settled",
      cutoffAt: Timestamp.fromMillis(plan.cutoffAtMillis),
      settlement: {
        typePool: plan.typePool,
        resultPool: plan.resultPool,
        typeWinners: plan.typeWinners,
        resultWinners: plan.resultWinners,
        settledAt: FieldValue.serverTimestamp(),
      },
    });
    if (!nextSnap.exists) {
      tx.create(nextPlayRef, { state: "open", openedAt: FieldValue.serverTimestamp() });
    }
    tx.update(gameRef, { currentPlayId: nextPlayId });
    return true;
  });

  await recomputeLeaderboard(firestore, gameId);
  logger.info("settlePlayHandler: done", { gameId, playId, gen, nextPlayId, applied, finalized });
}

/**
 * DESIGN.md §3: VOID refunds by construction (deduct-at-settlement means a
 * voided play's stakes were never deducted in the first place — there's
 * nothing to money-move here); this just advances the game to the next play.
 */
export async function advanceAfterVoidHandler(firestore: Firestore, gameId: string, playId: string): Promise<void> {
  const gameRef = firestore.doc(`games/${gameId}`);
  const nextPlayId = adjacentPlayId(playId, 1)!;

  const advanced = await firestore.runTransaction(async (tx) => {
    const gameSnap = await tx.get(gameRef);
    const game = gameSnap.data() as Game | undefined;
    if (!game || game.currentPlayId !== playId) return false; // already advanced past this void

    tx.set(gameRef.collection("plays").doc(nextPlayId), {
      state: "open",
      openedAt: FieldValue.serverTimestamp(),
    });
    tx.update(gameRef, { currentPlayId: nextPlayId });
    return true;
  });

  logger.info(advanced ? "advanceAfterVoidHandler: advanced" : "advanceAfterVoidHandler: no-op", {
    gameId,
    playId,
    nextPlayId,
  });
}

/**
 * DESIGN.md §3/§7.2: reverses the most recent settled play only. Reverses
 * via the ledger (§6), not by recomputing settlement math, so the reversal
 * amount is exactly what was actually applied. Rewinds `currentPlayId` back
 * to the corrected play so the operator's normal "enter result" flow (which
 * always targets currentPlayId) can re-enter it, and bumps the play's
 * settlement generation so that re-settlement writes fresh ledger entries.
 *
 * Claimed atomically (settled -> undoing) so a double-tap or a second
 * operator can't reverse the same settlement twice; a call that finds the
 * play already "undoing" resumes the interrupted undo instead.
 */
export async function undoLastSettlementHandler(
  firestore: Firestore,
  gameId: string,
  playId: string,
  uid: string,
  isMonitor = false,
): Promise<{ undone: number }> {
  const gameRef = firestore.doc(`games/${gameId}`);
  const playRef = gameRef.collection("plays").doc(playId);

  const game = (await gameRef.get()).data() as Game | undefined;
  if (!game) throw new HttpsError("not-found", "Game not found.");
  // §12.9: undo authority is the monitor claim under crowd operation;
  // operatorUids keeps working for operator-driven games during transition.
  if (!isMonitor && !game.operatorUids.includes(uid)) {
    logger.warn("undoLastSettlementHandler: rejected non-operator", { gameId, playId, uid });
    throw new HttpsError("permission-denied", "Only operators may undo a settlement.");
  }

  const nextPlayId = adjacentPlayId(playId, 1);
  const claim = await firestore.runTransaction(async (tx) => {
    const [playSnap, nextSnap] = await Promise.all([
      tx.get(playRef),
      nextPlayId ? tx.get(gameRef.collection("plays").doc(nextPlayId)) : Promise.resolve(null),
    ]);
    const play = playSnap.data() as Play | undefined;
    if (play?.state === "undoing") return { kind: "recovering" as const, play };
    if (!play || play.state !== "settled" || !play.settlement || !play.result) {
      return { kind: "rejected" as const, reason: "not-settled", state: play?.state };
    }
    if (play.settlement.reversedBy) return { kind: "rejected" as const, reason: "already-undone" };
    const next = nextSnap?.data() as Play | undefined;
    if (next && next.state !== "open") {
      return { kind: "rejected" as const, reason: "later-progressed", nextState: next.state };
    }
    tx.update(playRef, { state: "undoing" });
    return { kind: "claimed" as const, play };
  });

  if (claim.kind === "rejected") {
    logger.warn("undoLastSettlementHandler: rejected", { gameId, playId, ...claim });
    if (claim.reason === "already-undone") {
      throw new HttpsError("failed-precondition", "This play was already undone.");
    }
    if (claim.reason === "later-progressed") {
      throw new HttpsError(
        "failed-precondition",
        "A later play has already progressed — only the latest play is undoable here.",
      );
    }
    throw new HttpsError("failed-precondition", "Play is not in a settled state.");
  }
  const play = claim.play;
  const gen = play.settlementGen ?? 0;
  if (claim.kind === "recovering") {
    logger.warn("undoLastSettlementHandler: resuming an interrupted undo", { gameId, playId, gen });
  }

  // This generation's settlement and reporting entries (§12.4 bonuses ride
  // the same play, so they reverse alongside). Entries from before
  // generations existed carry no `gen` field and belong to generation 0.
  const ledgerSnap = await gameRef.collection("ledger").where("playId", "==", playId).get();
  const entries = ledgerSnap.docs.filter((doc) => {
    const entry = doc.data() as LedgerEntry;
    return (
      (entry.gen ?? 0) === gen &&
      (entry.reason === "settlement" || entry.reason === "reporting_bonus" || entry.reason === "reporting_penalty")
    );
  });

  // Stats must be reversed using the wager that was actually *scored* at
  // settlement — the latest revision at or before the stored cutoffAt — not
  // simply each player's latest revision, which can differ.
  if (!play.cutoffAt) throw new Error(`Play ${playId} has no cutoffAt; cannot recompute counted wagers for undo.`);
  const counted = selectCountedWagers(await loadWagerRevisions(playRef.collection("wagers")), play.cutoffAt.toMillis());

  const ops: LedgerOp[] = entries.map((doc) => {
    const entry = doc.data() as LedgerEntry;
    const op: LedgerOp = {
      docId: `${doc.id}_undo`,
      uid: entry.playerUid,
      playId,
      delta: -entry.delta,
      reason: "undo",
      gen,
    };
    if (entry.reason === "settlement") {
      const wager = counted.get(entry.playerUid);
      const typeCorrect = wager?.typePick === play.result!.type;
      const resultCorrect = typeCorrect && wager?.bucketPick === play.result!.bucket;
      op.statsInc = {
        typeBets: -1,
        typeCorrect: typeCorrect ? -1 : 0,
        typeWrong: typeCorrect ? 0 : -1,
        resultCorrect: resultCorrect ? -1 : 0,
      };
    }
    return op;
  });
  const { applied, skipped } = await applyLedgerOps(firestore, gameRef, ops);

  await firestore.runTransaction(async (tx) => {
    const current = (await tx.get(playRef)).data() as Play | undefined;
    if (current?.state !== "undoing") return;
    tx.update(playRef, {
      state: "locked",
      result: FieldValue.delete(),
      settlementGen: gen + 1,
      "settlement.reversedBy": `undo_${Date.now()}`,
    });
    tx.update(gameRef, { currentPlayId: playId });
  });

  await recomputeLeaderboard(firestore, gameId);
  logger.info("undoLastSettlementHandler: done", { gameId, playId, uid, gen, undone: entries.length, applied, skipped });

  return { undone: entries.length };
}

/**
 * DESIGN.md §4.3: "optionally a per-half 100-credit top-up for busted
 * players so nobody sits out — config flag". Runs when a game enters
 * halftime: every player at or below 0 is brought back up to
 * BUSTED_TOP_UP_CREDITS. Idempotent per game via a fixed ledger doc ID.
 */
export async function topUpBustedPlayersHandler(firestore: Firestore, gameId: string): Promise<{ toppedUp: number }> {
  const gameRef = firestore.doc(`games/${gameId}`);
  const game = (await gameRef.get()).data() as Game | undefined;
  if (!game || !game.config.bustedTopUp) return { toppedUp: 0 };

  const busted = await gameRef.collection("players").where("balance", "<=", 0).get();
  // The amount is recomputed from the balance read inside the ledger
  // transaction (topUpTo), not from this query's possibly stale snapshot.
  const ops: LedgerOp[] = busted.docs.map((doc) => ({
    docId: `topup_half2_${doc.id}`,
    uid: doc.id,
    playId: game.currentPlayId,
    delta: 0,
    reason: "topup",
    gen: 0,
    topUpTo: BUSTED_TOP_UP_CREDITS,
  }));
  const { applied } = await applyLedgerOps(firestore, gameRef, ops);
  if (applied > 0) await recomputeLeaderboard(firestore, gameId);
  logger.info("topUpBustedPlayersHandler: done", { gameId, candidates: ops.length, applied });
  return { toppedUp: applied };
}
