// The bootstrap version that the app's logic needs (APP.org, "The
// bootstrap"). The bootstrap runs a served logic only when its own version,
// BOOTSTRAP in bootstrap.ts, is at least this one. The server reads it here,
// since it cannot load the logic, which imports Electron.
export const NEEDS = 1;
