// The app's logic (APP.org, "The logic"): everything of the app's main
// process but the bootstrap. A placeholder, until phase 1 fills it in.
export { NEEDS } from "./needs.ts";

/** Attaches the logic to the bootstrap's host, until `signal` aborts. */
export function attach(_host: unknown, _signal: AbortSignal): void {}
