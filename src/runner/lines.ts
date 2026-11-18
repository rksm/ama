// The lines of a harness's output, for the adapters and the stand-ins of the
// tests. It splits on LF only, as Pi's framing asks, since a JSON string may
// hold U+2028, and drops a CR before the LF.

export async function* lines(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) {
    text += decoder.decode(chunk, { stream: true });
    let end = text.indexOf("\n");
    while (end >= 0) {
      yield text.slice(0, end).replace(/\r$/, "");
      text = text.slice(end + 1);
      end = text.indexOf("\n");
    }
  }
  if (text) yield text;
}
