// Shared setup for the admin scripts in this folder.
//
// Scripts used to fall back to the production project ("out-coached") when
// FIREBASE_PROJECT_ID was unset, so a missing variable silently meant
// "write to prod". The project must now be named explicitly, e.g.:
//   FIREBASE_PROJECT_ID=out-coached npx ts-node src/scripts/<script>.ts ...

import { initializeApp } from "firebase-admin/app";

export function initAdminApp(): string {
  const projectId = process.env.FIREBASE_PROJECT_ID ?? process.env.GCLOUD_PROJECT;
  if (!projectId) {
    console.error(
      "Set FIREBASE_PROJECT_ID to the target project (e.g. FIREBASE_PROJECT_ID=out-coached). " +
        "Scripts no longer default to production.",
    );
    process.exit(1);
  }
  initializeApp({ projectId });
  console.error(`[project: ${projectId}]`);
  return projectId;
}

/** Runs a script's main(), exiting 0 on success and 1 (with the error) on failure. */
export function runScript(main: () => Promise<void>): void {
  main().then(
    () => process.exit(0),
    (error: unknown) => {
      console.error(error);
      process.exit(1);
    },
  );
}
