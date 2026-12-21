// The bootstrap version that the app's logic needs (BRIEF.org, "The bootstrap
// and the host"). The bootstrap runs a served logic only when its own version,
// BOOTSTRAP in bootstrap.ts, is at least this one. The server reads it here,
// since it cannot load the logic, which imports Electron.
export const NEEDS = 2;
