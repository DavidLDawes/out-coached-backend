# Code review — out-coached-backend

Reviewed 2026-12-01 against `main` @ `e8cdc30`. Covers `firestore.rules`,
everything under `functions/src`, the admin scripts, and CI/CD config.

Findings are ranked by severity. The three marked **[reproduced]** were
confirmed against the Firestore emulator with a throwaway probe test, which
was not committed. The rest come from reading the code. Line numbers refer
to `e8cdc30`.

| # | Severity | Area | One-line summary |
|---|----------|------|------------------|
| 1 | Critical | Settlement | Re-settling a play after UNDO pays nobody **[reproduced]** |
| 2 | Critical | Undo | Concurrent or retried UNDO reverses balances twice **[reproduced]** |
| 3 | High | Settlement | Recovery from `settling` shrinks pools and underpays winners **[reproduced]** |
| 4 | High | Rules | Operators can rewrite `snapAt` and other play fields while writing a result |
| 5 | High | Rules | Anyone signed in with Google can drive crowd games without joining them |
| 6 | High | Cost | Every crowd report re-reads all reports and all wagers (O(R²) reads per play) |
| 7 | Medium | Crowd | The crowd result is written without a transaction, so it can overwrite a result that is already settling |
| 8 | Medium | Settlement | The final settle → open next play → advance `currentPlayId` steps aren't atomic, so a crash leaves the game stuck |
| 9 | Medium | Sequencing | Plays aren't pinned to `currentPlayId`; a refused out-of-sequence settlement is never retried |
| 10 | Medium | Rules | `displayName` and extra fields aren't validated, so one player can break the leaderboard |
| 11 | Medium | Ledger | A reporting penalty can push a balance below 0, and a negative balance locks the player out |
| 12 | Medium | Crowd | `monitorVoidPlay`, `cancelHold`, and the sweep's hold expiry do read-then-write without a transaction |
| 13 | Medium | Callable | `scheduleGame` merges unvalidated crowd tunables and `operatorUids` |
| 14 | Medium | Testing | `firestore.rules` has no tests at all |
| 15 | Medium | CI | `dependabot.yml` targets `gradle`, so it updates nothing in this repo |
| 16+ | Low / nit | Various | See the sections below |

## Resolution status (branch `fix/review-findings`)

Every finding below is fixed on this branch except the ones in the
"Deferred" table. Each fix to a numbered bug has a regression test: the
three **[reproduced]** bugs are now emulator tests that pass.

| # | Status | What changed |
|---|--------|--------------|
| 1 | Fixed | Each play has a `settlementGen`. Ledger IDs become `{playId}_g{n}_{uid}` after the n-th undo (generation 0 keeps the old shape, so existing data still lines up), and undo reverses only the current generation. |
| 2 | Fixed | Undo first claims the play atomically (`settled` → `undoing`). A call that finds `undoing` resumes the undo, and each reversal is skipped if its `_undo` entry already exists. |
| 3 | Fixed | The settlement plan is stored in `plays/{id}/settlementPlans/g{n}` before any money moves, and recovery replays it. Ledger writes are transactions that check whether each entry exists and use balance increments. `settlePlay` now has `retry: true`. |
| 4 | Fixed | Each operator play transition pins which fields it may change (`affectedKeys().hasOnly`), and the result map's keys are pinned too. |
| 5 | Fixed | Reports and moment signals require a `players` doc in the game, the current play, and only the expected keys. |
| 6 | Partly | The trigger now ignores reports whose phase can't matter, queries reports by phase, and reads counted wagers from a per-play cache. Type and result votes still scan the vote reports on each trigger (see Deferred). |
| 7 | Fixed | Vote outcomes are written in a transaction that re-checks `locked`, no result, not reversed, and no conflicting `typeOfficial`. |
| 8 | Fixed | Marking the play settled, opening the next play, and advancing `currentPlayId` happen in one transaction. |
| 9 | Fixed | The rules pin SNAP, VOID, result entry, wagers and reports to `currentPlayId`, and `handleReport` ignores non-current plays. An out-of-sequence settlement is logged rather than thrown, so the retrying trigger doesn't loop on it. |
| 10 | Fixed | Player docs have a key whitelist and a string `displayName` of at most 100 characters, and players may change only the name. The leaderboard copes with a missing name. |
| 11 | Fixed | Reporting penalties are floored at 0. The DESIGN.md §4.3 halftime top-up (`topUpBustedAtHalftime`) is implemented behind `bustedTopUp`. The rules enforce `minStake` per stake, and 0 stays allowed. |
| 12 | Fixed | `monitorVoidPlay`, `cancelHold`, and the sweep's hold expiry are transactional. |
| 13 | Fixed | Every config key is whitelisted and range-checked. `operatorUids` and the start time are validated. |
| 14 | Fixed | `src/firestore.rules.emulator.test.ts` adds 24 rules tests, run by `npm run test:emulator`. |
| 15 | Fixed | Dependabot now covers npm in `functions/` and GitHub Actions. |

The lower-severity items are also fixed:

- The leaderboard is built from queries and count aggregations instead of a
  full scan.
- The sweep queries only `live`/`halftime` games, and one game's failure no
  longer stops the rest.
- The redundant settlement reads are gone.
- Shadow decisions keep the first record, and each commercial burst is kept
  separately.
- Tests and scripts are excluded from the deploy build. A `typecheck` step
  now covers them in CI.
- Ties break deterministically in `selectCountedWagers` and the leaderboard.
- The commercial gate is aligned between the rules and the code.
- `adModeChangedAt` is now in the `Game` type.
- The operator can set status and period only to their real values, and a
  final game stays final.
- Joining or wagering after `final` is refused.
- `applyVoteVoid` keeps earlier flags.
- Undo `balanceAfter` now comes from the real balance.
- There is an optional `momentBurstWindowSeconds`, which defaults to the
  snap window.
- Callable failures are logged consistently.
- The admin scripts require an explicit `FIREBASE_PROJECT_ID` and exit
  non-zero on failure.
- Bucket defaults are shared, and there is a single wager-loading helper and
  a `LedgerEntryWrite` type.
- The type-aware `no-floating-promises` lint rule is on.
- In CI, `firebase-tools` is pinned, deploys have a concurrency group,
  tokens have read-only permissions, and `deploy.yml` reuses `ci.yml`.

**New finding while fixing:** `passBucketAdjacency` is a list of lists,
which Firestore can't store. It therefore always resolves to its default,
and `scheduleGame` now rejects it explicitly.

### Deferred

| Item | Why it's not in this branch |
|------|-----------------------------|
| A running tally doc for votes (rest of #6) | A single tally doc updated by every report would hit Firestore's roughly 1 write/s per-document limit during a burst. It needs a sharded design. Phase gating and the wager cache already remove the snap-report scans and every per-report wager scan. |
| Per-user report rate limiting (#5) | Needs a counter scheme or a client change. Membership plus key checks already stop outsiders. |
| Merging `settlePlay` and `advanceAfterVoid`; removing `ping` | Either change deletes a deployed function, and `firebase deploy --non-interactive` aborts rather than delete one. Do it in a deploy with `--force`, or delete the functions by hand. |
| App Check on callables | The Android app doesn't send App Check tokens yet. Enforcing it now would break every callable. |
| Workload Identity Federation instead of `GCP_SA_KEY` | Needs a GCP-side identity pool and provider setup first. |
| SHA-pinning third-party actions | Dependabot (github-actions) now keeps the tags current. SHA pinning is a separate policy choice. |
| `isGoogleLinked` → `== 'google.com'` | Needs confirmation of which sign-in providers the app actually uses. |
| Wager visibility before the cutoff | A product question: whether showing others' picks is intended. |
| `tallyVote` tie-break | Harmless: a tie means share ≤ 0.5, which is always below the auto-trust margin. |

### Rollout notes

- **No index changes.** Every new query and aggregation uses Firestore's
  automatic single-field indexes.
- **Existing data keeps working.** Plays settled before this change are
  generation 0, and their ledger entries carry no `gen` field, which is read
  as 0. A play left in `settling` by the old code has no stored plan, so it
  computes one, which matches the old behavior.
- **New function:** `topUpBustedAtHalftime` is created on deploy. The
  `settlePlay`, `advanceAfterVoid`, and `topUpBustedAtHalftime` triggers run
  with `retry: true`.
- **Android app:** the field lists it writes for players, wagers, reports,
  signals, and play transitions all match the new rules. It doesn't cap
  display-name length, so a name over 100 characters will now be refused at
  join. Add a cap in the app. The copy of rule #5's ledger-ID wording in
  out-coached's CLAUDE.md should also be updated to match this repo's.

---

## Critical

### 1. Re-settlement after UNDO pays nobody and doesn't update stats **[reproduced]**

`handlers.ts:284-297`, `handlers.ts:124-142`

UNDO (`undoLastSettlementHandler`) leaves the original `settlement` ledger
entries (`{playId}_{uid}`) in place. That's correct, because the ledger is
append-only. It then writes `{playId}_{uid}_undo` compensating entries. When
the operator re-enters the corrected result, `settlePlayHandler` runs the
recovery guard unconditionally (not only on a `"recovering"` claim):

```ts
const alreadySettledSnap = await gameRef.collection("ledger")
  .where("playId", "==", playId).where("reason", "==", "settlement").get();
```

The guard finds every original settlement entry, puts every player in
`alreadySettledUids`, and so `pendingPlayers` is empty. The play is marked
`settled`, but no balance or stat moves. `applyReportingLedger` has the same
problem: its deterministic `{playId}_{uid}_reporting_{pool}` IDs already
exist, so reporting bonuses and penalties are also skipped.

Probe: A stakes 100 on the loser and B stakes 100 on the winner. After
settle, A=0 and B=1100. After undo, A=100 and B=1000. After re-entering the
same result and re-settling, A=100 and B=1000, with state `settled`.
Expected A=0 and B=1100.

This breaks the whole UNDO → correct result → re-settle flow (DESIGN.md
§3/§7.2). The emulator suite never re-settles after an undo, so it doesn't
catch this.

**Fix:** add a settlement generation to the play. For example, increment
`settlementGen` on each undo and use ledger IDs
`{playId}_g{gen}_{uid}` / `..._reporting_{pool}`. Scope the recovery and
idempotency checks to the current generation, and only run them when
`claim === "recovering"`. Undo must also filter its ledger query to the
generation being reversed. Otherwise a second undo would reverse entries
that were already reversed. Today it would also overwrite the earlier
`_undo` docs, because their IDs are reused, which breaks the append-only
ledger. Add an emulator test for undo → re-enter → re-settle, and for a
second undo.

### 2. Concurrent or retried UNDO double-reverses balances **[reproduced]**

`handlers.ts:395-518`

Undo checks `state === "settled"` and `!reversedBy` with plain reads. It
then applies `FieldValue.increment(-delta)` batches and only afterwards sets
`reversedBy` in a separate batch. Nothing claims the undo atomically, so:

- **Double-tap or two operators:** both calls pass the checks and both
  apply the increments. Probe: after settle A=0 and B=1100. Two parallel
  undos both returned `fulfilled`, leaving A=200 and B=900. Expected A=100
  and B=1000. Credits were minted for one player and burned from the other.
- **Crash or timeout between batches:** this can happen with more than 200
  ledger entries, or between the last ledger batch and `finalBatch`. A
  client retry re-applies every increment, including the ones that already
  committed.

**Fix:** claim the undo in a transaction first. It should flip the play to
an intermediate state (for example `undoing`), or set `reversedBy`, and fail
if a claim already exists. Skip any entry whose `{id}_undo` doc already
exists, the same way settlement recovery skips settled players. When
everything fits in one batch (fewer than 500 writes), commit the reversal
and the play/game update together.

---

## High

### 3. Recovery from `settling` recomputes pools with post-payout balances **[reproduced]**

`handlers.ts:238-247, 265, 326-330`

When a play is recovered from `settling`, balances are re-read. For players
whose batch already committed, those balances already include this play's
delta. `clampStakeToBalance` then runs against them. A loser who staked
everything now has balance 0 and gets clamped to stake 0, which shrinks the
pool, so the pending winners are paid from a smaller pool.

Probe: A stakes 1000 (all of A's balance) on the loser and B stakes 100 on
the winner. A's batch commits and then the function "crashes". On recovery
B ends at 1000. B should end at 2000, from a pool of 1100.

A second, smaller effect: `settledBalances` adds `p.delta` again for
already-settled players. As a result, the reporting entries' `balanceAfter`
values are wrong in recovery.

**Fix:** persist the settlement inputs when you claim. For example, write
the clamped stakes and `summary` onto the play in the claim transaction, or
to a `settlementPlans/{playId}` doc. Recovery then reuses that plan instead
of recomputing it. Alternatively, rebuild pre-settlement balances from the
existing ledger entries (`balanceAfter - delta`). Also switch the balance
write from an absolute `balance: balanceAfter` to
`FieldValue.increment(p.delta)`. The ledger-existence check is the
idempotency guard either way, and an increment can't overwrite a concurrent
change.

A related gap: nothing ever triggers recovery. `settlePlay` only fires when
`result` first appears, and the trigger has no `retry: true`. A play that
dies in `settling` stays stuck until someone calls the handler by hand.
Consider `retry: true`, which is safe once #1 and #3 are fixed, or a sweep
step that re-invokes `settlePlayHandler` for plays left in `settling`
longer than N minutes. If you enable `retry`, the out-of-sequence `throw`
(`handlers.ts:193`) would retry for up to 7 days, so return there instead
of throwing.

### 4. Play-update rules don't restrict which fields change

`firestore.rules:93-115`

None of the three operator branches (SNAP, VOID, result entry) uses
`diff().affectedKeys().hasOnly(...)`. As a result:

- **Result entry** (locked → locked) can also rewrite `snapAt` to any value.
  `cutoffAt = snapAt − lockWindow` is derived from it at settlement, so an
  operator can move the cutoff and make late wagers count, or drop early
  ones. This goes around non-negotiable rules #2 and #4: snapAt is
  rule-enforced as server time only in the SNAP branch.
- **SNAP** can set `result` in the same write. That fires `settlePlay`
  without the result branch's config-bucket validation. It can also set
  `typeOfficial`, `settlement`, `reportingFlag`, and other fields.
- **VOID** can change any other field too.

Operators aren't players (rule #8), but collusion is exactly what these
rules exist to stop.

**Fix:** add `affectedKeys().hasOnly(['state','snapAt'])` for SNAP,
`hasOnly(['state'])` for VOID, and `hasOnly(['result'])` for result entry.

### 5. Crowd signals and reports don't require being in the game

`firestore.rules:143-179`, `crowdHandlers.ts:380-385`, `crowdHandlers.ts:151-171`

The rules for `reports` and `momentSignals` only require a non-anonymous
sign-in. They don't check that the caller has a `players/{uid}` doc in the
game. Type and result votes are filtered for eligibility at tally time, but
**snap bursts and moment bursts count any uid**. With the defaults, 5
Google accounts that never joined can lock any open play early. That moves
`cutoffAt` and voids late picks. Three such accounts can fire `end_q1`,
`half`, `end_q3`, or commercial mode. `end_game` and `start_ot` are covered
by the grace hold, but the others apply immediately.

There's also no per-user rate limit. The rules accept unlimited reports
from one uid, and each report triggers the full scan described in #6.
This is a billing-amplification vector on Blaze.

**Fix:** require
`exists(/databases/$(database)/documents/games/$(gameId)/players/$(request.auth.uid))`
in both rules. Add `keys().hasOnly([...])` and type checks. Consider
deterministic doc IDs to throttle, for example
`reports/{uid}_{phase}_{n}` with a bounded `n`, or a rules-checked
per-user counter.

### 6. `handleReport` does O(R × (R + W)) reads per play

`crowdHandlers.ts:346-508`, `index.ts:151-162`

Every report runs `onReportCreated`, which reads the game, the play, the
**entire** `reports` subcollection, and, once the play is locked, the
**entire** `wagers` subcollection. Snap reports that arrive after the lock
take the same full-scan path, because `votePending` is true. At the design
scale of about 500 players, with snap, type, and result reports, that's
about 1,500 reports per play. Each one reads about 1,500 reports plus the
wager revisions, which comes to roughly **2–3 million document reads per
play**. Over a 150-play game that's hundreds of millions of reads. On top of
that, many concurrent invocations repeat the same `playRef.update`.

**Improvements, in rough order of payoff:**

1. Return early on the event's own `phase`. A `snap` report on a play that's
   no longer `open` can't change anything, and neither can a `result` report
   before `typeOfficial` exists.
2. Query only the phases you need:
   `reports.where("phase", "in", [...])`.
3. Snapshot the counted wagers, or just the eligible uid sets and stakes,
   onto the play (or a sibling doc) once at lock time. Then each vote
   evaluation doesn't re-read every wager revision.
4. Keep running tallies in a `plays/{playId}/tally` doc, updated
   transactionally per report (latest value per uid). Then the trigger reads
   one doc instead of R docs. If you'd rather keep the scan, debounce it:
   skip the evaluation when another ran within the last ~500 ms and let the
   sweep cover stragglers.

---

## Medium

### 7. The crowd result write isn't guarded by a transaction

`crowdHandlers.ts:466-507`

The finalize path does a plain `playRef.update({... result ...})` based on
reads taken earlier in the invocation. Concurrent `onReportCreated`
invocations, or one of them racing the sweep, can each finalize, and with
slightly different report sets they can disagree. A later write can land
after settlement has claimed the play (`settling`) or finished (`settled`).
It overwrites `result` with a value that was never scored. `settlePlay`
ignores it because `before.result` exists, so clients see a result that
doesn't match the payouts. The void path (`applyVoteVoid`) is already
transactional, so the finalize path is the inconsistent one.

**Fix:** write `typeOfficial`, `resultOfficial`, and `result` inside a
transaction that re-checks `state === "locked" && !result`.

### 8. The final settlement steps aren't atomic

`handlers.ts:332-355`

`settled` is written first, then the next play is created
(get-then-set), then `currentPlayId` is updated, each as its own write. A
crash between them leaves a play that is `settled` while `currentPlayId`
still points at it, sometimes with no next play. A retried claim sees
`settled` and returns `skip`, so the game is stuck.

**Fix:** do all three in one transaction: read the next play, then write
`settled`, create the next play if it's missing, and update `currentPlayId`.
This also removes a round trip.

### 9. Play actions aren't pinned to `currentPlayId`; an out-of-sequence settlement is never retried

`firestore.rules:93-137`, `handlers.ts:188-195`

After an undo, `currentPlayId` rewinds to play *n*, but play *n+1* still
exists in state `open`. The rules let operators SNAP or VOID it and enter a
result. They let players wager on it, and crowd snap bursts
(`handleReport` runs for any `playId`) can lock it. If *n+1* gets a result
while *n* is still unsettled, `settlePlayHandler` throws "Refusing to
settle". Nothing re-triggers *n+1* after *n* settles, so it stays `locked`
with a result indefinitely.

**Fix:** in the rules, require `playId == game(gameId).currentPlayId` for
SNAP, result entry, wagers, and reports, and return early in `handleReport`
for any non-current play. Alternatively, have `settlePlayHandler` check the
next play once it finishes and settle it if it has a pending result.

### 10. Player docs are under-validated, so one player can break the leaderboard

`firestore.rules:196-216`, `handlers.ts:33-45`

The create and update rules never require `displayName` to be a string, put
no bound on its length, and don't restrict keys. If `displayName` is
missing, `recomputeLeaderboard` writes `name: undefined`, and the Admin SDK
throws because `ignoreUndefinedProperties` is off. That happens whenever
that player is in the top 10 by balance or appears in the accuracy entries,
which is likely for a fresh player at the grubstake balance with 0 wrong.
After that, every settlement and undo fails at the leaderboard step. A
~1 MiB `displayName` can push the leaderboard doc past Firestore's 1 MiB
limit, with the same result.

**Fix:** in the rules, add
`request.resource.data.keys().hasOnly(['displayName','balance','stats'])`,
`displayName is string && displayName.size() <= 40`. On the update branch,
also use `diff().affectedKeys().hasOnly(['displayName'])`. In
`recomputeLeaderboard`, default `name` to `""`.

### 11. A reporting penalty can make a balance negative; nothing tops it back up

`handlers.ts:143-147`, `types.ts:52,164`

Settlement clamps stakes so `balanceAfter >= 0`, but `applyReportingLedger`
applies `-reportingBonusCredits` with `FieldValue.increment` regardless. A
player who staked their whole balance on the losing side and filed a
self-serving report ends at −3. The wager rule needs `stake <= balance`, so
from then on they can't place any wager. `bustedTopUp` and the `"topup"`
ledger reason are declared but no code implements them. `minStake` is
validated by `scheduleGame` but never enforced. The rules allow
`typeStake + resultStake == 0`.

**Fix:** clamp the penalty to `max(-balance, -bonus)` (DESIGN.md
permitting). Either implement the bust top-up or delete `bustedTopUp`,
`topup`, and `refund` (unused) from the types and config. Enforce
`minStake` in the wager rule, or remove it.

### 12. Monitor and hold actions use read-then-write without a transaction

- `monitorVoidPlayHandler` (`crowdHandlers.ts:600-616`) reads `locked`, then
  writes `voided`. If settlement claims the play between the two, money
  moves on a play that ends up `voided`, and then flips back to `settled`.
  `advanceAfterVoid` and the settlement path both advance
  `currentPlayId`. It also doesn't refuse a locked play that already has a
  `result`, meaning settlement is in flight.
- `cancelHoldHandler` (`:580-598`) and the sweep's hold expiry (`:551-566`)
  can interleave. A cancel can "succeed" after the sweep has already made
  the game `final`. The sweep's update doesn't re-check that the hold it
  read is still there.

**Fix:** use a transaction with a state re-check in all three.

### 13. `scheduleGame` trusts too much of its input

`crowdHandlers.ts:632-702`

`validateGameConfig` checks only the core fields. Everything else in
`args.config` is spread into the stored config unchecked: `crowdMode:
"banana"`, `reportQuorumShare: -1`, `snapBurstMinReports: 0` (which turns
off burst detection), or arbitrary extra keys and blobs. `operatorUids` is
accepted as given, with no type check, no size cap, and no check that the
uids exist. `scheduledStartAtMillis` can be in the past.

**Fix:** whitelist and range-check every key in `CrowdConfigFields`. Validate
`operatorUids` as a short array of strings. Bound `scheduledStartAtMillis`
to the future.

### 14. No tests for `firestore.rules`

The rules enforce non-negotiable rules #1, #2, #3, and #8, but no test
covers them. Findings #4, #5, and #10 would each have been a one-line
failing test. Add `@firebase/rules-unit-testing` against the emulator, which
CI already starts, with at least these cases:

- A wager with a client timestamp is rejected.
- A wager update or delete is rejected.
- An operator creating a `players` doc is rejected.
- A balance write is rejected.
- A result entry that also changes `snapAt` is rejected.
- A report from a non-member is rejected.
- A SNAP with `snapAt != request.time` is rejected.

### 15. Dependabot is configured for the wrong ecosystem

`.github/dependabot.yml`

It targets `package-ecosystem: "gradle"` at `/`. It looks copied from the
Android repo. There's no Gradle here, so version updates never run for
`functions/` (npm) or for the GitHub Actions in use. Replace it with `npm`
at `/functions` and `github-actions` at `/`. No `ignore` entries are needed,
so no dependency hold is required.

---

## Performance, memory, and cost

- **#6 above** is by far the largest cost item.
- **Leaderboard full scan per settlement** (`handlers.ts:33-48`): about 500
  reads after every play and every undo, so about 75k reads per 150-play
  game. A cheaper way to get the same output:
  - `players.orderBy("balance","desc").limit(10)` for the top balances.
  - A `count()` aggregation on `stats.typeWrong == 0` for the perfect count.
  - `orderBy("stats.typeWrong").limit(6)` for the top 5 plus the tie check.

  That's about 16 reads and one aggregation, but it needs two single-field
  indexes. The tie-note count would also need a count aggregation.
- **Two triggers on every play write.** `settlePlay` and `advanceAfterVoid`
  both listen on `games/{gameId}/plays/{playId}`. Each play write, including
  the function's own `settling`/`settled`/`typeOfficial` writes, costs 2
  invocations and 2 cold-start risks. Merge them into one dispatcher.
  `notifyGameLive` likewise fires on every game write, including every
  `currentPlayId` advance and `adMode` flip. That's cheap but noisy. A
  Firestore trigger can't filter on fields, so the guard is right. Just be
  aware of the invocation count.
- **The sweep re-reads every crowd game ever created, every minute.**
  `sweepCrowdGames` (`crowdHandlers.ts:538-574`) queries
  `config.crowdMode in [shadow, live]`, which includes `final` games, then
  skips them in code. That cost grows without bound. Add
  `where("status", "in", ["live","halftime"])` and a composite index, or
  keep an `active` flag. Run per-game work with `Promise.all`, or in
  bounded parallel, instead of serially. The function also runs 1,440 times
  a day when no game is live. That's acceptable, but worth knowing.
- **Redundant reads in `settlePlayHandler`:**
  - The play is read inside the claim transaction and then read again
    (`:213`). Return it from the transaction.
  - The recovery ledger query runs on every fresh claim. Run it only when
    recovering, which is also needed for #1.
  - The next play is checked with get-then-set. Fold that into #8's
    transaction.
- **Shadow-decision overwrites.** `recordShadowDecision` uses
  `${momentType}_${status}_${period}` as the ID. In shadow mode adMode never
  flips, so every later commercial signal rewrites the same doc. Only the
  last commercial burst per period survives, and that loses CR-5
  calibration data. The same applies to `snap_${playId}`: each snap report
  after the burst rewrites it with a new `recordedAt`. Use `create()` so the
  first record wins, and include the burst millis in commercial IDs.
- **Tests and scripts are compiled into the deploy bundle.** `tsconfig.json`
  includes all of `src`, so the `*.test.ts` files, `emulator-test-utils.ts`,
  and `scripts/*` go into `lib/` and get uploaded. Add a
  `tsconfig.build.json` that excludes them.
- `listRecentUsers.ts` loads every Auth user into memory before sorting.
  That's fine at today's size, but it's O(users) memory. A bounded heap, or
  keeping only the newest `count` while paging, is enough.

## Lower-severity correctness and robustness

- **`commercial_exit` gate mismatch:** the rules require `status == 'live'`,
  but `momentApplies` doesn't. This is harmless but drifts from the "mirrors
  firestore.rules" comment.
- **`adModeChangedAt` isn't in the `Game` type**
  (`crowdHandlers.ts:128,166`), so it's read through a cast. Add it to
  `types.ts`.
- **The operator `games` update** (`firestore.rules:72-76`) lets `status`
  and `period` be any value, for example `final → live`, which would also
  fire `notifyGameLive`. Constrain both to enums and legal transitions.
- **Wagers and reports have no key whitelist**, so clients can attach
  arbitrary fields up to 1 MiB per doc. The Functions then read them back.
  Add `keys().hasOnly(...)`.
- **Wager reads are open to every signed-in user while the play is open**
  (`firestore.rules:121`), so players can see each other's picks before the
  cutoff. If that isn't an intended feature of the parimutuel display,
  restrict reads to the wager's own player until the play is locked.
- **Joining and wagering after `final`:** neither the join rule nor the
  wager rule checks `game.status`, so after end of game the last opened play
  keeps accepting wagers.
- **`isGoogleLinked`** passes any non-anonymous provider, including
  email/password and custom tokens. If §12.6 means Google specifically,
  check `== 'google.com'`.
- **Undo `balanceAfter`** (`handlers.ts:494`) is computed per entry as
  `entry.balanceAfter − entry.delta`. When a play has both settlement and
  reporting entries, the audit trail's `balanceAfter` values don't match the
  actual sequence of balances.
- **`applyVoteVoid` replaces `reportingFlag`**, dropping any
  `type_margin_thin` and similar reasons recorded earlier. Merge them
  instead.
- **Nondeterministic ties:**
  - `selectCountedWagers` breaks equal `placedAtMillis` by input order,
    which is doc-ID order.
  - `computeTopBalance` breaks equal balances arbitrarily.
  - `tallyVote` breaks equal counts by insertion order. That one is harmless
    unless a margin tie is possible.

  Add explicit tie-breakers (uid, value) so recomputations are stable.
- **`adjacentPlayId`** grows the width past `"9999"`, so `"10000"` sorts
  before `"9999"` as a string. That's unreachable in practice, but a comment
  or a 5-digit width would remove the doubt.
- **Moment bursts use `snapBurstWindowSeconds`** (`crowdHandlers.ts:170`).
  If moments are meant to have their own window, add
  `momentBurstWindowSeconds`.
- **No App Check on callables.** `onCall` handlers don't set
  `enforceAppCheck: true`. `cancelHold`, `monitorVoidPlay`, and
  `operatorForceMoment` also don't log failures the way `undoLastSettlement`
  does, which is inconsistent.
- **`ping`** is a public unauthenticated HTTP endpoint. That's harmless, but
  remove it if it isn't used.

## CI/CD

- **Use Workload Identity Federation instead of a JSON key.**
  `google-github-actions/auth@v3` supports
  `workload_identity_provider` + `service_account`. That removes the
  long-lived `GCP_SA_KEY` secret entirely.
- **Pin `firebase-tools`.** `npm install -g firebase-tools` installs whatever
  is latest at deploy time, in both workflows. Add it as a devDependency and
  run `npx firebase`, or pin `firebase-tools@<version>`.
- **Add a deploy `concurrency` group** (`group: deploy-prod`,
  `cancel-in-progress: false`) so two quick merges can't deploy at the same
  time or out of order.
- **Add `permissions: contents: read`** to both workflows. They currently
  get the default token scope.
- **The `test` job in `deploy.yml` duplicates `ci.yml`.** Make it a reusable
  workflow (`workflow_call`) so the two can't drift.
- Consider pinning third-party actions to commit SHAs.

## Maintainability

- **The wager-revision → `WagerLike` mapping appears three times:**
  `handlers.ts:218-228`, `:457-467`, and `crowdHandlers.ts:240-250`. Extract
  a `loadCountedWagers(playRef, cutoffMillis)` helper. `crowdHandlers.ts`
  already has most of one.
- **The default bucket list is copied three times:** in
  `scheduleGameHandler`, `seedGame.ts`, and `e2eCrowdGame.ts`. Export a
  `DEFAULT_GAME_CONFIG` from `crowd/config.ts`.
- **`FieldValue.serverTimestamp() as unknown as Timestamp`** recurs in every
  ledger write. A `LedgerEntryWrite` type with `createdAt: FieldValue` would
  remove the double cast.
- **Admin scripts write to prod by default.** `addOperatorToGame`,
  `grantMonitor`, `grantOperator`, and `scheduleShadowGame` fall back to
  `projectId: "out-coached"` when `FIREBASE_PROJECT_ID` is unset. Require it
  explicitly, or add a confirmation prompt. `addOperatorToGame` should also
  warn if the uid already has a `players` doc in that game (rule #8).
- **Scripts use `main().then(() => process.exit(0))` with no `.catch`.** Node
  22 still exits non-zero on the unhandled rejection, but with a noisy
  trace. Use `.catch(e => { console.error(e); process.exit(1); })` as
  `e2eCrowdGame.ts` does.
- **The ESLint config isn't type-aware**, so floating promises go
  unflagged. That's significant in trigger code, where a missed `await`
  silently drops a write. Enabling
  `@typescript-eslint/no-floating-promises` with `projectService: true`
  costs a few seconds of CI time.
- **Missing emulator tests:**
  - Undo → re-settle (#1).
  - Concurrent undo (#2).
  - Recovery when a loser was fully busted (#3).
  - Concurrent crowd finalization (#7).
  - Report spam, or reports from non-members (#5).

## What's in good shape

- The pure-math and Firebase split (`settlement.ts`, `leaderboard.ts`,
  `crowd/*`) is clean and well tested. Every §4.3 and §12.4 table row has a
  test.
- The settlement claim transaction and the sequential-play guard are
  correct for the normal path. `settlePlay`'s trigger guard ("result just
  appeared") avoids self-recursion neatly.
- The retroactive lock (`selectCountedWagers`) is simple and correct, and
  undo correctly uses the counted wager rather than the latest one.
- Structured logging is consistent, and operator actions log outcomes
  rather than only failures.
- Monetization data stays out of this repo, as CLAUDE.md requires.

## Suggested order of work

1. #1, #2, and #3 together. They all touch the settlement and undo
   idempotency model, and one "settlement generation + persisted plan"
   change fixes all three. Add the missing emulator tests alongside.
2. #4, #5, and #10, plus a rules test suite (#14). These are all
   `firestore.rules` changes.
3. #6. Cost exposure grows with the first real crowd game.
4. #7, #8, #9, #11, #12, and #13.
5. CI/CD (#15, pinning, WIF, concurrency), then the remaining nits.
