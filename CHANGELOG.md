# Changelog

All notable changes to this project are documented here. pi reads this file and shows entries newer
than the installed version after an update, so keep headings in `## [version]` form.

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
