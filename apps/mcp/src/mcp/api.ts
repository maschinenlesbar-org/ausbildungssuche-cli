// How the MCP server reaches this repository's client. The server's generic files (server.ts,
// limiter.ts, config.ts, run.ts, result.ts, credentials.ts: the kit, the same in every
// repository) import the client only through this file, under the names below; the names on the
// right are this client's. Per repository, like tools.ts: a client whose names or functions differ
// adapts here.
//
// The Ausbildungssuche API needs its public X-API-Key. No key is bundled: `findCredentials` (the
// kit's hook, credentials.ts) takes it, at the first tool call, from AUSBILDUNGSSUCHE_API_KEY,
// else from the credentials file `ausbildungssuche config set api-key` writes, else obtains the
// published key with the client's obtainKey, as `ausbildungssuche obtain-key` does. Never from argv.

import { CredentialStore, resolveCredentials } from "@maschinenlesbar.org/ausbildungssuche-client/internal/credentials";
import { DEFAULT_BASE_URL } from "@maschinenlesbar.org/ausbildungssuche-client";
import { API_KEY_ENV_VAR, obtainKey } from "@maschinenlesbar.org/ausbildungssuche-client/internal/obtain-key";
import { AusbildungError } from "@maschinenlesbar.org/ausbildungssuche-client/internal/errors";
import type { CredentialContext, FoundCredentials } from "./credentials.js";

export {
  AusbildungssucheClient as Client,
  AusbildungError as ClientError,
  AusbildungNetworkError as NetworkError,
  baseUrlProblem,
  DEFAULT_BASE_URL,
  MAX_TIMEOUT_MS,
  nodeHttpTransport,
  type HttpRequest,
  type HttpResponse,
  type Transport,
} from "@maschinenlesbar.org/ausbildungssuche-client";
export { sizeLimitMessage } from "@maschinenlesbar.org/ausbildungssuche-client/internal/http";
export { cutText, toWellFormed } from "@maschinenlesbar.org/ausbildungssuche-client/internal/errors";

/** The service's path under the host: every endpoint is below it. */
export const SERVICE_PATH = "/infosysbub/absuche";

/** The API's base URL as a result's `source` starts with it (`--base-url`, else the default, and the service's path). */
export function apiBase(baseUrl: string | undefined): string {
  return `${(baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "")}${SERVICE_PATH}`;
}

/** The trailing advice of obtainKey's errors, written for the CLI's obtain-key command. */
const CLI_ADVICE = /\s*(?:Retry, or copy the key from \S+ by hand\.|— check (?:it|the document) by hand before relying on this command\.)$/;

/** What to do when the published key can't be obtained, for this server. */
const OBTAIN_HINT =
  `Without a key of its own the server obtains the public one at its first call. To give it one: set ${API_KEY_ENV_VAR} in the MCP client's configuration of this server ` +
  "(`ausbildungssuche obtain-key` prints it; it is published at github.com/bundesAPI/ausbildungssuche-api) or store it with `ausbildungssuche config set api-key`. Otherwise the next call tries the lookup again.";

/**
 * The API key: AUSBILDUNGSSUCHE_API_KEY from the server's environment (what an MCP client's config sets) or
 * the file AUSBILDUNGSSUCHE_API_KEY_FILE names, else $CREDENTIALS_DIRECTORY (systemd), else the credentials file
 * (`ausbildungssuche config set api-key`; only when the server runs from its bin), else the public key,
 * obtained from where it is published. A key that cannot be used is an error naming its source and
 * the fix: never silently skipped. A key that can't be obtained says how to give one. Every form of
 * the key is a secret of the server from here on.
 */
export async function findCredentials(context: CredentialContext): Promise<FoundCredentials> {
  const secrets: string[] = [];
  const given = await resolveCredentials({
    env: context.env,
    store: context.credentialsFile ? CredentialStore.fromEnv(context.env) : undefined,
    onSecret: (value) => secrets.push(value),
    // The server's stderr is its log, and nobody could answer a prompt there.
    helper: { stderr: "ignore" },
  });
  if (given !== undefined) {
    return { clientOptions: { apiKey: given.values["api-key"] }, secrets, source: `the API key from ${given.places["api-key"]!.where}` };
  }
  let obtained;
  try {
    obtained = await obtainKey({
      transport: context.transport,
      timeoutMs: context.timeoutMs,
      userAgent: context.userAgent,
      maxResponseBytes: context.maxResponseBytes,
    });
  } catch (err) {
    // The client's advice is for `ausbildungssuche obtain-key` at a terminal ("by hand", "this
    // command"); say what changes it for this server instead. The error's class stays (a network
    // error is still one: a cancelled call is told by it).
    if (err instanceof AusbildungError) {
      const reason = err.message.replace(CLI_ADVICE, "").trimEnd();
      err.message = `${reason}${/[.!?)]$/.test(reason) ? "" : "."} ${OBTAIN_HINT}`;
    }
    throw err;
  }
  return {
    clientOptions: { apiKey: obtained.key },
    secrets: [obtained.key],
    source: `the public API key obtained from ${obtained.sourceUrl} (${API_KEY_ENV_VAR} is not set${context.credentialsFile ? " and no key is stored" : ""})`,
  };
}
