// Checks what every client relies on: each JSON file parses; the word list is the EFF short word list
// 1, byte for byte; and vectors/requests-v3.json keeps every id out of request paths, query strings
// and the page's own URLs, agrees with the tables of protocol.md, and holds valid examples. It then
// breaks the vectors on purpose and checks that each break is caught.
// Run: node scripts/check.mjs
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";

const root = new URL("..", import.meta.url);
const read = (path) => readFileSync(new URL(path, root));
const failures = [];

const json = ["commons.json", "limits.json", ...readdirSync(new URL("vectors/", root)).map((f) => `vectors/${f}`)];
for (const path of json) {
  try {
    JSON.parse(read(path).toString("utf8"));
  } catch (e) {
    failures.push(`${path} does not parse: ${e.message}`);
  }
}

const WORDLIST_SHA256 = "8f5ca830b8bffb6fe39c9736c024a00a6a6411adb3f83a9be8bfeeb6e067ae69";
const wordBytes = read("eff_short_wordlist_1.txt");
const sha = createHash("sha256").update(wordBytes).digest("hex");
if (sha !== WORDLIST_SHA256) failures.push(`eff_short_wordlist_1.txt changed: sha256 ${sha}`);
const lines = wordBytes.toString("utf8").trimEnd().split("\n");
if (lines.length !== 1296) failures.push(`eff_short_wordlist_1.txt has ${lines.length} lines, not 1296`);
const EFF = new Set(lines.map((l) => l.split("\t")[1]));

// Every word a v3 path may hold. A new path needs its words added here, where a reviewer sees them.
const PATH_WORDS = new Set(["v3", "games", "join", "invites", "redeem", "cancel", "sync", "events", "live", "ticket", "match", "contact", "open", "read", "log", "day", "entry", "find"]);
const GAME_ID = /^[0-9a-f]{64}$/;
const TICKET_LENGTH = 134;
const isSecret = (s) => /^[A-Za-z0-9_-]{43}$/.test(s) && Buffer.from(s, "base64url").length === 32 && Buffer.from(s, "base64url").toString("base64url") === s;

/** Each row of the table in [section] of protocol.md: its method and path, and its last column. */
function tableRows(md, section) {
  const start = md.indexOf(`\n### ${section}\n`);
  if (start < 0) return null;
  const end = md.indexOf("\n### ", start + 1);
  return md
    .slice(start, end < 0 ? undefined : end)
    .split("\n")
    .map((l) => [/^\| `(GET|POST|PUT|DELETE) (\/[^`\s]*)` \|/.exec(l), l.split("|").at(-2)?.trim()])
    .filter(([m]) => m)
    .map(([m, last]) => ({ pair: `${m[1]} ${m[2]}`, replaces: last.replaceAll("`", "") }));
}

/** The status of each code in the Errors table of protocol.md. */
function errorTable(md) {
  const codes = new Map();
  for (const m of md.matchAll(/^\| (\d{3}) \| `([a-z_]+)` \|/gm)) codes.set(m[2], Number(m[1]));
  return codes;
}

/** The two values of a valid live list, or null. Compared as written; spaces after commas only. */
export function parseLive(header) {
  const values = header.split(",").map((x) => x.trim());
  if (values.length !== 2 || values.some((x) => x === "")) return null;
  const tickets = values.filter((x) => x.startsWith("ticket.")).map((x) => x.slice(7));
  if (!values.includes("chessfax.v3") || tickets.length !== 1) return null;
  return new RegExp(`^[A-Za-z0-9_-]{${TICKET_LENGTH}}$`).test(tickets[0]) ? { ticket: tickets[0] } : null;
}

const leaves = (value) => (value && typeof value === "object" ? Object.values(value).flatMap(leaves) : [String(value)]);

/** Every problem in [v3] (requests-v3.json) against [md] (protocol.md) and [codes] (log-code.json). */
export function problems(v3, md, codes) {
  const out = [];
  const logCodes = codes.cases.map((c) => c.code);
  const holdsLogCode = (text) => {
    const words = decodeURIComponent(text).toLowerCase().split(/[^a-z]+/).filter(Boolean);
    return words.filter((w) => EFF.has(w)).length >= 2 || logCodes.some((c) => decodeURIComponent(text).includes(c));
  };

  const seen = new Set();
  for (const { name, method, path, example, response } of v3.requests) {
    const where = `requests ${name}`;
    if (method !== "GET" && method !== "POST") out.push(`${where}: method ${method}, not GET or POST`);
    if (path.includes("?")) out.push(`${where}: path ${path} has a query string`);
    if (path !== "/health") {
      const words = path.slice(1).split(/[/-]/);
      if (!path.startsWith("/v3/") || words.some((w) => !PATH_WORDS.has(w))) out.push(`${where}: path ${path} holds a word not in PATH_WORDS`);
      if (words.filter((w) => EFF.has(w)).length > 1) out.push(`${where}: path ${path} holds more than one word of the Log code's list, so it could hold a Log code`);
    }
    if (holdsLogCode(path) && path !== "/health") out.push(`${where}: path ${path} could hold a Log code`);
    if (seen.has(`${method} ${path}`)) out.push(`${where}: ${method} ${path} is listed twice`);
    seen.add(`${method} ${path}`);
    if (method === "GET" && example.body !== null) out.push(`${where}: a GET has a body`);
    if (method === "POST") {
      const v = example.body?.v;
      const major = typeof v === "string" ? v.split(".")[0] : null;
      if (name === "events_append" ? major === "3" || major === null : major !== "3") out.push(`${where}: body v ${v} is not of major 3 (an append's v is the Game's pin)`);
    }
    const values = [...leaves(example.body), ...leaves(example.headers).flatMap((h) => h.split(/[\s,]+/))].filter((x) => x.length >= 8);
    for (const value of values) {
      for (const piece of new Set([value, value.replace(/^ticket\./, "")])) {
        if (piece.length >= 8 && path.includes(piece)) out.push(`${where}: the path holds ${piece}`);
      }
    }
    const tokens = [...leaves(example), ...leaves(response)].flatMap((x) => x.split(/[\s,]+/)).map((x) => x.replace(/^(Bearer|ticket\.)/, ""));
    for (const t of tokens) if (/^[A-Za-z0-9_-]{43}$/.test(t) && !isSecret(t)) out.push(`${where}: ${t} is not base64url of 32 bytes`);
    if (typeof response?.status !== "number") out.push(`${where}: no response status`);
  }

  const rows = tableRows(md, "Request shapes (v3)");
  if (!rows) out.push(`protocol.md has no "Request shapes (v3)" table`);
  else {
    for (const { pair, replaces } of rows) {
      const r = v3.requests.find((x) => `${x.method} ${x.path}` === pair);
      if (r && r.replaces !== replaces && !(replaces === "unchanged" && r.replaces === pair)) out.push(`requests ${r.name}: replaces "${r.replaces}", the table says "${replaces}"`);
    }
    const vectors = [...seen].sort().join("\n");
    const table = [...new Set(rows.map((x) => x.pair))].sort().join("\n");
    if (vectors !== table) out.push(`the table in protocol.md "Request shapes (v3)" and requests-v3.json differ:\n  table:   ${table.replaceAll("\n", ", ")}\n  vectors: ${vectors.replaceAll("\n", ", ")}`);
  }

  const table = errorTable(md);
  const pathIsV3 = (p) => p.startsWith("/v3/");
  for (const c of v3.cases) {
    const where = `cases ${c.name}`;
    if (c.status >= 400) {
      if (!table.has(c.code)) out.push(`${where}: code ${c.code} is not in protocol.md "Errors"`);
      else if (table.get(c.code) !== c.status) out.push(`${where}: ${c.code} is ${table.get(c.code)} in protocol.md "Errors", not ${c.status}`);
    } else if (c.code !== null) out.push(`${where}: a success has a code`);
    const p = c.request.path;
    if (pathIsV3(p)) {
      if (!seen.has(`${c.request.method} ${p}`)) out.push(`${where}: ${c.request.method} ${p} is not a v3 request`);
      if (c.request.query !== null && !(c.status === 400 && c.code === "bad_request")) out.push(`${where}: a v3 request with a query string must get 400 bad_request`);
      if (holdsLogCode(p)) out.push(`${where}: path ${p} could hold a Log code`);
    } else if (!p.startsWith("/v2/") && !p.startsWith("/v1/")) out.push(`${where}: path ${p} is no v1, v2 or v3 path`);
  }
  for (const want of ["malformed_game_id", "unsealed_day", "append_v3_on_v2_game", "v3_append_on_v1_game", "v3_append_on_v2_game", "v2_after_retirement", "query_string", "missing_body", "rematch_offer"]) {
    if (!v3.cases.some((c) => c.name === want)) out.push(`cases: no ${want} case`);
  }
  if (!v3.sync.response.body.results.some((r) => r.ok === false) || v3.sync.response.status !== 200) out.push(`sync: no per-Game error inside a 200`);
  for (const r of v3.sync.response.body.results) if (r.ok === false && !table.has(r.error.code)) out.push(`sync: ${r.error.code} is not in protocol.md "Errors"`);
  for (const w of v3.sync.wholeBatch) if (table.get(w.code) !== w.status) out.push(`sync: whole-batch ${w.status} ${w.code} disagrees with protocol.md "Errors"`);

  for (const c of v3.live.valid) if (parseLive(c.header)?.ticket !== c.ticket) out.push(`live: valid ${c.header.slice(0, 40)}… does not parse`);
  for (const c of v3.live.invalid) if (parseLive(c.header)) out.push(`live: invalid (${c.why}) parses`);
  for (const c of v3.live.refused) {
    if (table.get(c.code) !== c.status) out.push(`live: refused (${c.why}) ${c.status} ${c.code} disagrees with protocol.md "Errors"`);
    if (c.header && !parseLive(c.header)) out.push(`live: refused (${c.why}) must parse, then fail to open`);
  }

  const { paths, query } = v3.page;
  for (const link of v3.page.links) {
    const url = new URL(link, "https://chessfax.com");
    if (!paths.includes(url.pathname)) out.push(`page: ${link} has a path other than ${paths.join(" or ")}`);
    for (const [key, value] of url.searchParams) {
      const allowed = query[key];
      const ok = allowed === "digits" ? /^\d+$/.test(value) : Array.isArray(allowed) && allowed.includes(value);
      if (!ok) out.push(`page: ${link} has ?${key}=${value}, which may name a Game; put it in the fragment`);
    }
    if (holdsLogCode(url.pathname + url.search)) out.push(`page: ${link} could hold a Log code outside the fragment`);
    if (/[0-9a-f]{12}/.test(url.pathname + url.search)) out.push(`page: ${link} holds hex outside the fragment`);
  }
  for (const { url } of v3.page.old) {
    const q = new URL(url, "https://chessfax.com").searchParams;
    if (!q.has("q") && !q.has("code")) out.push(`page: old link ${url} is neither ?q= nor ?code=`);
  }
  return out;
}

const md = read("protocol.md").toString("utf8");
const v3 = JSON.parse(read("vectors/requests-v3.json").toString("utf8"));
const codes = JSON.parse(read("vectors/log-code.json").toString("utf8"));
failures.push(...problems(v3, md, codes));

// Each break below must be caught, or the check has stopped checking it.
const clone = () => structuredClone(v3);
const breaks = [
  ["a path holding a Log code", (v) => v.requests.push({ ...v.requests.at(-1), name: "x", path: "/v3/find/ebay-paper-spout" })],
  ["a path holding a Game id", (v) => (v.requests.find((r) => r.name === "sync").path = `/v3/sync/${"a".repeat(64)}`)],
  ["a path with a query string", (v) => (v.requests.find((r) => r.name === "log_index").path = "/v3/log?day=2026-12-05")],
  ["a vector missing from the prose table", (v) => v.requests.push({ ...v.requests.at(-1), name: "x", path: "/v3/log/read" })],
  ["a body v of major 2", (v) => (v.requests.find((r) => r.name === "games_create").example.body.v = "2.0")],
  ["an example secret that is not 32 bytes", (v) => (v.requests.find((r) => r.name === "invite_redeem").example.body.seatSecret = "Pq1Wo2Ei3Ru4Ty5Ui6Op7As8Df9Gh0Jk1Lz2Xc3Vb4N")],
  ["a replaced request that disagrees with the table", (v) => (v.requests.find((r) => r.name === "log_day").replaces = "GET /v2/log")],
  ["a case whose status disagrees with the Errors table", (v) => (v.cases[0].status = 400)],
  ["a v3 query string not refused", (v) => (v.cases.find((c) => c.name === "query_string").status = 200)],
  ["four live values accepted", (v) => v.live.valid.push({ header: v.live.invalid.find((c) => c.why.startsWith("four")).header, ticket: "x" })],
  ["a new page link with ?q=", (v) => v.page.links.push("/?q=ebay+paper+spout")],
  ["a new page link with the code in the path", (v) => v.page.links.push("/ebay-paper-spout")],
];
for (const [what, change] of breaks) {
  const broken = clone();
  change(broken);
  if (problems(broken, md, codes).length === 0) failures.push(`self-test: ${what} was not caught`);
}
if (problems(v3, md.replace("| `POST /v3/find` |", "| `POST /v3/search` |"), codes).length === 0) failures.push("self-test: a prose table row missing from the vectors was not caught");

if (failures.length) {
  for (const f of failures) console.error(`protocol: ${f}`);
  process.exit(1);
}
console.log(
  `protocol: ${json.length} JSON files parse; the word list is the EFF short word list 1 (1296 words); ` +
    `${v3.requests.length} v3 requests match protocol.md and carry no id or Log code in their paths; ` +
    `${v3.cases.length} cases, ${v3.live.valid.length + v3.live.invalid.length + v3.live.refused.length} live lists and ${v3.page.links.length} page links check; ` +
    `${breaks.length + 1} deliberate breaks are caught`,
);
