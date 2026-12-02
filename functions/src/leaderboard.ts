// Pure leaderboard computation — DESIGN.md §8. No Firebase imports, unit
// testable directly. handlers.ts wires this to a real player collection scan.

import type { LeaderboardAccuracy, LeaderboardAccuracyEntry, LeaderboardBalanceEntry } from "./types";

export interface PlayerSummary {
  uid: string;
  name: string;
  balance: number;
  typeWrong: number;
}

export const TOP_BALANCE_SIZE = 10;
export const TOP_ACCURACY_SIZE = 5;

export function computeTopBalance(players: PlayerSummary[]): LeaderboardBalanceEntry[] {
  return [...players]
    .sort((a, b) => b.balance - a.balance || a.uid.localeCompare(b.uid))
    .slice(0, TOP_BALANCE_SIZE)
    .map((p) => ({ uid: p.uid, name: p.name, balance: p.balance }));
}

/**
 * DESIGN.md §8: early in a game, many players sit at zero wrong — showing
 * an arbitrary top 5 of them is meaningless, so instead show a perfect-count
 * banner until the perfect group is small enough (<= 5) for a real top 5 to
 * make sense. Known, accepted gap carried over from the design: this counts
 * every player equally regardless of how many plays they've actually picked
 * (skipped != wrong) — fine for v1 per DESIGN.md §8, revisit with a
 * participation floor once games exceed ~100 plays.
 */
export function computeAccuracy(players: PlayerSummary[]): LeaderboardAccuracy {
  const perfectCount = players.filter((p) => p.typeWrong === 0).length;
  const sorted = [...players].sort((a, b) => a.typeWrong - b.typeWrong || a.uid.localeCompare(b.uid));
  const top = sorted
    .slice(0, TOP_ACCURACY_SIZE)
    .map((p) => ({ uid: p.uid, name: p.name, wrong: p.typeWrong }));
  const totalAtBoundary =
    top.length === TOP_ACCURACY_SIZE
      ? sorted.filter((p) => p.typeWrong === top[TOP_ACCURACY_SIZE - 1].wrong).length
      : 0;
  return buildAccuracy(perfectCount, top, totalAtBoundary);
}

/**
 * The same result as computeAccuracy, from the three numbers a Firestore
 * query can produce cheaply (handlers.ts) instead of a full player scan:
 * the perfect-player count, the first TOP_ACCURACY_SIZE players by typeWrong
 * ascending, and how many players share the last shown player's typeWrong.
 */
export function buildAccuracy(
  perfectCount: number,
  top: LeaderboardAccuracyEntry[],
  totalAtBoundary: number,
): LeaderboardAccuracy {
  if (perfectCount > TOP_ACCURACY_SIZE) {
    return { mode: "perfect-count", perfectCount };
  }
  const entries = top.slice(0, TOP_ACCURACY_SIZE);
  const accuracy: LeaderboardAccuracy = { mode: "top5", entries };
  if (entries.length === TOP_ACCURACY_SIZE) {
    const boundaryWrong = entries[TOP_ACCURACY_SIZE - 1].wrong;
    const shownAtBoundary = entries.filter((e) => e.wrong === boundaryWrong).length;
    if (totalAtBoundary > shownAtBoundary) {
      accuracy.tieNote = `…and ${totalAtBoundary} tied at ${boundaryWrong} wrong`;
    }
  }
  return accuracy;
}
