# Changelog

All notable changes to this project are documented here. pi reads this file and shows entries newer
than the installed version after an update, so keep headings in `## [version]` form.

## [0.3.1] - 2026-12-30

### Added

- Theme-aware footer colors via `statusLineColor` and `/proxy status color <token>` (default `accent`).
  Active supports seven theme tokens; off/inactive stay `dim` and errors stay `error`. Diagnostics
  remain plain text, and cosmetic changes do not interrupt active provider calls or change routing.
- Real Pi RPC smoke coverage for theme-colored status changes and off/on restoration.

### Changed

- README examples use neutral proxy endpoints and placeholder paths without naming specific proxy
  clients or embedding personal environment details.

## [0.3.0] - 2026-12-30

### Changed

- Footer is now a minimal `proxy: active/off/error/inactive` badge. Provider names, URLs and ports
  remain in `/proxy` diagnostics. Auto visibility includes default/host/operation proxy rules;
  `statusLineShowDirect` remains a legacy visibility toggle without enabling route details.

### Added

- Request-local provider/operation routing, including concurrent providers sharing one origin.
- Reversible effective-Provider instrumentation for chat, images, classifiers, deferred operations,
  login, credential refresh and model discovery; no provider re-registration or auth-store changes.
- Operation rules, `compat`/`strict` failure policy, `/proxy coverage`, richer route statistics and
  explicit unauthenticated WebSocket handshake probes.
- Native Bun WebSocket routing with a reload-safe cached-constructor relay; request-level Codex and
  Bedrock environment adaptation; opt-in scoped Node HTTP(S) bridge for ordinary SDK credential clients.
- Provider-scoped, reversible native fetch bridge for standalone Pi builds whose native fetch ignores
  undici dispatchers; managed SDK fetch injection and streaming native Request/FormData conversion.
- Active-call route-change protection and host-shared session-cache cleanup before hot switching.
- In-memory TLS fixtures and real HTTP/SSE/HTTPS/WS/WSS/SDK tests, Node/Bun runtime smoke tests and
  real Pi RPC/standalone-binary validation scripts using only local mock endpoints.

### Fixed

- Undici WebSocket is correctly recognized as dispatcher-routable instead of blanket-excluded.
- Probes preserve complete base URLs; catalogs include image/classifier-only and zero-model providers.
- Probe output distinguishes reachability from authentication and from observed interception, and
  omits sensitive endpoint paths/query strings.
- Fresh undici installations without an initial global dispatcher receive a valid inherit baseline.
- Timeout tuning changes rebuild the router; owned undici route-agent cache is bounded.
- IP-literal SNI on HTTPS proxy connections is normalized for Bun without disabling peer validation.

### Compatibility

- Existing configuration remains valid. Strict policy and the Node HTTP bridge are opt-in.
- Full Provider instrumentation targets Pi 1.12+ and Node 22.19+ or the standalone binary.
- Coverage limits for startup traffic, frozen/replaced providers, custom agents/HTTP2 and external
  processes are documented and exposed rather than presented as process-wide guarantees.

## [0.2.0] - 2026-12-27

Security and correctness hardening from two full implementation audits.

### Security

- **The project layer is now opt-in per directory.** It loads only after `/proxy project allow`
  records the directory in the global config's `projectAccess` map and pi trusts the project
  (trust not yet determined is treated as untrusted). Previously the layer loaded for any trusted
  project — and pi's trust prompt never engages for a repository that only ships
  `.pi/pi-provider-proxy.json` (it is not a trust-requiring resource), so a cloned repo could
  redirect AI traffic through an attacker proxy without any prompt. A project also can no longer
  grant itself access: `projectAccess` is only honoured in the global layer, and config loads with
  unknown trust never read the project layer.
- Proxy URLs that embed credentials (`http://user:pass@proxy:8080`) are masked (`***`) everywhere
  they are displayed or logged: `/proxy` output, the status-line preview, route explanations,
  validation errors, recorded stats and `PI_PROVIDER_PROXY_DEBUG` stderr lines.
- Config files are written owner-only (`0600` on Unix) from the moment they hit disk, since proxy
  URLs may carry credentials.
- Writing a config layer refuses when the file changed on disk since it was loaded (another pi
  session or an external edit), when it was deleted, or when it can no longer be parsed — instead
  of silently overwriting the difference (or a broken file) with a stale snapshot. Run
  `/proxy reload` to pick up the current file and repeat the command.
- Resolving the packaged fallback undici copy no longer has global side effects: the import's
  auto-install of a default dispatcher is undone, so loading the fallback never disturbs a
  dispatcher another undici generation already installed.

### Fixed

- Writing a rule no longer serialises the *merged* config into the target layer. Each layer's own
  values are kept apart and written back as-is, so a global write can no longer duplicate
  project-only rules into the global file (and vice versa).
- `inherit` now re-targets pi's **current** dispatcher. When pi replaces its dispatcher (e.g. after
  an `httpProxy` settings change), `inherit` used to keep routing through the stale dispatcher with
  outdated proxy settings until restart.
- Comments/trailing-comma stripping no longer corrupts string values containing `", }"` or `", ]"`.
- Host/provider rule maps reject keys colliding with `Object.prototype` members (`constructor`,
  `toString`, …) with a clear config issue instead of resolving to inherited values; lookups use
  own-property checks.
- The loopback guard now parses full dotted-quad IPv4 (no more false "private" for public hosts
  that merely start with digits) and recognises IPv4-mapped IPv6 (`::ffff:127.0.0.1`).
- Agent-construction failures fall back to `inherit` without re-dispatching the same handler
  twice (the dispatch call itself is no longer inside the fallback guard).
- `/proxy why` and the provider overview apply the same own-property guard as routing, so a
  provider id colliding with `Object.prototype` members renders `(none)` instead of `undefined`.
- Clearing a project layer's last rule updates `projectLoaded` immediately, so `/proxy project`
  and the overview no longer claim the layer is loaded when its file is empty.
- The `affectsPi` install diagnostic now reports whether a dispatcher was already installed before
  this extension resolved undici (it was previously always true after a successful install).
- GitHub Actions are pinned by commit SHA (with Dependabot keeping them current), so a hijacked
  major tag cannot change what CI runs.
- `/proxy project` (new) plus a one-time warning when an unenabled project config is found.
- Footer token for default-port proxies renders `p:443` instead of gluing the hostname to the
  prefix; `hosts` entries are sorted in written configs like `providers` already were.

### Changed

- Writing the project layer without the allowlist is refused with an actionable error instead of
  silently creating the file.
- Undici resolution unchanged; `undici` remains a runtime dependency for the standalone-Binary
  fallback (see 0.1.2).

## [0.1.2] - 2026-11-22

Fixes proxy routing on pi 1.6.0, which ships as a standalone Bun binary.

### Fixed

- `Could not resolve the undici instance pi uses` on the standalone pi binary (pi 1.6+). pi's
  undici is embedded in the executable, so there is no module on disk to reuse; the extension now
  falls back to its own `undici` dependency, which drives pi's fetcher through undici's
  process-wide dispatcher slot (`globalThis[Symbol.for("undici.globalDispatcher.2")]`).
- Bun's `require.resolve`/`Bun.resolveSync` answer the bare specifier `"undici"` with Bun's own
  built-in stub, whose agents have no `dispatch()`. The resolver used to pass that string to
  `pathToFileURL()`, producing a bogus `<cwd>/undici` lookup; a non-absolute result is now treated as
  "no real copy here", and the packaged copy is located through `undici/package.json` instead. A
  loaded module must also expose a real dispatcher prototype.
- The global dispatcher probe now reads undici 8's `…globalDispatcher.2` slot before the legacy
  `…globalDispatcher.1` one, so diagnostics no longer report `affects pi: no` on pi 1.6 (undici
  8.12.4).

### Changed

- `undici` (^8.12.3) is now a runtime dependency instead of a dev dependency. It is only loaded when
  pi's own copy cannot be reached.

## [0.1.0] - 2026-11-06

First public release.

### Added

- Dispatcher-level per-provider proxy routing: `direct`, `proxy <url>` and `inherit`, decided per
  request origin, without patching `globalThis.fetch`.
- `/proxy` command family: overview, `on`/`off`, per-provider and per-host rules, `test`, `why`,
  `stats`, `reload`, `help`, with `--project` to write the project layer.
- Two configuration layers (`~/.pi/agent/pi-provider-proxy.json`, then `<cwd>/.pi/…`) with
  path-addressed validation problems and atomic writes.
- Footer status line (`statusLine: auto | always | off`).
- Self-healing dispatcher installation: re-installs when pi or another extension replaces the global
  dispatcher, restores pi's dispatcher on shutdown.
- Runtime reuse of pi's own undici instance (no bundled copy) with explicit override
  (`PI_PROVIDER_PROXY_UNDICI`) and full diagnostics when resolution fails.
- Offline test suite (152 tests): rule matrix, config validation, atomic store, fake-undici router
  tests, and a real-socket integration test with a local CONNECT proxy.
- npm/package hygiene: zero runtime dependencies, `publint` + `attw`, tarball size guard, CI matrix.
