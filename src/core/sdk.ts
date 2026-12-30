import type { RequestScope } from "./context.js";
import { resolveRoute, RoutingError } from "./resolve.js";

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

/** Pi's native WS and Bedrock adapters already accept provider-scoped env. */
export function prepareSdkOptions(model: unknown, input: unknown, scope: RequestScope): unknown {
  const metadata = record(model);
  const api = metadata?.["api"];
  if (api !== "bedrock-converse-stream" && api !== "openai-codex-responses") return input;
  const options = record(input) ?? {};
  const baseUrl = metadata?.["baseUrl"];
  if (typeof baseUrl !== "string") return input;
  const route = resolveRoute(new URL(baseUrl).hostname, scope.policy);
  if (route.kind === "inherit") return input;
  const env: Record<string, unknown> = { ...record(options["env"]) };
  if (route.kind === "direct") {
    // Empty values fall back to ambient env in Pi's resolver. '*' is intentional.
    env["NO_PROXY"] = "*";
    env["no_proxy"] = "*";
  } else {
    for (const name of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) {
      env[name] = route.url;
    }
    // Non-empty no-match list overrides ambient NO_PROXY without being a bypass.
    env["NO_PROXY"] = ",";
    env["no_proxy"] = ",";
  }
  if (
    api === "bedrock-converse-stream" &&
    scope.policy.config.failureMode === "strict" &&
    route.kind === "proxy" &&
    !scope.policy.config.nodeHttp
  ) {
    // The SDK reuses a fixed proxy agent for credential subrequests. Without the
    // per-target bridge it cannot promise private-host/host-rule semantics there.
    throw new RoutingError(
      "strict Bedrock proxy routing requires nodeHttp=true for per-target credential routing",
    );
  }
  return { ...options, env };
}
