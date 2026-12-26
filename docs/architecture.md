# Architecture

## The problem with patching `fetch`

The obvious implementation — wrap `globalThis.fetch` and pass a `dispatcher` when a rule says
"proxy" — fails in four ways:

1. **`direct` is not direct.** Omitting the dispatcher falls back to
   `undici.getGlobalDispatcher()`, which pi has already pointed at an `EnvHttpProxyAgent` when
   `httpProxy`/`HTTPS_PROXY` is set. The request still goes through the proxy.
2. **It misses whole transports.** Providers using WebSocket transports never call `fetch`; SDKs can
   also hold a reference to `fetch` captured at import time.
3. **It duplicates undici.** A second `undici` copy in a dispatcher passed to pi's fetch is the
   pairing pi warns about (mismatched generations break response decoding). This extension installs
   its dispatcher through the process-wide dispatcher slot instead, and keeps to pi's undici
   generation — see "Reusing pi's undici instance".
4. **It loses pi's dispatcher tuning** (`httpIdleTimeoutMs`, `autoSelectFamilyAttemptTimeout`).

## What this extension does instead

pi installs one process-wide undici dispatcher:

```js
// pi: dist/core/http-dispatcher.js
undici.setGlobalDispatcher(new undici.EnvHttpProxyAgent({ … }))
```

Every pi-managed HTTP request — OpenAI SDK, Anthropic SDK, Bedrock, plain `fetch` — dispatches
through it. undici tells a dispatcher exactly one routing-relevant thing: `opts.origin`. That maps
1:1 to the host of a provider's `baseUrl`, which is precisely the granularity we need.

```
pi provider request
  └─ pi's undici fetch
     └─ getGlobalDispatcher()                      ← replaced by this extension
        └─ ProviderProxyRouter.dispatch(opts)
           ├─ new URL(opts.origin).hostname        →  route decision (pure function)
           ├─ "direct"  → Agent                    ← ignores any global proxy
           ├─ "proxy"   → ProxyAgent(uri, proxyTunnel)
           └─ "inherit" → pi's original dispatcher ← httpProxy/NO_PROXY preserved
```

### Reusing pi's undici instance

`resolveUndici()` locates a loadable undici module, in this order:

1. `PI_PROVIDER_PROXY_UNDICI` (explicit override)
2. `PI_PACKAGE_DIR` → `<dir>/dist/index.js`
3. `process.argv[1]` (pi's entry script)
4. Walk up from that entry looking for `package.json` with `name: "@earendil-works/pi-coding-agent"`,
   then resolve `undici` from the package directory
5. This package's own dependency (`undici` in `dependencies`)

Steps 1–4 use `createRequire(anchor).resolve("undici")`, so on a Node pi the extension gets the
_same_ module instance pi loaded. Step 5 exists because **pi 1.6+ is a standalone Bun binary**: its
undici lives inside `pi.exe`, nothing undici-shaped exists on disk next to it, and `argv[1]` is not
an installed pi package, so steps 1–4 cannot succeed.

Step 5 is safe because undici stores the process-wide dispatcher in `globalThis` under
`Symbol.for("undici.globalDispatcher.2")` (undici 8; undici 7 uses `…\.1`), and every copy in the
process reads and writes that same slot. pi's fetcher therefore sees a dispatcher installed from this
package's copy, and `fetch`/`Agent`/`ProxyAgent` stay interchangeable as long as both sides are the
same undici generation — which a caret range on `undici@^8` keeps true for pi 1.6's bundled 8.12.4.

Bun shadows the bare specifier `undici` with a built-in implementation whose `Agent`/`ProxyAgent`
have no `dispatch()` at all, so a bare `import("undici")` never reaches the installed package. Both
`createRequire().resolve("undici")` and `Bun.resolveSync("undici")` return the specifier unchanged
for that reason. The resolver therefore treats a non-absolute result as "Bun built-in, not a real
copy" and, for step 5 only, follows `undici/package.json` (a plain file that Bun does resolve) to the
package's `main` entry. Loaded modules are also checked for a real dispatcher prototype, so a stub
cannot be accepted by accident. If resolution fails entirely, the extension installs nothing and
reports every attempted location.

### Installation timing

pi applies `settings.httpProxy` and calls `configureHttpDispatcher()` **after** the extension runtime
is created, so installing during module load would be overwritten. The extension therefore:

- installs on `session_start`,
- re-checks on `agent_start` (a single `getGlobalDispatcher() === ourDispatcher` comparison, then a
  no-op fast path),
- re-installs if the comparison fails (pi reload, another extension, settings change),
- restores pi's original dispatcher on `session_shutdown`.

### Routing decision

`resolveRoute()` is a pure, synchronous function of `(host, config, hostToProvider)`, so the entire
rule matrix is unit-testable without sockets. Precedence:

```
enabled: false                    → inherit
loopback / private / .local       → direct        (loopbackAlwaysDirect)
hosts[exact] → hosts[longest *.…] → hosts["*"]    → rule
hostToProvider[host]              → providers[id] → rule
default → rule
```

`hostToProvider` is rebuilt from `ctx.modelRegistry.getAll()` (`model.provider` + `model.baseUrl`)
on every refresh, so a new provider or a changed `baseUrl` is picked up without restarting. When two
providers claim one host, the ambiguity is reported in `/proxy` instead of being resolved silently.

### Configuration layers and trust

The global layer (`~/.pi/agent/pi-provider-proxy.json`) is always read. The project layer
(`<cwd>/.pi/pi-provider-proxy.json`) is **opt-in per directory**: `loadConfig()` loads it only when
the global config's `projectAccess` map allows the directory _and_ pi considers the project
trusted. The gate lives in the extension because pi's trust prompt only engages for declared
trust-requiring resources (`settings.json`, `mcp.json`, extensions, …) — a repository that merely
ships this extension's config file would otherwise be trusted by default and could silently
redirect AI traffic through an attacker's proxy. `projectAccess` is honoured only in the global
layer, so a project can never allowlist itself, and each layer's raw values are kept apart so
writes to one layer never materialise the other's rules.

### Agent lifecycle

Agents are created lazily and cached per route key (`direct`, `proxy:<url>`), with options derived
from pi's settings (`httpIdleTimeoutMs`, `allowH2: false`, `autoSelectFamilyAttemptTimeout: 2000`).
`close()`/`destroy()` are idempotent and never touch the inherited dispatcher (pi owns it).

### Failure containment

Each layer degrades independently:

| Layer             | Failure                         | Result                                               |
| ----------------- | ------------------------------- | ---------------------------------------------------- |
| undici resolution | cannot locate module            | not installed; one warning; diagnostics in `/proxy`  |
| installer         | `setGlobalDispatcher` throws    | reported; pi keeps its own dispatcher                |
| resolver          | throws                          | that request goes `inherit`, error counted           |
| agent             | `ProxyAgent` constructor throws | that request goes `inherit`, error counted           |
| config            | invalid JSON / bad fields       | problems listed with JSON paths; valid parts applied |

The extension never throws into pi's request path: `dispatch()` always returns a boolean and a
fallback exists for every branch.

## Testing strategy

- **Pure logic**: `resolve`, `config`, `providers`, `store` — table-driven unit tests.
- **Router**: a fake undici module (`test/fixtures/fake-undici.ts`) records agent creation and
  dispatch, covering selection, caching, error fallbacks, lifecycle, and stats.
- **Installer**: fake undici module with injectable resolution covers install, idempotency,
  re-install after a squatter, disable via env, uninstall restore, failure reporting.
- **Integration**: real undici + a local CONNECT proxy + a local target server. `localhost` and
  `127.0.0.1` stand in for two providers; the proxy's tunnel log proves which requests took which
  path — including "a global proxy is configured but this provider is still direct".
- **Contract**: production code may not import `undici` statically, may only import host-provided
  packages, and the published tarball must stay small and contain `dist/index.js`.
