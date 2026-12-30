import { isIP } from "node:net";
import type { Dispatcher, UndiciModule } from "../types.js";

/**
 * Undici supplies an HTTPS proxy's IP literal as explicit SNI. Node warns and
 * Bun rejects it. Normalize only IP SNI before the original connector runs;
 * that connector still verifies the certificate against the actual peer IP.
 */
export function proxyClientFactory(
  undici: UndiciModule,
): (_origin: unknown, options: Record<string, unknown>) => Dispatcher {
  return (_origin, options) => {
    const connect = options["connect"];
    if (typeof connect !== "function") return new undici.Agent(options);
    return new undici.Agent({
      ...options,
      connect: (input: Record<string, unknown>, callback: unknown): void => {
        const servername = input["servername"];
        const normalized =
          typeof servername === "string" && isIP(servername) !== 0
            ? { ...input, servername: undefined }
            : input;
        Reflect.apply(connect, undefined, [normalized, callback]);
      },
    });
  };
}
