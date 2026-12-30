# pi-provider-proxy

[![CI](https://github.com/Lineance/pi-provider-proxy/actions/workflows/ci.yml/badge.svg)](https://github.com/Lineance/pi-provider-proxy/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/pi-provider-proxy.svg)](https://www.npmjs.com/package/pi-provider-proxy)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Provider-scoped proxy routing for [pi](https://github.com/earendil-works/pi): HTTP/SSE/JSON,
WebSocket, SDK calls, authentication and model discovery — with explicit coverage diagnostics.

Turn the proxy **on or off for each provider**, give a single provider its own proxy, and switch at
runtime with `/proxy` — no editing `settings.json` or Pi core files. Native fetch compatibility
uses a reversible, Provider-scoped bridge; unscoped calls keep the host's behavior.

```
proxy: active
```

The footer is deliberately minimal: `proxy: active`, `proxy: off`, `proxy: error`, or
`proxy: inactive` when installation is disabled/not ready. `active` means the routing extension is
enabled and installed, not proof of a live proxied connection. No provider names, proxy ports or
route details appear here; use `/proxy` or `/proxy coverage` for those.

`statusLine: "auto"` stays hidden when there are no proxy rules. It recognizes provider, host,
default and operation rules, and still shows off/error states. `always` forces the minimal badge;
`off` hides it. The legacy `statusLineShowDirect` option only affects auto visibility, never detail.

The active badge uses Pi's `accent` theme color by default. Set `statusLineColor` to `accent`, `dim`,
`muted`, `success`, `warning`, `error`, or `text`; `text` leaves it uncolored. `proxy: off` and
`proxy: inactive` always use `dim`, and `proxy: error` always uses `error`, regardless of that setting.
Exact hues follow the current theme, not fixed RGB values. Colors refresh on status updates, including
agent/turn start; `/proxy reload` also refreshes them after a theme change. For example:

```text
/proxy status color accent
/proxy status color muted
```

Color changes are cosmetic: they do not change routes or retire active provider connections.

---

## Why

pi has one global proxy knob (`httpProxy` in `~/.pi/agent/settings.json`, or `HTTPS_PROXY` in the
environment) plus `NO_PROXY`. That is all-or-nothing, per host at best, and it is read once at
startup. Real setups need per-provider decisions:

- One provider's endpoint is only reachable through a local proxy (restricted network, geo block,
  or a gateway that terminates TLS itself).
- Another provider's endpoint is faster — or only reachable — **direct**.
- A corporate or self-hosted provider must go through a different, dedicated proxy.
- The decision differs per machine and changes during a session, so it should not require editing
  `settings.json` and restarting.

`pi-provider-proxy` adds exactly that layer. It installs a routing
[undici `Dispatcher`](https://undici.nodejs.org/#/docs/api/Dispatcher) as pi's global dispatcher and
decides whether a request goes direct, through a specific proxy, or "inherit" (pi's own behaviour).
Writable public Provider methods also establish an asynchronous provider/operation context, so two
providers sharing the same origin can use different proxies concurrently. An optional Node HTTP(S)
bridge covers ordinary SDK credential clients outside undici.

It does not replace pi's providers, models or credentials. Undici consumers use the dispatcher;
when the host's fetch is native, scoped calls use the resolved transport through a reversible
fetch bridge (and request-option injection for SDKs that captured fetch earlier). Unscoped and
inherit fetch calls retain the original function's behavior. Pi standalone binaries embed undici, so
the extension carries an undici dependency of its own for that case and shares the process-wide
dispatcher slot with pi — see [docs/architecture.md](docs/architecture.md).

## Install

```bash
pi install npm:pi-provider-proxy
```

From a local checkout (loaded from that path, nothing is copied):

```bash
git clone https://github.com/Lineance/pi-provider-proxy.git
cd pi-provider-proxy && npm install && npm run build
pi install ./pi-provider-proxy        # or: pi -e ./pi-provider-proxy   (one run only)
```

Full provider instrumentation requires **Pi 1.12+**, using Node **22.19+** or the standalone binary.
No Pi core files or provider registrations are replaced.

Restart pi. Run `/proxy` to confirm the dispatcher is installed:

```
pi-provider-proxy — enabled
dispatcher: installed (undici …/pi-coding-agent/node_modules/undici/index.js)
default: inherit
config: ~/.pi/agent/pi-provider-proxy.json

providers:
  provider-a           proxy via http://127.0.0.1:8080 → proxy http://127.0.0.1:8080  [api.example.com]
status line: auto (minimal; legacy direct-only visibility: off)
```

## Quick start

```text
/proxy provider-a proxy http://127.0.0.1:8080
/proxy provider-b direct
/proxy test provider-a
/proxy why api.example.com
/proxy coverage
/proxy operation provider-a auth direct
/proxy adapter node-http on
/proxy policy strict
```

Rules are written to `~/.pi/agent/pi-provider-proxy.json`. Route changes are refused while intercepted
provider calls/probes are active. Once idle, shared session caches are retired before new requests
use the updated route. Cosmetic status changes do not retire connections.

## Commands

| Command                               | What it does                                                                                              |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `/proxy`                              | Overview: install state, default rule, every provider with its effective route, config problems, counters |
| `/proxy on` · `/proxy off`            | Master switch. `off` makes everything inherit pi's settings (persisted)                                   |
| `/proxy <provider> direct`            | Force a provider to connect directly, even if a global proxy is configured                                |
| `/proxy <provider> proxy [url]`       | Route a provider through a proxy (defaults to `default.proxy`)                                            |
| `/proxy <provider> inherit`           | Remove the provider rule (back to `default`)                                                              |
| `/proxy default <mode> [url]`         | Rule for hosts that match no provider                                                                     |
| `/proxy host <host> <mode> [url]`     | Rule for a raw host (`api.x.test`, `*.x.test`, `*`) — escape hatch                                        |
| `/proxy host <host> clear`            | Remove a host rule                                                                                        |
| `/proxy test <provider>`              | Dial the provider's `baseUrl` through the active route and report status + latency                        |
| `/proxy why <host\|provider>`         | Explain which rule wins and why (includes provider, hosts, `NO_PROXY` interplay)                          |
| `/proxy stats`                        | Request counters (`direct` / `proxy` / `inherit` / `errors`)                                              |
| `/proxy status`                       | Show status-line settings and a live preview                                                              |
| `/proxy status color <token>`         | Active badge theme color; off/inactive stay dim and errors keep their error color                         |
| `/proxy status auto`·`always`·`off`   | When the footer line renders (`auto`: only when something is proxied, disabled or broken)                 |
| `/proxy status direct on`·`off`       | Legacy: show the minimal badge for direct-only rules in auto mode                                         |
| `/proxy project`                      | Project-layer status for this directory (decision, file state, effective state)                           |
| `/proxy project allow`·`deny`·`clear` | Enable / forbid / forget this directory's project config (always recorded in the **global** config)       |
| `/proxy reload`                       | Re-read config and the session's provider catalogue                                                       |
| `/proxy help`                         | Usage                                                                                                     |

Add `--project` (`-p`) to any mutating command to write `<cwd>/.pi/pi-provider-proxy.json` instead of
the global file.

### Additional commands

| Command                                                | Meaning                                                                                                         |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `/proxy coverage [provider]`                           | Installed adapters, intercepted Provider methods and known gaps; installation is not proof of a successful call |
| `/proxy operation <provider> <operation> <mode> [url]` | Override `chat`, `image`, `classifier`, `deferred`, `auth`, `discovery` or `probe`                              |
| `/proxy operation <provider> <operation> clear`        | Remove an operation override (`inherit` instead explicitly selects Pi's behavior)                               |
| `/proxy policy compat\|strict`                         | Preserve legacy fallback behavior or block local routing failures on intercepted paths                          |
| `/proxy adapter node-http on\|off`                     | Opt in/out of scoped Node HTTP(S) routing for SDK credential clients                                            |
| `/proxy why <provider> [operation]`                    | Explain the provider/operation route                                                                            |
| `/proxy test <provider> websocket <ws(s)://url>`       | Explicit unauthenticated handshake; never guesses a provider's WebSocket path                                   |

`/proxy stats` also shows recent host/provider/operation/adapter metadata. Probes never log endpoint
query strings and do not test provider credentials or spend model tokens. HTTP probes dial the
original base URL including its protocol, port and path. A success with interception **not observed**
is explicitly marked, rather than presented as verified proxy routing.

## Configuration

Two layers, later wins: `~/.pi/agent/pi-provider-proxy.json`, then `<cwd>/.pi/pi-provider-proxy.json`.

The project layer is **opt-in per directory**: it loads only when (a) the global config allowlists
the directory under `projectAccess` (run `/proxy project allow` inside it) and (b) pi considers the
project trusted. pi's own trust prompt never engages for this file alone, so an unenabled project
config is simply ignored — a cloned repository cannot redirect your traffic just by shipping one.
`/proxy project` shows the current decision; `/proxy project deny` or `clear` revokes it. Allow the
directory exactly as pi reports it: symlink/junction/subst variants of the same path do not match
(the layer simply stays unloaded — fail-closed).

```jsonc
{
  "$schema": "https://unpkg.com/pi-provider-proxy/schema.json",
  "enabled": true,
  "default": "inherit",
  "providers": {
    "provider-a": { "mode": "proxy" }, // use default.proxy
    "provider-b": "direct", // shorthand string form
    "provider-c": { "mode": "proxy", "proxy": "http://proxy.example.com:8080" },
  },
  "hosts": {
    "*.internal.test": "direct",
  },
  "loopbackAlwaysDirect": true,
  "statusLine": "auto",
  "statusLineColor": "accent",
  "statusLineShowDirect": false,
  "failureMode": "compat",
  "nodeHttp": false,
  "operations": {
    "provider-a": { "auth": "direct", "discovery": "inherit" },
  },
  "projectAccess": {
    "/path/to/trusted-project": "allow", // which directories may load their own layer
    "/path/to/untrusted-project": "deny",
  },
}
```

### Modes

| Mode      | Meaning                                                                                                                                                     |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inherit` | Hand the request to pi's own dispatcher. `settings.httpProxy`, `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` behave exactly as they do without this extension. |
| `direct`  | Always connect directly. A dedicated agent is used, so a global `httpProxy` **cannot** leak in.                                                             |
| `proxy`   | Always use the rule's proxy URL (or `default.proxy` if the rule has none).                                                                                  |

Precedence: `enabled: false` → private/loopback guard → `hosts` rule (exact, then longest `*.` match,
then `*`) → scoped `operations` rule → scoped `providers` rule → `default`.
Without a request context, compat retains the legacy host-to-provider fallback; strict rejects
ambiguous shared hosts. Use an explicit host rule for unscoped traffic.

New fields: `failureMode` (`compat` by default), `nodeHttp` (false by default), and `operations`
(provider → operation → rule). Operation layers merge per provider and operation. Old configs remain
valid. `strict` blocks missing proxy URLs, ambiguous unscoped routes, invalid scoped routing config,
local router/agent failures and caller-supplied custom fetch implementations. **It is not an OS
network sandbox and cannot constrain paths the extension did not intercept.**

### Fields

| Field                  | Type                        | Default     | Notes                                                                                                |
| ---------------------- | --------------------------- | ----------- | ---------------------------------------------------------------------------------------------------- |
| `enabled`              | boolean                     | `true`      | Master switch; `false` = installed but inert                                                         |
| `default`              | rule                        | `"inherit"` | Applied when no provider/host rule matches                                                           |
| `providers`            | map                         | `{}`        | Keyed by pi provider id (as shown by `/proxy` or `/model`)                                           |
| `hosts`                | map                         | `{}`        | Raw host rules: `api.x.test`, `*.x.test`, `*`                                                        |
| `loopbackAlwaysDirect` | boolean                     | `true`      | Keeps loopback / link-local / RFC1918 / `.local` off the proxy                                       |
| `statusLine`           | `auto` \| `always` \| `off` | `auto`      | Footer summary; `auto` shows it only when something is proxied, disabled or broken                   |
| `statusLineColor`      | theme foreground token      | `accent`    | Active badge color; `text` skips coloring. Off/inactive use `dim`; errors use `error`                |
| `statusLineShowDirect` | boolean                     | `false`     | Legacy auto-visibility trigger for direct/inherit-only rules; no route details                       |
| `projectAccess`        | map of `"allow" \| "deny"`  | `{}`        | Which directories may load their own layer. Global layer only — a project can never allowlist itself |

Proxy URLs must be `http://` or `https://`. This extension deliberately supports HTTP(S) routes
across its adapters; SOCKS/PAC are outside this release. Use your proxy service's HTTP(S) listener,
for example `http://127.0.0.1:8080`.

Examples use placeholder provider IDs, hostnames, ports and directories. Replace them with values
appropriate for your environment.

## Recipes

### Provider that needs a proxy, everything else direct

```jsonc
{ "default": "direct", "providers": { "provider-a": { "mode": "proxy", "proxy": "http://127.0.0.1:8080" } } }
```

### Proxy by default, but AI endpoints direct

```jsonc
{
  "default": { "mode": "proxy", "proxy": "http://127.0.0.1:8080" },
  "providers": { "provider-a": "direct", "provider-b": "direct" },
}
```

### Keep pi's `httpProxy` and only exempt one provider

Leave `default` at `inherit` and set the one exemption:

```text
/proxy provider-b direct
```

`inherit` keeps `NO_PROXY`/`httpProxy` semantics for everything else, so the two mechanisms compose
instead of conflict.

### Temporary bypass

```text
/proxy off      # everything inherits pi's settings again
/proxy on
```

## Interaction with pi's own proxy settings

- `settings.httpProxy` is applied by pi as `HTTP_PROXY`/`HTTPS_PROXY` for pi-managed HTTP clients.
  `inherit` routes use exactly that dispatcher, unchanged, including its idle/body timeouts.
- Timers for `direct` and `proxy` agents follow `httpIdleTimeoutMs` from pi's settings (default 5 min).
- `NO_PROXY` is not re-implemented here: `inherit` delegates, `direct` bypasses everything, `proxy`
  uses the given proxy unconditionally.
- **Undici WebSocket does use the dispatcher.** Native Bun WebSocket uses a reversible constructor
  bridge, including a relay for constructors Pi cached before `/reload`. All four Codex preferences
  (`sse`, `websocket`, `websocket-cached`, `auto`) preserve their original semantics and fallback.
- Bedrock uses its own AWS HTTP/HTTP2 handler. Its proxy selection is adapted through request-level
  environment overrides, not global environment mutation. Strict proxied Bedrock requires
  `nodeHttp: true` to enforce per-target rules on ordinary credential HTTP requests.
- Google ADC/Gaxios and other node-fetch credential clients may bypass undici. Enable the optional
  scoped bridge with `/proxy adapter node-http on`. Unknown custom agents remain partial in compat
  and are rejected in strict mode; arbitrary HTTP2/custom handlers are not covered.

## Coverage boundaries

Public Provider methods cover chat, images, classifiers, deferred work, login, credential refresh
and model discovery. Frozen methods and shared auth objects without an unambiguous owner are
reported. Object reconciliation runs at session/agent/turn start, model selection and proxy commands.

Requests before `session_start`, replacements used before the next reconciliation, arbitrary captured
clients/constructors, custom sockets/HTTP2 handlers, external credential processes and browser traffic
are not guaranteed. The extension does not read/replace your auth store or globally rewrite
`process.env`. Its native fetch bridge changes only requests with a Provider scope; arbitrary
pre-captured native fetch functions and native-only custom transport options remain explicit coverage
limits. Use `/proxy coverage` rather than assuming every request was intercepted.

## Safety and failure behaviour

Fallback rows below describe `compat`; strict blocks local routing/agent failures instead. A broken
proxy's network request is not retried through inherit in either mode.

| Situation                                              | Behaviour                                                                                         |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| undici cannot be resolved                              | Nothing is installed; one warning; `/proxy` shows the diagnostics and every attempted location    |
| Invalid config                                         | Problems are listed with their JSON path; valid parts still apply                                 |
| Proxy URL invalid / agent creation fails               | That request falls back to `inherit`, an error is counted, one warning                            |
| Another extension or pi replaces the dispatcher        | Re-installed on the next lifecycle event (self-healing); `inherit` re-targets pi's new dispatcher |
| Untrusted project drops a `.pi/pi-provider-proxy.json` | Ignored until you run `/proxy project allow` in that directory; a project can never enable itself |
| Proxy URL with credentials                             | Credentials are masked (`***`) in `/proxy` output, the status preview, stats and debug logs       |
| Config file contents                                   | Written owner-only (`0600` on Unix) because proxy URLs may embed credentials                      |
| `PI_PROVIDER_PROXY_DISABLE=1`                          | Never installs (CI, bisecting)                                                                    |
| `PI_PROVIDER_PROXY_DEBUG=1`                            | Per-request `dispatch host route` lines on stderr                                                 |
| `PI_PROVIDER_PROXY_UNDICI=/abs/path/undici/index.js`   | Explicit undici instance (Nix, exotic layouts)                                                    |

The extension never imports `undici` statically; it resolves a loadable instance at runtime and
loads it dynamically. Resolution prefers pi's own copy and falls back to the packaged dependency —
see [docs/architecture.md](docs/architecture.md) for why that is safe.

## Troubleshooting

**`dispatcher: FAILED — Could not resolve a usable undici instance …`**
This now only happens when the packaged `undici` dependency is missing (an incomplete install).
Reinstall the package (`pi install npm:pi-provider-proxy`), or set `PI_PROVIDER_PROXY_UNDICI` to a
`undici/index.js`, and include the `/proxy` output when reporting.

**Provider still times out although the rule says `proxy`**
Run `/proxy test <provider>` and `/proxy why <host>`. If the host is loopback/private, the guard keeps
it direct — set `"loopbackAlwaysDirect": false` if you really want to proxy it.

**`inherit` goes through a proxy you did not configure**
That is pi's `httpProxy`/`HTTPS_PROXY`/`NO_PROXY` at work (or another extension's dispatcher). Use
`direct` for that provider to bypass it unconditionally.

**Everything is direct after `/proxy off`**
`off` means "stop making decisions" — pi's own settings then apply as before. Use
`/proxy <provider> direct` instead.

## Development

```bash
npm install
npm run verify   # typecheck → lint → format:check → coverage → build → publint/attw → size guard
npm test
npm run test:runtime             # real local HTTP/SSE/HTTPS/WS/WSS/SDK sockets
bun scripts/runtime-smoke.mjs     # native Bun WebSocket as well
npm run test:pi                   # actual npm Pi loader + isolated RPC + local model
npm run test:standalone           # pinned, checksum-verified official binary; temporary only
# Or: PI_SMOKE_BIN=/path/to/pi npm run test:pi
```

See [docs/architecture.md](docs/architecture.md) for the routing model and the reason a
dispatcher-level implementation beats patching `fetch`.

Layout: `src/core/*` is the routing engine (pure functions + dispatcher, no pi imports),
`src/extension/*` is the pi integration (state, `/proxy`, footer), `test/fixtures/*` provides fake
providers/undici and recording local network servers/proxies. TLS test certificates and keys are
generated only in memory, trusted per test client, never saved to credential files. Tests never
disable certificate verification or change a system trust store.

## License

MIT
