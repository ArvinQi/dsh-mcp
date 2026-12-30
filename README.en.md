# dsh-mcp — MCP management UI + tool search: stable tool list, cache hits, no context bloat

[![dshfind](https://dshfind.com/api/badge/ArvinQi/dsh-mcp?lang=en)](https://dshfind.com/en/plugins/ArvinQi/dsh-mcp?ref=badge)

> **Supported DSH version**: `dsh 0.4.0-rc.2` (current verified version; the declared range still starts at `^0.4.0-rc.1`, and the same build keeps supporting `0.3.x` and `0.2.2-rc.3`, as declared in `package.json` → `engines.dsh` / `dsh.supported`). DSH 0.3/0.4 reproduces the 0.2.x registration-time `when` semantics with a per-Agent tool restriction (`tools.restrict`); 0.4 installs it through the Agent's own `agent.ctx` and collects that Agent's MCP tools with the public `tools.getAll(agent)`, instead of the now-private `tools.names()`. When the DSH and plugin versions do not match, the Settings page shows a diagnosis (check whether the bundle is selected → restart `dsh web` → hard-refresh → upgrade both sides).

![Settings preview](static/snapshot.en.webp)

## Why dsh-mcp?

**Problems it solves:**

- **Full tool injection burns tokens**: with multiple MCP servers, the tool count can reach hundreds, and injecting all of them every request is expensive. The `search` mode lets the model hot-inject only the tools it needs via `mcp_tool_search`, saving tokens at scale.
- **Re-syncs churn the tool list and break caches**: `tools/list_changed` notifications dispose and re-register same-named tools, jittering the system-prompt tool list and constantly invalidating the prompt cache. Tool-list stabilization keeps unchanged tools registered, maximizing cache hits.
- **No visual management entry**: server config, enable/disable, and tool toggles used to require editing files by hand. Settings → MCP brings everything into one UI.

**Highlights:**

- **Visual management**: server list / create / edit / delete / test connection / enable-disable / refresh, all in the UI
- **Selectable entry point (1.16.0)**: the management page lives in the **left sidebar** by default (one MCP rail icon opens a full page); it can also sit back in **Settings** or in **both**. The "Show in" picker applies immediately and the Host persists it; `config.placement` sets the first-run default
- **Process-level environment variables**: a global key-value list (expanded by default, batch-add supported); injected into every stdio server's child process and referenced by streamable-http header values by bare name or `${NAME}`, substituted at connect time (e.g. `Authorization: Bearer ${TOKEN}`); a per-server env entry wins on collision
- **Whole-list JSON config**: the "JSON config editor" panel views/edits every server as one JSON array; applying saves immediately (create/update/delete)
- **Fine-grained tool control**: a server's tools live inside its own card (all checked by default; uncheck to drop one). Each card also carries the search aliases, and a tool row shows its full description on hover
- **Image result passthrough**: images returned by MCP tools (screenshots/charts) are projected through the attachment service into model image context, with strict preflight and bounded fallbacks (PR #4)
- **Two injection modes**: `search` (on-demand, token-saving) and `full` (inject everything)
- **Pinned tools (1.16.0)**: pin the tools you use daily and they stay visible even in `search` mode — no "search first" round-trip in a fresh Session, and a switched-off tool never comes back just because it is pinned
- **Search upgrades (1.16.0)**: `server` scoping and a `list` mode; Chinese queries match by 2-gram (`提交代码` hits `提交` / `代码`), and each server can carry its own aliases (`提交,MR,评审`)
- **`/mcp` command (1.16.0)**: `/mcp` for status, `on|off <server>`, `mode search|full`, `pin|unpin <tool or server>` — no browser needed
- **Pinning (1.16.0)**: a "Pin / Pinned" text button at the end of each tool row pins or unpins it. Pinning means **always visible**: the tool stays in the model's set even in `search` mode, so no lookup is needed. The "Pinned tools" block above the list groups pins by server and can remove one, **unpin a whole MCP**, or clear everything; "Pinned only" narrows the list
- **Bulk tool toggling (1.16.0)**: click a tool name to toggle whether it is injected, or **press and drag across rows** to flip a run of tools to the same state (taken from the row you pressed on); the change is submitted once on release, and disabled tools are struck through
- **In-list search (1.16.0)**: the box above the list filters by server / tool name / description / alias and auto-expands the matching cards; same-family servers (≥70% shared tools) are flagged on the card meta row as "shares N tools with X"
- **Small dependency footprint**: only two runtime npm dependencies (`@modelcontextprotocol/client` and `zod`); DSH host modules come from the running installation
- **OAuth authentication**: for `streamable-http` servers using MCP OAuth (authorization-code + PKCE), the server card has an **Authorize** button and the **Host opens the system browser** for the login; the page then polls the authorization status every 5 seconds. Tokens and OAuth client info are persisted in the credentials document; when the access token expires the SDK **renews it silently** with the stored refresh token (no interruption, no browser), and only a revoked/expired refresh token needs re-authorization. **Before you authorize it only says "authorizing"; a real failure reports its reason**. **Path-based issuers are supported** (Appwrite's `/v1/oauth2/console`, Keycloak's `/realms/<realm>`, …): both discovery and the token exchange keep the issuer's full path instead of degrading to the site root (which makes `.well-known` answer 404 and leaves a completed authorization without stored tokens)
- **HTTPS verified against the system trust store by default**: intranet/corporate CAs (roots installed in the OS keychain) no longer need `NODE_OPTIONS=--use-system-ca` on `dsh web`; the plugin merges the OS store into Node's default root store at startup
- **Three install paths**: npm / GitHub git source / local link; bilingual UI and docs

Migrated and merged from uncommitted MCP work in the `deepseek-harness` repository:

| Original package | Migrated to |
|---|---|
| `packages/mcp/mcp-manager` (host registry) | `lib/index.js` (host half) |
| `packages/client/ui-settings-mcp` (settings UI) | `src/client/*` → `lib/client.js` (browser half) |
| `packages/bundle/web-mcp` (bundle assembly) | single row registered via `cordis.patch.yml` |
| `packages/mcp/mcp-client/src/probe.ts` + `transport.ts` | `lib/probe.js` + `lib/transport.js` (vendored; no in-box changes) |

## Features

- **Managed MCP server registry** (host): persistent definitions (storage-domain `mcp_servers`), per-server
  `@deepseek-ai/dsh-mcp-client` mounts, environment variable injection (plain values in the definition, secrets via credentials),
  connection probe (`test`).
- **Web management page** (client): the same page can occupy the **left-sidebar panel** (default) and/or **Settings → MCP** — list / edit / delete / test servers.
- **Display-location preference** (host, `lib/index.js` → `uiPrefs` / `uiPrefsSet`): stored in its own domain `mcp_ui` (table `prefs`, row `view`), separate from the server definitions — a damaged preference costs at most the remembered location, never the management page. A page-level choice wins over `config.placement` in `cordis.patch.yml`.
- **Server-level enable/disable**: disabling a server unmounts it and unregisters its tools immediately.
- **Per-server refresh** button: re-pulls server status and tool list.
- **Tool control**:
  - Injection mode: `search` (on-demand, default — the model hot-injects tools via `mcp_tool_search`) and `full` (inject every enabled tool each request).
  - Clear hot tools: the **Clear hot tools (N)** button at the end of the injection-mode row drops every hot-injected tool (N = the count from the last read), effective from the next request — no `dsh` restart. Pinned tools and per-tool switches are untouched.
  - Per-server tools live in the tool catalog (all checked by default); unchecking a tool keeps it out of injection. Changes take effect immediately.
- **OAuth authentication** (host, `lib/oauth.js`): on a 401 + OAuth challenge from a `streamable-http`
  server, runs the authorization-code + PKCE flow — receives the callback on a loopback server,
  persists tokens, and refreshes them on demand; the settings page offers an "Authorize" button
  (Remote `oauthStart`, the Host opens the system browser) and a 5s `oauthStatus` poll returning
  `pending` / `authorized` / the failure reason. Test connections share the mount's token.
- **System certificate verification** (host, `lib/system-ca.js`): at startup the OS trust store's roots
  are merged into Node's default store, so HTTPS connections and OAuth discovery/registration/token
  exchange verify against the system store (on Node < 24.9 it falls back to a scoped undici-Agent fetch).
- **Remote self-mount**: the client half mounts the `mcpManager` Remote namespace itself via `ctx.remote.$mount()` in `apply()`,
  so no in-box package modification is required.
- **Declared servers are read too** (host, `lib/cordis-servers.js`): `@deepseek-ai/dsh-mcp-client` rows
  declared in the patch layers are listed read-only on the Settings page (see below).
- Only two runtime npm dependencies (`@modelcontextprotocol/client` and `zod`); DSH host modules come from the running installation.

### Declared servers (`cordis.patch.yml`) and precedence

DSH can declare MCP servers directly in the composition: **one row per server**, `name: '@deepseek-ai/dsh-mcp-client'`,
in the profile layer `$DSH_HOME/profiles/<profile>/cordis.patch.yml` or the machine-wide layer
`$DSH_HOME/cordis.patch.yml` (machine-wide applies to every profile and overrides the profile layer per row id).

```yaml
- insert:
    - id: mcp-github
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        transport: stdio          # or streamable-http
        serverName: github
        command: npx
        args: ['-y', '@modelcontextprotocol/server-github']
```

Since 1.11.0 those declarations appear in Settings → MCP, badged "cordis declaration", read-only, with the file they came from:

- **Declarations win**: when a `serverName` is already declared (and not `disabled`), the manager does not mount the same-named stored row — two mounts under one name collide in the tool registry and roll back that server's whole generation; the page explains the conflict.
- **Read-only**: declared servers cannot be enabled/disabled or edited here; edit `cordis.patch.yml` instead (`web`/`desktop` reload live; `headless`/`sdk` apply it on the next start).
- **Imported into storages as mirrors**: at startup and on every refresh the declarations are imported into the storage domain (id `cordis:<rowId>`, with `origin/declaredIn/declaredRowId`), **import only** — a row created in the plugin is never overwritten; a mirror whose declaration disappeared is **removed automatically** (a mirror is only a copy of a declaration, so an ownerless one must not pile up); a declaration containing a `!!js` expression is skipped and flagged with the reason (its value only resolves inside the Loader). Mirrors are never mounted — the composition owns the mount.
- **Take over / give back**: clicking "Take over" makes the plugin write an id-targeted `disabled: true` into its own **managed block** in `cordis.patch.yml` (a `.dsh-mcp.bak` backup is taken before the first write; atomic, idempotent, reversible, confined to that block). The declaration releases the `serverName` and the plugin mounts its own row instead — enabling **OAuth authorization, managed credentials, `${VAR}` header substitution and connection tests**. A hard mount failure rolls back automatically (the block is removed and the row returns to mirror state) and reports why; "Give back" hands the mount back to the declaration and deletes the managed row. A declaration without an explicit `id`, or one containing a `!!js` expression, cannot be taken over.
- **OAuth / placeholder limit (`needsPlugin`)**: a declaration can carry neither an OAuth provider nor `${VAR}` / bare-name placeholder substitution — only the plugin does those. Such a declaration can therefore only work while the plugin owns the mount: the page reports it as **failed with the reason** (not "connecting"), "Give back" makes its tools disappear (the confirmation and the result warning both say so), and taking it over again restores them.
- **OAuth is an explicit switch (since 1.11.1)**: an OAuth provider is attached only when the server sets `oauth: true` (the form's "Use OAuth authorization" checkbox, off by default). **Do not tick it for servers that authenticate with static tokens or custom headers** — otherwise a 401 is treated as an OAuth challenge and the plugin starts a `127.0.0.1:<port>/callback` loopback flow. Authorization is started from the settings page's button: a mount still opens the browser **at most once per server per process**, an unauthorized server renders "awaiting authorization" and polls every 5s instead of a failure, and "Test connection" no longer opens a browser — it returns the authorization-required marker and the button opens the page. Upgrading migrates automatically from existing OAuth credentials, so servers that genuinely need OAuth are unaffected.
- **Safe degradation when the hot reload does not commit**: if the native tools have not unregistered within 5 seconds of writing the disable block (that profile's patch hot reload did not commit — a sibling entry failing its re-apply rolls the whole generation back), the plugin **registers the takeover without mounting** (the managed row is marked `pendingTakeover`); the next dsh start mounts it, and "Give back" reports the same need for a restart. A mount is also always skipped when same-named `mcp__<server>__` tools already exist without a local mount, so the plugin never fights a still-mounted declaration for one name.
- **Tool search covers them**: search/hot injection and per-tool switches work by `mcp__` prefix across the whole tool set, so declared tools need no extra configuration.

## Display location (left sidebar / Settings)

The page has one implementation and two seats:

| Seat | Slot | Notes |
|---|---|---|
| Left sidebar (default) | `sidebar.panellist` entry + `main` panel | Rail icon opens a full page with its own heading, padding and scroll container |
| Settings | `settings.section` (id `mcp`) | the classic Settings → MCP |
| Both | both seats registered | handy from either direction |

- **Switch in the page**: the "Show in" radios take effect immediately (entries only — server configuration is untouched) and the Host stores the choice in the `mcp_ui` domain, so it survives restarts.
- **First-run default** comes from `config.placement` when nothing is stored:

```yaml
- id: dsh-mcp
  config:
    placement: sidebar   # sidebar (default) | settings | both
```

- Choosing **Settings** withdraws the rail entry; if the panel is selected at that moment the UI returns to the Conversation, so no page is left without an entry. The `main` panel itself stays registered, so a panel selection never points at a missing key.

## Search, pinned tools and `/mcp`

- **`mcp_tool_search`**: `query` searches (returns name/description/parameter schema, callable right away); `server` narrows to one server; `list: true` (or no query) returns a cheap catalog of names + one-line descriptions.
- **Pin**: click the pin icon left of a tool name (or `/mcp pin <tool>`); pinned tools stay resident in `search` mode, and the "Pinned tools" strip at the top of the list shows the whole set. It lives in `mcp_ui` → `prefs.pins`; the Host reads an in-memory mirror every model step.
- **Aliases**: each card's tool panel carries its keywords (comma separated); they join the search and are keyed by `serverName`, so renaming a server requires re-entering them.
- **`/mcp`**:

```text
/mcp                              status: mode / servers / tools / pins / per-server phase
/mcp on|off <server>              enable or disable one server
/mcp mode search|full             switch the injection mode
/mcp pin|unpin <mcp__s__tool>     pin or unpin one tool
/mcp pin|unpin <server>           pin or unpin a whole server
```

## Structure

```
dsh-mcp/
├── package.json          name=dsh-mcp; dsh.bundle (auto-registration) and dsh.client declarations
├── cordis.patch.yml      bundle patch: inserts the plugin row (id/name = dsh-mcp) on install
├── lib/
│   ├── index.js          host half (McpManagerService, built from mcp-manager)
│   ├── agent-tool-view.js per-Agent tool restriction: 0.3.0 mirrors the 0.2.x `when` semantics with tools.restrict (1.18.0)
│   ├── cordis-servers.js reads natively declared MCP servers from the patch layers (1.11.0)
│   ├── patch-writer.js   managed-block writer: disables a declaration on takeover (backup/atomic/idempotent)
│   ├── mcp-client.js     vendored MCP client (from @deepseek-ai/dsh-mcp-client, with tool-list stability extension)
│   ├── oauth.js          MCP OAuth client provider (authorization-code + PKCE, loopback callback, token persistence)
│   ├── browser-command.js per-platform browser opener: rundll32 on Windows, URL never through a shell (1.14.2)
│   ├── system-ca.js      system CA trust: merges the OS roots into Node's default store (1.14.0)
│   ├── probe.js          vendored connection probe (from mcp-client/src/probe.ts)
│   ├── transport.js      vendored transport factory (from mcp-client/src/transport.ts)
│   └── client.js         browser half (esbuild bundle, ModuleLoader wire format)
├── src/client/           browser half source (TSX + CSS Modules + local types + remote-contribution)
└── scripts/build.mjs     build script (esbuild is a dev dependency, see below)
```

## Build

```sh
npm install
npm run build
```

- `npm install` installs the runtime dependencies and `devDependencies.esbuild`; no DSH source checkout is needed.
  Existing setups may still set `DSH_SOURCE` to a checkout containing esbuild as a fallback.
- `@deepseek-ai/*` host modules come from the DSH installation, while `zod` / `@modelcontextprotocol/client`
  come from this package's dependencies. The client build keeps only DSH platform modules external and bundles the rest into `lib/client.js`.
- CSS Modules are handled by an esbuild onLoad plugin: styles are injected into a
  `<style data-plugin="dsh-mcp" data-file="…">` tag, and the module default-exports a namespaced class-name map.
  Stylesheet line endings are normalized so Windows and Linux builds do not drift.
- The build pins `absWorkingDir` to the repository root and enables `preserveSymlinks`, so invoking it from another
  directory, using a real copied `node_modules`, or using a pnpm symlink layout produces the same module-path comments
  and a byte-identical `lib/client.js`.

## Test

```sh
npm test
```

- `npm test` adapts to the environment: the files that import the DSH module closure
  (`@deepseek-ai/*`, `js-yaml`) — `cordis-servers`, `patch-writer`, `takeover` — are **skipped when
  no local DSH installation resolves** (as in public CI), while a local checkout with the profile's
  `node_modules` in reach runs the whole suite; the run says which files it skipped.
- When you add a test file that needs the DSH closure, add it to `NEEDS_DSH_CLOSURE` in
  `scripts/test.mjs`.

## Install & Usage

### 1. Install

**Option 1: Web UI (recommended)**

DSH Web → **Settings → Plugins**, enter the package name `dsh-mcp` (or the absolute path of a local
directory) → Install. This runs the same pnpm path as `dsh plugin add`; since 1.13.0 the package
declares `dsh.bundle`, so installing it registers it as a profile bundle layer automatically (see
section 2) and no hand-written registration row is needed.

**Option 2: npm (after publishing)**

```sh
dsh plugin --profile web add dsh-mcp
```

**Option 3: GitHub git source**

```sh
dsh plugin --profile web add github:ArvinQi/dsh-mcp
# or
dsh plugin --profile web add git+https://github.com/ArvinQi/dsh-mcp.git
```

**Option 4: local development (link)**

```sh
dsh plugin --profile web add link:<absolute path to this repo>
```

> Note: with a local `link:` install, the plugin directory needs a `node_modules -> $DSH_HOME/profiles/node_modules`
> symlink (development-only, not committed); otherwise the linked symlink is realpath-resolved and `@deepseek-ai/*`
> cannot be resolved.

### 2. Registration (all install options)

**Since 1.13.0 registration is automatic.** The package manifest declares `dsh.bundle.patch`,
pointing at the shipped `<package dir>/cordis.patch.yml`. On install, DSH writes the package name
into `dsh.profile.bundles` in `$DSH_HOME/profiles/<profile>/package.json`, and that patch then
inserts the plugin row (one row provides both the host manager and the client settings page):

```yaml
# <package dir>/cordis.patch.yml — ships with the package, applies once the bundle is selected
- insert:
    - id: dsh-mcp
      name: dsh-mcp
```

> ⚠️ Do not insert the same row again in your own `$DSH_HOME/profiles/<profile>/cordis.patch.yml`
> (or the machine-wide `$DSH_HOME/cordis.patch.yml`): one row id declared by two layers makes the
> loader fail to compose. Those two files are the **user patch layer**, distinct from the bundle
> patch that ships inside the package.

To override configuration, use an **id-targeted** entry (the user patch layer applies after every
bundle layer, and it replaces the whole `config`, so keys you omit fall back to the `Config`
defaults):

```yaml
- id: dsh-mcp
  config:
    allowBrowserOnMount: true
```

> Upgrading a profile from an older release (<1.13.0): replace that
> `- insert: [{ id: dsh-mcp, name: dsh-mcp }]` block with the id-targeted override above, and get
> `dsh-mcp` into `dsh.profile.bundles` (enable it in the Web Plugins page once `dsh-mcp` shows as
> installed, or add the name to that array directly).

Then **restart `dsh web`** and **hard-refresh the browser** (`Cmd/Ctrl + Shift + R`):

> ⚠️ **Both the restart and the hard refresh are required**:
> - The settings page (client half) needs the **client roster**, and roster changes only take
>   effect after **restarting `dsh web`** (refreshing the browser alone is not enough);
> - After the restart you must **hard-refresh** (`Cmd/Ctrl + Shift + R`) — a normal reload may
>   keep serving the cached old page.

### 3. Usage

**Open the management page**: after restart, open DSH Web → **Settings → MCP**.

### 4. Troubleshooting

**Q1: No "MCP" entry in Settings after installing?**

Check in order:

1. **Is the plugin row registered?** `dsh.profile.bundles` in
   `$DSH_HOME/profiles/web/package.json` should contain `dsh-mcp` (the Web Plugins page should show
   `dsh-mcp` as installed and enabled). Since 1.13.0 the install writes this automatically; for a
   profile migrated from an older release, follow section 2 — convert the old manual insert into an
   id-targeted override and select the package into `bundles`. **One row id declared by two layers
   does not take effect.**
2. **Did you restart `dsh web`?** Refreshing the browser is not enough — the settings entry comes
   from the client roster, and roster changes require **restarting the process**.
3. **Did you hard-refresh the browser?** After the restart use `Cmd/Ctrl + Shift + R`
   (Windows/Linux: `Ctrl + Shift + R`); a plain `F5` may load a cached old page.
4. **Is it installed in the right profile?** Make sure both the install and the registration use
   the `web` profile (`dsh plugin --profile web add dsh-mcp` + that profile's
   `dsh.profile.bundles`); other profiles have their own settings pages.
5. **Is it the latest version?** npm metadata caching can pin an old version; force the version
   with `dsh plugin --profile web add dsh-mcp@latest` (or `@1.8.0`).

**Q2: "MCP" is visible but the server list is empty or errors?**

- Check the `dsh web` process log for `mcp-manager` initialization errors;
- After upgrading the plugin, restart and **hard-refresh** so the old client bundle does not
  mix with the new host (typical symptom: `client api: ... 404` or `env is not iterable` — both
  come from mixing versions);
- An error shaped like `transport failure for /api/mcpManager/list: HTTP 404` means the host did
  not register the `mcpManager` service: usually the plugin host half is not active (the bundle is
  not selected in `dsh.profile.bundles`, or the wrong profile was installed) or the client and host
  versions disagree. Verify `bundles` and the install location per Q1, restart, and
  hard-refresh; if it persists, upgrade both `dsh web` and the plugin to the latest versions.

**Q3: MCP tools do not show up in an agent session?**

- Make sure the server status is "Connected" and its tools are checked (all checked by default);
- In "On-demand search" mode the model discovers tools via `mcp_tool_search` and hot-injects them,
  so tools not searched are absent from the system prompt by design; switch to "Full injection"
  to verify.

**Q4: A server with an `Authorization` header still asks for OAuth / fails to mount?**

- When an `Authorization` (static bearer/token) header is configured, dsh-mcp does NOT treat the
  server as OAuth: the authorization-code + PKCE flow is enabled only for servers WITHOUT a static
  `Authorization` header, so a 401 is never mistaken for an OAuth challenge that opens the browser.
  For a static-token server, make sure the request headers are correct;
- If an HTTPS intranet host reports `fetch failed` / `unable to verify the first certificate`, the
  host Node does not trust the internal CA. **Since 1.14.0 the plugin merges the system trust store
  into Node's default store at startup** (see the system-certificate note under "OAuth servers"), so
  no extra configuration is normally needed; if it still fails, check that the root really is installed
  in the OS keychain, or fall back to `NODE_OPTIONS=--use-system-ca` / `NODE_EXTRA_CA_CERTS`, then
  restart the host and hard-refresh.

**Q5: The browser already shows a successful authorization, but the plugin reports `Issuer mismatch in authorization response (RFC 9207)`?**

- The authorization server's metadata does not match its behaviour: it advertises
  `authorization_response_iss_parameter_supported: true` in
  `/.well-known/oauth-authorization-server`, yet its callback URL carries no `iss` parameter (Notion's
  `https://mcp.notion.com` does exactly this — see
  [#18](https://github.com/ArvinQi/dsh-mcp/issues/18)). Such an inaccurate claim is tolerated **since
  1.14.3**: the claim is ignored, with a warning in the log, only when the callback
  really carries no `iss`, while a callback that does carry `iss` is still compared strictly. Upgrade and
  restart `dsh web`, then click "Authorize with OAuth" once more;
- If the log line instead shows a callback that carried an `iss` differing from the metadata `issuer`,
  that is **not** a metadata problem but a genuine authorization-server mix-up risk, still rejected per
  RFC 9207 — check that the MCP server URL and the authorization server really belong together.

**Add a server**:

1. Click **Add server** (the form expands inline above the list).
2. Fill in: server name (`serverName`, determines the tool prefix `mcp__<serverName>__`), transport
   (`streamable-http` → URL / `stdio` → command), headers, tool-call timeout, etc.
3. Click **Test connection** to verify connectivity and the tool list, then **Save**.

**Process env vars** (below the injection mode, expanded by default):

- Configure global key-value pairs shared by every server: **injected into each stdio server's child
  process**, and referenced by streamable-http header substitution;
  secret values are stored in the credentials document, a blank value keeps the stored one
- **process.env wins**: if a variable already exists in the process environment (`process.env`)
  under the same name, that value is used verbatim (name unchanged) at connect/display time and
  stored values only act as fallback — export it in your startup script first
  (e.g. `export ADA_TOKEN=...`) then restart `dsh web`
- Batch-add (paste one `NAME=value` per line) or add rows one by one
- A header value can reference a variable by **bare name** or **`${NAME}`** (e.g. `Authorization: Bearer ${GITLAB_TOKEN}`),
  substituted at connect time (priority: server env > process-level env > system environment);
  a stdio child's environment follows the same precedence, so a per-server env entry overrides
  the process-level value

**JSON config editor** (top-right of the MCP config module):

- View/edit every server definition as one JSON array; applying replaces the whole list
  (create/update/delete) and refreshes the list and tool list automatically;
  the UI list is hidden while the JSON panel is open and restored after applying
- Server-level env (secret flags and stdio child injection) is still maintained through the JSON editor

**OAuth servers** (`streamable-http` using MCP OAuth, e.g. OAuth-protected gateway services):

- Fill in the URL and tick "Use OAuth authorization"; when authorization is missing the card shows an
  **Authorize** button (the editor has no button of its own — just the switch, a one-line hint and an
  "authorizing / authorization complete" status).
- Clicking it makes the **Host open the system browser** (a client-side `window.open` is denied inside the
  DSH shell and only flashes), the row shows "authorizing…" and **checks the status every 5 seconds**; a
  manual link in the row covers the case where the browser did not come up.
- On success the button disappears and the tools appear; a failure reports its reason (e.g.
  "authorization failed: access_denied"), and an expired callback says "authorization did not complete
  (retry)". Nothing is reported as failed before you authorize.
- Tokens and the registered OAuth client are persisted in the credentials document (scoped by `serverName`).
  When the access token (typically ~1h) expires, the SDK **refreshes it silently with the stored refresh
  token and retries the request** — no re-authorization; only a revoked/expired refresh token, or a server
  that issues none, falls back to authorizing again. After authorizing once, mounts and later test
  connections reuse the same token, and an unrefreshable expired token triggers a fresh
  authorization automatically.
- A server that is already live and serving tools (its static token is enough) is not flagged red; the red
  badge/button is reserved for servers the missing authorization actually blocks.
- The first mount (`allowBrowserOnMount`, on by default) may still open the browser once; set
  `allowBrowserOnMount: false` in the profile patch to make authorization fully button-driven. Non-OAuth
  servers are unaffected and fail fast.

**HTTPS intranet certificates**:

- At startup the plugin merges the **operating system trust store** into Node's default root store
  (`lib/system-ca.js`), so `streamable-http` connections and OAuth discovery/registration/token exchange
  trust exactly what the browser and curl trust: a root installed in the OS keychain (corporate CA,
  Zscaler/Sangfor proxy root, ...) needs no `NODE_OPTIONS=--use-system-ca` / `NODE_EXTRA_CA_CERTS`.
- Every bundled Node root survives (merge, not replace; idempotent); on hosts below Node 24.9 (no
  `tls.getCACertificates`) it falls back to a scoped undici-Agent fetch carrying the system roots, and
  keeps the previous behaviour if even that is unavailable.

**Day-to-day management**:

- **Enable / disable**: row button; disabling a server unregisters all of its tools immediately.
- **Refresh**: re-pulls server status and the tool list (syncs new tools after a server restart).
- **Test connection**: available in the edit form at any time.

**Tool control (the key to saving tokens)**:

- **Injection mode**: switch at the top of the page between `search` (on-demand, default) and `full` (inject everything).
  - In `search` mode, the model calls `mcp_tool_search` to discover and hot-inject the MCP tools it needs.
- **Tool toggles**: click **Expand tools** to see all tools of that server (all checked by default);
  unchecking a tool keeps it out of injection, applied immediately without saving.
- **Clear hot tools**: the button at the end of the injection-mode row empties the hot set, so the
  next request injects no hot tools again. Switching the injection mode also clears it, but that
  changes the mode as well; pinned tools stay resident and are never affected.

**Verifying the effect**:

- In any agent session, available tools include `mcp__<serverName>__<tool>`.
- In `search` mode, tools not retrieved stay out of the system prompt, saving tokens and improving
  prompt-cache hit rate.
- When tool content is unchanged, `list_changed` notifications no longer dispose and re-register
  same-named tools, keeping the tool list stable.

## Versioning notes

- The host half `lib/index.js` is a **build artifact** of mcp-manager (spec/types inlined); edit the lib files
  directly, or rebuild from TypeScript with the repository toolchain.
- After changing `src/client/*`, re-run `node scripts/build.mjs`; host-half changes take effect without
  reinstalling (link install).
- Configuration changes (bundle additions/removals, new plugin rows) require restarting `dsh web` to enter
  the client roster.
- **Every release must declare its supported DSH version**: add a
  `- **Supported DSH version**: dsh <version>` line to the CHANGELOG entry and the GitHub Release notes, and
  update `package.json` → `dsh.supported` plus the "Supported DSH version" note at the top of this README.

## Changelog

See [CHANGELOG.md](CHANGELOG.md). Released under the [MIT License](LICENSE).

[![dshfind](https://dshfind.com/api/card/ArvinQi/dsh-mcp?lang=en)](https://dshfind.com/en/plugins/ArvinQi/dsh-mcp?ref=badge)
