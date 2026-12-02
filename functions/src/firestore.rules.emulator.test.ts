// Security-rules tests for ../firestore.rules (REVIEW.md #14). These rules
// are where CLAUDE.md's non-negotiable rules #1–#3 and #8 are actually
// enforced, so every check that guards money, timestamps, or history has a
// test here. Runs with the other emulator suites via `npm run test:emulator`.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestContext,
  type RulesTestEnvironment,
  type TokenOptions,
} from "@firebase/rules-unit-testing";
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDoc,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
} from "firebase/firestore";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";
import { EMULATOR_PROJECT_ID, requireEmulatorHost } from "./emulator-test-utils";

const G = "rules-game";
let env: RulesTestEnvironment;

const GOOGLE: TokenOptions = { firebase: { sign_in_provider: "google.com" } };
const ANONYMOUS: TokenOptions = { firebase: { sign_in_provider: "anonymous" } };

function as(uid: string, token: TokenOptions = GOOGLE): RulesTestContext {
  return env.authenticatedContext(uid, token);
}

function db(ctx: RulesTestContext) {
  return ctx.firestore();
}

const freshStats = { typeBets: 0, typeCorrect: 0, typeWrong: 0, resultCorrect: 0 };

async function seed(overrides: { game?: Record<string, unknown>; play2?: Record<string, unknown> } = {}) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const fs = ctx.firestore();
    await setDoc(doc(fs, `games/${G}`), {
      status: "live",
      period: "Q1",
      currentPlayId: "0002",
      operatorUids: ["op"],
      config: {
        lockWindowSeconds: 10,
        grubstake: 1000,
        minStake: 5,
        bustedTopUp: true,
        crowdMode: "live",
        buckets: { run: ["0", "1"], pass: ["sack", "0"] },
      },
      ...overrides.game,
    });
    await setDoc(doc(fs, `games/${G}/players/alice`), { displayName: "alice", balance: 1000, stats: freshStats });
    await setDoc(doc(fs, `games/${G}/plays/0001`), { state: "settled", openedAt: Timestamp.fromMillis(0) });
    await setDoc(doc(fs, `games/${G}/plays/0002`), {
      state: "open",
      openedAt: Timestamp.fromMillis(0),
      ...overrides.play2,
    });
  });
}

function wager(uid: string, extra: Record<string, unknown> = {}) {
  return {
    playerUid: uid,
    typePick: "run",
    bucketPick: "0",
    typeStake: 10,
    resultStake: 0,
    placedAt: serverTimestamp(),
    ...extra,
  };
}

beforeAll(async () => {
  const [host, port] = requireEmulatorHost().split(":");
  env = await initializeTestEnvironment({
    projectId: EMULATOR_PROJECT_ID,
    firestore: {
      host,
      port: Number(port),
      rules: readFileSync(resolve(__dirname, "../../firestore.rules"), "utf8"),
    },
  });
});

afterAll(async () => {
  await env?.cleanup();
});

beforeEach(async () => {
  await env.clearFirestore();
});

describe("wagers (CLAUDE.md rules #2, #3, #8)", () => {
  it("accepts a well-formed wager on the current open play", async () => {
    await seed();
    await assertSucceeds(addDoc(collection(db(as("alice")), `games/${G}/plays/0002/wagers`), wager("alice")));
  });

  it("accepts a zero-stake pick (busted players stay on the accuracy board)", async () => {
    await seed();
    await assertSucceeds(
      addDoc(collection(db(as("alice")), `games/${G}/plays/0002/wagers`), wager("alice", { typeStake: 0 })),
    );
  });

  it("rejects a client-supplied timestamp", async () => {
    await seed();
    await assertFails(
      addDoc(
        collection(db(as("alice")), `games/${G}/plays/0002/wagers`),
        wager("alice", { placedAt: Timestamp.fromMillis(0) }),
      ),
    );
  });

  it("rejects a stake below minStake, above balance, or not an integer", async () => {
    await seed();
    const wagers = collection(db(as("alice")), `games/${G}/plays/0002/wagers`);
    await assertFails(addDoc(wagers, wager("alice", { typeStake: 3 })));
    await assertFails(addDoc(wagers, wager("alice", { typeStake: 1001 })));
    await assertFails(addDoc(wagers, wager("alice", { typeStake: 10.5 })));
  });

  it("rejects a wager on a play that isn't currentPlayId", async () => {
    await seed({ game: { currentPlayId: "0001" } });
    await assertFails(addDoc(collection(db(as("alice")), `games/${G}/plays/0002/wagers`), wager("alice")));
  });

  it("rejects extra fields, someone else's uid, and wagers after the game is final", async () => {
    await seed();
    const wagers = collection(db(as("alice")), `games/${G}/plays/0002/wagers`);
    await assertFails(addDoc(wagers, wager("alice", { note: "x" })));
    await assertFails(addDoc(wagers, wager("bob")));
    await seed({ game: { status: "final" } });
    await assertFails(addDoc(wagers, wager("alice")));
  });

  it("rejects an operator's wager", async () => {
    await seed();
    await env.withSecurityRulesDisabled((ctx) =>
      setDoc(doc(ctx.firestore(), `games/${G}/players/op`), { displayName: "op", balance: 1000, stats: freshStats }),
    );
    await assertFails(addDoc(collection(db(as("op")), `games/${G}/plays/0002/wagers`), wager("op")));
  });

  it("never allows editing or deleting a revision", async () => {
    await seed();
    await env.withSecurityRulesDisabled((ctx) =>
      setDoc(doc(ctx.firestore(), `games/${G}/plays/0002/wagers/w1`), { ...wager("alice"), placedAt: Timestamp.now() }),
    );
    const ref = doc(db(as("alice")), `games/${G}/plays/0002/wagers/w1`);
    await assertFails(updateDoc(ref, { typeStake: 20 }));
    await assertFails(deleteDoc(ref));
  });
});

describe("players (rules #1, #8 and REVIEW.md #10)", () => {
  const join = (name: unknown = "bob") => ({ displayName: name, balance: 1000, stats: freshStats });

  it("lets a player join at the grubstake", async () => {
    await seed();
    await assertSucceeds(setDoc(doc(db(as("bob")), `games/${G}/players/bob`), join()));
  });

  it("rejects a forged balance, extra fields, or a bad display name", async () => {
    await seed();
    const ref = doc(db(as("bob")), `games/${G}/players/bob`);
    await assertFails(setDoc(ref, { ...join(), balance: 5000 }));
    await assertFails(setDoc(ref, { ...join(), isAdmin: true }));
    await assertFails(setDoc(ref, join(42)));
    await assertFails(setDoc(ref, join("x".repeat(101))));
    await assertFails(setDoc(ref, { balance: 1000, stats: freshStats }));
  });

  it("rejects an operator joining their own game, and joining a final game", async () => {
    await seed();
    await assertFails(setDoc(doc(db(as("op")), `games/${G}/players/op`), join("op")));
    await seed({ game: { status: "final" } });
    await assertFails(setDoc(doc(db(as("bob")), `games/${G}/players/bob`), join()));
  });

  it("allows renaming only, never balance or stats", async () => {
    await seed();
    const ref = doc(db(as("alice")), `games/${G}/players/alice`);
    await assertSucceeds(updateDoc(ref, { displayName: "Alice" }));
    await assertFails(updateDoc(ref, { balance: 99_999 }));
    await assertFails(updateDoc(ref, { "stats.typeWrong": 0, "stats.typeCorrect": 50 }));
    await assertFails(updateDoc(ref, { extra: "field" }));
    await assertFails(updateDoc(ref, { displayName: "x".repeat(101) }));
  });
});

describe("plays — operator transitions (rules #2, #4 and REVIEW.md #4, #9)", () => {
  it("allows SNAP with a server timestamp, and nothing else in the same write", async () => {
    await seed();
    const ref = doc(db(as("op")), `games/${G}/plays/0002`);
    await assertFails(updateDoc(ref, { state: "locked", snapAt: Timestamp.fromMillis(0) }));
    await assertFails(
      updateDoc(ref, { state: "locked", snapAt: serverTimestamp(), result: { type: "run", bucket: "bogus" } }),
    );
    await assertSucceeds(updateDoc(ref, { state: "locked", snapAt: serverTimestamp() }));
  });

  it("allows result entry once, without touching snapAt", async () => {
    await seed({ play2: { state: "locked", snapAt: Timestamp.fromMillis(100_000) } });
    const ref = doc(db(as("op")), `games/${G}/plays/0002`);
    await assertFails(
      updateDoc(ref, { state: "locked", result: { type: "run", bucket: "0" }, snapAt: Timestamp.fromMillis(999_000) }),
    );
    await assertFails(updateDoc(ref, { state: "locked", result: { type: "run", bucket: "not-a-bucket" } }));
    await assertFails(updateDoc(ref, { state: "locked", result: { type: "run", bucket: "0", bonus: 1 } }));
    await assertSucceeds(updateDoc(ref, { state: "locked", result: { type: "run", bucket: "0" } }));
    await assertFails(updateDoc(ref, { state: "locked", result: { type: "pass", bucket: "sack" } }));
  });

  it("allows VOID of the current play only, as a state-only change", async () => {
    await seed();
    const ref = doc(db(as("op")), `games/${G}/plays/0002`);
    await assertFails(updateDoc(ref, { state: "voided", snapAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(ref, { state: "voided" }));
    await assertFails(updateDoc(doc(db(as("op")), `games/${G}/plays/0001`), { state: "voided" }));
  });

  it("rejects operator actions on a play that isn't current", async () => {
    await seed({ game: { currentPlayId: "0001" } });
    await assertFails(
      updateDoc(doc(db(as("op")), `games/${G}/plays/0002`), { state: "locked", snapAt: serverTimestamp() }),
    );
  });

  it("never accepts function-only states, or play writes from non-operators", async () => {
    await seed({ play2: { state: "locked", snapAt: Timestamp.fromMillis(100_000) } });
    await assertFails(updateDoc(doc(db(as("op")), `games/${G}/plays/0002`), { state: "settled" }));
    await assertFails(updateDoc(doc(db(as("op")), `games/${G}/plays/0002`), { state: "settling" }));
    await assertFails(
      updateDoc(doc(db(as("alice")), `games/${G}/plays/0002`), { state: "locked", result: { type: "run", bucket: "0" } }),
    );
    await assertFails(setDoc(doc(db(as("op")), `games/${G}/plays/0003`), { state: "open" }));
  });
});

describe("games — operator markers", () => {
  it("allows status/period changes within their real values", async () => {
    await seed();
    const ref = doc(db(as("op")), `games/${G}`);
    await assertSucceeds(updateDoc(ref, { period: "Q2" }));
    await assertFails(updateDoc(ref, { period: "Q9" }));
    await assertFails(updateDoc(ref, { status: "paused" }));
    await assertFails(updateDoc(ref, { currentPlayId: "0009" }));
    await assertFails(updateDoc(ref, { "config.grubstake": 1_000_000 }));
  });

  it("keeps a final game final", async () => {
    await seed({ game: { status: "final" } });
    await assertFails(updateDoc(doc(db(as("op")), `games/${G}`), { status: "live" }));
  });
});

describe("crowd reports and moment signals (§12.6 and REVIEW.md #5)", () => {
  const report = (uid: string, extra: Record<string, unknown> = {}) => ({
    playerUid: uid,
    phase: "snap",
    value: "",
    reportedAt: serverTimestamp(),
    ...extra,
  });

  it("accepts a snap report from a Google-linked player of this game", async () => {
    await seed();
    await assertSucceeds(addDoc(collection(db(as("alice")), `games/${G}/plays/0002/reports`), report("alice")));
  });

  it("rejects reports from non-members, anonymous users, other plays, or with extra fields", async () => {
    await seed();
    await assertFails(addDoc(collection(db(as("mallory")), `games/${G}/plays/0002/reports`), report("mallory")));
    await assertFails(
      addDoc(collection(db(as("alice", ANONYMOUS)), `games/${G}/plays/0002/reports`), report("alice")),
    );
    await assertFails(
      addDoc(collection(db(as("alice")), `games/${G}/plays/0002/reports`), report("alice", { weight: 100 })),
    );
    await assertFails(
      addDoc(collection(db(as("alice")), `games/${G}/plays/0002/reports`), report("alice", { value: "x".repeat(41) })),
    );
    await seed({ game: { currentPlayId: "0001" } });
    await assertFails(addDoc(collection(db(as("alice")), `games/${G}/plays/0002/reports`), report("alice")));
  });

  it("gates moment signals on membership and game state", async () => {
    await seed();
    const signals = collection(db(as("alice")), `games/${G}/momentSignals`);
    const signal = (uid: string, momentType: string) => ({ playerUid: uid, momentType, signaledAt: serverTimestamp() });
    await assertSucceeds(addDoc(signals, signal("alice", "end_q1")));
    await assertSucceeds(addDoc(signals, signal("alice", "commercial_enter")));
    await assertFails(addDoc(signals, signal("alice", "commercial_exit"))); // not in commercial
    await assertFails(addDoc(signals, signal("alice", "half"))); // wrong period
    await assertFails(
      addDoc(collection(db(as("mallory")), `games/${G}/momentSignals`), signal("mallory", "end_q1")),
    );
  });
});

describe("function-only collections (rule #1)", () => {
  it("denies every client write to ledger, leaderboard, and settlement internals", async () => {
    await seed();
    const alice = db(as("alice"));
    await assertFails(
      setDoc(doc(alice, `games/${G}/ledger/0002_alice`), {
        delta: 1_000_000,
        balanceAfter: 1_001_000,
        reason: "settlement",
        playerUid: "alice",
        playId: "0002",
        createdAt: serverTimestamp(),
      }),
    );
    await assertFails(setDoc(doc(alice, `games/${G}/public/leaderboard`), { topBalance: [] }));
    await assertFails(getDoc(doc(alice, `games/${G}/plays/0002/settlementPlans/g0`)));
    await assertFails(setDoc(doc(alice, `games/${G}/plays/0002/crowdCache/countedWagers`), { wagers: [] }));
  });

  it("lets a player read only their own ledger entries", async () => {
    await seed();
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `games/${G}/ledger/0001_alice`), { playerUid: "alice", delta: 1 });
      await setDoc(doc(ctx.firestore(), `games/${G}/ledger/0001_bob`), { playerUid: "bob", delta: 1 });
    });
    await assertSucceeds(getDoc(doc(db(as("alice")), `games/${G}/ledger/0001_alice`)));
    await assertFails(getDoc(doc(db(as("alice")), `games/${G}/ledger/0001_bob`)));
  });
});
