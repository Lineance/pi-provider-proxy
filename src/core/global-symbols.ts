/**
 * Global keys undici uses for the process-wide dispatcher.
 *
 * undici 8 stores the real dispatcher under `…globalDispatcher.2` and mirrors a
 * compatibility wrapper under `…globalDispatcher.1`; undici 7 and older use the
 * `.1` key only. Both are `Symbol.for()`, so they are shared across every
 * undici copy in the process — that is what lets a separately loaded instance
 * (pi as a standalone Bun binary, pi 1.6+) still see pi's dispatcher slot.
 */
export const GLOBAL_DISPATCHER_SYMBOL = Symbol.for("undici.globalDispatcher.2");

/** Legacy key written by undici 7 and mirrored (as a wrapper) by undici 8. */
export const LEGACY_GLOBAL_DISPATCHER_SYMBOL = Symbol.for("undici.globalDispatcher.1");

/** True when a value looks like an undici dispatcher. */
export function isDispatcherLike(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate["dispatch"] === "function" &&
    typeof candidate["close"] === "function" &&
    typeof candidate["destroy"] === "function"
  );
}

/** Read the process-wide dispatcher that pi installed, if any. */
export function peekGlobalDispatcher(): unknown {
  const slots = globalThis as unknown as Record<symbol, unknown>;
  return slots[GLOBAL_DISPATCHER_SYMBOL] ?? slots[LEGACY_GLOBAL_DISPATCHER_SYMBOL];
}
