import { test } from "node:test";
import assert from "node:assert/strict";
import { redactionFor, run } from "../src/cli/run.js";
import { renderJson } from "../src/cli/shared.js";
import { AusbildungssucheClient } from "@maschinenlesbar.org/ausbildungssuche-client/internal/client";
import type { CliDeps } from "../src/cli/io.js";
import type { HttpRequest, HttpResponse } from "@maschinenlesbar.org/ausbildungssuche-client/internal/http";
import { makeMockTransport, jsonResponse, okResponse, untimed } from "./helpers.js";
import { credentialsIn } from "@maschinenlesbar.org/ausbildungssuche-client/internal/errors";

const SERVICE = "/infosysbub/absuche";

function makeCli(
  responder: (req: HttpRequest) => HttpResponse,
  env: Record<string, string | undefined> = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const mt = makeMockTransport(responder);

  const deps: CliDeps = {
    io: {
      out: (s) => out.push(s),
      err: (s) => err.push(s),
    },
    createClient: (opts) => new AusbildungssucheClient({ ...opts, transport: mt.transport }),
    env,
  };
  return { deps, out, err, mt };
}

test("search builds the query and sends no key when none is configured", async () => {
  const cli = makeCli(okResponse);
  const code = await run(["search", "--sw", "Informatik", "--size", "5"], cli.deps);
  assert.equal(code, 0);
  const req = cli.mt.last();
  // No key is bundled: without --api-key/env the header is omitted.
  assert.equal(req.headers?.["X-API-Key"], undefined);
  assert.equal(new URL(req.url).pathname, `${SERVICE}/pc/v1/ausbildungsangebot`);
});

test("--api-key overrides the header", async () => {
  const cli = makeCli(okResponse);
  await run(["--api-key", "custom", "search", "--sw", "x"], cli.deps);
  assert.equal(cli.mt.last().headers?.["X-API-Key"], "custom");
});

test("details builds the per-id path", async () => {
  const cli = makeCli(okResponse);
  await run(["details", "365241044"], cli.deps);
  assert.equal(
    new URL(cli.mt.last().url).pathname,
    `${SERVICE}/pc/v1/ausbildungsangebot/365241044`,
  );
});

test("DEL and C1 control characters in server data are escaped in the JSON output", async () => {
  const controls = String.fromCharCode(0x7f, 0x85, 0x9b) + "2J";
  const served = [{ id: 12345, titel: `Koch${controls}`, beruf: String.fromCharCode(0x1b) + "[31m" }];
  for (const format of [[], ["--compact"]]) {
    const cli = makeCli(() => jsonResponse(served));
    assert.equal(await run([...format, "details", "12345"], cli.deps), 0);
    const text = cli.out.join("\n");
    const raw = [...text].filter((c) =>
      c.charCodeAt(0) < 0x20 ? c !== "\n" : c.charCodeAt(0) >= 0x7f && c.charCodeAt(0) <= 0x9f,
    );
    assert.deepEqual(raw, [], format.join(" "));
    assert.match(text, /Koch\\u007f\\u0085\\u009b2J/);
    assert.deepEqual(JSON.parse(text), served);
  }
});

test("--timeout accepts up to the largest timer Node supports", async () => {
  const cli = makeCli(okResponse);
  assert.equal(await run(["--timeout", "2147483647", "details", "12345"], cli.deps), 0);
  assert.equal(cli.mt.last().timeoutMs, 2_147_483_647);

  const over = makeCli(okResponse);
  assert.equal(await run(["--timeout", "2147483648", "details", "12345"], over.deps), 2);
  assert.equal(over.mt.calls.length, 0);
  assert.match(over.err.join("\n"), /between 0 and 2147483647/);
});

test("a 404 from the API maps to exit code 4", async () => {
  const cli = makeCli(() => jsonResponse({}, 404));
  const code = await run(["details", "999"], cli.deps);
  assert.equal(code, 4);
});

test("a 401 maps to exit code 3 with an auth hint", async () => {
  const cli = makeCli(() => jsonResponse({}, 401));
  const code = await run(["--api-key", "some-key-1", "search", "--sw", "x"], cli.deps);
  assert.equal(code, 3);
  assert.ok(cli.err.some((line) => line.includes("X-API-Key")));
});

test("a 401/403 without any key says no key was set and points at obtain-key", async () => {
  for (const status of [401, 403]) {
    const cli = makeCli(() => jsonResponse({}, status));
    assert.equal(await run(["search", "--sw", "x"], cli.deps), 3);
    assert.match(untimed(cli.err.join("\n")), /^INFO  \[ausbildungssuche\.api\] no API key was set.*obtain-key/m);
  }
  const withEnv = makeCli(() => jsonResponse({}, 403), { AUSBILDUNGSSUCHE_API_KEY: "env-key-1" });
  await run(["search", "--sw", "x"], withEnv.deps);
  assert.doesNotMatch(withEnv.err.join("\n"), /no API key was set/);
});

test("a 403 maps to exit code 3", async () => {
  const cli = makeCli(() => jsonResponse({}, 403));
  assert.equal(await run(["search", "--sw", "x"], cli.deps), 3);
});

test("a 406 maps to exit code 5 with an Accept hint", async () => {
  const cli = makeCli(() => jsonResponse({}, 406));
  const code = await run(["search", "--sw", "x"], cli.deps);
  assert.equal(code, 5);
  assert.ok(cli.err.some((line) => line.includes("Accept")));
});

test("AUSBILDUNGSSUCHE_API_KEY env var supplies the key when no --api-key", async () => {
  const cli = makeCli(okResponse, { AUSBILDUNGSSUCHE_API_KEY: "env-key" });
  await run(["search", "--sw", "x"], cli.deps);
  assert.equal(cli.mt.last().headers?.["X-API-Key"], "env-key");
});

test("--api-key overrides the env var (CLI flag > env > none)", async () => {
  const cli = makeCli(okResponse, { AUSBILDUNGSSUCHE_API_KEY: "env-key" });
  await run(["--api-key", "flag-key", "search", "--sw", "x"], cli.deps);
  assert.equal(cli.mt.last().headers?.["X-API-Key"], "flag-key");
});

test("no X-API-Key is sent when neither flag nor env is set (no bundled default)", async () => {
  const cli = makeCli(okResponse);
  await run(["search", "--sw", "x"], cli.deps);
  assert.equal(cli.mt.last().headers?.["X-API-Key"], undefined);
});

test("--help does not leak the env API key (commander default disclosure)", async () => {
  // Regression for AUS-001: seeding the env key as the commander option DEFAULT
  // made --help render it verbatim. The env is set here, so if the key were
  // still the option default it would appear in the captured help text.
  const secret = "SUPER-SECRET-KEY-123";
  const cli = makeCli(okResponse, { AUSBILDUNGSSUCHE_API_KEY: secret });
  const code = await run(["--help"], cli.deps);
  assert.equal(code, 0);
  const printed = [...cli.out, ...cli.err].join("\n");
  assert.ok(printed.length > 0, "help output should not be empty");
  assert.ok(!printed.includes(secret), "the API key must not appear in --help output");
});

// A blank filter, query or id (often an unset shell variable) must be a usage
// error at parse time: otherwise it is sent as an empty parameter (`sw=`) and
// the command silently runs unfiltered and exits 0.
const blankCases: Array<[string, string[]]> = [
  ["--sw", ["search", "--sw", ""]],
  ["--sw (whitespace)", ["search", "--sw", "   "]],
  ["--orte", ["search", "--orte", ""]],
  ["--re", ["search", "--re", ""]],
  ["--uk", ["search", "--uk", ""]],
  ["--ids", ["search", "--ids", ""]],
  ["--bart", ["search", "--bart", ""]],
  ["--bt", ["search", "--bt", ""]],
  ["details <id>", ["details", ""]],
  ["details <id> (whitespace)", ["details", " \t "]],
];

for (const [name, argv] of blankCases) {
  test(`a blank ${name} is rejected before any request`, async () => {
    const cli = makeCli(okResponse);
    const code = await run(["--api-key", "dummy", ...argv], cli.deps);
    assert.notEqual(code, 0);
    assert.equal(cli.mt.calls.length, 0, "no request may be sent");
    assert.match(cli.err.join("\n"), /non-empty/);
  });
}

// A non-http(s) or malformed --base-url is a usage error at parse time: it must
// not reach the transport (an injected custom transport does no scheme check).
for (const bad of ["file:///etc/passwd", "ftp://example.org", "notaurl"]) {
  test(`--base-url ${bad} is rejected before any request`, async () => {
    const cli = makeCli(okResponse);
    const code = await run(
      ["--api-key", "dummy", "--base-url", bad, "search", "--sw", "x"],
      cli.deps,
    );
    assert.notEqual(code, 0);
    assert.equal(cli.mt.calls.length, 0, "no request may be sent");
    assert.match(cli.err.join("\n"), /--base-url/);
  });
}

test("--max-retries is bounded to 0..10", async () => {
  for (const [value, ok] of [["0", true], ["10", true], ["11", false], ["1000000", false]] as const) {
    const cli = makeCli(okResponse);
    const code = await run(["--max-retries", value, "details", "12345"], cli.deps);
    assert.equal(code, ok ? 0 : 2, value);
    if (!ok) assert.match(cli.err.join("\n"), /between 0 and 10/);
  }
});

for (const id of ["..", ".", "%2e%2e", ".%2e"]) {
  test(`details ${id} exits 2 without a request instead of walking up the path`, async () => {
    const cli = makeCli(okResponse);
    assert.equal(await run(["details", "--", id], cli.deps), 2);
    assert.equal(cli.mt.calls.length, 0, "no request may be sent");
  });
}

test("--uk with a km radius but no --orte is a usage error, before any request", async () => {
  const cli = makeCli(okResponse);
  assert.equal(await run(["search", "--ids", "9162", "--uk", "10"], cli.deps), 2);
  assert.equal(cli.mt.calls.length, 0);
  assert.match(cli.err.join("\n"), /--uk 10 needs --orte/);
});

test("--orte without --uk is a usage error, before any request", async () => {
  const cli = makeCli(okResponse);
  assert.equal(await run(["search", "--orte", "Köln_6.957_50.938"], cli.deps), 2);
  assert.equal(cli.mt.calls.length, 0);
  assert.match(cli.err.join("\n"), /--orte needs --uk/);
});

test("--uk Bundesweit alone, and --orte with --uk, are sent", async () => {
  for (const argv of [
    ["search", "--ids", "9162", "--uk", "Bundesweit"],
    ["search", "--orte", "Köln_6.957_50.938", "--uk", "25"],
    ["search", "--orte", "Köln_6.957_50.938", "--uk", "Bundesweit"],
  ]) {
    const cli = makeCli(okResponse);
    assert.equal(await run(argv, cli.deps), 0, argv.join(" "));
    assert.equal(cli.mt.calls.length, 1);
  }
});

test("repeated list options (--ids, --re, --bt) accumulate into one comma-separated value", async () => {
  const cli = makeCli(okResponse);
  const code = await run(
    ["search", "--ids", "1", "--ids", "2,3", "--re", "NRW", "--re", "BAY", "--bt", "2", "--bt", "101"],
    cli.deps,
  );
  assert.equal(code, 0);
  const q = new URL(cli.mt.last().url).searchParams;
  assert.equal(q.get("ids"), "1,2,3");
  assert.equal(q.get("re"), "NRW,BAY");
  assert.equal(q.get("bt"), "2,101");
});

for (const [opt, a, b] of [
  ["--sw", "x", "y"],
  ["--sty", "0", "1"],
  ["--bart", "102", "104"],
  ["--page", "0", "1"],
  ["--size", "5", "10"],
] as const) {
  test(`repeating the single-valued ${opt} is a usage error, before any request`, async () => {
    const cli = makeCli(okResponse);
    assert.equal(await run(["search", opt, a, opt, b], cli.deps), 2);
    assert.equal(cli.mt.calls.length, 0);
    assert.match(cli.err.join("\n"), /Given more than once/);
  });
}

test("repeating --orte or --uk is a usage error", async () => {
  for (const argv of [
    ["search", "--orte", "A_1_2", "--orte", "B_3_4", "--uk", "10"],
    ["search", "--orte", "A_1_2", "--uk", "10", "--uk", "50"],
  ]) {
    const cli = makeCli(okResponse);
    assert.equal(await run(argv, cli.deps), 2, argv.join(" "));
    assert.equal(cli.mt.calls.length, 0);
  }
});

// Values outside the API's closed value sets are usage errors at parse time (exit 2,
// nothing sent) instead of a bare HTTP 400/500 from the API.
const invalidValues: Array<[string, string[]]> = [
  ["--sty 4", ["search", "--sty", "4"]],
  ["--uk 30", ["search", "--orte", "K_6.9_50.9", "--uk", "30"]],
  ["--uk 150", ["search", "--orte", "K_6.9_50.9", "--uk", "150"]],
  ["--re BW", ["search", "--re", "BW"]],
  ["--re NRW,", ["search", "--re", "NRW,"]],
  ["--bt 7", ["search", "--bt", "7"]],
  ["--bt 113", ["search", "--bt", "113"]],
  ["--bt 2026-10-01", ["search", "--bt", "2026-10-01"]],
  ["--orte X_200_100", ["search", "--orte", "X_200_100", "--uk", "10"]],
  ["--orte Köln (no coordinates)", ["search", "--orte", "Köln", "--uk", "10"]],
  ["--orte _6.9_50.9 (no name)", ["search", "--orte", "_6.9_50.9", "--uk", "10"]],
  ["--page 500 (default size 20)", ["search", "--page", "500"]],
  ["--page 10000 --size 1", ["search", "--page", "10000", "--size", "1"]],
  ["details abc", ["details", "abc"]],
  ["details 12a", ["details", "12a"]],
];
for (const [name, argv] of invalidValues) {
  test(`${name} is a usage error, before any request`, async () => {
    const cli = makeCli(okResponse);
    assert.equal(await run(argv, cli.deps), 2);
    assert.equal(cli.mt.calls.length, 0, "no request may be sent");
  });
}

test("valid closed-set values are sent, normalised where the API is case-sensitive", async () => {
  const cli = makeCli(okResponse);
  const code = await run(
    ["search", "--sty", "3", "--re", "nrw,thü", "--bt", "0,2,112", "--orte", "Köln_6.957_50.938",
      "--uk", "bundesweit", "--page", "499"],
    cli.deps,
  );
  assert.equal(code, 0);
  const q = new URL(cli.mt.last().url).searchParams;
  assert.equal(q.get("re"), "NRW,THÜ");
  assert.equal(q.get("uk"), "Bundesweit");
  assert.equal(q.get("bt"), "0,2,112");
  assert.equal(q.get("page"), "499");

  const last = makeCli(okResponse);
  assert.equal(await run(["search", "--page", "9999", "--size", "1"], last.deps), 0);
});

test("a page past the 10000-result window names the last page", async () => {
  const cli = makeCli(okResponse);
  assert.equal(await run(["search", "--page", "500", "--size", "20"], cli.deps), 2);
  assert.match(cli.err.join("\n"), /10000-result window.*last page is 499/);
});

test("search --help describes --bt as a code, not a date", async () => {
  const cli = makeCli(okResponse);
  assert.equal(await run(["search", "--help"], cli.deps), 0);
  const help = cli.out.join("\n");
  assert.match(help, /--bt <code>\s+start-date code\(s\)/);
  assert.doesNotMatch(help, /--bt <date>/);
});

test("--size is capped at 20, the most the server serves per page", async () => {
  const ok = makeCli(okResponse);
  assert.equal(await run(["search", "--size", "20"], ok.deps), 0);
  for (const size of ["21", "50", "2000"]) {
    const cli = makeCli(okResponse);
    assert.equal(await run(["search", "--size", size], cli.deps), 2, size);
    assert.equal(cli.mt.calls.length, 0);
    assert.match(cli.err.join("\n"), /between 1 and 20/);
  }
});

for (const [bad, message] of [
  ["http://127.0.0.1:1/echo#frag", /query \(\?\) or fragment \(#\)/],
  ["http://127.0.0.1:1/echo?x=1", /query \(\?\) or fragment \(#\)/],
  [" http://127.0.0.1:1/echo", /surrounding whitespace/],
] as const) {
  test(`--base-url ${JSON.stringify(bad)} is rejected before any request`, async () => {
    const cli = makeCli(okResponse);
    assert.equal(await run(["--base-url", bad, "details", "1"], cli.deps), 2);
    assert.equal(cli.mt.calls.length, 0);
    assert.match(cli.err.join("\n"), message);
  });
}

test("a --base-url with a path prefix still works", async () => {
  const cli = makeCli(okResponse);
  assert.equal(await run(["--base-url", "http://127.0.0.1:1/mirror/", "details", "1"], cli.deps), 0);
  assert.equal(cli.mt.last().url, "http://127.0.0.1:1/mirror/infosysbub/absuche/pc/v1/ausbildungsangebot/1");
});

// Header-valued globals: a blank value, a control character or a character above
// U+00FF is a usage error before any request (not a request without the header, nor
// "Unexpected error: Invalid character in header content").
for (const [name, argv, message] of [
  ["blank --api-key", ["--api-key", ""], /non-empty/],
  ["whitespace --api-key", ["--api-key", "  "], /non-empty/],
  ["blank --user-agent", ["--user-agent", ""], /non-empty/],
  ["CR/LF in --user-agent", ["--user-agent", "a\r\nX-Evil: 1"], /control characters/],
  ["LF in --api-key", ["--api-key", "k\nX-Evil: 1"], /control characters/],
  ["non-Latin-1 --user-agent", ["--user-agent", "agent☃"], /outside Latin-1/],
] as const) {
  test(`${name} is a usage error, before any request`, async () => {
    const cli = makeCli(okResponse, { AUSBILDUNGSSUCHE_API_KEY: "env-key" });
    assert.equal(await run([...argv, "details", "1"], cli.deps), 2);
    assert.equal(cli.mt.calls.length, 0);
    assert.match(cli.err.join("\n"), message);
  });
}

test("tab and Latin-1 are fine in --user-agent", async () => {
  const cli = makeCli(okResponse);
  assert.equal(await run(["--user-agent", "a\tü", "details", "1"], cli.deps), 0);
  assert.equal(cli.mt.last().headers?.["User-Agent"], "a\tü");
});

test("a control character in the AUSBILDUNGSSUCHE_API_KEY env var is a usage error", async () => {
  const cli = makeCli(okResponse, { AUSBILDUNGSSUCHE_API_KEY: "k\u0001x" });
  assert.equal(await run(["details", "1"], cli.deps), 2);
  assert.equal(cli.mt.calls.length, 0);
  assert.match(cli.err.join("\n"), /AUSBILDUNGSSUCHE_API_KEY cannot be used: The value holds whitespace or control characters/);
});

test("bidi controls in server data are escaped in the JSON output", async () => {
  const served = [{ id: 1, titel: `a${String.fromCharCode(0x202e)}b${String.fromCharCode(0x2066)}c` }];
  const cli = makeCli(() => jsonResponse(served));
  assert.equal(await run(["details", "1"], cli.deps), 0);
  const text = cli.out.join("\n");
  assert.match(text, /a\\u202eb\\u2066c/);
  assert.deepEqual(JSON.parse(text), served);
});

test("userinfo in --base-url is redacted from error messages but still sent", async () => {
  const cli = makeCli(() => jsonResponse({}, 404));
  const code = await run(["--base-url", "http://user:s3cret@127.0.0.1:1/p", "details", "1"], cli.deps);
  assert.equal(code, 4);
  const err = cli.err.join("\n");
  assert.ok(!err.includes("s3cret"), err);
  assert.ok(!err.includes("user:"), err);
  assert.match(err, /HTTP 404 for GET http:\/\/127\.0\.0\.1:1\/p\//);
  // The engine sends the userinfo as Basic auth; the transport never sees it in the URL.
  assert.equal(new URL(cli.mt.last().url).password, "");
  assert.equal(cli.mt.last().headers?.["Authorization"], `Basic ${Buffer.from("user:s3cret").toString("base64")}`);
});

test("an answer nested too deeply is a clean error; it suggests --compact only where --compact prints it (D7)", async () => {
  // A hostile or broken answer: JSON.parse reads it, the pretty printer's recursion can't. Whether
  // the compact printer can depends on the Node version (iterative from Node 26) and the stack:
  // probed here, never assumed. Nested inside a valid offer, so the shape check passes.
  const depth = 200_000;
  const body = '[{"id":1,"x":' + "[".repeat(depth) + "]".repeat(depth) + "}]";
  let compactPrints = true;
  try {
    JSON.stringify(JSON.parse(body));
  } catch {
    compactPrints = false;
  }
  const responder = (): HttpResponse => ({ status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(body) });
  const pretty = makeCli(responder);
  assert.equal(await run(["details", "1"], pretty.deps), 1);
  assert.deepEqual(pretty.out, []);
  assert.equal(
    untimed(pretty.err.join("\n")),
    `ERROR [ausbildungssuche.output] The answer is nested too deeply to pretty-print${compactPrints ? "; try --compact" : ""}.`,
  );
  const compact = makeCli(responder);
  assert.equal(await run(["--compact", "details", "1"], compact.deps), compactPrints ? 0 : 1);
  if (!compactPrints) assert.equal(untimed(compact.err.join("\n")), "ERROR [ausbildungssuche.output] The answer is nested too deeply to print.");
});

test("an answer too large to print is called too large, not too deep; the hint only where --compact prints (D7)", (t) => {
  const { deps } = makeCli(okResponse);
  const real = JSON.stringify;
  // V8's own error for a text past its longest string, stood in for: a real one needs 512 MB.
  const tooLarge = (gap: unknown): boolean => gap === 2 || gap === "big";
  t.mock.method(JSON, "stringify", (value: unknown, replacer: never, gap: unknown) => {
    if (tooLarge(gap) || (gap === undefined && (value as { all?: boolean }).all === true)) throw new RangeError("Invalid string length");
    return real(value, replacer, gap as number);
  });
  assert.throws(() => renderJson(deps, {}, { id: "a1" }), (err: Error) =>
    /^The answer is too large \(more than \d+ characters of JSON\) to pretty-print; try --compact\.$/.test(err.message));
  assert.throws(() => renderJson(deps, {}, { all: true }), (err: Error) =>
    /^The answer is too large \(more than \d+ characters of JSON\) to pretty-print\.$/.test(err.message));
  assert.throws(() => renderJson(deps, { compact: true }, { all: true }), (err: Error) =>
    /^The answer is too large \(more than \d+ characters of JSON\) to print\.$/.test(err.message));
});

test("--help says what --timeout 0 means", async () => {
  const cli = makeCli(okResponse);
  assert.equal(await run(["--help"], cli.deps), 0);
  assert.match(cli.out.join("\n"), /--timeout <ms>[\s\S]*0 = no\s+limit/);
});

test("a 200 that is not the search envelope or an offer array exits 1, never 0", async () => {
  const notSearch = [null, "hi", [], {}, { message: "maintenance" }, { error: "rate limited" }, { page: { totalElements: "1" } }];
  for (const body of notSearch) {
    const cli = makeCli(() => jsonResponse(body));
    assert.equal(await run(["--compact", "search", "--ids", "9162"], cli.deps), 1, JSON.stringify(body));
    assert.equal(cli.out.length, 0);
    assert.match(cli.err.join("\n"), /GET https:\/\/rest\.arbeitsagentur\.de\/\S*ausbildungsangebot\S*: unexpected response shape: expected a search result/);
  }
  for (const body of [{}, [], null, [{}], [{ id: "" }], { error: "x" }]) {
    const cli = makeCli(() => jsonResponse(body));
    assert.equal(await run(["details", "1"], cli.deps), 1, JSON.stringify(body));
    assert.match(cli.err.join("\n"), /expected an array of offers/);
  }
});

test("a repeated global option is a usage error, naming the option and not the value", async () => {
  for (const argv of [
    ["--api-key", "first-key-1", "--api-key", "second-key-2", "search"],
    ["--base-url", "http://a.example", "--base-url", "http://b.example", "search"],
    ["--timeout", "100", "search", "--timeout", "200"],
  ]) {
    const cli = makeCli(okResponse);
    assert.equal(await run(argv, cli.deps), 2, argv.join(" "));
    assert.equal(cli.mt.calls.length, 0);
    assert.match(cli.err.join("\n"), /was given more than once/);
    assert.ok(!cli.err.join("\n").includes("second-key-2"));
  }
  // A key from the environment and one --api-key are not a repeat: the flag wins.
  const cli = makeCli(okResponse, { AUSBILDUNGSSUCHE_API_KEY: "env-key" });
  assert.equal(await run(["--api-key", "flag-key", "search"], cli.deps), 0);
  assert.equal(cli.mt.last().headers?.["X-API-Key"], "flag-key");
});

test("an empty result for --ids or --bart gets a note on stderr, stdout stays JSON", async () => {
  const cli = makeCli(okResponse);
  assert.equal(await run(["--compact", "search", "--ids", "99999999"], cli.deps), 0);
  assert.deepEqual(JSON.parse(cli.out.join("\n")).page.totalElements, 0);
  assert.match(untimed(cli.err.join("\n")), /^INFO  \[ausbildungssuche\.api\] no offers matched.*unknown --ids value/);
  const plain = makeCli(okResponse);
  await run(["search", "--re", "NRW"], plain.deps);
  assert.deepEqual(plain.err, []);
});

test("malformed --ids, --bart and offer ids are usage errors before any request", async () => {
  for (const argv of [
    ["search", "--ids", "9106,9162,"],
    ["search", "--ids", "abc"],
    ["search", "--ids", "9162", "--ids", "x"],
    ["search", "--bart", "10x"],
    ["search", "--bart", "Berufsausbildung"],
    ["details", "0"],
    ["details", "12345678901234567890123"],
  ]) {
    const cli = makeCli(okResponse);
    assert.equal(await run(argv, cli.deps), 2, argv.join(" "));
    assert.equal(cli.mt.calls.length, 0, argv.join(" "));
  }
  const padded = makeCli(okResponse);
  assert.equal(await run(["search", "--ids", " 9162 , 9106", "--bart", " 102 "], padded.deps), 0);
  const sent = new URL(padded.mt.last().url).searchParams;
  assert.equal(sent.get("ids"), "9162,9106");
  assert.equal(sent.get("bart"), "102");
});

test("a parse error is logged in the format commander would have parsed: the first --log-format, an option's value skipped", async () => {
  // --user-agent takes "--log-format" as its value; "jsonl" is then an unknown command, logged in text.
  const ua = makeCli(okResponse);
  assert.equal(await run(["--user-agent", "--log-format", "jsonl", "details", "12345"], ua.deps), 2);
  assert.match(ua.err[0] ?? "", /^\S+ ERROR \[ausbildungssuche\.cli\] unknown command 'jsonl'/);
  // A repeated --log-format is refused; the refusal is in the first one's format.
  const twice = makeCli(okResponse);
  assert.equal(await run(["--log-format", "jsonl", "--log-format", "text", "details", "12345"], twice.deps), 2);
  const record = JSON.parse(twice.err[0] ?? "") as Record<string, unknown>;
  assert.equal(record["topic"], "ausbildungssuche.cli");
  assert.match(record["msg"] as string, /--log-format <format>' was given more than once/);
});

test("a rejected --re value is quoted at most 200 characters long (L3)", async () => {
  const cli = makeCli(okResponse);
  // commander echoes the whole value itself (the record's cap bounds that); the
  // library's own message quotes it cut.
  assert.equal(await run(["search", "--re", "X".repeat(1000)], cli.deps), 2);
  const record = cli.err.find((line) => line.includes("Unknown Bundesland code")) ?? "";
  const own = record.slice(record.indexOf("Unknown Bundesland code"));
  assert.match(own, /^Unknown Bundesland code "X{200}"…\. /);
  assert.ok(own.length < 400, `${own.length}`);
});

test("a rejected --api-key holding DEL or a bidi control is masked in jsonl as in text (03 Bug 1, C6)", async () => {
  for (const key of ["Other\u007fSecretValue99", "Abc⁦SecretValue99", "MyS3cretKey‮Tail"]) {
    for (const format of ["text", "jsonl"]) {
      const cli = makeCli(okResponse);
      assert.equal(await run(["--log-format", format, "--api-key", key, "search"], cli.deps), 2, `${format} ${JSON.stringify(key)}`);
      const all = cli.err.join("\n");
      assert.match(all, /argument '\*\*\*' is invalid/, `${format}: ${all}`);
      assert.doesNotMatch(all, /SecretValue|S3cretKey/, `${format}: ${all}`);
    }
  }
});

test("an a:b@c argument (here a User-Agent) is neither a credential in the log nor rewritten in the JSON on stdout (L14)", async () => {
  const cli = makeCli(() => jsonResponse([{ id: 12345, titel: "run:2026-10-09@x" }]));
  assert.equal(await run(["--user-agent", "run:2026-10-09@x", "details", "12345"], cli.deps), 0);
  assert.match(cli.out.join("\n"), /"titel": "run:2026-10-09@x"/);
  assert.deepEqual(credentialsIn("run:2026-10-09@x"), []);
  assert.deepEqual(credentialsIn("https://alice:pw@host"), ["alice:pw"]);
});

test("a command group without its subcommand, or no command at all, logs an ERROR before the help (L5)", async () => {
  for (const argv of [["config"], ["--log-format", "text"]]) {
    const cli = makeCli(okResponse);
    assert.equal(await run(argv, cli.deps), 2, argv.join(" "));
    const records = cli.err.map(untimed);
    assert.match(records[0] ?? "", /^ERROR \[ausbildungssuche\.cli\] missing command: `ausbildungssuche( config)? <subcommand>`$/, records.join("\n"));
    assert.ok(records.slice(1).every((line) => /^INFO  \[ausbildungssuche\.cli\] .*\S/.test(line)), records.join("\n"));
  }
});

test("a subcommand's value option does not swallow the program's --log-format, in a parse error too (L6)", async () => {
  // commander takes the program's --log-format out of argv first; --sw is left without its value.
  const cli = makeCli(okResponse);
  assert.equal(await run(["search", "--sw", "--log-format", "jsonl"], cli.deps), 2);
  assert.ok(cli.err.length > 0 && cli.err.every((line) => line.startsWith("{")), cli.err.join("\n"));
  assert.match((JSON.parse(cli.err[0] ?? "") as Record<string, unknown>)["msg"] as string, /--sw <text>' argument missing/);
});

test("--compact takes the gap path only for an answer holding a huge string, the fast path otherwise (K4)", (t) => {
  // On Node 26 V8's fast stringifier (no gap) aborts the process on a ~250 MB string that
  // JSON.parse made ("Zone Allocation failed", exit 134); the gap path prints it. Only the fast
  // path is iterative there, though, and prints nesting the gap path refuses at ~7,000 levels.
  // So the path is chosen per answer. Too big a body for this suite: this pins the calls.
  const { deps, out } = makeCli(okResponse);
  const stringify = t.mock.method(JSON, "stringify", () => '"stub"');
  const huge = "x".repeat(64 * 1024 * 1024);
  renderJson(deps, { compact: true }, [{ id: 1, text: huge }]);
  renderJson(deps, { compact: true }, [{ id: 1, x: [[["Angebot"]]], text: huge.slice(1) }]);
  renderJson(deps, { compact: true }, { [huge]: 1 });
  renderJson(deps, { compact: true }, [[huge]]);
  renderJson(deps, {}, { id: 1 });
  const calls = stringify.mock.calls.map((call) => call.arguments);
  stringify.mock.restore();
  assert.deepEqual(calls.map((args) => (args.length >= 3 ? args[2] : "none")), ["", "none", "", "", 2]);
  assert.deepEqual(out, ['"stub"', '"stub"', '"stub"', '"stub"', '"stub"']);
});

test("--sw and the --orte place names go out trimmed and composed, as the library sends them (K6)", async () => {
  const cli = makeCli(okResponse);
  assert.equal(await run(["search", "--sw", " Müller\n", "--orte", "Köln\n_6.957_50.938", "--uk", "25"], cli.deps), 0, cli.err.join("\n"));
  const sent = new URL(cli.mt.last().url).searchParams;
  assert.equal(sent.get("sw"), "Müller");
  assert.equal(sent.get("orte"), "Köln_6.957_50.938");
  const blank = makeCli(okResponse);
  assert.equal(await run(["search", "--orte", "　_6.957_50.938", "--uk", "25"], blank.deps), 2);
  assert.equal(blank.mt.calls.length, 0);
});

test("terminal controls are escaped in chunks: the same text as one pass, across chunk edges (D7)", () => {
  const DEL = String.fromCharCode(0x7f);
  const C1 = String.fromCharCode(0x9b);
  const RLO = String.fromCharCode(0x202e);
  // Controls right before, at and after the 64 Ki edges, and a run of them.
  const text = ["a".repeat(65535), DEL, C1, "b".repeat(65534), RLO, DEL.repeat(70000), "ü😀", C1].join("");
  const { deps, out } = makeCli(okResponse);
  renderJson(deps, { compact: true }, { text });
  const expected = JSON.stringify({ text }).replace(/[\u007f-\u009f؜‎‏‪-‮⁦-⁩]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
  assert.equal(out[0], expected);
  assert.deepEqual(JSON.parse(out[0]!), { text });
});

// T15 of the 2026-10-21 fix round (jobsuche-cli 28be809, ladesaeulenregister-cli 001c48d): a URL
// with a password anywhere in an argument — padded, after a dash, inside a phrase, an id, an
// option value, commander's echo — must never reach stderr, neither raw in a refusal or note
// nor percent-encoded in the request URL of an error record.
test("a password in a URL inside any argument is redacted on stderr, raw or percent-encoded (T15)", async () => {
  const url = "https://bob:s3cretpw@host.example/x";
  const argvs = [
    ["search", "--sw", url],
    ["search", "--sw", ` ${url}`],
    ["search", "--sw", `\t${url}`],
    ["search", "--sw", ` -${url}`],
    ["search", "--sw", `Koch ${url}`],
    [`search`, `--sw= ${url}`],
    ["search", "--sw", `Koch\u0007${url}`],
    ["search", "--orte", `Köln ${url}`, "--uk", "25"],
    ["search", "--orte", `Köln_6.9_50.9,${url}`, "--uk", "25"],
    ["search", "--re", ` ${url}`],
    ["search", "--uk", ` ${url}`],
    ["search", "--ids", ` ${url}`],
    ["search", "--bt", ` ${url}`],
    ["search", "--bart", ` ${url}`],
    ["search", "--sty", ` ${url}`],
    ["search", "--page", ` ${url}`],
    ["details", ` ${url}`],
    ["details", `id ${url}`],
    [` ${url}`],
    [url],
    ["search", "--sw", url, "--bogus"],
    ["search", "--sw", url, "extra"],
  ];
  const answers: Array<() => HttpResponse> = [
    () => jsonResponse({ message: `bad value ${url}` }, 404),
    () => jsonResponse({}, 500),
    () => ({ status: 503, headers: {}, body: Buffer.from("busy") }),
    () => {
      throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    },
  ];
  for (const argv of argvs) {
    for (const answer of answers) {
      const cli = makeCli(answer);
      await run(["--max-retries", "0", ...argv], cli.deps);
      const err = cli.err.join("\n");
      assert.doesNotMatch(err, /s3cretpw|bob%3As3|s3cretpw%40/, `${JSON.stringify(argv)}: ${err}`);
    }
  }
});

// T15b: the URL search of T15 runs over every argument on every run. A pattern retried at every
// position took ~3 s on a 40 000-character argument without "://" and hung on 1 MB, and one slice
// per "://" held 100 000 copies of the rest; indexOf keeps it linear, at most 64 URLs per argument.
for (const [what, big] of [
  ["40 000 characters without ://", "b".repeat(40_000)],
  ["1 MB without ://", "b".repeat(1024 * 1024)],
  ["100 000 ://", "a://".repeat(100_000)],
] as const) {
  test(`the URL search of the redaction is linear: an argument of ${what} is read fast (T15b)`, () => {
    const started = performance.now();
    const redaction = redactionFor([big], {});
    assert.equal(redaction.err("no secret here"), "no secret here");
    const took = performance.now() - started;
    assert.ok(took < 1000, `${what} took ${Math.round(took)} ms`);
  });
}

test("with a credential in the run, stdout hides the userinfo of every URL in the answer, glued ones too, in linear time (B, B2)", async () => {
  // The pattern backstop for an echo no exact secret matches: only when an argument carries a
  // URL with userinfo; otherwise the data is printed as it came.
  const base = "https://alice:s3cret-Pw@mirror.example";
  const value = "https://host://u:p1@h and https://u:p2@x://v:q3@w";
  const glued = makeCli(() => jsonResponse([{ id: 12345, x: value }]));
  assert.equal(await run(["--base-url", base, "--compact", "details", "12345"], glued.deps), 0, glued.err.join("\n"));
  const out = glued.out.join("\n");
  assert.ok(out.includes("https://host://***@h and https://***@x://***@w"), out);
  for (const secret of ["u:p1", "u:p2", "v:q3"]) assert.ok(!out.includes(secret), out);
  const plain = makeCli(() => jsonResponse([{ id: 12345, x: value }]));
  assert.equal(await run(["--compact", "details", "12345"], plain.deps), 0);
  assert.ok(plain.out.join("\n").includes(value));
  // Linear: 200 000 characters of `a.a.…` took seconds with a scheme regex.
  const long = "a.".repeat(100_000);
  const big = makeCli(() => jsonResponse([{ id: 12345, x: long }]));
  const started = performance.now();
  assert.equal(await run(["--base-url", base, "--compact", "details", "12345"], big.deps), 0);
  const ms = performance.now() - started;
  assert.ok(big.out.join("\n").includes(long));
  assert.ok(ms < 1500, `${Math.round(ms)} ms`);
});

test("a token userinfo in --base-url (no password) is redacted from what the CLI prints, on stderr and stdout (E)", async () => {
  const token = "T0kenS3cret";
  const base = `https://${token}@mirror.example`;
  const basic = Buffer.from(`${token}:`, "latin1").toString("base64");
  const failed = makeCli(() => jsonResponse({ message: `bad token ${token}` }, 401));
  assert.notEqual(await run(["--base-url", base, "--max-retries", "0", "details", "12345"], failed.deps), 0);
  assert.ok(!failed.err.join("\n").includes(token), failed.err.join("\n"));
  const echoed = makeCli(() => jsonResponse([{ id: 12345, x: `Basic ${basic} for ${token}:x` }]));
  assert.equal(await run(["--base-url", base, "--compact", "details", "12345"], echoed.deps), 0, echoed.err.join("\n"));
  const out = echoed.out.join("\n");
  assert.ok(!out.includes(basic) && !out.includes(`${token}:`), out);
});

test("--base-url with a backslash or a repaired scheme is a usage error that never echoes the password (F, F3, F4)", async () => {
  const pw = "s3cret-Pw";
  for (const base of [
    `https://alice:${pw}@api.example\\@evil.example`,
    `https:\\\\alice:${pw}@127.0.0.1:9`,
    `http:///alice:${pw}@127.0.0.1:9`,
    `http:alice:${pw}@127.0.0.1:9`,
    `http:///alice:${pw}@mirror.example/?q=1`,
  ]) {
    const cli = makeCli(okResponse);
    assert.equal(await run(["--base-url", base, "details", "12345"], cli.deps), 2, base);
    assert.equal(cli.mt.calls.length, 0);
    const all = cli.err.join("\n") + cli.out.join("\n");
    assert.ok(!all.includes(pw), all);
  }
});

test("a --base-url typed without its scheme never names its user name or password as a scheme", async () => {
  // `T0kenS3cret:@h` parses as a URL whose scheme is the token, lower-cased: the refusal named it
  // (`Unsupported scheme "t0kens3cret:"`), which no exact-string redaction matches.
  for (const [baseUrl, secret] of [
    ["T0kenS3cret:@h.example", "t0kens3cret"],
    ["alice:s3cret-pw@h.example", "s3cret-pw"],
    ["Alice:s3cret-pw@h.example/x", "s3cret-pw"],
  ] as const) {
    const cli = makeCli(okResponse);
    assert.equal(await run(["--base-url", baseUrl, "details", "12345"], cli.deps), 2, baseUrl);
    assert.equal(cli.mt.calls.length, 0, baseUrl);
    const text = [...cli.out, ...cli.err].join("\n");
    assert.ok(!text.toLowerCase().includes(secret), text);
    assert.match(text, /Expected an absolute http\(s\) URL\./, baseUrl);
    assert.throws(
      () => new AusbildungssucheClient({ baseUrl }),
      (err: unknown) => err instanceof Error && !err.message.toLowerCase().includes(secret) && /Expected an absolute http\(s\) URL\./.test(err.message),
      baseUrl,
    );
  }
});
