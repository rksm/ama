// Request checks against other web pages. The server listens on 127.0.0.1
// only, but any page open in Robert's browser can still send it requests, and
// a prompt runs code as Robert.

/**
 * Rejects a request whose Host header does not name this server. This keeps
 * a page from reaching the API through DNS rebinding.
 */
export function checkHost(
  req: Request,
  port: number | undefined,
): Response | undefined {
  const host = req.headers.get("host");
  if (host === `127.0.0.1:${port}` || host === `localhost:${port}`) {
    return undefined;
  }
  return errorResponse(403, "forbidden host");
}

/**
 * Accepts an action only as a POST with a JSON body from the dashboard's own
 * page, whose Origin matches the Host. Another site's form or fetch carries
 * its own Origin. Its JSON fetch also needs a CORS preflight, which fails,
 * since the server sends no CORS headers. Run checkHost first.
 */
export function checkAction(req: Request): Response | undefined {
  if (req.method !== "POST") return errorResponse(405, "use POST");
  if (req.headers.get("origin") !== `http://${req.headers.get("host")}`) {
    return errorResponse(403, "forbidden origin");
  }
  const type = req.headers.get("content-type")?.split(";")[0]?.trim();
  if (type !== "application/json") return errorResponse(415, "send JSON");
  return undefined;
}

export function errorResponse(status: number, error: string): Response {
  return Response.json({ error }, { status });
}
