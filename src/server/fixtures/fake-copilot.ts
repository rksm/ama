// A stand-in for GitHub's Copilot language server, for copilot.test.ts. It
// appends a line to the log file, its first argument, for each start and
// each cancelled request. Its second argument is the login status that it
// answers. A document that ends with "slow" gets no answer.

import { appendFileSync } from "node:fs";

const [log = "", status = "OK"] = process.argv.slice(2);
appendFileSync(log, "start\n");

function send(message: object): void {
  const body = JSON.stringify({ jsonrpc: "2.0", ...message });
  process.stdout.write(
    `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

const texts = new Map<string, string>();
function answer(message: {
  id?: number;
  method: string;
  // biome-ignore lint/suspicious/noExplicitAny: the requests' parameters differ
  params: any;
}): void {
  const { id, method, params } = message;
  if (method === "initialize") send({ id, result: { capabilities: {} } });
  else if (method === "checkStatus") send({ id, result: { status } });
  else if (method === "textDocument/didOpen")
    texts.set(params.textDocument.uri, params.textDocument.text);
  else if (method === "$/cancelRequest") appendFileSync(log, "cancel\n");
  else if (method === "textDocument/inlineCompletion") {
    const text = texts.get(params.textDocument.uri) ?? "";
    if (text.endsWith("slow")) return;
    // The server's own request, which waits for an answer, comes first.
    send({ id: 900, method: "window/showMessageRequest", params: {} });
    const { line, character } = params.position;
    const typed = (text.split("\n")[line] ?? "").slice(0, character);
    const range = { start: { line, character: 0 }, end: params.position };
    send({ id, result: { items: [{ insertText: `${typed} done`, range }] } });
  }
}

let buffer = Buffer.alloc(0);
process.stdin.on("data", (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const head = buffer.indexOf("\r\n\r\n");
    if (head < 0) return;
    const length = Number(
      /Content-Length: (\d+)/.exec(buffer.subarray(0, head).toString())?.[1],
    );
    if (buffer.length < head + 4 + length) return;
    const body = buffer.subarray(head + 4, head + 4 + length).toString();
    buffer = buffer.subarray(head + 4 + length);
    const message = JSON.parse(body);
    if (message.method) answer(message);
  }
});
