# Developing & integrating

This document covers `ausbildungssuche-cli` as a **TypeScript library**, plus its
architecture, testing and release setup. If you just want to use the
command-line tool, start with the **[README](README.md)** and
**[Usage.md](Usage.md)** instead.

The package ships both a CLI (`ausbildungssuche`) and a typed API client
(`AusbildungssucheClient`) for the
[Bundesagentur für Arbeit Ausbildungssuche API](https://ausbildungssuche.api.bund.dev/)
(`rest.arbeitsagentur.de/infosysbub/absuche`).

**Design goals**

- **Zero runtime HTTP dependencies** — built on Node's built-in `http`/`https` (no axios, no fetch polyfill).
- **One small dependency** for the CLI: [`commander`](https://github.com/tj/commander.js).
- **Strongly typed** — typed search params and the HAL+JSON envelope.
- **Well tested** — unit tests on Node's built-in test runner (`node --test`), every HTTP response mocked.

## Build from source

```bash
npm install
npm run build        # compiles every workspace (tsc -b) to its dist/
```

Run the locally built CLI without a global install:

```bash
node apps/cli/dist/src/cli/index.js --help    # or: npm start -- --help
# or, after `npm link --workspace apps/cli`:
ausbildungssuche --help
```

## Library usage

```ts
import { AusbildungssucheClient, AusbildungApiError } from "@maschinenlesbar.org/ausbildungssuche-cli";

// No key is bundled — pass the public, documented X-API-Key (or your own):
const client = new AusbildungssucheClient({ apiKey: "my-key" });

// Filter by occupation id (`ids`, the dkzId); the API ignores the keyword `sw`.
const page = await client.search({ ids: "9162", size: 10 });
const offers = (page._embedded ?? {}) as Record<string, unknown>;

// With no apiKey the X-API-Key header is omitted and the API answers 401/403:
const keyless = new AusbildungssucheClient();

try {
  await client.details("1");             // offer ids are numeric
} catch (err) {
  if (err instanceof AusbildungApiError) console.error(err.status, err.detail);
}
```

### Client options

```ts
new AusbildungssucheClient({
  apiKey: "the-public-key",       // X-API-Key; no key is bundled (omitted when unset)
  baseUrl: "https://rest.arbeitsagentur.de",
  timeoutMs: 15_000,
  maxRetries: 3,
  maxResponseBytes: 50 << 20,
  userAgent: "my-app/1.0",
  transport: customTransport,
  onWarning: (message) => console.warn(message), // text replaced with U+FFFD (below)
});
```

Every optional field of the option types (`AusbildungssucheClientOptions`, `EngineOptions`,
`AusbildungSearchParams`, `SearchOptions`, `ObtainKeyOptions`) is declared `?: T | undefined`,
and an option given as `undefined` means its default, as an omitted one does. So
`{ apiKey: process.env.AUSBILDUNGSSUCHE_API_KEY }` compiles in a consumer that sets
`exactOptionalPropertyTypes` (`packages/client/test/types.test.ts` compiles one).

A custom transport passes `redirect` and `signal` on and reports the URL that
answered, so the engine can follow redirects and keep the key on its origin
(see "Transports must not follow redirects" below):

```ts
const customTransport: Transport = async (req) => {
  const r = await fetch(req.url, {
    method: req.method,
    headers: req.headers,
    redirect: req.redirect, // "manual": the engine follows redirects itself
    signal: req.signal,     // aborted at timeoutMs
  });
  // The engine reads a Headers object and a Uint8Array body as they come.
  const body = new Uint8Array(await r.arrayBuffer());
  return { status: r.status, headers: r.headers, body, url: r.url } as unknown as HttpResponse;
};
```

### Methods

`client.search(params)` and `client.details(id)`. `search()` resolves with the HAL
envelope (`page`, and `_embedded.termine` when there are hits); `details()` with a
JSON **array** of offer records (`AusbildungDetails`, one record for one id — read
`[0]`).

A 2xx answer without that shape is an `AusbildungParseError` (`GET <url>: unexpected
response shape: …`, CLI exit `1`), never data: `searchResultProblem` requires an object
with a `page` whose `totalElements` is a non-negative integer and, if present,
`_embedded.termine` as an array of objects; `detailsProblem` a non-empty array of
objects with an `id`. A proxy, captive portal or mirror answering `null`, `{}`, `[]`
or `{"error": "rate limited"}` with HTTP 200 would otherwise read as "0 offers".

A body with a number JSON.parse cannot carry exactly — one out of a double's range
(`1e400`, which printed as `null`), one past 2^53 that it rounds, in any form
(`12345678901234567890`, `12345678901234567890.0`, `9007199254740993e0`,
`9007199254740992.5`), a non-zero one too small for a double (`1e-400`, which became
`0`), or a subnormal one (below 2.2250738585072014e-308) that does not print as written
(`3e-324`, which became `5e-324`) — is an `AusbildungParseError` too (`GET <url>: the number … cannot be represented
exactly.`, `firstInexactNumber` in `getJson`), never a changed
value; below 2^53 a decimal fraction keeps a double's usual precision. Past 2^53 the check
compares the number as printed (`String(value)`, the shortest decimal that reads back as the
same double) with the number as written: `12345678901234567890` prints as
`12345678901234567000` and is refused, while `1e23` or `1.7976931348623157E308` (a double a
server printed in its own shortest form) print as the same number and pass. The scan
(`scanNumbers`, linear, skipping strings, no reviver) can also deliver declared big
integers: the engine option `bigIntegerKeys` (a set of member names) makes the value of
each such member its exact literal, as a JSON string, whatever its size. This API's answers
need none, so the client declares none; every undeclared number keeps the rule above.

Every error about an answer names the request, `GET <url>: …`, with the URL as
`describeUrl` gives it (absolute, so a `--base-url` mirror's host is named; userinfo
redacted; cut at 500 characters), like a network error: the shape errors above, a body
that is not JSON (`the answer is not valid JSON`, naming a Content-Type other than JSON:
`(expected JSON, got Content-Type "text/html")`), an empty body (`empty response body`,
never "no results"), an inexact number and an unknown charset.
A body too large to become one string (512 MB and more, possible only with
`maxResponseBytes: 0` or `--max-response-bytes 0`) is an `AusbildungParseError`, `GET <url>: the
answer is too large to read as text (N bytes; the longest string is 536870888 characters).`
(ERROR record of `ausbildungssuche.api`, exit 1), not a plain `Error` ("Unexpected error" in the
CLI); an error status with such a body keeps its `AusbildungApiError`, without the body.

### What the library rejects

Both methods check their input before any request and reject with an
`AusbildungValidationError` (`Invalid <name>: <reason>`); the CLI applies the same
rules (exit `2`). The checks are exported from the package root, so a caller can
run them up front.

- **Unknown keys and arrays** (P10). `search()` rejects a key that is not one of
  `SEARCH_PARAMS` (`searchParamKeyProblem`: a misspelled `idss`, a wrong-case `IDS`,
  `bundesland`, a `__proto__` key from `JSON.parse`), because the API ignores it and
  answers with the whole unfiltered set; `search(params, { allowUnknownFilters: true })`
  sends such a key anyway (a parameter the API added later). An array value is
  rejected too: it would go out as repeated keys, which the API does not combine —
  give several ids, codes or places comma-separated in one string. In the CLI a
  repeated single-value filter or global option is a usage error (`once()`,
  `rejectRepeatedOptions` in `run.ts`), and `--ids`/`--re`/`--bt` repeats are joined
  with `,`. `apps/cli/test/conformance-p10-strict-filters.test.ts` is the shared check.
- **Blank search filters.** `search()` rejects any string parameter (`sw`, `ids`,
  `orte`, `re`, `uk`, `bart`, `bt`) that is blank (`validateSearchParams`,
  `nonEmptyProblem`, `isBlank`): empty, or only whitespace, control and format characters
  and combining marks (a lone zero-width space). The API treats an empty parameter as
  no filter and would answer with the unfiltered set. Leave a filter out
  (`undefined`) to not filter by it.
- **One rule per kind of value** (D8 of the 2026-10-21 fix plan). Free text (`sw`, an
  `orte` place name) goes through `textProblem`: also refused are a lone surrogate, a
  control character other than TAB/LF/CR and a format character other than ZWNJ/ZWJ (a
  zero-width space, a soft hyphen, a bidi control), which only make a search match
  nothing. A token (the offer id, an occupation id, `bart`, `uk`, a `re` or `bt` code)
  goes through `tokenProblem` (no control or format character at all, no lone surrogate)
  and is sent as `normalizeToken` makes it (trimmed, NFC), then its own rule (digits, a
  listed code) applies. A list (`ids`, `re`, `bt`) is `splitList` and `listProblem`:
  each item checked on its own, an empty item refused, never dropped, and named
  (`item 2 of 3: …`). Every refusal quotes the value visibly (`quoteValue`). All of these
  are exported. P24 runs one corpus through every text, token and list input.
- **Values outside the API's closed value sets.** `sty` must be an integer
  `STY_MIN`..`STY_MAX` (0..3), `re` one or more comma-separated `REGION_CODES`
  (uppercase, as listed), `uk` one of `RADII`, `bt` one or more comma-separated
  `START_CODES` (0, 1, 2, 101..112), and `orte` must be `Name_lon_lat` with the
  coordinates in range (`styProblem`, `regionsProblem`, `radiusProblem`,
  `startCodesProblem`, `placeProblem`). The API answers these with a bare HTTP
  400/500. Several places are split at each comma after a coordinate, with or without
  whitespace around it (`splitPlaces`: `Köln_6.957_50.938 , Berlin_13.405_52.52` is two
  places, both checked and sent trimmed), so a comma inside a place name stays in it; an
  empty item (`A,,B`, a leading comma) is refused, as the API answers it with HTTP 400.
- **`orte` or a km `uk` alone.** A kilometre radius without a place is ignored by
  the API, and a place without a radius does not narrow the search; either alone
  would return the nationwide set, so `search()` rejects it
  (`placeAndRadiusProblem`). `uk: "Bundesweit"` alone stays allowed.
- **Canonical forms first.** Before these checks `search()` puts the text filters,
  `re` and `uk` into the form the API accepts (`normalizeSearchParams`): the search
  term `sw` and the name of each `orte` place go out trimmed and in composed Unicode
  (`normalizeText`, `normalizePlaces`: NFC, `" Mu\u0308ller\n"` → `Müller`; a blank
  one is refused), each `re` code is trimmed,
  NFC-normalised and uppercased (`normalizeRegions`, `" bay, nrw"` → `BAY,NRW`),
  and `bundesweit` in any case becomes `Bundesweit` (`normalizeRadius`). The API
  answers the lowercase forms with HTTP 400; the CLI's `--re`/`--uk`/`--orte` parsers
  call the same functions, so both send the same request. Ids and codes are tokens:
  trimmed and composed (`normalizeToken`, `normalizeIds`, `normalizeStartCodes`), nothing
  else.
- **Engine options out of range** (constructor): see *Engine option ranges* below.
- **A malformed base URL** (constructor): see *`--base-url` scheme allowlist* below.
- **Header values that cannot be sent** (constructor, and `obtainKey()`). `apiKey`,
  `userAgent` and every `defaultHeaders` value must be non-blank, free of C0 control
  characters (tab allowed) and DEL, and within Latin-1 (`headerValueProblem`);
  header names must be HTTP tokens (`headerNameProblem`). `apiKey` is trimmed
  first and sent trimmed (`apiKeyProblem`), so `--api-key`, the env var and the
  option send the same header. A blank `apiKey` still means "no key"; a blank
  `userAgent` is rejected (only `undefined` selects
  `DEFAULT_USER_AGENT`). The default transport also turns Node's synchronous
  "Invalid character in header content" into an `AusbildungNetworkError`.
- **Paging outside the server's bounds.** `page` must be a non-negative integer,
  `size` an integer `1`..`MAX_PAGE_SIZE` (20; the server silently clamps a larger
  size and overrides `0`), and `(page + 1) × size` (size defaulting to
  `DEFAULT_PAGE_SIZE`) at most `MAX_RESULT_WINDOW` (10000), past which the API
  answers HTTP 500 (`pageProblem`, `sizeProblem`, `resultWindowProblem`).
- **Wrong-typed input** (P13). Every rule checks the type first, so a JavaScript
  caller gets an `AusbildungValidationError`, never a raw `TypeError` or a request
  with `[object Object]` in it: the search parameters, the client and engine options,
  `defaultHeaders` and `obtainKey()`'s options must be plain objects (`isPlainObject`;
  `search(5)` would otherwise search unfiltered), text parameters strings or finite
  numbers, `sty`/`page`/`size` numbers, `bg` a boolean, `transport` and `sleep`
  functions. A server `detail` is cleaned first (`sanitizeServerText`: it reads at most
  16 384 characters, drops whole terminal escape sequences, the remaining C0/C1 controls
  and DEL and every format character, and folds whitespace, each step a linear regex
  replace), then cut at 500 characters in a message, never inside a
  surrogate pair (`cutText`), so the message stays well-formed
  (`AusbildungApiError.body` keeps it whole); any other value an own message quotes
  from a server answer or the user's input (a redirect target, a charset, a Bundesland
  code) at `MAX_QUOTED_LENGTH` (200, `cutForMessage`), so `err.message` stays bounded
  for a library caller. A refusal that quotes the value does so visibly (`quoteValue`,
  exported): as JSON quotes it, plus DEL, C1, every format character (a zero-width space,
  a soft hyphen, a bidi control), U+2028/2029 and a lone surrogate as `\uXXXX`, cut at
  200 characters with the "…" after the closing quote (`"NR\u200bW"`); the CLI escapes
  commander's own echo of a rejected value the same way (`escapeTerminalText` in `run.ts`),
  and the redaction knows the escaped forms of a key.
- **Ids and training types the API answers with HTTP 400.** `ids` must be numeric
  `dkzId`s, comma-separated, without an empty item (`idsProblem`; `9162,` from a
  script that joins ids is the usual slip), each item trimmed before sending
  (`normalizeIds`); `bart` one numeric `bildungsart.id` (`trainingTypeProblem`).
- **Non-numeric offer ids.** `details()` accepts an id of digits only, at least `1`
  and at most 18 significant digits (`offerIdProblem`; the API answers `0` and a
  23-digit id with HTTP 400), sent trimmed (`" 123 "` asks for `123`); a blank, signed,
  decimal, percent-encoded, separator-bearing or invisible-character id (`"12/34"`,
  `"%31%32"`, `".."`, `"1\u200b"`) is rejected rather than put into the path with the API
  key attached.

## Authentication internals

The API requires a static, publicly-documented `X-API-Key` on every request. **No
key is bundled** with this client — supply it via `apiKey` (library), `--api-key`
or one of the sources below; an empty/whitespace key is treated as absent (header omitted), and
the API then answers `401`/`403`. The client sends the key trimmed, whichever way it
came. The CLI looks for a key only in a command that builds a client (`action()` in `shared.ts`), so no
source but the flag ever reaches commander, and none appears in `--help` output.

Finding the key is the apps' job, with one function of the client, `resolveCredentials`
([`credentials.ts`](packages/client/src/credentials.ts), internal, not part of the library's public
surface), so that the CLI and the MCP server agree. Precedence: *command line > environment variable or its `_FILE` > `$CREDENTIALS_DIRECTORY` > credentials file > none*. The later sources are not
even read once one gives a key, and a key that cannot be used is an error naming its source, never a
reason to try the next. What differs per API (the name, the variable, the rule for a value) is
[`credentials-spec.ts`](packages/client/src/credentials-spec.ts); the rest is the workspace's shared
kit, the same file in every CLI that needs a credential.

- **The credentials file** (`ausbildungssuche config`): JSON of name → value or `{ "helper": "<command>" }`,
  0600 in a 0700 directory, replaced atomically under a lock. It reaches the CLI through
  `CliDeps.credentials`, which only `defaultDeps` sets, and the server only when it runs from its
  bin: a test never reads a user's file.
- **A `_FILE` or systemd credential** is a regular file of at most 4 KiB, in UTF-8, one trailing line
  break dropped. Its owner and mode are not checked: an orchestrator mounts it as root's, 0444, or
  through a link.
- **A helper** runs through `/bin/sh -c` without stdin, 60 s at most; the first line counts. Only one
  the user stored is ever run; nothing here asks a keychain by itself. Its stderr goes to the terminal in
  the CLI, nowhere in the server, whose stderr is the log.
- **Secrets**: a value is handed to `CliDeps.addSecret` before it is checked, and replaced in every
  record from then on.
- **`config set`** reads through `CliIO.readSecret` (`readSecretFrom` in the CLI's `credentials.ts`:
  raw mode without echo on a terminal, the whole input from a pipe, at most 64 KiB either way), never
  from argv. On a terminal it drops escape sequences (arrow keys, bracketed-paste markers), keeps
  every other character (so a tab is refused, as from a pipe) and refuses a paste with more after its
  first line break. `obtain-key --save` stores through the same function.
- **The 401/403 hint**: `action()` records where the key came from in `CliDeps.keyPlace`, so the hint
  names the source of the key that was sent, or says that none was.

Because the key is publicly documented, you can fetch it out-of-band (for CI or
local live testing — never from production) with the bundled script:

```bash
npm run obtain-key                                      # prints the current public key
AUSBILDUNGSSUCHE_API_KEY="$(npm run --silent obtain-key)" ausbildungssuche search --ids 9162
```

`obtainKey()` (and so `obtain-key`) fetches the source through
`RequestEngine.getAbsolute`, an absolute-URL GET with the engine's request policy:
the default timeout (`DEFAULT_TIMEOUT_MS`) and size cap
(`DEFAULT_MAX_RESPONSE_BYTES`), 429/503 retries and redirects. `ObtainKeyOptions`
takes the engine's `transport`, `timeoutMs`, `userAgent`, `maxRetries`,
`retryDelayMs`, `maxRedirects`, `maxResponseBytes` and `sleep`, with the same
defaults and range checks; `sourceUrl` must be an absolute http(s) URL
(`httpUrlProblem`). No base URL and no API key are used. A non-2xx answer becomes an
`AusbildungError` naming the status; the CLI forwards every global option except
`--base-url` and `--api-key`.

`obtainKey()` accepts only a value shaped like the published key (`looksLikeApiKey`:
8–64 letters and digits in runs joined by `-`, `_` or `.`, as `infosysbub-absuche`,
and no placeholder word such as `YOUR`/`API-KEY`/`example`). A placeholder, trailing
punctuation (`infosysbub-absuche,`), a flag, a terminal escape, a non-ASCII or
oversized value, or two different keys in the document is an `AusbildungParseError`
that never repeats the value, so `eval "$(… --export)"` can't store a guess.
`ObtainedKey.sourceUrl` names the document the key was read from, after redirects.
The skills check `AUSBILDUNGSSUCHE_API_KEY` without printing it and never echo or
inline a key that came from the environment (it may be a private one).

The script scrapes the key from the upstream
[bundesAPI README](https://github.com/bundesAPI/ausbildungssuche-api); it is a
dev/CI tool only and is not part of the published package.

**Accept negotiation.** The search endpoint serves `application/hal+json` and
**responds `406` to a plain `application/json`**, while the details endpoint
serves `application/json` (and `406`s on HAL). The client therefore picks the
`Accept` header per endpoint; this is asserted by the test suite.

**Redirect safety.** When the API issues a redirect that crosses an origin
boundary (a different scheme, host, or port), the client **drops the credentials**
(`X-API-Key`, `Authorization`, `Cookie`, the base URL's userinfo) for the rest of the
chain, so your key — including a private one passed via `--api-key`/env — is never
forwarded to another host. Same-origin redirects keep the key. See *Credentials per
origin, hop by hop* below.

## Architecture

The repository is an **npm workspace** with two folders: `apps/` holds the programs it
publishes, `packages/` the libraries they are built from.

```
package.json         # private workspace manifest: no version, never packed
apps/cli/            # @maschinenlesbar.org/ausbildungssuche-cli — the published package
  package.json       # its version, bin, files (no workspace package in dependencies)
  src/index.ts       # library entry: re-exports @maschinenlesbar.org/ausbildungssuche-client
  src/cli/           # the CLI (below)
  test/              # CLI tests and every conformance-*.test.ts
packages/client/     # @maschinenlesbar.org/ausbildungssuche-client — private, shipped inside the CLI's tarball
  src/               # the API client (below)
  test/              # tests that only touch the client, + the transport helpers and fixtures (recorded.ts: recorded answers)
apps/mcp/            # @maschinenlesbar.org/ausbildungssuche-mcp — the MCP server, released with the CLI
packages/log/        # the log records (text/jsonl), shared by both apps
tools/image/         # the container images of both apps (build, push, smoke, SBOM)
tools/interop/       # the built MCP server against the official MCP client (own lockfile)
tools/pack/          # prepack/postpack: ship the client (dist/node_modules) and commander in the tarball
tools/bump.mjs       # version bump + commit + tag of every published app (npm run bump)
tools/sbom/          # the CycloneDX SBOM tool, own lockfile (release.yml's sbom job only)
tsconfig.docs.json   # TypeDoc only: the package entry, with the client read from its sources
```

- **The client is its own package** so the MCP app shares it with the CLI. It is
  never published on its own: `apps/cli`'s `prepack` copies it into
  `apps/cli/dist/node_modules/`, where the CLI's imports find it, and the tarball ships it
  as plain files — so npm lists only commander (bundled) as a dependency, never the
  private client. `apps/cli/package.json` therefore doesn't name the client; prepack finds
  it through `apps/cli/tsconfig.json`'s project references. The library
  entry re-exports the client's `"."`, so `import { AusbildungssucheClient } from
  "@maschinenlesbar.org/ausbildungssuche-cli"` is unchanged.
- **The client's exports:** `"."` is the public library surface (`src/index.ts`);
  `"./internal/*"` maps to any module (`…/ausbildungssuche-client/internal/engine`) for what
  the CLI needs beyond that; `"./test/*"` reaches the client's test helpers from the CLI's
  tests (not bundled). Only `"."` is part of the library.
- **Dependencies point one way:** the app depends on the client, the client on nothing
  in the workspace. `obtainKey()` (fetching the published key document), the credentials
  file's store and the lookup of the key are client code, which both apps use; the `obtain-key` and `config` commands are
  the CLI's.
- **The version lives in `apps/cli/package.json`** (and, the same, in `apps/mcp/package.json`).
  The root has none; a plain `npm version` at the root is refused. Release with
  `npm run bump -- <patch|minor|major>`, which bumps every published app together, commits (the
  bare version as the message) and tags `vX.Y.Z`.
- **TypeScript:** `tsconfig.base.json` holds the compiler options; every workspace has a
  `tsconfig.json` (`src/`) and a `tsconfig.test.json` (`test/`), and the root
  `tsconfig.json`/`tsconfig.test.json` reference them, built with `tsc -b`.

The client (`packages/client/src/`) and the CLI (`apps/cli/src/`):

```
packages/client/src/
    types.ts     # AusbildungSearchResult (HAL) + search params
    query.ts     # dependency-free query-string builder
    validate.ts  # input rules (Problem functions) + assertValid, shared by library and CLI
    http.ts      # the Transport interface + default node:http/https transport
    engine.ts    # URL building, retry/backoff, redirects, default headers (auth), decoding, errors
    errors.ts    # AusbildungError / AusbildungApiError / AusbildungNetworkError / AusbildungParseError
    client.ts    # AusbildungssucheClient — search + details over the engine (injects X-API-Key)
    obtain-key.ts # obtainKey(): reads the public key from the document it is published in
    credentials.ts # the credentials file, secret files, helpers, resolveCredentials (internal)
    credentials-spec.ts # this API's credential: name, variable, flag, rule (internal)
    operations.ts # the skills' use cases: findTraining / scanMarket / offerBrief / findOccupations / searchOffers
    index.ts     # the client's public surface (the library entry re-exports it)
apps/cli/src/cli/
    io.ts        # injectable I/O seam (stdout/stderr, readSecret) + injectable env (for AUSBILDUNGSSUCHE_API_KEY) + credentials, the logger and the clock
    log.ts       # the stderr log: records with ts, level, topic; --log-format text|jsonl
    credentials.ts # reading a secret without argv (prompt, stdin), storing one
    limits.ts    # the container's cgroup limits (memory -> response cap, pids)
    shared.ts    # option parsers, global-option resolver (incl. --api-key), JSON renderer
    commands/    # search / details, obtain-key, config
    program.ts   # assembles the commander program from injectable deps
    run.ts       # parses argv -> exit code (no process.exit; testable)
    index.ts     # #! bin shim
```

**Design notes**

- The engine accepts `defaultHeaders` merged into every request — the seam used to inject the `X-API-Key`.
  The CLI surfaces it as `--api-key` (or another source of the key, found by `action()`).
- On a cross-origin redirect the engine strips credential headers (`X-API-Key`/`Authorization`/`Cookie`) so the key never leaks to another host.
- The HTTP layer is a single `Transport` function; the default uses `node:http`/`node:https` and tests inject a mock.
- The CLI is built around injectable `CliDeps`, so the whole program can be driven in-process by tests.

### Library / technical terms

**API client.** [`AusbildungssucheClient`](packages/client/src/client.ts) — the typed
wrapper over the API. Sends the supplied `X-API-Key` (none is bundled) and exposes
`search()` and `details()`. Usable as a library independently of the CLI.

**Request engine.** [`RequestEngine`](packages/client/src/engine.ts) — builds URLs,
serialises queries, applies retry/backoff, follows redirects, decodes JSON and
maps errors. Sits between the client and the transport. `DEFAULT_BASE_URL` is
`https://rest.arbeitsagentur.de`.

**Transport.** A single function `(HttpRequest) => Promise<HttpResponse>`
([`http.ts`](packages/client/src/http.ts)). The default (`nodeHttpTransport`) uses Node's
built-in `http`/`https`; tests inject a mock. This is the only HTTP seam.

**`--base-url` scheme allowlist.** A non-http(s) or malformed base URL
(`file:`, `ftp:`, `notaurl`), and one with surrounding whitespace, inner whitespace
or control characters, a query or a fragment, a backslash (WHATWG ends an http(s) host at it,
a text-based reading does not), or a scheme not followed by exactly `//` and the host
(`http:host`, `http:/host`, `http:///host`, which WHATWG repairs silently), is rejected by one rule
(a scheme is named in the reason only when the value spells `<scheme>://`: `user:pw@host`
parses with the user name, a token perhaps, as its scheme),
`baseUrlProblem` ([`validate.ts`](packages/client/src/validate.ts)), checked on the raw value
(`new URL()` would silently trim it). The `RequestEngine` constructor applies it
through `validateBaseUrl` and throws an `AusbildungValidationError`, so a library
consumer's custom transport never receives a bad base URL; the CLI's `parseBaseUrl`
([`shared.ts`](apps/cli/src/cli/shared.ts)) calls the same rule and makes it a usage error
(exit `2`) before any client is built. Only `undefined` selects `DEFAULT_BASE_URL`.
Requests go to the base URL as WHATWG parses it (`new URL(baseUrl).href`, trailing slashes
stripped): the host lower-cased, a default port dropped, the path percent-encoded where WHATWG
does it; messages show that spelling, and a custom transport receives it. `credentialsIn`
reads a userinfo where WHATWG does: after any slashes and backslashes a special scheme skips
(`http:///u:pw@h`), up to a backslash.
The default transport additionally rejects any non-http(s) URL on every request with
an `AusbildungNetworkError`, and the engine never hands a non-http(s) redirect target
(`file:`, `data:`, `javascript:`) to any transport: such a redirect is not followed
and surfaces as an `AusbildungApiError` naming it. No user-supplied URL ever reaches a
non-http(s) scheme. Userinfo (`https://user:pass@host`) is allowed and redacted
from every message; a `%` in it must start a valid escape (write a literal `%` as
`%25`), since Node decodes the userinfo for the `Authorization` header — anything
else is a usage error (exit `2`) instead of a late network error.

**Secrets in the CLI's output** (`redactionFor` and `withRedactedOutput` in
[`run.ts`](apps/cli/src/cli/run.ts)). Commander echoes a rejected value in its usage error and
names an unknown command or option as typed, so `run()` wraps `deps.io` and builds the
log first. The log replaces the secrets in each record's *message*, before the record
is cut and escaped, and writes it to the raw stderr: the frame (time, level, topic) is
never touched, and a secret with DEL, C1 or bidi characters is matched in its raw form.
The userinfo of every URL
argument (`credentialsIn`, which finds it whether the value parses or not, then
`redactCredentials`) becomes `***@` on stdout and stderr. Only a URL with a scheme
counts (a bare `a:b@c` is a search text, a User-Agent or a file name as often
as a credential), except as the `--base-url` value; it is found anywhere in an argument
(`urlsWithin`, linear: each `://` found with indexOf, at most 64 URLs per argument), not only
at its start, since a text filter is sent trimmed: a padded
`" https://user:pw@host"`, one after a dash or inside a phrase reached the request URL; and
its percent-encoded form with the `@` (`bob%3Apw%40`), as the request URL of an error record
carries it, is replaced too. When an argument carries such a userinfo, the userinfo of every
other URL in what is printed becomes `***` as well (`redactUrlUserinfo` in the client's
`errors.ts`, linear: each `://` found with indexOf, a URL glued onto the one before it
included), a backstop for an echo no exact string matches. The `--api-key` value and
the `AUSBILDUNGSSUCHE_API_KEY` value become `***` on stderr (`redactSecrets`). Not on
stdout, where `obtain-key` prints the key. The forms a server echoes a userinfo back in
are replaced too: the `Basic` value and the decoded `user:password` on stdout and
stderr, the password alone (4 characters or more) on stderr only, since it may well
occur in the data. A userinfo without a password (`https://TOKEN@host`) is a token: the
token is the secret, and its `Basic` value is that of `TOKEN:`. A private key has no fixed shape, so a key
typed without its flag is kept out by not echoing the value at all
(`withoutStrayValues`): `unknown command` shows the value only when it reads like a
command name, `too many arguments` drops the values, `unknown option '--x=…'` drops
what follows `=`, and a numeric option, like the `details` id, shows its rejected value
only when it reads like a number (a stored key typed as the id is learnt only after
parsing, too late for the redaction). `apps/cli/test/conformance-p1-cli-redaction.test.ts` is the shared check (ten
passwords, seven URL shapes, every echo path, plus the key by flag, by environment
and typed without its flag).

A base URL (`--base-url`, and the environment variable where the CLI reads one) is read as
a URL however its scheme is typed (`typedUrlCredentials`): missing (`alice:pw@host`) or
mistyped (`http//alice:pw@host`, the colon left out, whose userinfo is everything between the
first slashes and the last `@`), so commander's echo of a refused one shows no password.

**Charset.** `getJson()` and `obtainKey()` decode a body by the charset its
`Content-Type` declares (UTF-8 when none; `decodeBody`, built on `TextDecoder`), so an
`iso-8859-1` answer keeps its umlauts and a byte order mark added by a proxy does not
break `JSON.parse`. An unknown charset label is an `AusbildungParseError` naming it and
the request (`GET <url>: unsupported response charset "…".`).

**Text is never changed silently.** Bytes that are not valid in the declared (or default
UTF-8) charset (`decodeBody` decodes with a `fatal` TextDecoder first, then lossily and
counts what it replaced) and lone surrogates written as JSON escapes (`"\ud800"`,
`wellFormedEscapes`, one linear pass) become U+FFFD, so the result is well-formed text
that `jq` reads. One bad character never sinks a whole answer: it is not an error, but the
engine option `onWarning(message)` is told the count and the request
(`GET <url>: 2 characters of the answer were not valid text (invalid bytes or a lone
surrogate) and replaced with U+FFFD.`), and the CLI's `action()` logs it as a `WARN`
record of `ausbildungssuche.api`. A throw in the hook is swallowed. `obtainKey()` decodes
the same way; a key that would hold a U+FFFD is refused by `looksLikeApiKey`.

**Rendering** (`renderJson` in [`shared.ts`](apps/cli/src/cli/shared.ts)). An answer that
can't be printed is an `OutputError`, an ERROR record of `ausbildungssuche.output` (exit
`1`) that names the cause, never a stack overflow or "Unexpected error": "The answer is
nested too deeply to pretty-print" (or "to print" with `--compact`), or "The answer is too
large (more than 536870888 characters of JSON) to pretty-print", V8's longest string.
"; try --compact" is added only when the compact form of that very answer prints: it is
probed, not assumed, because that depends on the Node version and the stack.
`--compact` takes V8's fast path (`JSON.stringify(value)`) unless the
answer holds a string or key of 64 Mi characters or more (`holdsHugeString`: iterative,
linear, an array walked by index and an object by `for…in`, nothing allocated per
value), which goes through the gap path (an empty gap, the same text): on
Node 26 the fast path aborts the process on a ~250 MB string from JSON.parse, but it
is also the only path that prints very deep nesting there. The printed JSON then has DEL,
the C1 controls and the bidi controls escaped (`escapeControlChars`; `JSON.stringify`
leaves them raw): it counts them first, refuses a text that escaped would pass V8's
longest string ("The answer is too large to print (N characters once its control
characters are escaped)."), and builds the rest in 64 Ki chunks joined once, so 20 MB of
DEL characters print within a small heap.

**Closed pipes** (`handleOutputErrors` in [`io.ts`](apps/cli/src/cli/io.ts), installed by the
bin shim before `run()`). An EPIPE on stdout (`| head` stopped reading; ENOTCONN when
stdout is a socket, as with a Node parent's piped stdio on macOS) exits `0` quietly; an EPIPE on stderr is ignored, so a failed run keeps its exit code (a usage
error piped through `2>&1 | head -c 5` still exits `2`). Any other stdout write error
is an ERROR record of `ausbildungssuche.output` (`Could not write to stdout: …`, in the
format argv asks for: `processLogger`) and exits `1`; any other stderr write error exits
`1` silently. When stdout is a regular file (`> out.json`), `defaultIO.out` writes it with
`stdoutWriter`: every byte through `writeSync` in a loop (Node's stream ignored a short
count, so a file-size limit or a full disk cut the output with exit `0`), and a failure
(EFBIG, ENOSPC) is emitted as stdout's `error`, so it becomes that ERROR record and exit
`1`. A pipe or a terminal goes through the stream as before.
`apps/cli/test/conformance-p26-output-integrity.test.ts` runs the bin under `ulimit -f`. `apps/cli/test/conformance-p7-pipes-exit-codes.test.ts` runs the built bin.

**Secrets in the library.** The engine keeps the base URL and the default headers
(the `X-API-Key`) in real `#private` fields, so `console.log(client)`,
`util.inspect` and `JSON.stringify` never show them. It scrubs the base URL's
userinfo (raw and percent-decoded), the forms a server echoes it back in (the `Basic`
value, the decoded `user:password`, the password — or, without one, the user name, a
token — alone from 4 characters:
`echoedCredentialForms`, each also percent-encoded as in a URL) and the key from error bodies
and details, transport error text and the `cause` chain (`scrub`, `scrubCause`). A detail is
scrubbed again once decoded, before it is cut: a JSON escape (`\"`, `\u00e4`) hid an echo from
the scrub of the body as sent. `AusbildungApiError.body` stays as sent unless such an escape
hides one; then it is the decoded JSON written again, scrubbed (`scrubBody`). A value the
client quotes from a 2xx answer (a key a shape error names) goes through
`RequestEngine.quoteServerValue`, which scrubs before it quotes and cuts. `obtainKey()`
names a source behind Basic auth as `***@` in its errors and in
`ObtainedKey.sourceUrl`. `apps/cli/test/conformance-p2-library-redaction.test.ts` is the
shared check.

**Default headers / Accept negotiation.** The engine merges `defaultHeaders` into
every request — the seam that injects `X-API-Key`. The `Accept` header is chosen
per endpoint (`application/hal+json` for search, `application/json` for details)
because each endpoint `406`s on the other media type.

**Credentials per origin, hop by hop.** The engine attaches the credentials itself
on every hop — the credential headers (`X-API-Key`, `Authorization`, `Cookie`) and
the base URL's userinfo, sent as `Authorization: Basic` — and never puts userinfo in
the URL a transport sees. They go to the base URL's origin only: a same-origin
redirect (relative or absolute `Location`) keeps them, a redirect to another
scheme, host or port drops them for the rest of the chain (`http:`→`https:` on the
same host included), and `RawResponse.credentialsDropped` /
`AusbildungApiError.credentialsDropped` say so. A `401`/`403` after such a hop names
the redirect instead of blaming the key ("use an https base URL" for http→https,
`credentialsDroppedHint`), and the CLI exits `1` there without its key hint. A
`Location`'s own userinfo is never used. Where a message (or the retry hook) names a
redirect's target or a URL a redirect led to, the `Location` is scrubbed of the base URL's
credentials as sent, before it is resolved (resolving would percent-encode what is left of
them in a new spelling); the request itself goes where the `Location` says.

**Transports must not follow redirects.** `HttpRequest.redirect` is always
`"manual"`: a custom transport returns the 3xx as it came
(`fetch(req.url, { redirect: req.redirect, signal: req.signal, … })`) and reports
the URL that answered in `HttpResponse.url` (fetch's `r.url`). A response whose `url`
is on another origin than the request's is rejected as an `AusbildungNetworkError`
("the transport followed a redirect to …"). The engine can only detect that after
the fact: a transport that ignores `redirect: "manual"` has already sent the
request, `X-API-Key` included (fetch strips only `Authorization` across origins), so
pass `req.redirect` on. `obtainKey()` names the document the key was really read
from (`ObtainedKey.sourceUrl`, also in the CLI's provenance note) when the key
source redirected. `apps/cli/test/conformance-p3-redirect-credentials.test.ts` is the shared
check (two local origins, a fetch transport, a transport-reported final URL, the
http→https hint).

**Plain `http:` gets a warning, not a refusal.** `cleartextProblem(baseUrl, secrets)`
(engine, exported) returns one sentence naming the host (`url.host`, never the userinfo)
and what travels unencrypted — each phrase in `secrets`, plus the base URL's credentials
when it carries userinfo — or `undefined` for `https:`, an unparseable URL and loopback
hosts (`localhost`, `127.0.0.0/8`, `::1`). The CLI's `action()` wrapper (`shared.ts`,
`warnOnCleartext`) passes `"the API key"` when a key is set (flag or env var) and prints
the sentence once per run as a `WARN` record of `ausbildungssuche.http` on stderr, after the options are parsed
and before the first request; `--help`, `--version` and usage errors never get there, and
`obtain-key` (fixed https source, no `--base-url`) never warns.

**Retry / backoff.** Transient `429` (rate limit) and `503` responses, and reset
connections, are retried automatically, up to `maxRetries` / `--max-retries` (`0`..`MAX_RETRIES`, 10). Each retry waits the
linear backoff (`retryDelayMs * attempt`), or the response's `Retry-After`
(delay-seconds or an IMF-fixdate HTTP-date, parsed by the exported
`parseRetryAfter`) when that is longer: a `Retry-After: 0` or a date in the past
never makes a zero-delay burst. A `Retry-After` above `MAX_RETRY_AFTER_MS` (30 s) is
not retried at all: the error surfaces at once and names the requested wait
("retrying sooner won't help"). `apps/cli/test/conformance-p6-retry-policy.test.ts` is the
shared check. `AusbildungApiError`
exposes `isRetryable` (true for `429`/`503`).
Each retry is announced: the engine option `onRetry(event: RetryEvent)` (exported type:
`{ retry` (1-based), `maxRetries`, `delayMs`, `status?` (absent for a reset), `url` (userinfo
redacted) `}`) is called once per retry right before the sleep, never when there is none, and
a throw in it is swallowed. The CLI's `action()` sets it to log one `WARN` record of
`ausbildungssuche.http`, `HTTP 503 from <host>: retry 1 of 3 in 2 s` (`retryMessage`; host only, whole
seconds, ms under 1 s). Tests: `packages/client/test/retry-hook.test.ts`, `apps/cli/test/retry-log.test.ts`.

**maxResponseBytes.** A cap on the response body size in bytes (`0` = unlimited;
default 100 MiB), guarding against unbounded responses. Below the cap, the default
transport joins small chunks as they arrive (every 1024 chunks or 64 KiB), so the memory it
holds follows the bytes, not the number of chunks: two million one-byte chunks (P27) read
within a small heap.

**The transport contract, enforced by the engine.** A custom transport (a `fetch`
wrapper, a test double) gets the same guarantees as the built-in one, because the
engine checks them itself: every call runs under the `timeoutMs` deadline (the
request carries an `AbortSignal` that fires then, with the timeout error as its reason,
which the built-in transport honours and `fetch(url, { signal })` takes; the engine
rejects at the deadline either way; the built-in transport stops with the signal's reason,
and for a signal some other caller aborted (the MCP server's tool call: its deadline, a
cancellation) it says "Request aborted by its caller before it finished", never a timeout
it didn't have), the body it gets back is checked against `maxResponseBytes`
(`sizeLimitMessage` names the option and `--max-response-bytes`), response headers
are read case-insensitively from a plain record, a `Headers` object or a `Map`, the
body may be a Buffer, any `ArrayBuffer` view (a `Uint8Array` from fetch), an
`ArrayBuffer` or a string, and anything a transport throws or returns malformed
becomes an `AusbildungNetworkError` naming the request (CLI exit `6`). Every network
error reads `<METHOD> <url> failed: <reason>` (userinfo never in it): a reset, a timeout
(the transport's or the engine's deadline), the size cap, a refused connection and a
DNS failure alike, with the transport's original error as the `cause`. A connection
reset (`ECONNRESET`, `EPIPE`, `ECONNABORTED`, undici's `UND_ERR_SOCKET`, anywhere in
the `cause` chain; `isTransientNetworkError`) is retried like a `503`, for GET only.
`apps/cli/test/conformance-p5-transport-contract.test.ts` is the shared check.

**Engine option ranges.** The `RequestEngine` constructor (and so
`new AusbildungssucheClient(...)`) throws an `AusbildungValidationError` for a
numeric option that is not an integer in its range: `timeoutMs` `0`..`MAX_TIMEOUT_MS`,
`maxRetries` `0`..`MAX_RETRIES` (10), `maxRedirects` `0`..`MAX_REDIRECTS` (10),
`retryDelayMs` `0`..`MAX_RETRY_AFTER_MS` (30 000), `maxResponseBytes` any
non-negative integer (`intOption`,
`intRangeProblem`). `obtainKey()` builds a `RequestEngine` from the same options,
so the same ranges apply there. A NaN,
negative or fractional value would otherwise silently disable the timeout or the
size cap. The CLI's `--timeout`/`--max-retries` parsers use the same constants.

**RawResponse.** The engine's raw-response shape (`data`/`contentType`/`status`)
— exported for completeness; the offer endpoints return decoded JSON.

**Query builder.** [`buildQueryString`](packages/client/src/query.ts) — a dependency-free
serialiser: omits `undefined`/`null`, repeats keys for arrays, renders booleans
as `true`/`false`, dates as ISO-8601, and encodes spaces as `%20` (not `+`).

**CliDeps / CliIO.** The dependency-injection seam for the CLI
([`io.ts`](apps/cli/src/cli/io.ts)): a client factory plus an I/O object (`out`/`err`) and
an injectable `env` (for `AUSBILDUNGSSUCHE_API_KEY`), and an optional `credentials`
store (set only by `defaultDeps`). Lets the whole CLI run in
tests with a mocked client and captured output — no subprocess.

**Input validation.** [`validate.ts`](packages/client/src/validate.ts) — the library owns
every rule about what a request may contain. A rule is a pure, exported
`…Problem(value)` function that returns the reason a value is invalid (or
`undefined`); `assertValid(name, value, problem)` turns a reason into an
`AusbildungValidationError` with the message `Invalid <name>: <reason>`. Client
methods check their input before any request, and a method that returns a promise
rejects rather than throwing synchronously. The CLI's value-parsers call the same
functions, and `run.ts` maps an `AusbildungValidationError` to exit `2`
(an `ERROR` record of `ausbildungssuche.cli`), so CLI and library accept and reject the same inputs.

**Error types.** [`errors.ts`](packages/client/src/errors.ts): `AusbildungApiError`
(non-2xx, carries `status`/`detail`), `AusbildungNetworkError` (transport
failure/timeout), `AusbildungParseError` (bad JSON), `AusbildungValidationError`
(invalid argument, e.g. an empty id — no request made), all extending
`AusbildungError`.

## Testing

```bash
npm test          # builds, then runs `node --test` over each workspace's dist/test
npm run coverage  # the same tests in one run, with a coverage report
node --test apps/cli/dist/test/cli.test.js   # one file, after a build
```

The client's tests are in `packages/client/test/` (`query`, `http`, `engine`, `client`,
`retry-hook`, `types`), everything that drives the CLI is in `apps/cli/test/`.

- **`query.test.ts`** — query-string serialisation.
- **`http.test.ts`** — the default transport against a real loopback `http.createServer`.
- **`engine.test.ts`** — URL building, JSON decoding, error mapping, 429/503 retry, redirect following + `maxRedirects`, cross-origin credential stripping, network-error propagation, `maxResponseBytes=0` — mocked transport.
- **`client.test.ts`** — the X-API-Key header, the `Accept: application/hal+json` override, search params and the details path — mocked transport.
- **`cli.test.ts`** — command parsing, `--api-key` override, env-var precedence, 401/403/404/406 exit codes — mocked client.
- **`config.test.ts`** — `config set/get/unset/list`, the credentials file (mode, path, links, bad JSON), key precedence flag > env > file — temporary directories, never the real home.
- **`log.test.ts`** — the record helpers of `apps/cli/src/cli/log.ts` on their own
  (`escapeForRecord`, `formatLogRecord`); the CLI-level checks are P23's.
- **`validate.test.ts`** — `assertValid`, the exit-2 mapping of `AusbildungValidationError`, and the CLI ↔ library parity tests. `parity()` in `apps/cli/test/helpers.ts` runs one input through `run()` and through the library on one recording mock transport; a parity test asserts both reject without a request, or both send the identical request.
- **`conformance-p*.test.ts`** — the checks shared across the `*-cli` repos (fix plan of
  2026-10-06; only the adapter block at the top is this repo's): P1 CLI redaction, P2
  library redaction, P3 credentials across redirects, P4/P19 configuration validation, P5
  the transport contract, P6 retry policy, P7 pipes and exit codes (runs the built bin),
  P8/P9/P13 charset, 2xx shapes and error classes, P10 strict filters, P20 the stderr
  warning for a plain-`http:` base URL (its env-variable case is skipped: the base URL
  has no environment variable), P21 the README's relative links (README.md ships to
  npmjs.com, so a link to a document the `files` allowlist leaves out must be an absolute
  GitHub URL), P23 the log records on stderr and `--log-format`, P24 one corpus of tricky
  inputs through every text filter (`--sw`, the `--orte` name), every token (the `details`
  id, `--uk`, `--bart`) and every list (`--ids`, `--re`, `--bt`; the corpus's tokens mapped
  to real codes), refusals shown escaped, P25 a
  number a double can't carry, an empty answer and an answer error naming the request, P27
  big and odd answers (8 M numbers with `--compact` and 20 MB of DEL characters under a
  small heap, a text past V8's longest string once escaped, invalid text replaced with
  U+FFFD and a WARN), P26 only its stdout case (stdout redirected to a file and cut short
is exit 1 with an ERROR record; this CLI has no `-o`), P28 hostile error answers (number
  scan and server-text cleaning linear and memory-bounded, the bin under a small heap;
  credentials scrubbed from decoded error text, from a key a shape error quotes and from a
  redirect's Location, followed or not), P29 base-URL credentials (a token userinfo scrubbed,
  a backslash or a repaired scheme refused, requests to the parsed host, linear stdout
  redaction, glued URLs), P30 output links (all skipped: no `-o`; stand-ins in its adapter),
  P31 the release pipeline (release.yml and `tools/sbom/` read as text),
  P33 the credentials file and the other sources of the key (which one a run sends; `config`
  never takes or repeats a value from argv; a refused file; no secret in a record or in `--help`;
  helpers, fake ones only). Mock fixtures answer
  in the API's real shapes (`okResponse` in `packages/client/test/helpers.ts`), because the client rejects
  any other 2xx body.

## Continuous integration

GitHub Actions workflows under `.github/workflows/`:

- **ci.yml** — type-check, build and test on Node 22/24/26 for every push and PR; then pack each
  published app (the CLI and the MCP server), check the pack left nothing behind, install it
  globally with the registry out of reach and run its bins; its `interop` job runs the MCP server
  against the official client.
- **images.yml** — builds, smoke-tests and scans both container images on every push and weekly
  (see [Container image](#container-image)).
- **release.yml** — on a `v*` tag (made by `npm run bump`), three jobs. **pack**
  (`contents: read`): verify the tag matches `apps/cli/package.json`, write the changelog,
  test, `npm pack --workspace apps/cli`; the tarball's and the notes' sha256 are job outputs.
  **sbom** (`contents: read`): the two CycloneDX SBOMs (scoped to the `apps/cli` workspace)
  from the lockfile-pinned `tools/sbom/` (`npm ci --ignore-scripts --prefix tools/sbom`, run
  from its `node_modules/.bin`, never `npx`). **release**, the only job with
  `contents: write`, downloads both artifacts, checks them against the pack job's digests and
  creates the GitHub Release with `gh`, so no third-party code runs where the tarball is
  built or where the write token is. To update the tool, change its version in
  `tools/sbom/package.json` and run `npm install --package-lock-only --ignore-scripts` there;
  don't chain its install into an npm script (the `tools/docs` rule). The release also carries
  both apps' tarballs, both image archives, their SBOMs, `SHA256SUMS` and signed provenance (P32
  checks the image pipeline).
- **publish.yml** — manual dispatch from the release tag (`gh workflow run publish.yml --ref vX.Y.Z`; the version is the tag's): publishes the release's own files, each checked first against the immutable release and the provenance `release.yml` signed: both tarballs to npm via OIDC **Trusted Publishing** (no stored `NPM_TOKEN`) with provenance, and both images to ghcr.io.
- **docs.yml** — build the project website (`site/`, English and German) with the TypeDoc API docs
  under `/api/`, and deploy both to GitHub Pages on each `v*` tag.
  TypeDoc runs from the isolated, lockfile-pinned `tools/docs/` toolchain because it
  needs the TypeScript 6 compiler API, which TypeScript 7 no longer ships; locally,
  run `npm ci --prefix tools/docs` once before `npm run docs`.

## MCP server (apps/mcp)

`apps/mcp` is the second published app, `@maschinenlesbar.org/ausbildungssuche-mcp` (bin
`ausbildungssuche-mcp`), released in lockstep with the CLI: `npm run bump` bumps every published
app under `apps/` together, one version, one tag. Its npm README is the root `MCP.md` (prepack
packs `<APP>.md` for an app that has one).

**The API key.** The kit's credentials hook (`apps/mcp/src/mcp/credentials.ts`) asks `api.ts`'s
`findCredentials` once, at the first tool call that needs the client, and builds the client with
what it returns. `findCredentials` takes the key as the CLI does, through the client's
`resolveCredentials` (`AUSBILDUNGSSUCHE_API_KEY` or its `_FILE`, a systemd credential, and, only when
the server runs from its bin, never in a test, the credentials file), else the published key through the client's `obtainKey` (as `ausbildungssuche obtain-key`), over
the server's limited transport and inside the call's deadline. A key that cannot
be used is the call's error naming its source, never skipped. A lookup that fails is tried again at the next call. Not at start: the handshake,
the tool list, the image's smoke test and the tests that start the bin need neither the network
nor a credentials file. One INFO record of `ausbildungssuche-mcp.config` names the source, never
the key; every form of the key is a secret from then on, replaced with `***` in every record the
server logs (`redactingLog`), every result (`Secrets.redactAll`) and every error message
(`Secrets` in the kit's `credentials.ts`: a value under 16 characters only as a whole occurrence,
not inside a run of letters and digits of any script, as the client's `redactSecrets` does; a
longer one wherever it stands). The
server has no option for the key (argv shows in `ps`), and HTTP needs no authentication for a
public key. A 401/403 is a tool error that says what the gateway's bare 403 can mean and what to
check (`withKeyHint` in `tools.ts`).

| Module | Role |
|---|---|
| `packages/client/src/operations.ts` | The skills' use cases as library functions, with their traps built in. `prepareSearch` checks the filters before any request and turns them into the API's: occupation ids (never the ignored keyword `sw`), a place as `Name_lon_lat` with the longitude first (coordinates given the other way round for Germany are swapped back, `place.swapped` and a note), a radius of 10, 25 (default), 50 or 100 km and only with a place, Bundesländer by name, code or 2-letter abbreviation as the API's codes (`regionCode`), the training type by name (`bart`), the Bildungsgutschein filter. `findOccupations`: the occupation ids for a word from the first pages of a search in the scope (name matches, then search-word matches, how many sampled offers carry each; dkzId 0 only named in `withoutId`). Resolving a word (`findTraining`, `scanMarket`): one candidate, or the only one with the word as a whole part of its name, is used; several are `ambiguous`; without a training type the sample is of apprenticeships first, then of every offer. `findTraining`: up to `maxPages` pages of 20, the runs of one offer (`angebot.id`) merged (the nearest or earliest kept, `moreRuns`, `otherTowns`), sorted by distance with a place, else by start (rolling = now, none last), `complete` when every match was read. `scanMarket`: one size-1 request per cell (16 Bundesländer or those given, 3 training types, offer types 0-3, funding) and the total, up to 4 at a time, a count of 10000 marked `capped` and given no share, optionally the Bildungsgutschein-eligible count and a provider tally. `offerBrief`: the details array's first record as a briefing: HTML as plain lines (`htmlToText`), dates in Europe/Berlin (`berlinDate`), the venue (not the provider's office), the cost stated honestly ("not stated", "listed as 0 EUR"), a 404 `empty`. `searchOffers`: a slice (offset, limit) read in pages of 20. Public API of both packages. |
| `packages/log` | The log records (text/jsonl), shared by both apps; `createLogger({ program })`. |
| `src/mcp/tools.ts` | This repo's: the five tools (flat input schemas with limits, no root combinators; one object output schema each; descriptions under 2000 characters; `source` a path, or made from the arguments, the API base and the tool's answer), the instructions, the licence (the BA's terms and a link: not open data), the hints the server's messages give, `withKeyHint`. |
| `src/mcp/api.ts` | This repo's: how the kit reaches the client (`AusbildungssucheClient` as `Client`, `AusbildungError` as `ClientError`, `AusbildungNetworkError` as `NetworkError`, `apiBase` with the service path `/infosysbub/absuche`) and `findCredentials` (the key, above). This client is built without a key, so it exports no `CHECK_CLIENT_OPTIONS`: `config.ts` builds one at start to check `--base-url` and `--user-agent`, so a value the client's constructor refuses is a usage error (exit 2), never a crash. |
| `src/mcp/credentials.ts`, `auth.ts` | The kit's credentials hook: `findCredentials` read from `api.ts` when it exports one, `Secrets` (the values never shown), `redactingLog`; the HTTP bearer token of `--auth-token-file` (read once at start: no link, owned by the server's user, mode 600, one token of at least 32 characters, a regular file opened non-blocking, so a FIFO is refused at once instead of blocking the start). |
| `src/mcp/server.ts` | The McpServer factory (the client built at once, or at the first call once the credentials are found), the tool types, `callTool`: deadline (`--call-timeout`, after which a tool has a moment to answer with the part it has read) plus the client's cancellation, cleaned (a text over 2000 characters cut with a mark and `truncated`; a tool that passes long text on purpose allows more with `maxFieldLength`), redacted and fitted answers, `source` naming another origin a redirect fetched the answer from (the limiter notes each hop of the client, which follows redirects), failures as `isError` results (an upstream answer over the 16 MiB read limit says that narrower options don't help, not the result cap's `SIZE_HINT`). |
| `src/mcp/result.ts` | `cleanStrings` (control, bidi, zero-width, tag and other invisible characters dropped in values and keys, an emoji's joiners kept), `fitResult` (answers fitted under `--max-result-chars`: the page's entries dropped first, then long texts cut further, then other lists' entries, which `reason` names; `nextOffset` only for a page that lost entries; a list keeps its first entry, `notes` stay whole, and so do the lists or objects a tool names in `keepWhole` (a snapshot or a dictionary, of which a part would be wrong data; not the page); a tool error when that is not enough, naming the kept ones). |
| `src/mcp/limiter.ts` | One per process around the upstream transport: 2 in flight, 120 a minute, a pause of at most 30 s on 429 for the origin that sent it, a bounded queue; a request they would hold past its deadline refused at once. |
| `src/mcp/http.ts` | node:http adapter for the SDK's `createMcpHandler`: POST /mcp, /healthz, Host and Origin checks (the SDK does neither) and CORS for an allowed origin, 1 MiB body, 8 requests at once, timeouts. |
| `src/mcp/stdio.ts` | stdio that answers the requests it has read when stdin ends, and a line that isn't JSON-RPC with an error (-32700, -32600) and a WARN record. |
| `src/mcp/config.ts`, `run.ts`, `index.ts` | Options (`node:util` parseArgs), argv -> exit code, the bin (console into log records, SIGINT/SIGTERM, stdin's end; the environment and the credentials file for the key, from here only). |

The protocol is the SDK's: `@modelcontextprotocol/server` 2.5.0, bundled with its core, zod and `@opentelemetry/api` (telemetry stays off)
(prepack). It serves the 2026-07-28 revision and the 2025 handshake (2025-11-25, 2025-06-18)
statelessly, on stdio (`serveStdio`) and HTTP. The SDK bundles AJV 8.18 into its own code to
validate tool arguments against the input schemas; an SBOM doesn't list that copy.

**The kit.** Everything in `apps/mcp` but `tools.ts`, `api.ts`, `test/helpers.ts`,
`test/tools.test.ts` and the conformance tests' adapter blocks, plus `packages/log`,
`apps/cli/src/cli/limits.ts`, `tools/image/` (but `smoke.json`), `tools/interop/` (but
`interop.json`), `tools/bump.mjs`, `tools/pack/` and the workflows `ci.yml`, `images.yml`,
`release.yml` and `publish.yml`, is the kit of `create-cli-template` (in the api-cli workspace),
the same in every repository with an MCP server: a fix lands there first and comes here with
`npm run sync-kit -- ../ausbildungssuche-cli` (run in create-cli-template; `--check` lists the drift).

Tests (`apps/mcp/test`) run in-process over the SDK's InMemoryTransport with raw JSON-RPC (the
kit's `harness.ts`, which gives every server `helpers.ts`'s `TEST_ENV`, a test key, unless a test
passes its own environment: no test reads a credentials file or obtains a key over the network).
The rules every server follows are the shared conformance tests `conformance-m1-…` to
`conformance-m12-…`, each with an adapter block naming this repo's calls and mock answers (M12:
the HTTP bearer token of `--auth-token-file`, `auth.ts`, optional here: the key is public, so
`api.ts` doesn't export `HTTP_NEEDS_AUTH_TOKEN`); M11
covers the key: nothing looked up before the first call, the environment's key sent with one
INFO record, the key never in a record, a result or an error even when the upstream echoes it,
the published key obtained once and tried again after a failure. `tools.test.ts` holds this
server's own. The mock (`ausbildungApi` in `helpers.ts`) answers the search and the details paths
with the client's `test/recorded.ts`: the three pages of Pflegeassistent/in (dkzId 135349) around
Köln within 25 km (41 runs of 6 offers), the first page of apprenticeships in NRW (the occupation
sample) and the details of one offer, recorded on 2026-11-20 with the synonym lists cut, long HTML
cut in the search answers and placeholders for the named contacts; the operation tests
(`packages/client/test/operations.test.ts`) add the traps' variants (swapped coordinates, a
radius the API refuses, Bundesland names, an ambiguous word, dkzId 0, a capped count, rolling
starts, a cost not stated or 0, a gone offer, a slice across a page border). `tools/interop/`
checks the built server against the official client 2.5.0 (stdio and HTTP; legacy, auto and
pinned 2026-07-28) in ci.yml's `interop` job, with its own lockfile; `interop.json` gives both
servers a test key (`env`), answers every search with the same three offers and one offer's
details.

## Container image

`tools/image/` builds both apps' images (Dockerfile targets `cli` and `mcp`) from their release
tarballs (`npm pack` output), never from source: `ADD` unpacks it onto distroless Node 24 (Debian
13, `nonroot`, uid 65532), so the image holds exactly the files npm users get. The base,
BuildKit, the test registry, skopeo (local runs only), syft and grype are pinned in `pins.json`;
bump them in the deps round. A Node or Debian security fix reaches the image only through a new
base digest, so it means a patch release.

| Script | What it does |
|---|---|
| `build.mjs` | Multi-arch OCI archive (amd64, arm64), reproducible: no provenance or SBOM attestation, timestamps from `SOURCE_DATE_EPOCH` (default: the HEAD commit's time). Two builds give the same index digest; compare index digests, not files. |
| `push.mjs` | Copies the archive to a registry with skopeo (`--all --preserve-digests`) and checks the digest the registry serves. Used for the local test registry and for ghcr.io. |
| `smoke.mjs` | First checks the image as it ships: its configured user, and the process's uid and gid without `--user`, must be 65532 (the Dockerfile's own `USER 65532:65532`, which holds even on a base without that user). Then runs it read-only, without capabilities, as an arbitrary uid: `--version`, `--help`, a network error (exit 6, one ERROR record), one request to a mock upstream (`smoke.json`: `search --ids 135349 --size 1` against a recorded offer; the mock asks for no key, so none is sent), and `docker stop`, which must end a waiting call with 143 in under 5 s. The MCP image's checks make no tool call, so the server looks up no key. |
| `sbom.mjs` | One CycloneDX SBOM per platform with syft, and with `--gate true` grype over them: a fixable high or critical finding fails. Accepted findings go into `.grype.yaml` with a reason. CI only. |

Locally (colima; the scripts never read your docker config, so no credential helper is asked;
on macOS port 5000 is often taken by the AirPlay receiver, hence 5055):

```bash
export DOCKER_HOST=unix://$HOME/.colima/default/docker.sock
npm pack --workspace apps/cli --pack-destination dist-artifacts
node tools/image/build.mjs --app cli --tarball dist-artifacts/<tarball>.tgz --out dist-artifacts/cli.oci.tar
docker run -d -p 127.0.0.1:5055:5000 <registry pin from pins.json>
node tools/image/push.mjs --archive dist-artifacts/cli.oci.tar --to 127.0.0.1:5055/ausbildungssuche-cli:dev
node tools/image/smoke.mjs --app cli --image 127.0.0.1:5055/ausbildungssuche-cli@<index digest>
```

In CI: `images.yml` does all of it on every push and weekly, with the arm64 image smoke-tested on
an arm64 runner and the vulnerability gate. In `release.yml` the job `image` builds from the
checked tarball and records the archive's digest, `image-sbom` makes the SBOMs (no gate: the
scanner's database changes daily), `attest` signs build provenance for the tarball, the archive
and the image index, and the release attaches the archive, the image SBOMs and `SHA256SUMS`.

## Website

The project website — <https://maschinenlesbar.org/ausbildungssuche-cli/> in English
and <https://maschinenlesbar.org/ausbildungssuche-cli/de/> in German — is built from
`site/` with [Jekyll](https://jekyllrb.com/), [banira](https://sebs.github.io/banira/) web
components and [Fylgja](https://fylgja.dev/) CSS, and deployed by `docs.yml` together with the
TypeDoc API reference under `/api/`. Its content comes from this repository: the README intro
and quick start, the command tree of the built CLI (`site/scripts/cli-reference.mjs`),
`Usage.md`, `GLOSSARY.md` and its German version `GLOSSARY.de.md`, the skills, and the skill
examples in `EXAMPLE.md` and `EXAMPLE.de.md`. The only repo-specific files are
`site/_config.yml` (which also says where the published manifest and the built program are:
`manifest: apps/cli/package.json`, `program: apps/cli/dist/src/cli/program.js`) and
`site/_data/project.yml` (the German intro and the access requirements);
the rest of `site/` is identical in every maschinenlesbar.org CLI. Its originals are in
`kit/` of the organisation website's repository (`maschinenlesbar-org.github.io`): change
them there and copy them into every CLI with `node kit/sync.mjs`. `site/kit.json` holds the
kit's version and the checksums; the site build stops if a shared file was edited here. When
the README intro changes, update the German intro in `site/_data/project.yml`.

The build also writes `sitemap.xml`: every page in both languages, and `/api/`. Crawlers
find it through `robots.txt` at the root of maschinenlesbar.org, which only the
organisation website can serve; its `site/_data/sites.yml` lists every site's sitemap, so a
new CLI gets a line there.

Every page carries a description and Open Graph tags for link previews, and the home
pages schema.org JSON-LD (`SoftwareApplication`); the preview image and the icons are the
organisation website's. `site/404.html` is this site's not-found page, in both languages.

```bash
npm run build                        # the CLI, for the command reference
cd site && npm ci && bundle install  # once (Node >= 22.12, Ruby 3.4, Bundler)
npm run serve                        # http://127.0.0.1:4000/ausbildungssuche-cli/
```

## License

Licensed under **[AGPL-3.0-or-later](LICENSE)** — see
**[LICENSING.md](LICENSING.md)**. This project does **not** accept external code
contributions; see **[CONTRIBUTING.md](CONTRIBUTING.md)**.

## The log on stderr

Every diagnostic line on stderr is a log record (`apps/cli/src/cli/log.ts`): a timestamp, a level
(`ERROR`, `WARN`, `INFO`) and a topic, `ausbildungssuche.<area>`. `--log-format text` (the
default) writes it log4j style, `<ISO 8601 UTC> <LEVEL padded to 5> [<topic>] <message>`;
`--log-format jsonl` writes one JSON object per line with exactly `ts`, `level`, `topic`
and `msg`. A record is always one line: `formatLogRecord` runs `escapeForRecord` over
the message (text) or the whole JSON object (jsonl), which writes CR and LF as `\r`/`\n`,
every other C0 control but TAB, DEL and C1 as `\u00XX`, and U+2028, U+2029 and the bidi
controls as `\uXXXX`, so no text that reaches a record, by whatever path, can split it,
forge another one or steer the terminal. Before that a lone surrogate (half a
character, which jq rejects, stopping the whole stream) becomes U+FFFD (`toWellFormed`),
and a message longer than `MAX_RECORD_MESSAGE` (4000 characters, exported) is cut at a
code point and ends in `… (N more characters)`. The areas are `cli` (usage errors, commander's messages, unexpected errors),
`api` (the API's answers: an error status, the hints after it and the "no offers
matched" note, as `INFO`, a malformed answer, an `AusbildungParseError`: bad JSON,
the wrong shape, an unknown charset, and text replaced with U+FFFD, as `WARN`), `http` (network errors and the size-cap hint, the cleartext warning), `config`,
`obtain-key` and `output` (a failed write to stdout, an answer too deeply nested or too
large to print). Code logs through `logOf(deps)` and never writes diagnostics with
`io.err` directly. `run()` builds the logger from argv before commander parses it
(`logFormatFromArgv`: the first `--log-format`, the value of one of the program's own value
options skipped, used only for the records of a parse error; a `preAction` hook then sets the
format commander parsed, so `--user-agent --log-format=jsonl` logs text), so
commander's own usage errors are records too: its `error: …` an ERROR of `cli` (a
`(Did you mean …?)` line joined to it), the help it shows after one an INFO record per
line, and a command group run without its subcommand (or the program with global
options only) an ERROR "missing command: `ausbildungssuche config <subcommand>`" before
that help, so every failed run has an ERROR record (`writeCommanderErr`). The log is
built with the run's redaction
(`withRedactedOutput`), which replaces a secret in the message only, before it is
escaped: the frame is never touched, and a secret is kept out of the log in either format.
Node's own process warnings (`NODE_TLS_REJECT_UNAUTHORIZED=0`) are WARN records of
`ausbildungssuche.cli` too: the bin shim installs `installWarningLog`, which removes
Node's default `warning` listener and logs `(node) <name>: <message>` through
`processLogger(argv)`. In `defaultDeps` a record waits for stdout (`stderrAfterStdout`):
it is held while stdout has a backlog and written, in order, once it is gone, so with
`2>&1 |` and a slow reader it never lands inside the data. `CliDeps.now` makes the timestamps
testable. stdout carries data only. One thing on stderr is not a record: the no-echo
prompt of `config set` (`readSecret`), which is interaction, not a diagnostic. What
happens outside `run()`, in the bin shim (a failed write to stdout), is logged through
`processLogger(argv)`, in the same format and with the same redaction. Conformance test P23 checks all of this, and
its body is shared across the *-cli repos.
