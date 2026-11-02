import { expect, test } from "bun:test";
import { checkAction, checkHost } from "./checks.ts";

const PORT = 4780;
const TAILNET = { host: "storm.example.ts.net", user: "robert@example.com" };

function request(headers: Record<string, string>, method = "POST") {
  return new Request(`http://127.0.0.1:${PORT}/api/agents/local/w1:p1/focus`, {
    method,
    headers,
  });
}

const fromPage = {
  host: `127.0.0.1:${PORT}`,
  origin: `http://127.0.0.1:${PORT}`,
  "content-type": "application/json",
};

test("the Host must name this server", () => {
  expect(
    checkHost(request({ host: `127.0.0.1:${PORT}` }), PORT, undefined),
  ).toBeUndefined();
  expect(
    checkHost(request({ host: `localhost:${PORT}` }), PORT, TAILNET),
  ).toBeUndefined();
  for (const host of [
    `evil.example:${PORT}`, // DNS rebinding: the page's own name reaches 127.0.0.1
    `127.0.0.1:${PORT + 1}`,
    "127.0.0.1",
    `127.0.0.1.evil.example:${PORT}`,
  ]) {
    expect(checkHost(request({ host }), PORT, TAILNET)?.status).toBe(403);
  }
  expect(checkHost(request({}), PORT, TAILNET)?.status).toBe(403);
});

test("the tailnet name passes only with the tailnet user's login", () => {
  const fromRobert = {
    host: TAILNET.host,
    "tailscale-user-login": TAILNET.user,
  };
  expect(checkHost(request(fromRobert), PORT, TAILNET)).toBeUndefined();
  expect(checkHost(request(fromRobert), PORT, undefined)?.status).toBe(403);
  for (const headers of [
    { host: TAILNET.host }, // a tagged device, or a request that skips tailscale serve
    { ...fromRobert, "tailscale-user-login": "blake@example.com" },
    { ...fromRobert, host: `evil.example:${PORT}` }, // a rebinding page that sets the login itself
  ]) {
    expect(checkHost(request(headers), PORT, TAILNET)?.status).toBe(403);
  }
});

test("an action from the dashboard's own page passes", () => {
  expect(checkAction(request(fromPage))).toBeUndefined();
  expect(
    checkAction(
      request({
        ...fromPage,
        host: `localhost:${PORT}`,
        origin: `http://localhost:${PORT}`,
        "content-type": "application/json; charset=utf-8",
      }),
    ),
  ).toBeUndefined();
  expect(
    checkAction(
      request({
        ...fromPage,
        host: TAILNET.host,
        origin: `https://${TAILNET.host}`,
      }),
    ),
  ).toBeUndefined();
});

test("an action needs an Origin that matches the Host", () => {
  for (const origin of [
    "https://evil.example",
    "null", // a sandboxed frame or a file
    `http://127.0.0.1:${PORT + 1}`,
    `http://localhost:${PORT}`, // a different origin than the Host 127.0.0.1
  ]) {
    expect(checkAction(request({ ...fromPage, origin }))?.status).toBe(403);
  }
  const { origin: _, ...withoutOrigin } = fromPage;
  expect(checkAction(request(withoutOrigin))?.status).toBe(403);
});

test("an action must be a POST with a JSON body", () => {
  for (const method of ["GET", "PUT", "OPTIONS"]) {
    expect(checkAction(request(fromPage, method))?.status).toBe(405);
  }
  // A plain HTML form can send these types without a CORS preflight.
  for (const type of [
    "text/plain",
    "application/x-www-form-urlencoded",
    "multipart/form-data",
    "application/jsonx",
  ]) {
    const req = request({ ...fromPage, "content-type": type });
    expect(checkAction(req)?.status).toBe(415);
  }
});
