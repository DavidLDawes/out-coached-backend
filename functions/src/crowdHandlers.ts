// DESIGN.md §12 / PLAN.md CR-2 — the business logic behind the crowd-run
// triggers, separated from index.ts's event glue the same way handlers.ts
// is, so everything here runs directly against the Firestore emulator.
//
// Division of labor: crowd/*.ts decides (pure), this file reads state, calls
// those decisions, and applies transitions. In "shadow" mode every would-be
// transition is recorded to games/{gameId}/shadowDecisions instead of being
// applied — that's PLAN.md CR-5's calibration data.

import { DocumentReference, FieldValue, Firestore, Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { logger } from "firebase-functions/v2";
import { detectBurst, type SignalLike } from "./crowd/burst";
import { evaluateVote, tallyVote, type ReportLike } from "./crowd/consensus";
import { computeQuorum, evaluateAcceptance } from "./crowd/quorum";
import {
  resolveCrowdConfig,
  validateGameConfig,
  CROWD_DEFAULTS,
  defaultGameConfig,
  type CrowdConfig,
} from "./crowd/config";
import { selectCountedWagers, type CountedWager } from "./settlement";
import { loadWagerRevisions } from "./handlers";
import type { CrowdReport, Game, GameConfig, MomentSignal, MomentType, Play, PlayType, ReportPhase } from "./types";

/** Firestore's gRPC ALREADY_EXISTS status code. */
const ALREADY_EXISTS = 6;

// ---------------------------------------------------------------------------
// Shadow-mode recording
// ---------------------------------------------------------------------------

async function recordShadowDecision(
  firestore: Firestore,
  gameId: string,
  docId: string,
  decision: Record<string, unknown>,
): Promise<void> {
  // Deterministic doc IDs make repeated evaluation of the same would-be
  // decision idempotent. The first record wins: it's the moment the crowd
  // would actually have acted, which is what CR-5 calibrates against, and
  // later re-evaluations (every further report re-runs the handler) must
  // not overwrite it.
  try {
    await firestore.doc(`games/${gameId}/shadowDecisions/${docId}`).create({
      ...decision,
      recordedAt: FieldValue.serverTimestamp(),
    });
  } catch (error) {
    if ((error as { code?: number }).code !== ALREADY_EXISTS) throw error;
  }
}

// ---------------------------------------------------------------------------
// Moment signals (§12.2): kickoff, period markers, commercial mode
// ---------------------------------------------------------------------------

/** Which game state each momentType is valid from — mirrors firestore.rules. */
function momentApplies(game: Game, momentType: MomentType): boolean {
  switch (momentType) {
    case "kickoff":
      return game.status === "scheduled";
    case "end_q1":
      return game.status === "live" && game.period === "Q1";
    case "half":
      return game.status === "live" && game.period === "Q2";
    case "end_q3":
      return game.status === "live" && game.period === "Q3";
    case "start_ot":
    case "end_game":
      return (
        game.status === "live" &&
        (game.period === "Q4" || game.period === "OT") &&
        !game.endGameHoldUntil
      );
    case "commercial_enter":
      return game.status === "live" && game.adMode !== "commercial";
    case "commercial_exit":
      return game.adMode === "commercial";
  }
}

/**
 * Applies a single momentType's transition inside a transaction, re-checking
 * the state gate at write time so concurrent callers (a burst trigger and a
 * sweep re-evaluation, or an operator's forced kickoff racing a burst) can't
 * double-apply. Returns whether it actually applied.
 */
async function applyMomentTransition(
  firestore: Firestore,
  gameId: string,
  momentType: MomentType,
  nowMillis: number,
  crowd: CrowdConfig,
): Promise<boolean> {
  const gameRef = firestore.doc(`games/${gameId}`);
  return await firestore.runTransaction(async (tx) => {
    const snap = await tx.get(gameRef);
    const current = snap.data() as Game | undefined;
    if (!current || !momentApplies(current, momentType)) return false;

    switch (momentType) {
      case "kickoff": {
        tx.update(gameRef, { status: "live" });
        const firstPlayRef = gameRef.collection("plays").doc(current.currentPlayId);
        tx.set(
          firstPlayRef,
          { state: "open", openedAt: FieldValue.serverTimestamp() },
          { merge: true },
        );
        break;
      }
      case "end_q1":
        tx.update(gameRef, { period: "Q2" });
        break;
      case "half":
        tx.update(gameRef, { status: "halftime", period: "Q3" });
        break;
      case "end_q3":
        tx.update(gameRef, { period: "Q4" });
        break;
      case "start_ot":
      case "end_game":
        // §12.9 — irreversible markers enter a grace/hold period instead of
        // applying immediately; the sweep makes them permanent, the monitor
        // can cancel.
        tx.update(gameRef, {
          endGameHoldUntil: Timestamp.fromMillis(nowMillis + crowd.endGameGraceSeconds * 1000),
          endGameHoldType: momentType,
        });
        break;
      case "commercial_enter":
        // nowMillis (not serverTimestamp) so the stale-signal filter above
        // compares like-for-like against signaledAt millis.
        tx.update(gameRef, { adMode: "commercial", adModeChangedAt: Timestamp.fromMillis(nowMillis) });
        break;
      case "commercial_exit":
        tx.update(gameRef, { adMode: "game", adModeChangedAt: Timestamp.fromMillis(nowMillis) });
        break;
    }
    return true;
  });
}

async function latestShadowBurst(firestore: Firestore, gameId: string, momentType: MomentType): Promise<number | null> {
  const snap = await firestore
    .collection(`games/${gameId}/shadowDecisions`)
    .where("momentType", "==", momentType)
    .get();
  let latest: number | null = null;
  for (const doc of snap.docs) {
    const at = doc.get("burstAtMillis") as number | undefined;
    if (typeof at === "number" && (latest === null || at > latest)) latest = at;
  }
  return latest;
}

export async function handleMomentSignal(
  firestore: Firestore,
  gameId: string,
  momentType: MomentType,
  nowMillis: number = Date.now(),
): Promise<void> {
  const gameRef = firestore.doc(`games/${gameId}`);
  const game = (await gameRef.get()).data() as Game | undefined;
  if (!game) return;
  const crowd = resolveCrowdConfig(game.config);
  if (crowd.crowdMode === "off") return;
  if (!momentApplies(game, momentType)) return;

  const signalsSnap = await gameRef
    .collection("momentSignals")
    .where("momentType", "==", momentType)
    .orderBy("signaledAt", "desc")
    .limit(50)
    .get();
  let signals: SignalLike[] = signalsSnap.docs.map((doc) => {
    const data = doc.data() as MomentSignal;
    return { uid: data.playerUid, atMillis: data.signaledAt.toMillis() };
  });

  // Commercial signals repeat across the game — only signals since the last
  // adMode flip count toward the next one. One-shot moments are covered by
  // the state gate instead.
  if (momentType === "commercial_enter" || momentType === "commercial_exit") {
    const changedAt = game.adModeChangedAt;
    if (changedAt) signals = signals.filter((s) => s.atMillis > changedAt.toMillis());
    // Shadow mode never flips adMode, so drop signals already covered by a
    // recorded burst — otherwise every later press re-detects the first one.
    if (crowd.crowdMode === "shadow") {
      const lastRecorded = await latestShadowBurst(firestore, gameId, momentType);
      if (lastRecorded !== null) signals = signals.filter((s) => s.atMillis > lastRecorded);
    }
  }

  const burstAt = detectBurst(signals, crowd.momentBurstWindowSeconds * 1000, crowd.momentBurstMinReports);
  if (burstAt === null) return;

  if (crowd.crowdMode === "shadow") {
    // Commercial moments recur within a period (and in shadow mode adMode
    // never flips, so the stale-signal filter never advances): key each
    // burst by its own time so every one is kept.
    const recurring = momentType === "commercial_enter" || momentType === "commercial_exit";
    const docId = recurring
      ? `${momentType}_${burstAt}`
      : `${momentType}_${game.status}_${game.period}`;
    await recordShadowDecision(firestore, gameId, docId, {
      kind: "moment",
      momentType,
      burstAtMillis: burstAt,
      status: game.status,
      period: game.period,
    });
    return;
  }

  await applyMomentTransition(firestore, gameId, momentType, nowMillis, crowd);
  logger.info("handleMomentSignal: applied", { gameId, momentType, burstAt });
}

/**
 * §7.2/§12.10 — operator-forced moment (currently just KICKOFF from the
 * operator console). Operator authority, not a crowd vote: applies
 * immediately regardless of crowdMode (shadow or live) and bypasses burst
 * quorum entirely, the same way SNAP/result-entry are direct operator
 * actions rather than crowd-tallied ones. Still state-gated by
 * momentApplies via applyMomentTransition, so it's a no-op (not an error)
 * if the moment no longer applies by the time it runs.
 */
export async function operatorForceMomentHandler(
  firestore: Firestore,
  gameId: string,
  momentType: MomentType,
  callerUid: string,
): Promise<void> {
  const gameRef = firestore.doc(`games/${gameId}`);
  const game = (await gameRef.get()).data() as Game | undefined;
  if (!game) {
    throw new HttpsError("not-found", `Game ${gameId} not found.`);
  }
  if (!game.operatorUids?.includes(callerUid)) {
    throw new HttpsError("permission-denied", "Only this game's operator may force a moment.");
  }
  const crowd = resolveCrowdConfig(game.config);
  if (crowd.crowdMode === "off") {
    throw new HttpsError("failed-precondition", "This game isn't crowd-run.");
  }
  const applied = await applyMomentTransition(firestore, gameId, momentType, Date.now(), crowd);
  if (!applied) {
    throw new HttpsError("failed-precondition", `${momentType} isn't valid in the game's current state.`);
  }
  logger.info("operatorForceMomentHandler: applied", { gameId, momentType, by: callerUid });
}

// ---------------------------------------------------------------------------
// Per-play reports (§12.2 snap, §12.3 type/result votes)
// ---------------------------------------------------------------------------

/**
 * The counted wagers for a locked play, cached in
 * plays/{playId}/crowdCache/countedWagers on first use. Once a play is
 * locked, no wager can be added (rules require state "open") and the cutoff
 * is fixed, so the counted set never changes — every later vote evaluation
 * reads one doc instead of re-scanning every wager revision.
 */
async function loadCountedWagers(
  firestore: Firestore,
  gameId: string,
  playId: string,
  snapAtMillis: number,
  config: GameConfig,
): Promise<Map<string, CountedWager>> {
  const cutoffMillis = snapAtMillis - config.lockWindowSeconds * 1000;
  const playRef = firestore.doc(`games/${gameId}/plays/${playId}`);
  const cacheRef = playRef.collection("crowdCache").doc("countedWagers");
  const cached = await cacheRef.get();
  if (cached.exists && cached.get("cutoffMillis") === cutoffMillis) {
    const wagers = cached.get("wagers") as CountedWager[];
    return new Map(wagers.map((w) => [w.playerUid, w]));
  }

  const counted = selectCountedWagers(await loadWagerRevisions(playRef.collection("wagers")), cutoffMillis);
  await cacheRef.set({ cutoffMillis, wagers: [...counted.values()] });
  return counted;
}

function reportsFor(
  reports: CrowdReport[],
  phase: "type" | "result",
  eligibleUids: Set<string>,
  validValues: Set<string>,
): ReportLike[] {
  return reports
    .filter((r) => r.phase === phase && eligibleUids.has(r.playerUid) && validValues.has(r.value))
    .map((r) => ({ uid: r.playerUid, value: r.value, atMillis: r.reportedAt.toMillis() }));
}

/** Firestore rejects undefined values — build the flag with only present shares. */
function buildFlag(
  reasons: string[],
  typeShare: number | undefined,
  resultShare: number | undefined,
): Record<string, unknown> {
  const flag: Record<string, unknown> = { reasons };
  if (typeShare !== undefined) flag.typeShare = typeShare;
  if (resultShare !== undefined) flag.resultShare = resultShare;
  return flag;
}

type VoteOutcome =
  | { kind: "wait" }
  | { kind: "void"; reason: string }
  | { kind: "official"; value: string; share: number; total: number; suspicious: boolean };

function evaluatePoolVote(
  reports: ReportLike[],
  eligibleCount: number,
  snapAtMillis: number,
  timeoutSeconds: number,
  crowd: CrowdConfig,
  nowMillis: number,
): VoteOutcome {
  const timeoutAtMillis = snapAtMillis + timeoutSeconds * 1000;
  const tally = tallyVote(reports);
  const decision = evaluateVote(tally, {
    nowMillis,
    timeoutAtMillis,
    stableShare: crowd.typeVoteStableShare,
    stabilityMillis: crowd.voteStabilitySeconds * 1000,
  });
  if (decision.kind === "wait") return { kind: "wait" };
  if (decision.kind === "no-reports") return { kind: "void", reason: "no_reports" };

  const quorum = computeQuorum(eligibleCount, crowd);
  const verdict = evaluateAcceptance(decision.total, decision.share, quorum, crowd);
  if (verdict.kind === "reject") {
    // A stable-but-unacceptable vote may still grow before the timeout;
    // only reject for good once time is up (§12.6).
    if (nowMillis < timeoutAtMillis) return { kind: "wait" };
    return { kind: "void", reason: "quorum_or_margin" };
  }
  return {
    kind: "official",
    value: decision.value,
    share: decision.share,
    total: decision.total,
    suspicious: verdict.suspicious,
  };
}

/** §12.6 stake-concentration flag: any winning wager above the cap fraction of opposing stakes. */
function stakeConcentrationFlag(
  counted: Map<string, CountedWager>,
  officialValue: string,
  pool: "type" | "result",
  capFraction: number,
): boolean {
  let opposing = 0;
  let maxWinning = 0;
  for (const wager of counted.values()) {
    const stake = pool === "type" ? wager.typeStake : wager.resultStake;
    if (stake <= 0) continue;
    const pick = pool === "type" ? wager.typePick : wager.bucketPick;
    if (pick === officialValue) {
      maxWinning = Math.max(maxWinning, stake);
    } else {
      opposing += stake;
    }
  }
  return opposing > 0 && maxWinning > capFraction * opposing;
}

/**
 * Evaluates the current play's crowd state: snap burst while OPEN, then the
 * type vote, then the result vote (sequential — result values are only
 * meaningful within the finalized type's bucket list). Safe to call
 * repeatedly: from the report-write trigger and from the sweep.
 */
export async function handleReport(
  firestore: Firestore,
  gameId: string,
  playId: string,
  nowMillis: number = Date.now(),
  triggerPhase?: ReportPhase,
): Promise<void> {
  const gameRef = firestore.doc(`games/${gameId}`);
  const [game, play] = await Promise.all([
    gameRef.get().then((s) => s.data() as Game | undefined),
    gameRef
      .collection("plays")
      .doc(playId)
      .get()
      .then((s) => s.data() as Play | undefined),
  ]);
  if (!game || !play) return;
  const crowd = resolveCrowdConfig(game.config);
  if (crowd.crowdMode === "off") return;
  // Only the current play can be acted on. A report on any other play (an
  // old one, or the next play after an undo rewound currentPlayId) must not
  // lock or resolve it out of sequence.
  if (playId !== game.currentPlayId) return;

  // Every report write on this play — snap bursts especially — re-triggers
  // this whole function, and a full reports-subcollection scan is the
  // expensive part of each call. Gate on whether the play is even in a
  // state a report could still act on *before* paying for that scan, so a
  // stray trigger against an already-voided/settling/settled play (or the
  // periodic sweep revisiting a concluded play) costs one doc read, not one
  // plus a full subcollection scan.
  const votePending = play.state === "locked" && !play.result && !!play.snapAt && !play.settlement?.reversedBy;
  if (play.state !== "open" && !votePending) return;
  // The report that triggered this call can only matter in its own phase:
  // a snap press after the lock, or a vote while still open, changes nothing.
  if (triggerPhase === "snap" && play.state !== "open") return;
  if (triggerPhase !== undefined && triggerPhase !== "snap" && play.state === "open") return;

  // Read only the phases that can matter right now.
  const playRef = gameRef.collection("plays").doc(playId);
  const reportsQuery =
    play.state === "open"
      ? playRef.collection("reports").where("phase", "==", "snap")
      : playRef.collection("reports").where("phase", "in", ["type", "result"]);
  const reports = (await reportsQuery.get()).docs.map((d) => d.data() as CrowdReport);

  // --- Snap burst (§12.2) -------------------------------------------------
  if (play.state === "open") {
    const snapSignals: SignalLike[] = reports
      .filter((r) => r.phase === "snap")
      .map((r) => ({ uid: r.playerUid, atMillis: r.reportedAt.toMillis() }));
    const burstAt = detectBurst(snapSignals, crowd.snapBurstWindowSeconds * 1000, crowd.snapBurstMinReports);
    if (burstAt === null) return;

    if (crowd.crowdMode === "shadow") {
      await recordShadowDecision(firestore, gameId, `snap_${playId}`, {
        kind: "snap",
        playId,
        burstAtMillis: burstAt,
      });
      return;
    }

    await firestore.runTransaction(async (tx) => {
      // All reads before any writes — Firestore transaction requirement.
      const [playSnap, gameSnap] = await Promise.all([tx.get(playRef), tx.get(gameRef)]);
      const current = playSnap.data() as Play | undefined;
      if (!current || current.state !== "open") return;
      tx.update(playRef, { state: "locked", snapAt: Timestamp.fromMillis(burstAt) });
      // A snap during halftime means the second half is underway.
      if ((gameSnap.data() as Game | undefined)?.status === "halftime") {
        tx.update(gameRef, { status: "live" });
      }
    });
    logger.info("handleReport: snap burst locked play", { gameId, playId, burstAt });
    return;
  }

  // --- Type/result votes (§12.3) -------------------------------------------
  // votePending (checked above) already guarantees locked, no result yet,
  // snapAt present, and not undo-reversed.
  const snapAtMillis = play.snapAt!.toMillis();
  const counted = await loadCountedWagers(firestore, gameId, playId, snapAtMillis, game.config);

  const flagReasons: string[] = [...(play.reportingFlag?.reasons ?? [])];
  const updates: Record<string, unknown> = {};
  let typeOfficial = play.typeOfficial;
  let typeShare = play.reportingFlag?.typeShare;

  if (!typeOfficial) {
    const eligible = new Set([...counted.values()].filter((w) => w.typeStake > 0).map((w) => w.playerUid));
    const outcome = evaluatePoolVote(
      reportsFor(reports, "type", eligible, new Set(["run", "pass"])),
      eligible.size,
      snapAtMillis,
      crowd.typeVoteTimeoutSeconds,
      crowd,
      nowMillis,
    );
    if (outcome.kind === "void") {
      await applyVoteVoid(firestore, gameId, playId, crowd, `type_${outcome.reason}`);
      return;
    }
    if (outcome.kind === "wait") return;

    typeOfficial = outcome.value as PlayType;
    typeShare = outcome.share;
    updates.typeOfficial = typeOfficial;
    if (outcome.suspicious) flagReasons.push("type_margin_thin");
    if (stakeConcentrationFlag(counted, typeOfficial, "type", crowd.stakeConcentrationCapFraction)) {
      flagReasons.push("type_stake_concentration");
    }
  }

  let resultOfficial = play.resultOfficial;
  let resultShare = play.reportingFlag?.resultShare;
  if (!resultOfficial) {
    const eligible = new Set(
      [...counted.values()].filter((w) => w.resultStake > 0).map((w) => w.playerUid),
    );
    const validBuckets = new Set(game.config.buckets[typeOfficial]);
    const outcome = evaluatePoolVote(
      reportsFor(reports, "result", eligible, validBuckets),
      eligible.size,
      snapAtMillis,
      crowd.resultVoteTimeoutSeconds,
      crowd,
      nowMillis,
    );
    if (outcome.kind === "void") {
      await applyVoteVoid(firestore, gameId, playId, crowd, `result_${outcome.reason}`);
      return;
    }
    if (outcome.kind === "wait") {
      // Persist a finalized type so later evaluations (and clients) see it.
      if (updates.typeOfficial && crowd.crowdMode === "live") {
        if (flagReasons.length > 0) {
          updates.reportingFlag = buildFlag(flagReasons, typeShare, undefined);
        }
        await commitVoteUpdates(firestore, playRef, updates);
      }
      return;
    }

    resultOfficial = outcome.value;
    resultShare = outcome.share;
    updates.resultOfficial = resultOfficial;
    if (outcome.suspicious) flagReasons.push("result_margin_thin");
    if (stakeConcentrationFlag(counted, resultOfficial, "result", crowd.stakeConcentrationCapFraction)) {
      flagReasons.push("result_stake_concentration");
    }
  }

  if (crowd.crowdMode === "shadow") {
    await recordShadowDecision(firestore, gameId, `vote_${playId}`, {
      kind: "vote",
      playId,
      typeOfficial,
      resultOfficial,
      typeShare: typeShare ?? null,
      resultShare: resultShare ?? null,
      flagReasons,
    });
    return;
  }

  // Both officials known — write them plus `result`, which hands the play to
  // the existing settlement path (§12.3: the crowd only replaces who supplies
  // the result, never who computes the money).
  if (flagReasons.length > 0) {
    updates.reportingFlag = buildFlag(flagReasons, typeShare, resultShare);
  }
  updates.result = { type: typeOfficial, bucket: resultOfficial };
  const committed = await commitVoteUpdates(firestore, playRef, updates);
  logger.info(committed ? "handleReport: crowd result finalized" : "handleReport: finalize lost a race, no-op", {
    gameId,
    playId,
    typeOfficial,
    resultOfficial,
  });
}

/**
 * Writes vote outcomes only if the play is still awaiting them: locked, no
 * result yet, not undo-reversed, and with no different typeOfficial already
 * recorded by a concurrent evaluation. Concurrent report triggers (and the
 * sweep) evaluate from slightly different snapshots; without this check a
 * later one could overwrite a result settlement has already claimed.
 */
async function commitVoteUpdates(
  firestore: Firestore,
  playRef: DocumentReference,
  updates: Record<string, unknown>,
): Promise<boolean> {
  return await firestore.runTransaction(async (tx) => {
    const current = (await tx.get(playRef)).data() as Play | undefined;
    if (!current || current.state !== "locked" || current.result || current.settlement?.reversedBy) return false;
    if (current.typeOfficial && updates.typeOfficial && current.typeOfficial !== updates.typeOfficial) return false;
    tx.update(playRef, updates);
    return true;
  });
}

async function applyVoteVoid(
  firestore: Firestore,
  gameId: string,
  playId: string,
  crowd: CrowdConfig,
  reason: string,
): Promise<void> {
  if (crowd.crowdMode === "shadow") {
    await recordShadowDecision(firestore, gameId, `void_${playId}`, { kind: "void", playId, reason });
    return;
  }
  const playRef = firestore.doc(`games/${gameId}/plays/${playId}`);
  await firestore.runTransaction(async (tx) => {
    const snap = await tx.get(playRef);
    const current = snap.data() as Play | undefined;
    if (!current || current.state !== "locked" || current.result) return;
    tx.update(playRef, {
      state: "voided",
      // Keep any flags already recorded (e.g. a thin type margin) for the audit trail.
      reportingFlag: {
        ...(current.reportingFlag ?? {}),
        reasons: [...(current.reportingFlag?.reasons ?? []), `voided_${reason}`],
      },
    });
  });
  logger.info("handleReport: play voided on quorum/margin shortfall", { gameId, playId, reason });
}

// ---------------------------------------------------------------------------
// Sweep (§12.3 timeouts, §12.9 hold expiry) — Cloud Scheduler safety net
// ---------------------------------------------------------------------------

export async function sweepCrowdGames(firestore: Firestore, nowMillis: number = Date.now()): Promise<void> {
  // Only games in progress: holds and votes exist only while live/halftime.
  // Filtering on status (a single-field index) keeps this from re-reading
  // every crowd game ever created on every one-minute tick; crowdMode is
  // filtered here in code to avoid needing a composite index.
  const gamesSnap = await firestore.collection("games").where("status", "in", ["live", "halftime"]).get();
  const crowdGames = gamesSnap.docs.filter((doc) => {
    const mode = (doc.data() as Game).config?.crowdMode;
    return mode === "shadow" || mode === "live";
  });

  const results = await Promise.allSettled(crowdGames.map((doc) => sweepOneGame(firestore, doc.id, doc.data() as Game, nowMillis)));
  results.forEach((result, i) => {
    if (result.status === "rejected") {
      logger.error("sweepCrowdGames: game failed", { gameId: crowdGames[i].id, error: String(result.reason) });
    }
  });
}

async function sweepOneGame(firestore: Firestore, gameId: string, game: Game, nowMillis: number): Promise<void> {
  // §12.9 — expire grace-period holds into permanence (fail-safe: the
  // crowd's call stands unless the monitor cancelled in time). Re-checked in
  // a transaction so a monitor's cancel that lands first wins.
  if (game.endGameHoldUntil && nowMillis >= game.endGameHoldUntil.toMillis()) {
    const gameRef = firestore.doc(`games/${gameId}`);
    const holdType = await firestore.runTransaction(async (tx) => {
      const current = (await tx.get(gameRef)).data() as Game | undefined;
      if (!current?.endGameHoldUntil || nowMillis < current.endGameHoldUntil.toMillis()) return null;
      const transition = current.endGameHoldType === "start_ot" ? { period: "OT" } : { status: "final" as const };
      tx.update(gameRef, {
        ...transition,
        endGameHoldUntil: FieldValue.delete(),
        endGameHoldType: FieldValue.delete(),
      });
      return current.endGameHoldType ?? "end_game";
    });
    if (holdType) logger.info("sweepCrowdGames: hold expired, transition applied", { gameId, holdType });
    return;
  }

  // §12.3 — a stalled vote can't finalize itself from the per-write
  // trigger alone; re-evaluate the current play with the clock moved on.
  await handleReport(firestore, gameId, game.currentPlayId, nowMillis);
}

// ---------------------------------------------------------------------------
// Monitor actions (§12.9) and scheduling (§12.10)
// ---------------------------------------------------------------------------

export async function cancelHoldHandler(
  firestore: Firestore,
  gameId: string,
  isMonitor: boolean,
): Promise<void> {
  if (!isMonitor) {
    throw new HttpsError("permission-denied", "Only monitors may cancel a hold.");
  }
  const gameRef = firestore.doc(`games/${gameId}`);
  // Transactional so a cancel can't "succeed" after the sweep has already
  // made the hold permanent.
  const holdType = await firestore.runTransaction(async (tx) => {
    const game = (await tx.get(gameRef)).data() as Game | undefined;
    if (!game?.endGameHoldUntil) return null;
    tx.update(gameRef, {
      endGameHoldUntil: FieldValue.delete(),
      endGameHoldType: FieldValue.delete(),
    });
    return game.endGameHoldType ?? "end_game";
  });
  if (!holdType) {
    throw new HttpsError("failed-precondition", "No pending hold on this game.");
  }
  logger.info("cancelHoldHandler: hold cancelled", { gameId, holdType });
}

export async function monitorVoidPlayHandler(
  firestore: Firestore,
  gameId: string,
  playId: string,
  isMonitor: boolean,
): Promise<void> {
  if (!isMonitor) {
    throw new HttpsError("permission-denied", "Only monitors may void a play.");
  }
  const playRef = firestore.doc(`games/${gameId}/plays/${playId}`);
  // Transactional: settlement claims a play with the same kind of
  // transaction, so a void and a settlement can't both win.
  const voided = await firestore.runTransaction(async (tx) => {
    const play = (await tx.get(playRef)).data() as Play | undefined;
    if (!play || (play.state !== "open" && play.state !== "locked")) return false;
    tx.update(playRef, { state: "voided" });
    return true;
  });
  if (!voided) {
    throw new HttpsError("failed-precondition", "Only an open or locked play can be voided.");
  }
  logger.info("monitorVoidPlayHandler: voided", { gameId, playId });
}

export interface ScheduleGameArgs {
  gameId: string;
  scheduledStartAtMillis: number;
  operatorUids?: string[];
  config?: Partial<GameConfig>;
}

/**
 * §12.10 / §11.7 — the scheduling admin's one job. Creates the game document
 * with status "scheduled"; the first play is opened by the kickoff burst,
 * not here. Gated on the operator custom claim (the existing admin-ish
 * claim), not `monitor` — scheduling is per-game authority, monitoring is
 * cross-game (§12.5).
 */
export async function scheduleGameHandler(
  firestore: Firestore,
  args: ScheduleGameArgs,
  callerUid: string,
  isOperatorClaim: boolean,
): Promise<{ gameId: string }> {
  if (!isOperatorClaim) {
    throw new HttpsError("permission-denied", "Only scheduling admins may create games.");
  }
  if (!args.gameId || !/^[a-zA-Z0-9_-]{3,40}$/.test(args.gameId)) {
    throw new HttpsError("invalid-argument", "gameId must be 3-40 chars of [a-zA-Z0-9_-].");
  }
  if (typeof args.scheduledStartAtMillis !== "number" || !Number.isFinite(args.scheduledStartAtMillis)) {
    throw new HttpsError("invalid-argument", "scheduledStartAtMillis is required.");
  }
  const now = Date.now();
  if (args.scheduledStartAtMillis < now - 60 * 60_000 || args.scheduledStartAtMillis > now + 400 * 24 * 3600_000) {
    throw new HttpsError("invalid-argument", "scheduledStartAtMillis must be no more than an hour ago and within 400 days.");
  }
  if (args.operatorUids !== undefined) {
    const uids = args.operatorUids;
    if (
      !Array.isArray(uids) ||
      uids.length > 10 ||
      !uids.every((u) => typeof u === "string" && u.length > 0 && u.length <= 128)
    ) {
      throw new HttpsError("invalid-argument", "operatorUids must be an array of up to 10 uid strings.");
    }
  }
  if (args.config !== undefined) {
    const configError = validateGameConfig(args.config);
    if (configError) throw new HttpsError("invalid-argument", configError);
  }

  const gameRef = firestore.doc(`games/${args.gameId}`);
  const created = await firestore.runTransaction(async (tx) => {
    const existing = await tx.get(gameRef);
    if (existing.exists) return false;

    const config: GameConfig = {
      ...defaultGameConfig(),
      crowdMode: CROWD_DEFAULTS.crowdMode,
      ...args.config,
    };

    const game: Game = {
      status: "scheduled",
      config,
      currentPlayId: "0001",
      period: "Q1",
      operatorUids: args.operatorUids?.length ? args.operatorUids : [callerUid],
      scheduledStartAt: Timestamp.fromMillis(args.scheduledStartAtMillis),
    };
    tx.set(gameRef, game);
    return true;
  });

  if (!created) {
    throw new HttpsError("already-exists", `Game ${args.gameId} already exists.`);
  }
  logger.info("scheduleGameHandler: game scheduled", {
    gameId: args.gameId,
    scheduledStartAtMillis: args.scheduledStartAtMillis,
    by: callerUid,
  });
  return { gameId: args.gameId };
}
