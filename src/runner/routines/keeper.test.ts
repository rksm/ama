// A routine's keeper starts in its harness's mode that asks nothing (yolo)
// with no guard, regardless of the profile's own permission mode.

import { expect, test } from "bun:test";
import { keeperStartOptions } from "./keeper.ts";

test("keepers start in each harness's yolo mode with no guard", () => {
  const choice = { profile: "custom", model: "opus", effort: "high" };

  expect(
    keeperStartOptions(
      "/r/mail",
      "mail-keeper",
      "mail keeper",
      choice,
      "claude",
    ),
  ).toEqual({
    id: "mail-keeper",
    name: "mail keeper",
    folder: "/r/mail",
    profile: "custom",
    workspace: "routines",
    model: "opus",
    effort: "high",
    "permission-mode": "bypassPermissions",
  });

  expect(
    keeperStartOptions(
      "/r/mail",
      "mail-keeper",
      "mail keeper",
      choice,
      "codex",
    ),
  ).toEqual({
    id: "mail-keeper",
    name: "mail keeper",
    folder: "/r/mail",
    profile: "custom",
    workspace: "routines",
    model: "opus",
    effort: "high",
    "permission-mode": "full-access",
  });

  // Pi, Antigravity (--dangerously-skip-permissions), and the fake harness have
  // no permission modes and never ask.
  for (const harness of ["pi", "antigravity", "fake"] as const) {
    const opts = keeperStartOptions(
      "/r/mail",
      null,
      "mail correction",
      { profile: harness, model: null, effort: null },
      harness,
    );
    expect(opts).toEqual({
      name: "mail correction",
      folder: "/r/mail",
      profile: harness,
      workspace: "routines",
    });
    expect(opts).not.toHaveProperty("permission-mode");
    expect(opts).not.toHaveProperty("guard");
  }
});
