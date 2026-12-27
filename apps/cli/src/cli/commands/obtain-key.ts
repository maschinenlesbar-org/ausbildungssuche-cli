import type { Command } from "commander";
import { storeCredential, storeOf } from "../credentials.js";
import { logOf, type CliDeps } from "../io.js";
import { API_KEY_ENV_VAR, KEY_SOURCE_URL, obtainKey, shellQuoteSingle } from "@maschinenlesbar.org/ausbildungssuche-client/internal/obtain-key";
import { AusbildungValidationError } from "@maschinenlesbar.org/ausbildungssuche-client/internal/errors";
import { toEngineOptions, type GlobalOptions } from "../shared.js";

/**
 * `obtain-key` — fetch the public X-API-Key and print it (or, with `--save`, store it in the
 * credentials file and print only where it went).
 *
 * Deliberately does NOT build a client: it must work before a key exists, which
 * is the whole point. The library's obtainKey() still applies the engine's request
 * policy, with the global --timeout, --user-agent, --max-retries and
 * --max-response-bytes forwarded. stdout carries only the key (so `$(...)` composes), while
 * the provenance note goes to stderr.
 */
export function registerObtainKeyCommands(program: Command, deps: CliDeps): void {
  program
    .command("obtain-key")
    .description(
      "Obtain the public X-API-Key this API requires and print it. The key is " +
        "the same for everyone and not a secret; it is documented by the community " +
        "project bundesAPI (github.com/bundesAPI/ausbildungssuche-api), not by the " +
        "Bundesagentur für Arbeit. None is bundled with this package, so it is read " +
        "from that README at run time.",
    )
    .option("--export", `print "export ${API_KEY_ENV_VAR}=<key>" for use with eval`)
    .option("--save", "store the key in the credentials file (as `ausbildungssuche config set api-key` does) instead of printing it")
    .action(async (...args: unknown[]) => {
      const command = args[args.length - 1] as Command;
      const global = command.optsWithGlobals() as GlobalOptions;
      // Every global request option applies except --base-url and --api-key: the
      // key source is another host, and the key does not exist yet.
      const { baseUrl: _baseUrl, apiKey: _apiKey, ...policy } = toEngineOptions(global);
      const opts = command.opts();
      if (opts["save"] === true) {
        if (opts["export"] === true) throw new AusbildungValidationError("--save stores the key instead of printing it, so it cannot be combined with --export.");
        // Before any request: a run without a credentials file has nowhere to put the key.
        storeOf(deps);
      }
      const { key, sourceUrl } = await obtainKey({
        ...policy,
        ...(deps.transport !== undefined ? { transport: deps.transport } : {}),
      });
      logOf(deps).info("obtain-key", `Obtained the public key from ${sourceUrl}`);
      if (opts["save"] === true) return storeCredential(deps, "api-key", key);
      deps.io.out(
        opts["export"] ? `export ${API_KEY_ENV_VAR}=${shellQuoteSingle(key)}` : key,
      );
    });
}

export { KEY_SOURCE_URL };
