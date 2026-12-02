// Ad-hoc admin fixup: adds a uid to an existing game's operatorUids array.
// For when a scheduled game's operator device had to be swapped after the
// fact (e.g. a fresh install created a new anonymous uid not present in the
// operatorUids set from scheduleGameHandler at creation time).
//
// Usage (needs GOOGLE_APPLICATION_CREDENTIALS or gcloud ADC):
//   FIREBASE_PROJECT_ID=out-coached npx ts-node src/scripts/addOperatorToGame.ts <gameId> <uid>

import { initAdminApp, runScript } from "./adminApp";
import { getFirestore, FieldValue } from "firebase-admin/firestore";

const [gameId, uid] = process.argv.slice(2);

if (!gameId || !uid) {
  console.error("Usage: ts-node src/scripts/addOperatorToGame.ts <gameId> <uid>");
  process.exit(1);
}

initAdminApp();

async function main() {
  const ref = getFirestore().doc(`games/${gameId}`);
  // CLAUDE.md rule #8: an operator can't be a player in the same game. The
  // rules block an operator's wagers regardless, but flag it loudly.
  if ((await ref.collection("players").doc(uid).get()).exists) {
    console.warn(
      `WARNING: ${uid} already has a players doc in ${gameId}. As an operator they can no longer wager in it.`,
    );
  }
  await ref.update({ operatorUids: FieldValue.arrayUnion(uid) });
  const snap = await ref.get();
  console.log(`operatorUids for ${gameId}:`, snap.data()?.operatorUids);
}

runScript(main);
