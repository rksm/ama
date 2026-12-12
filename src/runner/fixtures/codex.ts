// JSON lines for the Codex app-server stand-in in codex-replay.ts.
export const rpc = (method: string, result: object) => [
  JSON.stringify({ dir: "in", msg: { id: 1, method } }),
  JSON.stringify({ dir: "out", msg: { id: 1, result } }),
];

export const notify = (method: string, params: object) =>
  JSON.stringify({ dir: "out", msg: { method, params } });
