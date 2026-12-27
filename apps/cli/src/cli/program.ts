// Assemble the full commander program. The program is built around an injectable
// CliDeps so the entire CLI can be driven in tests with a mocked client and
// captured output.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Command, InvalidArgumentError } from "commander";
import type { CliDeps } from "./io.js";
import { defaultIO, API_KEY_ENV_VAR } from "./io.js";
import { readContainerLimits } from "./limits.js";
import { AusbildungssucheClient } from "@maschinenlesbar.org/ausbildungssuche-client/internal/client";
import { MAX_TIMEOUT_MS } from "@maschinenlesbar.org/ausbildungssuche-client/internal/http";
import { MAX_RETRIES } from "@maschinenlesbar.org/ausbildungssuche-client/internal/engine";
import { parseApiKey, parseBaseUrl, parseBoundedInt, parseHeaderValue, parseIntArg } from "./shared.js";
import { registerAusbildungCommands } from "./commands/ausbildung.js";
import { registerObtainKeyCommands } from "./commands/obtain-key.js";
import { registerConfigCommands } from "./commands/config.js";
import { CredentialStore, readSecretFrom } from "./credentials.js";
import { nodeHttpTransport } from "@maschinenlesbar.org/ausbildungssuche-client/internal/http";
import { DEFAULT_LOG_FORMAT, logFormatProblem } from "./log.js";

/**
 * Single source of truth for the version: read from package.json at runtime
 * rather than duplicating a literal that can silently drift after a release bump.
 * From the compiled location (dist/src/cli/program.js) package.json is three
 * directories up; the same offset holds for the source under src/cli.
 */
function readVersion(): string {
  try {
    const pkgUrl = new URL("../../../package.json", import.meta.url);
    const pkg = JSON.parse(readFileSync(fileURLToPath(pkgUrl), "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export const VERSION = readVersion();

/** Default dependencies: real client + real stdout/stderr/filesystem + process env. */
export const defaultDeps: CliDeps = {
  io: { ...defaultIO, readSecret: (prompt) => readSecretFrom(process.stdin, process.stderr, prompt) },
  createClient: (options) => new AusbildungssucheClient(options),
  env: process.env,
  transport: nodeHttpTransport,
  credentials: () => CredentialStore.fromEnv(process.env),
  // In a container: the memory and pids limits (cgroup), for action()'s checks.
  limits: () => readContainerLimits(),
};

/** commander value-parser for `--log-format`. */
function parseLogFormat(value: string): string {
  const problem = logFormatProblem(value);
  if (problem !== undefined) throw new InvalidArgumentError(problem);
  return value;
}

export function buildProgram(deps: CliDeps = defaultDeps): Command {
  const program = new Command();

  program
    .name("ausbildungssuche")
    .description(
      "CLI for the Bundesagentur für Arbeit Ausbildungssuche API " +
        "(rest.arbeitsagentur.de/infosysbub/absuche). Requires an X-API-Key: " +
        "pass --api-key, set AUSBILDUNGSSUCHE_API_KEY, or store it once with " +
        "`ausbildungssuche config set api-key` (no key is bundled).",
    )
    .version(VERSION)
    .option("--base-url <url>", "API base URL", parseBaseUrl, "https://rest.arbeitsagentur.de")
    .option("--api-key <key>", `X-API-Key header value (or ${API_KEY_ENV_VAR}, ${API_KEY_ENV_VAR}_FILE naming a file that holds it, or \`ausbildungssuche config set api-key\`)`, parseApiKey)
    .option(
      "--timeout <ms>",
      "time limit per request in milliseconds, whole response included (default 30000; 0 = no limit)",
      parseBoundedInt(0, MAX_TIMEOUT_MS),
    )
    .option("--user-agent <ua>", "User-Agent header value", parseHeaderValue)
    .option(
      "--max-retries <n>",
      `retries for transient 429/503 responses (0..${MAX_RETRIES}; each waits the server's Retry-After, up to 30 s)`,
      parseBoundedInt(0, MAX_RETRIES),
    )
    .option(
      "--max-response-bytes <n>",
      "cap response body size in bytes (0 = unlimited; default 100 MiB)",
      parseIntArg,
    )
    .option(
      "--log-format <format>",
      `how errors, warnings and notes are written to stderr: text (log4j style: time, level, [topic], message) or jsonl (one JSON object per line: ts, level, topic, msg); default ${DEFAULT_LOG_FORMAT}`,
      parseLogFormat,
    )
    .option("--compact", "print JSON on a single line instead of pretty-printed")
    .showHelpAfterError();

  // Without --api-key the key is looked for at action time (`action()` in shared.ts), so help,
  // `config` and `obtain-key` work whatever the other sources hold, and none of them is printed.

  registerObtainKeyCommands(program, deps);
  registerConfigCommands(program, deps);
  registerAusbildungCommands(program, deps);

  return program;
}
