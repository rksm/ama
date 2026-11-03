// Request checks against other web pages and other tailnet users. The server
// listens on 127.0.0.1 only, but any page open in Robert's browser can still
// send it requests, and a prompt runs code as Robert.
//
// `tailscale serve` can forward requests from the tailnet. It keeps the Host
// header, and it sets Tailscale-User-Login to the sender's login after it
// removes any such header that the sender sent. It sets none for tagged
// devices.

/** The tailnet name that `tailscale serve` answers on, and the one login it may forward. */
export interface Tailnet {
  /** The Host, such as `storm.example.ts.net`, with a port other than 443. */
  host: string;
  /** The Tailscale login, such as `robert@example.com`. */
  user: string;
}

/**
 * Rejects a request whose Host header does not name this server. This keeps
 * a page from reaching the API through DNS rebinding. A request with the
 * tailnet name must also come from the tailnet's user. A rebinding page sets
 * its own name as the Host, so it cannot pass with a made-up login header.
 */
export function checkHost(
  req: Request,
  port: number | undefined,
  tailnet: Tailnet | undefined,
): Response | undefined {
  const host = req.headers.get("host");
  if (host === `127.0.0.1:${port}` || host === `localhost:${port}`) {
    return undefined;
  }
  if (
    tailnet &&
    host === tailnet.host &&
    req.headers.get("tailscale-user-login") === tailnet.user
  ) {
    return undefined;
  }
  return errorResponse(403, "forbidden host");
}

/**
 * Accepts an action only as a POST with a JSON body from the dashboard's own
 * page, whose Origin matches the Host. The page comes over HTTP on 127.0.0.1
 * and over HTTPS through `tailscale serve`. Another site's form or fetch
 * carries its own Origin. Its JSON fetch also needs a CORS preflight, which
 * fails, since the server sends no CORS headers. Run checkHost first.
 */
export function checkAction(req: Request): Response | undefined {
  if (req.method !== "POST") return errorResponse(405, "use POST");
  const host = req.headers.get("host");
  const origin = req.headers.get("origin");
  if (origin !== `http://${host}` && origin !== `https://${host}`) {
    return errorResponse(403, "forbidden origin");
  }
  const type = req.headers.get("content-type")?.split(";")[0]?.trim();
  if (type !== "application/json") return errorResponse(415, "send JSON");
  return undefined;
}

/**
 * Whether a request comes from a browser on this machine. `tailscale serve`
 * sets Tailscale-User-Login on each request that it forwards, and checkHost
 * refuses one from the tailnet without it. Run checkHost first.
 */
export function fromThisMachine(req: Request): boolean {
  return !req.headers.has("tailscale-user-login");
}

export function errorResponse(status: number, error: string): Response {
  return Response.json({ error }, { status });
}
