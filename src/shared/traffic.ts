// Counts the dashboard's traffic to each machine per operation since the server
// started: calls, elapsed milliseconds, bytes sent on stdin, and bytes received
// on stdout and stderr (DATA-FEED.org, step 1 "Count").
//
// lessismore: counts only the payload that the process reads and writes, not
// the compressed bytes on the wire. Revisit when a step needs the wire bytes
// per operation.

/** Accumulated traffic for one (machine, operation) pair since process start. */
export interface TrafficCount {
  /** The SSH host (`ssh.at(-1)`), or `"local"` for this machine. */
  machine: string;
  operation: string;
  calls: number;
  sent: number;
  received: number;
  ms: number;
}

const counts = new Map<string, TrafficCount>();

/**
 * Adds one call's payload bytes and duration to the counter for
 * `(machine, operation)`. Long-running streams pass `calls = 0` when adding
 * incremental chunks or final elapsed time after counting the stream start.
 */
export function countTraffic(
  machine: string,
  operation: string,
  sent: number,
  received: number,
  ms: number,
  calls = 1,
): void {
  const key = `${machine}\0${operation}`;
  const existing = counts.get(key);
  if (existing) {
    existing.calls += calls;
    existing.sent += sent;
    existing.received += received;
    existing.ms += ms;
  } else {
    counts.set(key, { machine, operation, calls, sent, received, ms });
  }
}

/** All recorded counts, sorted by received bytes, largest first. */
export function trafficCounts(): TrafficCount[] {
  return [...counts.values()]
    .map((entry) => ({ ...entry }))
    .sort(
      (a, b) =>
        b.received - a.received ||
        b.sent - a.sent ||
        a.machine.localeCompare(b.machine) ||
        a.operation.localeCompare(b.operation),
    );
}

/** Clears all recorded traffic counts (for tests). */
export function resetTraffic(): void {
  counts.clear();
}
