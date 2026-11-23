// bun test loads this file before every test file (bunfig.toml).
//
// A test that runs from git, as from git rebase -x or a hook, inherits the
// variables that point git at a repo. The checks that run git in a scratch
// repo then work on that repo instead: on 2026-11-23 a scratch git init --bare
// made this repo bare. So every test runs without them. An env spread from
// process.env, Bun.$, and the server's own git calls, such as
// src/server/meta.ts's, read process.env, so its change reaches them. A
// Bun.spawn without an env still gets the environment from the start.
for (const name of [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
])
  delete process.env[name];
