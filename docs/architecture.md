# Architecture

## Scope and guarantees

This is a pure Pi extension, not a network sandbox or a TLS-intercepting gateway. It does not modify
Pi's files, reimplement provider protocols, re-register providers or replace credentials. When native
fetch bypasses undici, an approved reversible fetch bridge changes only Provider-scoped requests;
unscoped and inherit calls keep their original behavior. Full provider instrumentation targets the
public Provider API in Pi 1.12+.

Configuration alone is not evidence of interception or of a successful model call. `/proxy coverage`
reports installed adapters, decorated methods, partial coverage and known limitations. `/proxy stats`
records bounded routing metadata; HTTP/WebSocket probes report reachability, not authentication or
model correctness.

## Three layers

```text
public effective Provider methods
  stream / streamSimple / generateImages / classify / deferred
  auth.login / auth.refresh / auth.resolve / discovery
       |
       v
AsyncLocalStorage: provider + operation + immutable-by-convention policy snapshot + generation
       |
       v
one synchronous routing policy
       |
       +-- undici global Dispatcher: HTTP / SSE / JSON / undici WebSocket
       +-- scoped native fetch bridge + SDK fetch injection when the host bypasses undici
       +-- native Bun WebSocket constructor: explicit per-target proxy option
       +-- request-level env: Pi's existing Codex and Bedrock adapters
       +-- optional scoped node:http(s) bridge: SDK credential clients (e.g. Google ADC)
```

The same origin can therefore use different proxies for two concurrent providers. We never infer
provider identity from the currently selected model and never send an internal routing header.
We never switch global `process.env` while requests run.

## Provider decoration, not registration

`ProviderHooks` decorates writable methods on the actual objects returned by
`ctx.modelRegistry.getProvider()`. It preserves the object, method receiver, model lists, native
closures, credential-store orchestration, caller options and event contents. It does not call
`registerProvider`, so it cannot erase another extension's registration or duplicate models.json
composition. Deferred operations, image/classifier-only providers and zero-model registered/built-in
providers are included.

Method descriptors are saved and restored only if the current method is still ours. Frozen/accessor
methods are left unchanged and reported as partial coverage. Shared auth objects require an enclosing
unambiguous provider scope; an unowned shared call is not attributed to an arbitrary provider.

Promises keep their original result. Event streams and lazy async iterators receive a transparent
receiver-bound proxy so delayed work also runs in scope. The wrapper does not consume stream events.
Activity lasts until the result/iterator settles; aborted and rejected calls release it too.

Reconciliation runs at session start, agent start, turn start, model selection and proxy commands.
It detects replacement objects without replacing registrations. Pi currently has no provider-change
notification covering all background calls: a newly replaced object can make requests before the next
reconciliation. This is a stated limitation, not a polling-based guarantee. Requests before
`session_start` (including some startup/model-list commands) are not guaranteed either.

## Routing policy

Precedence is:

1. master switch off → inherit;
2. private/loopback guard → direct;
3. exact/longest wildcard/global host rule;
4. scoped provider-operation rule;
5. scoped provider rule;
6. when no request scope exists, legacy host-to-provider fallback;
7. default.

`operations` is keyed by provider, then `chat`, `image`, `classifier`, `deferred`, `auth`, `discovery`
or `probe`. Layers merge per provider and operation. `inherit` is a real operation override;
`/proxy operation <provider> <operation> clear` removes it.

The catalog retains full base URLs (protocol, port, path and query) for dialing, while routing keys
are normalized hosts. Image/classifier catalogs and provider-level endpoints are indexed too.
Probe output omits URL userinfo, paths and query parameters.

`compat` preserves v0.2's first-claimant behavior for unscoped shared hosts, accompanied by a conflict
warning. `strict` rejects unscoped ambiguity and missing proxy URLs, and does not fall back to inherit
when route resolution or local agent construction fails. Invalid scoped routing configuration and
custom fetch implementations are also rejected in strict mode. Neither mode can constrain requests
that never enter an installed adapter.

## undici ownership

The installer resolves Pi's own module where possible, then the packaged undici dependency. For
standalone binaries it loads the dependency's real entry by absolute path, avoiding Bun's bare
`undici` stub. The process-wide dispatcher slots are shared through `Symbol.for`; resolver import
side effects are restored before installation. A missing initial dispatcher gets a real baseline
Agent, never an undefined inherit target.

The router uses independent direct Agents and explicit ProxyAgents. Inherit delegates to the
latest non-router dispatcher installed by Pi. Repeated lifecycle checks are idempotent and
self-heal dispatcher replacements. Timeout changes rebuild the router. At most 64 owned route
agents are retained; eviction closes an agent gracefully. Shutdown never closes Pi's inherited
agent.

Undici's explicit IP SNI for an HTTPS proxy is normalized before invoking its original connector:
Node warns about IP SNI and Bun rejects it. Only the SNI IP is removed. Peer-IP certificate checking
is retained; certificate verification is never disabled.

## Scoped native fetch

A real official Pi 1.12.0 standalone test showed that its native fetch can bypass an installed undici
dispatcher. Sharing dispatcher symbols alone is not proof of coverage. When host fetch differs from
the resolved undici fetch, a reversible function proxy sends only scoped direct/proxy HTTP(S)
requests through the resolved fetch with an explicit routing dispatcher. Unscoped, non-network and
inherit requests keep the original function. Headers and standard Request flags are preserved, and
host-native Request/FormData/Blob bodies are serialized by the host then transferred as streams —
not buffered or logged. Request bodyUsed and abort behavior are tested on Node and Bun.

Managed fetch injection covers SDKs which captured the old fetch before initialization; Bedrock is
excluded because its SDK rejects custom fetch. A shared relay keeps wrappers captured before reload
connected to the newest bridge. Cleanup restores only our own global function. Read-only fetch
provides option-injection-only partial coverage; strict rejects auth/discovery if global fetch cannot
be routed. Custom native TLS/proxy/dispatcher settings cannot
silently disappear: strict rejects them; compat leaves the original request alone and reports the
gap. Arbitrary native fetch references captured outside the bridge remain a documented limit.

## Native WebSocket and SDK adapters

An undici WebSocket already uses the routing dispatcher; the README's former blanket exclusion of
WebSocket was incorrect. Native Bun sockets instead accept a `proxy` constructor option. A
reversible constructor proxy preserves protocols, headers, TLS options, static members, subclassing
and `instanceof`, and selects the actual target's route.

A process-shared relay lets a native constructor cached by Pi before `/reload` delegate to the newest
bridge. Uninstall makes the retained relay inert, and identity checks never overwrite a later
extension's constructor. Arbitrary third-party constructors/clients captured outside this bridge are
still not guaranteed.

The Bedrock/Codex option adapter supplies a fresh request-local `env` while preserving existing
provider values and signals. Direct uses uppercase/lowercase `NO_PROXY=*`; proxy sets both cases of
HTTP/HTTPS/ALL_PROXY plus a nonempty no-match NO_PROXY list. Empty strings would incorrectly fall back
to ambient values in Pi's resolver. Inherit leaves options unchanged.

Bedrock uses its own AWS HTTP/HTTP2 handler, not undici. A fixed SDK proxy agent alone cannot enforce
per-target host/private rules on credential subrequests. Strict proxied Bedrock therefore requires
`nodeHttp=true`; remaining AWS HTTP2, external processes and custom credential handlers are outside
the bridge's guarantee.

## Opt-in Node HTTP(S) compatibility bridge

`nodeHttp` defaults to false. When explicitly enabled, reversible wrappers around Node's HTTP/HTTPS
`request` and `get` consult only request-local scopes. Unscoped and inherit calls keep their original
behavior. ESM live exports are synchronized. Target TLS settings and cancellation options are
preserved; proxy authorization is never copied onto a target request. Unknown custom agents are
reported and left alone in compat mode, or rejected in strict mode.

This covers node-fetch/Gaxios and ordinary Smithy HTTP/1 paths without patching SDK classes. It does
not claim control over captured request functions, custom sockets, `http2`, subprocesses, browser
navigation or cloud SDKs that bypass these exports. `strict` is not an OS egress policy.

## Hot configuration and connection caches

Routing mutations are refused while a decorated Provider call or a probe is active. They do not
interrupt an ongoing stream or write a new route halfway through it. Once idle, tracked request
session IDs are passed to the host's shared `cleanupSessionResources` before applying a new policy;
this retires actual cached Codex sockets rather than an unrelated duplicate module's cache.

If a host lacks that cleanup API after sessions have been used, the change is refused with a restart
instruction. Owned Node agents are retired, generation advances, and subsequent calls receive a new
policy snapshot. Cosmetic status changes do not invalidate sessions. `statusLineColor` selects a Pi
foreground theme token only for the active footer badge (default `accent`); off/inactive always use
`dim` and errors always use `error`. The footer receives the live host theme, while command previews
remain plain text. Visible text is truncated before theme ANSI codes are applied. Operators must serialize
out-of-band provider calls and routing changes themselves; this extension does not freeze arbitrary
other extensions or processes.

## Trust, privacy and configuration

The global layer always loads. The project layer still requires both a global per-directory allow
entry and Pi project trust. A project cannot allowlist itself. Layer writes persist only that layer,
refuse external edits, and use owner-only permissions. Old v0.2 files need no migration; new settings
have backward-compatible defaults.

Diagnostics contain only host, provider, operation, adapter and route metadata. They are bounded and
mask proxy credentials. No payloads, auth tokens or full endpoint query strings are logged. TLS
verification stays enabled; tests trust ephemeral in-memory certificates per client and never write
private-key fixtures or modify a trust store.

## Validation

- Existing pure/config/trust/privacy/dispatcher tests remain in place.
- New tests cover object decoration, lazy streams, concurrency, operation precedence, SDK env,
  strict errors, cache cleanup, complete URLs and diagnostic accuracy.
- Local sockets cover HTTP, streaming SSE, HTTPS targets/proxies, authentication, WS/WSS, abort,
  private hosts, real SDK requests, untrusted certificates and route isolation.
- `npm run test:runtime` exercises the built output; `bun scripts/runtime-smoke.mjs` also tests
  native Bun WebSocket and its ambient-proxy direct override.
- `npm run test:pi` uses a real npm Pi RPC process, isolated temporary config, a local model server
  and a recording CONNECT proxy. Auth resolution, OAuth login/refresh, discovery and model inference
  each use a different local port, proving all five paths cross the proxy. `PI_SMOKE_BIN` selects an
  existing standalone executable.
- `npm run test:standalone` downloads the pinned official Pi archive into a temporary directory,
  checks its pinned SHA-256 before extraction/execution, runs the same RPC test and removes it.
- CI runs the platform/Node matrix, Bun runtime smoke and standalone Pi validation. No cloud account
  or real provider credential is required.
