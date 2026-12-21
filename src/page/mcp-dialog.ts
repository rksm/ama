// The MCP dialogs (BRIEF.org, "MCP servers"): an agent's MCP servers, and
// the global servers of a machine's four harnesses. Each lists its servers
// with their state and actions, and shows in its place the form that adds
// or edits a server and the view of a sign-in. A change of an agent's
// config shows a banner that reloads its servers or restarts the agent,
// which asks first. The server's routes do the work (src/server/mcp.ts);
// mcp.ts holds what needs no DOM.
//
// One dialog serves both, and this module adds it to the page, so no page
// holds its markup. Closing it, by ESC, C-g, ✕, or tapping the backdrop,
// ends its requests and its poll of a sign-in; a sign-in that runs goes on
// at the server until it ends there.

import { harnessName } from "../conversation/marker.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  isMcpHarness,
  isMcpScope,
  MCP_HARNESSES,
  type McpAgentListResponse,
  type McpApplyMode,
  type McpGlobalListResponse,
  type McpHarness,
  type McpLoginSession,
  type McpMutationResult,
  type McpScope,
  type McpServerInfo,
  validateServerName,
} from "../shared/mcp.ts";
import { AnswerError, agentUrl, getJson, postJson } from "./agent-panel.ts";
import {
  bannerFor,
  endpointOf,
  fieldsFor,
  formFromSpec,
  maskedPairs,
  matrixRows,
  missingHarnesses,
  pollLogin,
  type ServerForm,
  scopeName,
  specFromForm,
  syncNote,
  syncSummary,
} from "./mcp.ts";

const dialog = document.createElement("dialog");
dialog.id = "mcp-dialog";
dialog.className = "modal mcp-dialog";
// A view change can take the focus with it; the dialog itself takes it then.
dialog.tabIndex = -1;
dialog.setAttribute("aria-labelledby", "mcp-title");
document.body.append(dialog);

/** The open dialog's run. Its abort ends the run's requests and poll. */
let run: AbortController | null = null;

dialog.addEventListener("close", () => {
  // The close event comes in a task of its own, maybe after a new showing.
  if (dialog.open) return;
  run?.abort();
  run = null;
});
// C-g closes the dialog, as ESC does, wherever the focus is. The page's
// keys never see it.
document.addEventListener(
  "keydown",
  (e) => {
    if (!dialog.open || e.key !== "g" || !e.ctrlKey) return;
    if (e.altKey || e.metaKey || e.shiftKey) return;
    // Another dialog on top, such as the .envrc question of a Restart, keeps its keys.
    const target = e.target as Node;
    if (target !== document.body && !dialog.contains(target)) return;
    e.preventDefault();
    e.stopPropagation();
    dialog.close();
  },
  true,
);

type Child = Node | string | null | undefined | false | 0;

/** The children that show: no false, empty, or missing ones. */
const shown = (children: Child[]) =>
  children.filter((c): c is Node | string => !!c);

/** An element with its properties and children. */
function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...shown(children));
  return node;
}

const button = (
  text: string,
  onclick: () => void,
  props: Partial<HTMLButtonElement> = {},
) => h("button", { type: "button", textContent: text, onclick, ...props });

/** A checkbox per harness, with a note, for a sync, a removal, or an add's copies. */
function harnessChecks(
  harnesses: readonly McpHarness[],
  note: (h: McpHarness) => {
    note: string;
    disabled?: boolean;
    warning?: string;
  },
): { node: HTMLElement; picked: () => McpHarness[] } {
  const boxes = harnesses.map((harness) => {
    const { note: text, disabled, warning } = note(harness);
    const box = h("input", { type: "checkbox", value: harness, disabled });
    return {
      box,
      label: h(
        "label",
        { className: "mcp-check" },
        box,
        ` ${harnessName(harness)} `,
        h("small", { className: "muted", textContent: text }),
        warning &&
          h("small", { className: "mcp-warning", textContent: warning }),
      ),
    };
  });
  return {
    node: h("div", { className: "mcp-checks" }, ...boxes.map((b) => b.label)),
    picked: () =>
      boxes.filter((b) => b.box.checked).map((b) => b.box.value as McpHarness),
  };
}

/**
 * What a dialog does to its servers: the requests of an agent's or of the
 * global routes, and what follows a change.
 */
interface Place {
  signal: AbortSignal;
  /** POSTs an action of mcp/, for the server's harness. */
  post<T>(action: string, body: object, harness: McpHarness): Promise<T>;
  /** The harnesses that a server of `harness` can be copied into. */
  others(harness: McpHarness): McpHarness[];
  /** Shows a line under the head: a reply, or an error. */
  say(text: string, error?: boolean): void;
  /**
   * Takes a change's result, says `text` and the result's error, and loads
   * the list again. `config` says whether the change wrote the agent's own
   * config, which the banner then follows.
   */
  changed(result: McpMutationResult, config: boolean, text?: string): void;
  /** Shows the form that edits the server. */
  edit(server: McpServerInfo): void;
  /** Shows the view of the server's sign-in. */
  signIn(server: McpServerInfo): void;
}

/**
 * Sends a change, and says how it went. Returns its result, or null after
 * a failure. A failure that copied to some harnesses, which the server
 * answers with its result, names each copy's outcome and loads the list.
 */
async function mutate(
  place: Place,
  action: string,
  body: object,
  harness: McpHarness,
  doing: string,
): Promise<McpMutationResult | null> {
  place.say(`${doing}…`);
  let result: McpMutationResult;
  try {
    result = await place.post<McpMutationResult>(action, body, harness);
  } catch (err) {
    const reply = err instanceof AnswerError ? err.reply : undefined;
    result = Array.isArray(reply?.syncResults)
      ? { ...(reply as unknown as McpMutationResult), ok: false }
      : { ok: false, error: errorMessage(err) };
  }
  if (place.signal.aborted) return null;
  if (result.ok) return result;
  if (result.syncResults?.length)
    place.changed(
      result,
      true,
      `${doing} failed: ${syncSummary("", null, result.syncResults, "copied to")}`,
    );
  else place.say(`${doing} failed: ${result.error ?? "unknown error"}`, true);
  return null;
}

/**
 * A server's card: its state, its details, and its actions. Its heading is
 * the server's name, or in a row of the global matrix, which names the
 * server, its harness's name.
 */
function serverCard(
  place: Place,
  server: McpServerInfo,
  heading = server.name,
): HTMLElement {
  const { name, harness, spec, status } = server;
  const scope = isMcpScope(server.scope) ? server.scope : null;
  const inline = h("div", { className: "mcp-inline" });
  /** Shows a form under the actions, or takes it away when it shows already. */
  const toggleInline = (kind: string, build: () => Child[]) => {
    const same = inline.dataset.kind === kind;
    inline.replaceChildren(...(same ? [] : shown(build())));
    inline.dataset.kind = same ? "" : kind;
  };
  const config = (action: string, body: object, doing: string) =>
    void mutate(place, action, body, harness, doing).then(
      (result) => result && place.changed(result, true),
    );

  const unauthenticated =
    status === "needs-auth" || server.authStatus === "not-logged-in";
  const actions: Child[] = [
    server.canAuth &&
      button("Sign in", () => place.signIn(server), {
        className: status === "needs-auth" ? "primary" : "",
      }),
    server.canAuth &&
      button(
        unauthenticated ? "Reset auth" : "Sign out",
        () =>
          void mutate(
            place,
            "logout",
            { name, scope: scope ?? undefined },
            harness,
            unauthenticated
              ? `Clearing saved auth for ${name}`
              : `Signing out of ${name}`,
          ).then((result) => result && place.changed(result, false)),
        {
          title: unauthenticated
            ? "Clear cached OAuth credentials and client registration"
            : undefined,
        },
      ),
    server.canReconnect &&
      button(
        "Reconnect",
        () =>
          void mutate(
            place,
            "reconnect",
            { name },
            harness,
            `Reconnecting ${name}`,
          ).then((result) => result && place.changed(result, false)),
      ),
    server.canToggle &&
      button(server.enabled ? "Disable" : "Enable", () =>
        config(
          "toggle",
          { name, enabled: !server.enabled, scope: scope ?? undefined },
          `${server.enabled ? "Disabling" : "Enabling"} ${name}`,
        ),
      ),
    scope &&
      spec &&
      place.others(harness).length > 0 &&
      button("Sync…", () =>
        toggleInline("sync", () => {
          const checks = harnessChecks(place.others(harness), (target) => {
            const mapped = syncNote(harness, scope, target);
            return { ...mapped, disabled: !mapped.scope };
          });
          const overwrite = h("input", { type: "checkbox" });
          return [
            h("strong", { textContent: `Copy ${name} to` }),
            checks.node,
            h(
              "label",
              { className: "mcp-check" },
              overwrite,
              " Replace a server of that name there",
            ),
            h(
              "div",
              { className: "panel-row" },
              button("Cancel", () => toggleInline("sync", () => [])),
              button("Copy", () => {
                const targets = checks.picked();
                if (!targets.length)
                  return place.say("Pick a harness to copy to", true);
                void mutate(
                  place,
                  "sync",
                  {
                    name,
                    fromHarness: harness,
                    scope,
                    targets,
                    overwrite: overwrite.checked,
                  },
                  harness,
                  `Copying ${name}`,
                ).then(
                  (result) =>
                    result &&
                    place.changed(
                      result,
                      false,
                      syncSummary("", null, result.syncResults, "Copied to") ||
                        "Copied",
                    ),
                );
              }),
            ),
          ];
        }),
      ),
    server.writable &&
      scope &&
      spec &&
      button("Edit", () => place.edit(server)),
    server.writable &&
      scope &&
      button("Remove", () =>
        toggleInline("remove", () => {
          const checks = harnessChecks(place.others(harness), () => ({
            note: "",
          }));
          return [
            h("strong", {
              textContent: `Remove ${name} from ${harnessName(harness)} (${scopeName(scope)})?`,
            }),
            place.others(harness).length > 0 &&
              h("div", {
                className: "muted",
                textContent: "Also remove from:",
              }),
            checks.node,
            h(
              "div",
              { className: "panel-row" },
              button("Cancel", () => toggleInline("remove", () => [])),
              button(
                "Remove",
                () => {
                  const syncTo = checks.picked();
                  void mutate(
                    place,
                    "remove",
                    { name, scope, ...(syncTo.length && { syncTo }) },
                    harness,
                    `Removing ${name}`,
                  ).then(
                    (result) =>
                      result &&
                      place.changed(
                        result,
                        true,
                        syncSummary(
                          "Removed from",
                          harness,
                          result.syncResults,
                          "also from",
                        ),
                      ),
                  );
                },
                { className: "danger" },
              ),
            ),
          ];
        }),
      ),
  ];

  const tools = server.tools ?? [];
  const details: Child[] = [
    server.sourcePath && `source: ${server.sourcePath}`,
    spec?.cwd && `cwd: ${spec.cwd}`,
    ...maskedPairs(spec?.env, "=").map((pair) => `env ${pair}`),
    ...maskedPairs(spec?.headers, ":").map((pair) => `header ${pair}`),
    spec?.bearerTokenEnvVar && `bearer token from $${spec.bearerTokenEnvVar}`,
    spec?.oauth?.clientId && `OAuth client ${spec.oauth.clientId}`,
    spec?.oauth?.scopes?.length &&
      `OAuth scopes ${spec.oauth.scopes.join(" ")}`,
    spec?.exposure && `exposure ${spec.exposure}`,
    spec?.description && `description: ${spec.description}`,
    server.serverInfo &&
      `server ${server.serverInfo.name}${server.serverInfo.version ? ` ${server.serverInfo.version}` : ""}`,
  ];
  return h(
    "article",
    { className: `mcp-server status-${status}` },
    h(
      "div",
      { className: "mcp-line" },
      h("strong", { className: "mcp-name", textContent: heading }),
      h("span", {
        className: `mcp-chip status-${status}`,
        textContent: status.replace("-", " "),
      }),
      h("span", { className: "mcp-badge", textContent: server.scope }),
      tools.length > 0 &&
        h("span", {
          className: "mcp-badge",
          textContent: `${tools.length} tools`,
        }),
      !server.writable &&
        h("span", {
          className: "mcp-badge",
          textContent: "read-only",
          title:
            server.readOnlyReason ?? "ama cannot edit this server's config",
        }),
    ),
    spec &&
      h("div", {
        className: "mcp-endpoint",
        textContent: endpointOf(spec),
        title: endpointOf(spec),
      }),
    !server.writable &&
      server.readOnlyReason &&
      h("div", { className: "muted", textContent: server.readOnlyReason }),
    server.error &&
      h("div", { className: "mcp-error", textContent: server.error }),
    !server.canAuth &&
      server.authNote &&
      h("div", { className: "muted", textContent: server.authNote }),
    h("div", { className: "mcp-actions" }, ...actions),
    inline,
    tools.length > 0 &&
      h(
        "details",
        {},
        h("summary", { textContent: `Tools (${tools.length})` }),
        h(
          "ul",
          { className: "mcp-tools" },
          ...tools.map((tool) =>
            h(
              "li",
              {},
              h("code", { textContent: tool.name }),
              tool.readOnly &&
                h("span", { className: "mcp-badge", textContent: "read-only" }),
              tool.destructive &&
                h("span", {
                  className: "mcp-badge danger",
                  textContent: "destructive",
                }),
              tool.description &&
                h("div", { className: "muted", textContent: tool.description }),
            ),
          ),
        ),
      ),
    details.some((d) => d) &&
      h(
        "details",
        {},
        h("summary", { textContent: "Config" }),
        h(
          "ul",
          { className: "mcp-config" },
          ...details
            .filter((d) => d)
            .map((d) => h("li", { textContent: String(d) })),
        ),
      ),
  );
}

/** What the server form needs: the harness, or a pick of one, its scopes, and where its copies may go. */
interface FormOptions {
  /** The harness, or null for the global dialog's pick of a primary harness. */
  harness: McpHarness | null;
  scopes: McpScope[];
  /** The harnesses that the copies may go to, for a primary harness. */
  syncHarnesses: (primary: McpHarness) => McpHarness[];
  /** Whether the harness has a server of the name in the scope, which an add would replace. */
  holds(harness: McpHarness, scope: McpScope, name: string): boolean;
  /** The server to edit: its name and scope stay. */
  editing?: McpServerInfo;
  onCancel(): void;
  /** Sends the form's server. Returns the result, or null after a failure. */
  onSubmit(
    payload: {
      name: string;
      scope: McpScope;
      spec: object;
      syncTo?: McpHarness[];
    },
    harness: McpHarness,
  ): Promise<McpMutationResult | null>;
}

/** The form that adds or edits a server. */
function serverForm(options: FormOptions): HTMLElement {
  const { editing } = options;
  const start = formFromSpec(
    editing?.name,
    editing && isMcpScope(editing.scope) ? editing.scope : options.scopes[0],
    editing?.spec,
  );
  const input = (
    key: keyof ServerForm,
    props: Partial<HTMLInputElement> = {},
  ) =>
    h("input", {
      type: "text",
      name: key,
      value: start[key],
      spellcheck: false,
      autocomplete: "off",
      ...props,
    });
  const area = (key: keyof ServerForm, placeholder: string) =>
    h("textarea", {
      name: key,
      value: start[key],
      placeholder,
      rows: 2,
      spellcheck: false,
    });
  const select = (key: string, choices: [string, string][], value: string) => {
    const node = h(
      "select",
      { name: key },
      ...choices.map(([v, label]) =>
        h("option", { value: v, textContent: label }),
      ),
    );
    node.value = value;
    return node;
  };
  const field = (label: string, control: HTMLElement, cls = "") =>
    h(
      "label",
      { className: `mcp-field ${cls}` },
      h("span", { textContent: label }),
      control,
    );

  const harnessPick = select(
    "harness",
    MCP_HARNESSES.map((h) => [h, harnessName(h)]),
    editing?.harness ?? "claude",
  );
  const harness = () => options.harness ?? (harnessPick.value as McpHarness);
  const name = input("name", {
    placeholder: "such as github",
    disabled: !!editing,
    required: true,
  });
  const nameError = h("small", { className: "mcp-error" });
  const scope = select(
    "scope",
    options.scopes.map((s) => [
      s,
      s === "user"
        ? "Global (user)"
        : s === "project"
          ? "Project"
          : "Local (this project, private)",
    ]),
    start.scope,
  );
  scope.disabled = !!editing;
  const transport = select(
    "transport",
    [
      ["http", "HTTP"],
      ["stdio", "Stdio"],
      ["sse", "SSE"],
    ],
    start.transport,
  );
  const http = h(
    "div",
    { className: "mcp-group" },
    field(
      "URL",
      input("url", { type: "url", placeholder: "https://example.com/mcp" }),
    ),
    field("Headers", area("headers", "Key: Value, one per line")),
    field(
      "Bearer token variable",
      input("bearerTokenEnvVar", { placeholder: "such as GITHUB_TOKEN" }),
      "bearer",
    ),
    h(
      "details",
      { className: "oauth" },
      h("summary", { textContent: "OAuth client" }),
      field("Client ID", input("clientId")),
      field(
        "Client secret",
        input("clientSecret", { type: "password" }),
        "secret",
      ),
      field("Callback port", input("callbackPort", { inputMode: "numeric" })),
      field("Scopes", input("scopes", { placeholder: "space separated" })),
      field(
        "Registration",
        select(
          "registration",
          [
            ["", "default"],
            ["auto", "auto"],
            ["cimd", "cimd"],
            ["dcr", "dcr"],
          ],
          start.registration,
        ),
        "registration",
      ),
    ),
  );
  const stdio = h(
    "div",
    { className: "mcp-group" },
    field("Command", input("command", { placeholder: "such as npx" })),
    field("Args", area("args", "-y @scope/server, or one per line")),
    field("Env", area("env", "KEY=VALUE, one per line")),
    field("Working folder", input("cwd", { placeholder: "optional" }), "cwd"),
  );
  const pi = h(
    "div",
    { className: "mcp-group" },
    field(
      "Exposure",
      select(
        "exposure",
        [
          ["", "default"],
          ["codemode", "codemode"],
          ["deferred", "deferred"],
          ["direct", "direct"],
          ["hidden", "hidden"],
        ],
        start.exposure,
      ),
    ),
    field("Description", input("description")),
  );
  const copies = h("div", { className: "mcp-copies" });
  let checks = harnessChecks([], () => ({ note: "" }));
  const error = h("p", { className: "mcp-error", role: "alert" });
  const submit = h("button", {
    type: "submit",
    className: "primary",
    textContent: editing ? "Save" : "Add",
  });

  /** Shows the fields that the harness and the transport use, and the copies' notes. */
  const update = () => {
    const fields = fieldsFor(harness());
    const sse = transport.querySelector<HTMLOptionElement>("option[value=sse]");
    if (sse) sse.hidden = !fields.sse;
    if (!fields.sse && transport.value === "sse") transport.value = "http";
    http.hidden = transport.value === "stdio";
    stdio.hidden = transport.value !== "stdio";
    pi.hidden = !fields.pi;
    const show = (selector: string, on: boolean) => {
      for (const node of form.querySelectorAll<HTMLElement>(selector))
        node.hidden = !on;
    };
    show(".bearer", fields.bearer);
    show(".oauth", fields.oauth);
    show(".secret", fields.clientSecret);
    show(".registration", fields.registration);
    show(".cwd", fields.cwd);
    const problem = name.value ? validateServerName(name.value.trim()) : null;
    nameError.textContent = problem ?? "";
    if (editing) return;
    // The copies' boxes change with the harness and the scope only, so a
    // click on a box keeps its focus.
    const from = harness();
    const s = scope.value as McpScope;
    if (copies.dataset.for !== `${from} ${s}`) {
      copies.dataset.for = `${from} ${s}`;
      const targets = options.syncHarnesses(from).filter((h) => h !== from);
      checks = harnessChecks(targets, (target) => {
        const note = syncNote(from, s, target);
        return { ...note, disabled: !note.scope };
      });
      copies.replaceChildren(
        ...(targets.length
          ? [h("strong", { textContent: "Also add to" }), checks.node]
          : []),
      );
    }
    // Only the copies that are picked warn.
    for (const label of checks.node.querySelectorAll("label")) {
      const warning = label.querySelector<HTMLElement>(".mcp-warning");
      if (warning)
        warning.hidden =
          !label.querySelector<HTMLInputElement>("input")?.checked;
    }
  };

  const form = h(
    "form",
    { className: "mcp-form", noValidate: true },
    h("strong", {
      textContent: editing
        ? `Edit ${editing.name} (${harnessName(editing.harness)}, ${scopeName(start.scope)})`
        : "Add a server",
    }),
    // The save writes the whole entry anew (the runner's addConfiguredServer).
    editing &&
      h("p", {
        className: "muted",
        textContent:
          "Saving writes this server's entry anew: settings that this form does not show, such as Codex's startup_timeout_sec, are dropped.",
      }),
    !options.harness && !editing && field("Harness", harnessPick),
    field("Name", name),
    nameError,
    options.scopes.length > 1 && field("Scope", scope),
    field("Transport", transport),
    http,
    stdio,
    pi,
    copies,
    error,
    h(
      "div",
      { className: "panel-row" },
      button("Cancel", options.onCancel),
      submit,
    ),
  );
  form.addEventListener("input", update);
  form.addEventListener("change", update);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const values = Object.fromEntries(
      [...form.querySelectorAll<HTMLInputElement>("[name]")].map((c) => [
        c.name,
        c.value,
      ]),
    ) as unknown as ServerForm;
    values.name = name.value;
    values.scope = scope.value as McpScope;
    const made = specFromForm(values, harness(), editing?.spec?.enabled);
    if ("error" in made) {
      error.textContent = made.error;
      return;
    }
    // The add would replace it: the runner writes the entry anew.
    if (
      !editing &&
      options.holds(harness(), values.scope, values.name.trim())
    ) {
      error.textContent = `${harnessName(harness())} has a ${scopeName(values.scope)} server ${values.name.trim()} already: use its Edit.`;
      return;
    }
    error.textContent = "";
    submit.disabled = true;
    const syncTo = editing ? [] : checks.picked();
    const result = await options.onSubmit(
      {
        name: values.name.trim(),
        scope: values.scope,
        spec: made.spec,
        ...(syncTo.length && { syncTo }),
      },
      harness(),
    );
    submit.disabled = false;
    if (!result) error.textContent = "The server said no: see the line above.";
  });
  update();
  return form;
}

/**
 * The view of a sign-in: it starts the login, shows the link to the
 * sign-in page and the field for a pasted callback, and asks for the
 * login's state until it ends. When `signal` aborts first, as when the
 * dialog closes or shows another view, it cancels the login, so the
 * server frees its callback port and tunnel.
 */
function loginView(
  place: Place,
  server: McpServerInfo,
  startLogin: () => Promise<McpLoginSession>,
  done: (session: McpLoginSession | null) => void,
  signal: AbortSignal,
): Node[] {
  let loginId: string | null = null;
  let ended = false;
  const cancel = () => {
    if (loginId && !ended)
      void postJson(
        `/api/mcp/logins/${encodeURIComponent(loginId)}/cancel`,
        {},
      ).catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  const state = h(
    "p",
    { className: "mcp-state", role: "status" },
    h("span", { className: "mcp-spinner" }),
    " Starting the sign-in…",
  );
  const link = h("a", {
    className: "button primary",
    textContent: "Open sign-in page",
    target: "_blank",
    rel: "noopener noreferrer",
    hidden: true,
  });
  const url = h("input", {
    type: "text",
    readOnly: true,
    className: "mcp-url",
    ariaLabel: "The sign-in page's address",
    hidden: true,
  });
  url.addEventListener("focus", () => url.select());
  const pasted = h("input", {
    type: "url",
    placeholder: "http://127.0.0.1:…/callback?code=…",
    spellcheck: false,
  });
  const paste = h(
    "form",
    { className: "mcp-paste", hidden: true },
    h(
      "label",
      { className: "mcp-field" },
      h("span", {
        textContent:
          "On another machine or phone? Paste the redirected http://127.0.0.1:… URL here",
      }),
      pasted,
    ),
    h("button", { type: "submit", textContent: "Submit" }),
  );
  paste.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!loginId || !pasted.value.trim()) return;
    try {
      const reply = await postJson<{ ok: boolean; error?: string }>(
        `/api/mcp/logins/${encodeURIComponent(loginId)}/callback`,
        { url: pasted.value.trim() },
        signal,
      );
      if (!reply.ok)
        place.say(
          `The callback failed: ${reply.error ?? "unknown error"}`,
          true,
        );
      else place.say("Sent the callback. Finishing the sign-in…");
    } catch (err) {
      if (!signal.aborted)
        place.say(`The callback failed: ${errorMessage(err)}`, true);
    }
  });
  const show = (session: McpLoginSession) => {
    const waiting = session.state === "awaiting-auth";
    // Only a web page's link opens from the page.
    const web = ["https:", "http:"].includes(
      URL.parse(session.authUrl ?? "")?.protocol ?? "",
    );
    link.href = web ? (session.authUrl ?? "") : "";
    url.value = session.authUrl ?? "";
    link.hidden = !waiting || !web;
    url.hidden = !waiting || !session.authUrl;
    paste.hidden = !waiting || !session.canPasteCallback;
    state.replaceChildren(
      ...(session.state === "starting" || waiting
        ? [h("span", { className: "mcp-spinner" })]
        : []),
      session.state === "starting"
        ? " Starting the sign-in…"
        : waiting
          ? ` Waiting for the browser's callback…${session.tunneled ? " SSH callback tunnel active." : ""}`
          : ` ${session.state}${session.error ? `: ${session.error}` : ""}`,
    );
  };
  void (async () => {
    try {
      // The start takes no signal: a start that answers after the view
      // left still gets its cancel.
      const first = await startLogin();
      loginId = first.loginId;
      if (signal.aborted) return cancel();
      show(first);
      const last = await pollLogin(first.loginId, show, signal, getJson);
      ended = true;
      done(last);
    } catch (err) {
      if (signal.aborted) return;
      place.say(`The sign-in failed: ${errorMessage(err)}`, true);
      done(null);
    }
  })();
  return [
    h(
      "section",
      { className: "mcp-login" },
      h("strong", {
        textContent: `Sign in to ${server.name} (${harnessName(server.harness)})`,
      }),
      state,
      h("div", { className: "panel-row" }, link),
      url,
      paste,
      h(
        "div",
        { className: "panel-row" },
        button("Cancel", () => {
          place.say("Cancelled the sign-in");
          done(null);
        }),
      ),
    ),
  ];
}

/** What the dialog's body shows: the list of servers, the server form, or a sign-in. */
type View = "list" | "form" | "login";

/** Starts a run of the dialog, which ends at its close or at `signal`, and builds its frame. */
function openDialog(signal: AbortSignal | undefined) {
  run?.abort();
  const current = new AbortController();
  run = current;
  signal?.addEventListener(
    "abort",
    () => {
      if (run === current) dialog.close();
    },
    { once: true, signal: current.signal },
  );
  const title = h("strong", { id: "mcp-title" });
  const sub = h("div", { className: "muted mcp-sub" });
  const tools = h("div", { className: "mcp-head-tools" });
  const message = h("p", { className: "mcp-message", role: "status" });
  const banner = h("div", { className: "mcp-banner", hidden: true });
  const body = h("div", { className: "mcp-body" });
  dialog.replaceChildren(
    h(
      "header",
      { className: "mcp-head" },
      h("div", {}, title, sub),
      tools,
      button("✕", () => dialog.close(), {
        ariaLabel: "Close",
        className: "mcp-close",
      }),
    ),
    message,
    banner,
    body,
  );
  if (!dialog.open) dialog.showModal();
  const say = (text: string, error = false) => {
    message.textContent = text;
    message.classList.toggle("error", error);
  };
  /** The view that shows, and the end of its requests, which the next view or the dialog's close aborts. */
  let view: { kind: View; run: AbortController } | null = null;
  /** Shows a view in the body, from its nodes, which `build` makes for the view's signal. */
  const show = (kind: View, build: (signal: AbortSignal) => Node[]) => {
    view?.run.abort();
    const viewRun = new AbortController();
    current.signal.addEventListener("abort", () => viewRun.abort(), {
      once: true,
      signal: viewRun.signal,
    });
    view = { kind, run: viewRun };
    body.replaceChildren(...build(viewRun.signal));
    // A focus that left with the old view goes into the new one, so the
    // dialog's C-g still hears the keys.
    if (!dialog.contains(document.activeElement))
      (
        [
          ...body.querySelectorAll<HTMLElement>(
            "input:not([disabled]):not([type=checkbox]), select:not([disabled]), textarea",
          ),
        ].find((field) => field.checkVisibility()) ?? dialog
      ).focus();
  };
  return {
    signal: current.signal,
    title,
    sub,
    tools,
    banner,
    say,
    show,
    shows: (kind: View) => view?.kind === kind,
  };
}

const loading = () => [h("p", { className: "muted", textContent: "Loading…" })];

/** What a page passes to open an agent's MCP dialog. */
export interface AgentMcpOptions {
  /** The machine's ID or label, as the agent routes take it. */
  machine: string;
  agentId: string;
  agentName: string;
  harness?: string;
  /** Restarts the agent, as its page's Restart does. Without it, the banner names the restart only. */
  onRestart?: () => unknown;
  /** The calling buffer's signal: the dialog closes when it aborts. */
  signal?: AbortSignal;
}

/** Opens the MCP servers of an agent. */
export function openAgentMcpDialog(options: AgentMcpOptions): void {
  const ui = openDialog(options.signal);
  const { signal, say, banner } = ui;
  const url = (action: string) =>
    agentUrl(
      options.machine,
      options.agentId,
      `mcp${action ? `/${action}` : ""}`,
    );
  let data: McpAgentListResponse | null = null;
  /** Counts the loads. Only the newest one's answer shows. */
  let loads = 0;
  /** The banner that a change asked for, until a reload or a restart. */
  let asked: McpApplyMode | null = null;

  ui.title.textContent = `MCP servers · ${options.agentName}`;
  ui.sub.textContent = harnessName(options.harness ?? "agent");
  ui.tools.append(
    button("Refresh", () => {
      showList();
      void load();
    }),
    button("+ Add server", () => showForm()),
  );

  const place: Place = {
    signal,
    post: (action, payload) => postJson(url(action), payload, signal),
    others: (harness) =>
      (data?.availableSyncHarnesses ?? []).filter((h) => h !== harness),
    say,
    changed: (result, config, text = "Done") => {
      if (data)
        asked = config
          ? bannerFor(result, data.applyMode, asked)
          : result.reloaded === false && data.applyMode === "reload"
            ? "reload"
            : asked;
      renderBanner();
      say(
        result.error ? `${text}. ${result.error}` : text,
        !result.ok || !!result.error,
      );
      void load();
    },
    edit: (server) => showForm(server),
    signIn: (server) =>
      ui.show("login", (viewSignal) =>
        loginView(
          place,
          server,
          () =>
            postJson(url("login"), {
              name: server.name,
              ...(isMcpScope(server.scope) && { scope: server.scope }),
            }),
          (session) => {
            const missed =
              session?.reloaded === false && data?.applyMode === "reload";
            if (missed) asked = "reload";
            if (session?.state === "completed")
              say(
                `Signed in to ${server.name}.${session.reloaded ? " The agent reconnected it." : missed ? " The agent has not reloaded it yet." : data?.applyMode === "restart" ? " A restart of the agent may need to apply it." : ""}`,
              );
            else if (session)
              say(
                `The sign-in ${session.state}${session.error ? `: ${session.error}` : ""}`,
                session.state === "failed",
              );
            showList();
            void load();
          },
          viewSignal,
        ),
      ),
  };

  function renderBanner(): void {
    banner.hidden = !asked;
    if (asked === "reload")
      banner.replaceChildren(
        h("span", { textContent: "Config changed — reload MCP servers" }),
        button(
          "Reload now",
          async () => {
            const result = await mutate(
              place,
              "reload",
              {},
              data?.harness ?? "codex",
              "Reloading the MCP servers",
            );
            if (!result) return;
            asked = null;
            say("Reloaded the MCP servers");
            void load();
          },
          { className: "primary" },
        ),
      );
    if (asked === "restart") {
      const { onRestart } = options;
      banner.replaceChildren(
        ...shown([
          h("span", { textContent: "Config changed — restart agent to apply" }),
          onRestart &&
            button(
              "Restart agent",
              () =>
                // A Restart loses the agent's background tasks and MCP
                // connections, so it asks first (AGENTS.md).
                banner.replaceChildren(
                  h("span", {
                    textContent: `Restart ${options.agentName}? It loses its background tasks and its connections.`,
                  }),
                  button("Cancel", renderBanner),
                  button(
                    "Restart",
                    async () => {
                      asked = null;
                      renderBanner();
                      say("Restarting the agent…");
                      await onRestart();
                      if (signal.aborted) return;
                      say(
                        "Asked the agent to restart. The page's echo area says how it went.",
                      );
                      void load();
                    },
                    { className: "danger" },
                  ),
                ),
              { className: "primary" },
            ),
        ]),
      );
    }
  }

  function showList(): void {
    renderBanner();
    const list = data;
    if (list)
      ui.sub.textContent = `${harnessName(list.harness)} · ${list.machine}:${list.cwd}`;
    ui.show("list", () =>
      !list
        ? loading()
        : [
            ...(!list.liveAvailable && list.liveError
              ? [
                  h("p", {
                    className: "muted",
                    textContent: `The agent's live state is unknown: ${list.liveError}`,
                  }),
                ]
              : []),
            ...(list.servers.length
              ? list.servers.map((server) => serverCard(place, server))
              : [
                  h("p", {
                    className: "muted",
                    textContent: "The agent has no MCP servers.",
                  }),
                ]),
          ],
    );
  }

  function showForm(editing?: McpServerInfo): void {
    const list = data;
    if (!list) return;
    const scopes: McpScope[] = ["user"];
    if (list.supportsProjectScope) scopes.push("project");
    if (list.supportsLocalScope) scopes.push("local");
    ui.show("form", (viewSignal) => [
      serverForm({
        harness: list.harness,
        scopes,
        syncHarnesses: () => list.availableSyncHarnesses,
        holds: (harness, scope, name) =>
          list.servers.some(
            (s) =>
              s.harness === harness && s.scope === scope && s.name === name,
          ),
        editing,
        onCancel: showList,
        onSubmit: async (payload, harness) => {
          const result = await mutate(
            place,
            "add",
            payload,
            harness,
            `${editing ? "Saving" : "Adding"} ${payload.name}`,
          );
          if (!result) return null;
          // A late answer leaves the view that shows by now as it is.
          if (!viewSignal.aborted) showList();
          place.changed(
            result,
            true,
            syncSummary(
              editing ? "Saved in" : "Added to",
              harness,
              result.syncResults,
            ),
          );
          return result;
        },
      }),
    ]);
  }

  /** Loads the list, and shows it while the list view shows. */
  async function load(): Promise<void> {
    const seq = ++loads;
    try {
      const answer = await getJson<McpAgentListResponse>(url(""), signal);
      if (seq !== loads || signal.aborted) return;
      data = answer;
    } catch (err) {
      if (seq === loads && !signal.aborted)
        say(`Loading the MCP servers failed: ${errorMessage(err)}`, true);
      return;
    }
    if (ui.shows("list")) showList();
  }
  showList();
  void load();
}

/** Opens the global MCP servers of a machine's harnesses, the server's own machine by default. */
export function openGlobalMcpDialog(
  options: { machine?: string; signal?: AbortSignal } = {},
): void {
  const ui = openDialog(options.signal);
  const { signal, say } = ui;
  let machine = options.machine;
  let data: McpGlobalListResponse | null = null;
  /** Counts the loads. Only the newest one's answer shows, so the list always names `machine`'s servers. */
  let loads = 0;
  const machines = h("select", { ariaLabel: "Machine", hidden: true });
  machines.addEventListener("change", () => {
    machine = machines.value;
    data = null;
    showList();
    void load();
  });

  ui.title.textContent = "Global MCP servers";
  ui.sub.append(machines);
  ui.tools.append(
    button("Refresh", () => {
      showList();
      void load();
    }),
    button("+ Add global server", () => data && showForm()),
  );

  const place: Place = {
    signal,
    post: (action, payload, harness) =>
      postJson(
        `/api/mcp/${action}`,
        { ...payload, harness, ...(machine && { machine }) },
        signal,
      ),
    others: (harness) =>
      MCP_HARNESSES.filter((h) => h !== harness && !data?.harnesses[h]?.error),
    say,
    changed: (result, _config, text = "Done") => {
      say(
        result.error ? `${text}. ${result.error}` : text,
        !result.ok || !!result.error,
      );
      void load();
    },
    edit: (server) => showForm(server),
    signIn: (server) =>
      ui.show("login", (viewSignal) =>
        loginView(
          place,
          server,
          () =>
            postJson("/api/mcp/login", {
              harness: server.harness,
              name: server.name,
              ...(machine && { machine }),
              ...(isMcpScope(server.scope) && { scope: server.scope }),
            }),
          (session) => {
            if (session?.state === "completed")
              say(`Signed in to ${server.name}`);
            else if (session)
              say(
                `The sign-in ${session.state}${session.error ? `: ${session.error}` : ""}`,
                session.state === "failed",
              );
            showList();
            void load();
          },
          viewSignal,
        ),
      ),
  };

  function showList(): void {
    const list = data;
    if (list) {
      machines.replaceChildren(
        ...list.machines.map((m) =>
          h("option", {
            value: m.id,
            textContent: `${m.label}${m.online ? "" : " (offline)"}`,
            disabled: !m.online,
          }),
        ),
      );
      machines.value = list.machine;
      machines.hidden = list.machines.length < 2;
    }
    ui.show("list", () => (list ? matrix(list) : loading()));
  }

  /** The global servers by name, each with its harnesses' cards. */
  function matrix(list: McpGlobalListResponse): Node[] {
    const errors = MCP_HARNESSES.flatMap((harness) => {
      const error = list.harnesses[harness]?.error;
      return error
        ? [
            h("p", {
              className: "mcp-error",
              textContent: `${harnessName(harness)}: ${error}`,
            }),
          ]
        : [];
    });
    const rows = matrixRows(list);
    return [
      ...errors,
      ...(rows.length
        ? rows.map((row) => {
            const missing = missingHarnesses(row, list);
            return h(
              "section",
              { className: "mcp-row" },
              h(
                "div",
                { className: "mcp-line" },
                h("strong", { className: "mcp-name", textContent: row.name }),
                ...MCP_HARNESSES.map((harness) => {
                  const server = row.cells[harness];
                  const state = !server
                    ? "missing"
                    : !server.enabled
                      ? "disabled"
                      : server.status;
                  return h("span", {
                    className: `mcp-chip status-${state}`,
                    textContent: harnessName(harness),
                    title: `${harnessName(harness)}: ${server ? `${state}${server.writable ? "" : ", read-only"}` : "not configured"}`,
                  });
                }),
                missing &&
                  button(
                    "Sync to missing",
                    () =>
                      void mutate(
                        place,
                        "sync",
                        {
                          name: row.name,
                          fromHarness: missing.from,
                          scope: "user",
                          targets: missing.targets,
                        },
                        missing.from,
                        `Copying ${row.name}`,
                      ).then(
                        (result) =>
                          result &&
                          place.changed(
                            result,
                            true,
                            syncSummary(
                              "",
                              null,
                              result.syncResults,
                              "Copied to",
                            ) || "Copied",
                          ),
                      ),
                    {
                      title: `Copy from ${harnessName(missing.from)} to ${missing.targets.map(harnessName).join(", ")}`,
                    },
                  ),
              ),
              ...MCP_HARNESSES.flatMap((harness) => {
                const server = row.cells[harness];
                return server
                  ? [serverCard(place, server, harnessName(harness))]
                  : [];
              }),
            );
          })
        : [
            h("p", {
              className: "muted",
              textContent:
                "No harness of this machine has a global MCP server.",
            }),
          ]),
    ];
  }

  function showForm(editing?: McpServerInfo): void {
    ui.show("form", (viewSignal) => [
      serverForm({
        harness: null,
        scopes: ["user"],
        syncHarnesses: (primary) =>
          MCP_HARNESSES.filter(
            (h) => h !== primary && !data?.harnesses[h]?.error,
          ),
        holds: (harness, scope, name) =>
          !!data?.harnesses[harness]?.servers.some(
            (s) => s.scope === scope && s.name === name,
          ),
        editing,
        onCancel: showList,
        onSubmit: async (payload, harness) => {
          const result = await mutate(
            place,
            "add",
            payload,
            harness,
            `${editing ? "Saving" : "Adding"} ${payload.name}`,
          );
          if (!result) return null;
          // A late answer leaves the view that shows by now as it is.
          if (!viewSignal.aborted) showList();
          place.changed(
            result,
            true,
            syncSummary(
              editing ? "Saved in" : "Added to",
              harness,
              result.syncResults,
            ),
          );
          return result;
        },
      }),
    ]);
  }

  /** Loads the list, and shows it while the list view shows. */
  async function load(): Promise<void> {
    const seq = ++loads;
    try {
      const query = machine ? `?machine=${encodeURIComponent(machine)}` : "";
      const answer = await getJson<McpGlobalListResponse>(
        `/api/mcp${query}`,
        signal,
      );
      if (seq !== loads || signal.aborted) return;
      data = answer;
    } catch (err) {
      if (seq === loads && !signal.aborted)
        say(`Loading the MCP servers failed: ${errorMessage(err)}`, true);
      return;
    }
    if (ui.shows("list")) showList();
  }
  showList();
  void load();
}

/**
 * Whether an agent's harness has MCP servers that the dialog manages: the
 * fake of the checks too, which the server's routes take for Codex.
 */
export const managesMcp = (harness: string | undefined): boolean =>
  isMcpHarness(harness) || harness === "fake";
