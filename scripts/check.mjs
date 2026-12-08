// Checks what every client relies on: each JSON file parses; the rules files match
// vectors/manifest.json; the word list is the EFF short word list 1, byte for byte; and
// vectors/requests-v3.json keeps every id out of request paths, query strings and the page's own URLs, agrees with the tables and the page rules of protocol.md, states each
// Game's pin where an answer hands one over, holds valid examples, and expects each rate-limit refusal within protocol.md's margin. It then breaks the vectors
// and the prose on purpose and checks that each break is caught.
// Run: node scripts/check.mjs
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";

const root = new URL("..", import.meta.url);
const read = (path) => readFileSync(new URL(path, root));
const failures = [];

const json = ["commons.json", "limits.json", ...readdirSync(new URL("vectors/", root)).filter((f) => f.endsWith(".json")).map((f) => `vectors/${f}`)];
for (const path of json) {
  let parsed;
  try {
    parsed = JSON.parse(read(path).toString("utf8"));
  } catch (e) {
    failures.push(`${path} does not parse: ${e.message}`);
    continue;
  }
  if (path.startsWith("vectors/") && Array.isArray(parsed.cases)) {
    const names = parsed.cases.map((c) => c.name).filter((n) => typeof n === "string");
    const repeated = names.filter((n, i) => names.indexOf(n) !== i);
    if (repeated.length) failures.push(`${path}: case names repeat: ${[...new Set(repeated)].join(", ")}`);
  }
}

// The rules conformance files: manifest.json names each with its case count and SHA-256, so an empty or
// cut-short file fails here and in every runner.
const FORMAT = 2;
const REQUIRED = {
  "perft.json": ["name", "fen", "counts"],
  "moves.json": ["name", "fen", "canonicalFen", "digest", "moves"],
  "results.json": ["name", "fen", "result"],
  "games.json": ["name", "moves", "san", "fens", "digests", "result"],
  "refusals.json": ["name"],
};
const manifest = JSON.parse(read("vectors/manifest.json").toString("utf8"));
if (manifest.format !== FORMAT) failures.push(`vectors/manifest.json: format ${manifest.format}, expected ${FORMAT}`);
const listed = Object.keys(manifest.files ?? {}).sort();
if (JSON.stringify(listed) !== JSON.stringify(Object.keys(REQUIRED).sort())) failures.push(`vectors/manifest.json lists ${listed.join(", ")}`);
let rulesCases = 0;
for (const [file, fields] of Object.entries(REQUIRED)) {
  const entry = manifest.files?.[file];
  if (!entry) continue;
  const bytes = read(`vectors/${file}`);
  const sha = createHash("sha256").update(bytes).digest("hex");
  if (sha !== entry.sha256) failures.push(`vectors/${file}: sha256 ${sha}, manifest.json says ${entry.sha256}`);
  let cases;
  try {
    cases = JSON.parse(bytes.toString("utf8")).cases ?? [];
  } catch {
    continue;
  }
  if (cases.length !== entry.cases || cases.length === 0) failures.push(`vectors/${file}: ${cases.length} cases, manifest.json says ${entry.cases}`);
  for (const c of cases) {
    const missing = fields.filter((f) => !(f in c));
    if (missing.length) failures.push(`vectors/${file}: ${c.name ?? "a case"} has no ${missing.join(", ")}`);
  }
  rulesCases += cases.length;
}

const WORDLIST_SHA256 = "8f5ca830b8bffb6fe39c9736c024a00a6a6411adb3f83a9be8bfeeb6e067ae69";
const wordBytes = read("eff_short_wordlist_1.txt");
const sha = createHash("sha256").update(wordBytes).digest("hex");
if (sha !== WORDLIST_SHA256) failures.push(`eff_short_wordlist_1.txt changed: sha256 ${sha}`);
const lines = wordBytes.toString("utf8").trimEnd().split("\n");
if (lines.length !== 1296) failures.push(`eff_short_wordlist_1.txt has ${lines.length} lines, not 1296`);
const EFF = new Set(lines.map((l) => l.split("\t")[1]));

// Every word a v3 path may hold. A new path needs its words added here, where a reviewer sees them.
const PATH_WORDS = new Set(["v3", "games", "join", "invites", "redeem", "cancel", "sync", "events", "live", "ticket", "match", "switch", "contact", "open", "read", "log", "day", "entry", "find"]);
const TICKET_LENGTH = 134;

// The page's own paths and query words, pinned here and not read from the file being checked: a
// change to either needs a change here, where a reviewer sees it. protocol.md and the vectors must
// both agree with these.
const PAGE_PATHS = ["/", "/play/"];
const PAGE_QUERY = { sample: ["full", "short", "empty", "lone-king", "huge"], times: { min: 1, max: 40 }, about: ["1"], check: ["1"] };

// The pins a Game may have, and the default pin of a new Game for the request majors a Relay serves.
const PINS = ["1.0", "2.0", "3.0"];
const GAMEV = ["2.0", "3.0"];
const defaultPin = (majors) => (majors.includes(2) ? "2.0" : "3.0");
// The requests whose answer hands a client a Game, and so must say its pin in v.
// The rate limits protocol.md states per v3 path (v2's create, redeem, match and contact limits,
// and the Public Log's), in requests per 60 seconds per client address.
const RATE_LIMITS = { "/v3/games": 10, "/v3/invites/redeem": 10, "/v3/match": 10, "/v3/contact-invites/open": 10, "/v3/find": 30, "/v3/log/entry": 30 };
const HANDS_A_GAME = ["games_create", "invite_redeem", "game_join", "contact_invite_open", "contact_invite_redeem", "match_read", "match_cancel", "match_switch"];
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

/** The page's paths and query words as the prose of "The page's own URLs" states them. */
function pageProse(md) {
  const ticks = (text) => [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  const paths = /^- The page's paths are (.*)$/m.exec(md);
  const words = /^- The query string holds only these words[^:]*: (.*)$/m.exec(md);
  if (!paths || !words) return null;
  const query = {};
  for (const part of words[1].replace(/\.$/, "").split("; ")) {
    const [key, ...values] = ticks(part);
    const range = /whole number from (\d+) to (\d+)/.exec(part);
    query[key] = range ? { min: Number(range[1]), max: Number(range[2]) } : values;
  }
  return { paths: ticks(paths[1].split(".")[0]), query };
}

/** The two values of a valid live list, or null. Compared as written; spaces after commas only. */
export function parseLive(header) {
  const values = header.split(",").map((x) => x.trim());
  if (values.length !== 2 || values.some((x) => x === "")) return null;
  const tickets = values.filter((x) => x.startsWith("ticket.")).map((x) => x.slice(7));
  if (!values.includes("chessfax.v3") || tickets.length !== 1) return null;
  const t = tickets[0];
  const canonical = Buffer.from(t, "base64url").toString("base64url") === t;
  return new RegExp(`^[A-Za-z0-9_-]{${TICKET_LENGTH}}$`).test(t) && canonical ? { ticket: t } : null;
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
      if (name === "events_append") {
        if (!PINS.includes(v)) out.push(`${where}: an append's v ${v} is not a pin`);
        else if (response?.body?.entry?.v !== v) out.push(`${where}: an append's v ${v} is not the pin of the Game it went to (${response?.body?.entry?.v})`);
      } else if (major !== "3") out.push(`${where}: body v ${v} is not of major 3`);
    }
    if (HANDS_A_GAME.includes(name)) {
      const given = response?.body?.error ?? response?.body;
      if (!PINS.includes(given?.v)) out.push(`${where}: the answer hands a Game but says no pin in v`);
      else if (method === "POST" && example.body && "gameV" in example.body === false && ["games_create", "contact_invite_open"].includes(name) && given.v !== defaultPin([1, 2, 3]))
        out.push(`${where}: a new Game is pinned ${given.v}, not the default pin ${defaultPin([1, 2, 3])}`);
    }
    if (name === "sync") for (const r of response.body.results) if (r.ok && !PINS.includes(r.game?.v)) out.push(`${where}: a result's game says no pin in v`);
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
  const margin = Number(/RATE_LIMIT_MARGIN = (\d+)\./.exec(md)?.[1]);
  if (!Number.isInteger(margin) || margin < 1) out.push(`protocol.md "Rate limits are approximate" no longer states RATE_LIMIT_MARGIN`);
  const pathIsV3 = (p) => p.startsWith("/v3/");
  for (const c of v3.cases) {
    const where = `cases ${c.name}`;
    if (c.status >= 400) {
      if (!table.has(c.code)) out.push(`${where}: code ${c.code} is not in protocol.md "Errors"`);
      else if (table.get(c.code) !== c.status) out.push(`${where}: ${c.code} is ${table.get(c.code)} in protocol.md "Errors", not ${c.status}`);
    } else if (c.code !== null) out.push(`${where}: a success has a code`);
    const p = c.request.path;
    if (pathIsV3(p)) {
      const pathKnown = [...seen].some((x) => x.split(" ")[1] === p);
      if (!seen.has(`${c.request.method} ${p}`)) {
        if (!pathKnown && c.code !== "not_found") out.push(`${where}: ${c.request.method} ${p} is no v3 path, so it must get 404 not_found`);
        if (pathKnown && c.code !== "method_not_allowed") out.push(`${where}: ${c.request.method} ${p} is a v3 path with another method, so it must get 405 method_not_allowed`);
      }
      if (c.request.query !== null && !(c.status === 400 && c.code === "bad_request")) out.push(`${where}: a v3 request with a query string must get 400 bad_request`);
      if (holdsLogCode(p)) out.push(`${where}: path ${p} could hold a Log code`);
    } else if (!p.startsWith("/v2/") && !p.startsWith("/v1/")) out.push(`${where}: path ${p} is no v1, v2 or v3 path`);
    if ("repeat" in c) out.push(`${where}: an exact repeat count; a rate limit is approximate, so a case states rateLimit and the request by which the refusal arrives`);
    const rl = c.rateLimit;
    if (c.code === "rate_limited") {
      const limit = RATE_LIMITS[p];
      if (!rl) out.push(`${where}: a rate_limited case states no rateLimit`);
      else {
        if (rl.limit !== limit) out.push(`${where}: rateLimit.limit ${rl.limit}, protocol.md states ${limit} for ${p}`);
        if (rl.windowSeconds !== 60) out.push(`${where}: rateLimit.windowSeconds ${rl.windowSeconds}, not 60`);
        if (rl.by !== rl.limit + margin) out.push(`${where}: the refusal must arrive by request limit + RATE_LIMIT_MARGIN (${rl.limit + margin}), not ${rl.by}`);
        if (rl.retryAfter !== 60) out.push(`${where}: a rate_limited refusal sends Retry-After: 60, not ${rl.retryAfter}`);
      }
    } else if (rl) out.push(`${where}: states rateLimit but expects no rate_limited refusal`);
    for (const b of c.before ?? []) if (!/^\/v[123]\//.test(b.path)) out.push(`${where}: an earlier request ${b.path} is no v1, v2 or v3 path`);
    const body = c.request.body;
    const ok = c.status < 300;
    if (c.request.method === "POST" && p === "/v3/games") {
      const gameV = body?.gameV;
      if (gameV !== undefined && !GAMEV.includes(gameV) && ok) out.push(`${where}: gameV ${gameV} is not 2.0 or 3.0, so it must be refused`);
      if (ok && c.extra?.v !== (gameV ?? defaultPin(c.relayMajors))) out.push(`${where}: a create answers pin ${c.extra?.v}, not ${gameV ?? defaultPin(c.relayMajors)}`);
    }
    if (c.request.method === "POST" && p === "/v3/events" && c.game && PINS.includes(body?.v)) {
      if (ok && body.v !== c.game.v) out.push(`${where}: an append with v ${body.v} on a Game pinned ${c.game.v} must not succeed`);
      if (body.v !== c.game.v && c.code !== "version_mismatch" && c.status !== 401) out.push(`${where}: an append with v ${body.v} on a Game pinned ${c.game.v} must get 409 version_mismatch`);
      if (c.code === "version_mismatch" && c.extra?.gameV !== c.game.v) out.push(`${where}: version_mismatch must say the Game's pin in gameV`);
    }
    if (ok && c.extra && "v" in c.extra && !PINS.includes(c.extra.v)) out.push(`${where}: answers v ${c.extra.v}, which is not a pin`);
    if (c.extra?.status === "matched" && c.extra.v !== defaultPin(c.relayMajors)) out.push(`${where}: a pairing gets pin ${c.extra.v}, not the default pin`);
    if (c.code === "ticket_matched" && (c.extra?.status !== "matched" || !PINS.includes(c.extra?.v))) out.push(`${where}: ticket_matched must carry the matched answer and the Game's pin in v`);
    const waiting = c.extra?.waitingTimeControls;
    if (waiting !== undefined) {
      const earlier = (c.before ?? []).filter((b) => /^\/v[23]\/match$/.test(b.path)).map((b) => b.body?.timeControl?.days);
      if (c.extra.status !== "waiting" || !Array.isArray(waiting) || waiting.length === 0) out.push(`${where}: waitingTimeControls must be a non-empty list on a waiting answer`);
      else if (waiting.some((t) => JSON.stringify(Object.keys(t)) !== '["kind","days"]' || t.days === body?.timeControl?.days || !earlier.includes(t.days)))
        out.push(`${where}: waitingTimeControls lists the caller's own Time Control, one no earlier Ticket waits at, or one not in canonical form`);
    }
    if (c.request.method === "POST" && p === "/v3/match/switch") {
      if (ok && c.extra?.status !== "matched") out.push(`${where}: a switch that succeeds must answer matched`);
      const tc = body?.timeControl;
      const badTimeControl = typeof tc?.kind !== "string" ? "bad_request" : tc.kind !== "correspondence" ? "unsupported_time_control" : ![1, 3, 7].includes(tc.days) ? "bad_request" : null;
      if (/^3\.\d+$/.test(body?.v ?? "")) {
        if (badTimeControl && c.code !== badTimeControl) out.push(`${where}: a switch with a malformed timeControl must get 400 ${badTimeControl} (step 10), before the bearer`);
        const bearer = c.request.headers?.Authorization?.replace(/^Bearer /, "");
        if (!badTimeControl && !bearer && c.code !== "bad_seat_secret") out.push(`${where}: a well-formed switch with no bearer must get 401 bad_seat_secret (step 11)`);
        const opened = (c.before ?? []).some((b) => /^\/v[23]\/match$/.test(b.path) && b.body?.seatSecret === bearer);
        if (!badTimeControl && bearer && !opened && c.code !== "ticket_not_found") out.push(`${where}: a switch whose bearer opened no Ticket must get 404 ticket_not_found`);
      }
    }
  }
  for (const want of ["malformed_game_id", "unsealed_day", "append_v3_on_v2_game", "v3_append_on_v1_game", "v3_append_on_v2_game", "v2_after_retirement", "query_string", "empty_query_string", "missing_body", "rematch_offer", "v3_create_gamev_1", "v3_rematch_of_v2_game_after_flip", "cross_major_pairing", "switch_pairing_default_pin", "switch_no_ticket_waiting", "switch_missing_bearer", "switch_bad_time_control", "switch_ticket_matched", "switch_ticket_not_found", "waiting_time_controls_v3", "not_found", "method_not_allowed", "rate_limited_find", "rate_limited_create", "v2_log_index_after_retirement", "v2_log_day_after_retirement", "seat_hash_header_ignored_v2"]) {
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

  const pinned = JSON.stringify({ paths: PAGE_PATHS, query: PAGE_QUERY });
  const prose = pageProse(md);
  if (!prose) out.push(`protocol.md "The page's own URLs" no longer states the page's paths and query words`);
  else if (JSON.stringify(prose) !== pinned) out.push(`protocol.md states the page's paths and query words as ${JSON.stringify(prose)}, check.mjs pins ${pinned}`);
  if (JSON.stringify({ paths: v3.page.paths, query: v3.page.query }) !== pinned) out.push(`requests-v3.json page.paths and page.query differ from check.mjs's ${pinned}`);
  for (const link of v3.page.links) {
    const url = new URL(link, "https://chessfax.com");
    const outside = decodeURIComponent(url.pathname + url.search);
    if (!PAGE_PATHS.includes(url.pathname)) out.push(`page: ${link} has a path other than ${PAGE_PATHS.join(" or ")}`);
    for (const [key, value] of url.searchParams) {
      const allowed = PAGE_QUERY[key];
      const ok = Array.isArray(allowed) ? allowed.includes(value) : allowed !== undefined && /^\d+$/.test(value) && Number(value) >= allowed.min && Number(value) <= allowed.max;
      if (!ok) out.push(`page: ${link} has ?${key}=${value}, which is not an allowed word and value; an id goes in the fragment`);
    }
    if (holdsLogCode(url.pathname + url.search)) out.push(`page: ${link} could hold a Log code outside the fragment`);
    if (/\d{7,}/.test(outside)) out.push(`page: ${link} holds a run of 7 or more digits outside the fragment`);
    if (/[0-9a-fA-F]{8,}/.test(outside)) out.push(`page: ${link} holds a run of 8 or more hex characters outside the fragment`);
  }
  for (const { url } of v3.page.old) {
    const q = new URL(url, "https://chessfax.com").searchParams;
    if (!q.has("q") && !q.has("code")) out.push(`page: old link ${url} is neither ?q= nor ?code=`);
  }
  return out;
}

/**
 * A model of the v2.1 Matchmaker, as protocol.md "Find an opponent" and "Switching Time Control
 * (v2.1)" state it: Tickets in the order they were opened, paired first in first out on the same
 * days; a waiting answer lists, and a switch joins, only Tickets opened before the caller's. The list
 * is in offer order: by when each Time Control's oldest Ticket was opened, then, inside a group of
 * Time Controls opened within SIMILAR_WAIT_MS of the group's first, nearest the caller's days, then
 * shorter. Tickets are opened at the minute given, or 120 minutes after the one before.
 */
const SIMILAR_WAIT_MS = 3_600_000;

/** [waiting] ({days, opened} per Time Control) in offer order for a caller at [own] days. */
export function offerOrder(waiting, own) {
  const near = (a, b) => Math.abs(a.days - own) - Math.abs(b.days - own) || a.days - b.days;
  const byAge = [...waiting].sort((a, b) => a.opened - b.opened || near(a, b));
  const groups = [];
  for (const w of byAge) {
    const g = groups.at(-1);
    if (g && w.opened - g[0].opened <= SIMILAR_WAIT_MS) g.push(w);
    else groups.push([w]);
  }
  return groups.flatMap((g) => g.sort(near)).map((w) => w.days);
}

function matchmakerModel() {
  const tickets = [];
  let clock = -120;
  let games = 0;
  const find = (name) => tickets.find((t) => t.name === name);
  const tcOf = (days) => ({ kind: "correspondence", days });
  const refuse = (status, code) => ({ status, body: { error: { code } } });
  const answer = (t) => {
    if (t.game !== null) return { status: 200, body: { status: "matched", timeControl: tcOf(t.days) }, game: t.game };
    const older = tickets.slice(0, tickets.indexOf(t));
    const oldest = new Map();
    for (const o of older) if (o.game === null && o.days !== t.days && !oldest.has(o.days)) oldest.set(o.days, o.at);
    const elsewhere = offerOrder([...oldest].map(([days, opened]) => ({ days, opened })), t.days);
    const body = { status: "waiting" };
    if (elsewhere.length) body.waitingTimeControls = elsewhere.map(tcOf);
    return { status: 200, body };
  };
  const pair = (t, partner) => {
    games += 1;
    t.game = partner.game = `game${games}`;
  };
  /** The error a body gets before the Ticket is looked up, or null. */
  const badBody = (body) => {
    const major = typeof body?.v === "string" && /^\d+\.\d+$/.test(body.v) ? body.v.split(".")[0] : null;
    if (major === null) return refuse(400, "bad_request");
    if (major !== "2") return refuse(400, "unsupported_version");
    const tc = body.timeControl;
    if (typeof tc?.kind !== "string") return refuse(400, "bad_request");
    if (tc.kind !== "correspondence") return refuse(400, "unsupported_time_control");
    if (![1, 3, 7].includes(tc.days)) return refuse(400, "bad_request");
    return null;
  };
  return {
    open(name, days, minute) {
      const existing = find(name);
      if (existing) return answer(existing);
      clock = minute ?? clock + 120;
      const t = { name, days, at: clock * 60_000, game: null };
      const partner = tickets.find((o) => o.game === null && o.days === days);
      tickets.push(t);
      if (partner) pair(t, partner);
      return answer(t);
    },
    send({ method, path, bearer, body }) {
      if (method === "POST" && path === "/v2/match") return badBody(body) ?? this.open(/^<(\w+)>$/.exec(body.seatSecret)[1], body.timeControl.days);
      if (bearer === null) return refuse(401, "bad_seat_secret");
      if (method === "GET" && path === "/v2/match") return find(bearer) ? answer(find(bearer)) : refuse(404, "ticket_not_found");
      if (method !== "POST" || path !== "/v2/match/switch") return refuse(404, "not_found");
      const bad = badBody(body);
      if (bad) return bad;
      const t = find(bearer);
      if (!t) return refuse(404, "ticket_not_found");
      if (t.game !== null) return { ...refuse(409, "ticket_matched"), game: t.game, timeControl: tcOf(t.days) };
      const partner = tickets.slice(0, tickets.indexOf(t)).find((o) => o.game === null && o.days === body.timeControl.days);
      if (!partner) return refuse(409, "no_ticket_waiting");
      t.days = partner.days;
      pair(t, partner);
      return answer(t);
    },
  };
}

/** Every problem in [m] (match-v2.1.json) against [md] (protocol.md) and the model above. */
export function matchProblems(m, md) {
  const out = [];
  const table = errorTable(md);
  if (table.get(m.refusal.code) !== m.refusal.status) out.push(`match-v2.1: the refusal ${m.refusal.status} ${m.refusal.code} is not in protocol.md "Errors"`);
  if (!/^\| `POST \/v2\/match\/switch` \| the Ticket's seat secret \|/m.test(md)) out.push(`protocol.md "Endpoints" has no POST /v2/match/switch row`);
  if (!md.includes("SIMILAR_WAIT_MS = 3,600,000 (1 hour)")) out.push(`protocol.md "Offer order" does not state SIMILAR_WAIT_MS = 3,600,000 (1 hour)`);
  if (m.similarWaitMs !== SIMILAR_WAIT_MS) out.push(`match-v2.1: similarWaitMs is ${m.similarWaitMs}, not ${SIMILAR_WAIT_MS}`);
  if (`${m.switch.method} ${m.switch.path}` !== "POST /v2/match/switch") out.push(`match-v2.1: the switch is ${m.switch.method} ${m.switch.path}`);
  const strip = (body) => JSON.parse(JSON.stringify(body, (k, v) => (m.anyValue.includes(k) ? undefined : v)));
  const shape = (body) => JSON.stringify(body, (k, v) => (m.anyValue.includes(k) ? typeof v : v));
  /** Compares one vector answer with the model's; [games] maps sameGame names to the model's Games. */
  const compare = (where, want, got, games) => {
    if (want.status !== got.status) return out.push(`${where}: status ${want.status}, the model says ${got.status}`);
    const code = want.body?.error?.code ?? null;
    if (code !== (got.body?.error?.code ?? null)) return out.push(`${where}: code ${code}, the model says ${got.body?.error?.code}`);
    if (code !== null && table.get(code) !== want.status) out.push(`${where}: ${code} is ${table.get(code)} in protocol.md "Errors", not ${want.status}`);
    const body = want.body;
    if (code === null) {
      const fields = Object.keys(body).filter((k) => k !== "waitingTimeControls").join(",");
      const expected = body.status === "waiting" ? "status,ticketExpiresAt" : "status,gameId,side,timeControl,startedAt,serverTime";
      if (fields !== expected) out.push(`${where}: a ${body.status} answer has ${fields}, not ${expected}`);
      const w = body.waitingTimeControls;
      if (w !== undefined && (body.status !== "waiting" || !Array.isArray(w) || w.length === 0)) out.push(`${where}: waitingTimeControls must be a non-empty list on a waiting answer, or absent`);
      if (w?.some?.((t) => JSON.stringify(Object.keys(t)) !== '["kind","days"]')) out.push(`${where}: a Time Control in waitingTimeControls is not in canonical form`);
      if (JSON.stringify(strip(body)) !== JSON.stringify(got.body)) out.push(`${where}: ${JSON.stringify(strip(body))}, the model says ${JSON.stringify(got.body)}`);
    } else if (code === "ticket_matched") {
      if (body.error.status !== "matched" || JSON.stringify(body.error.timeControl) !== JSON.stringify(got.timeControl)) out.push(`${where}: ticket_matched must carry the matched answer with the Ticket's Time Control`);
    }
    if (want.sameGame !== undefined) {
      if (!got.game) out.push(`${where}: sameGame on an answer that hands over no Game`);
      else if (games[want.sameGame] === undefined) games[want.sameGame] = got.game;
      else if (games[want.sameGame] !== got.game) out.push(`${where}: sameGame ${want.sameGame}, but the model gives another Game`);
    }
  };
  for (const c of m.cases) {
    const model = matchmakerModel();
    for (const b of c.before) model.open(b.ticket, b.timeControl.days, b.openedAtMinute);
    const games = {};
    compare(`match-v2.1 ${c.name}`, c.response, model.send(c.request), games);
    for (const a of c.after) compare(`match-v2.1 ${c.name} after ${a.ticket}`, a.response, model.send({ method: "GET", path: "/v2/match", bearer: a.ticket, body: null }), games);
    if (shape(c.response.body).includes('"waitingTimeControls":[]')) out.push(`match-v2.1 ${c.name}: an empty waitingTimeControls`);
  }
  for (const r of m.races) {
    // Either order is allowed; each must give winner, then loser, then loserAfter for the loser.
    for (const order of [[0, 1], [1, 0]]) {
      const model = matchmakerModel();
      for (const b of r.before) model.open(b.ticket, b.timeControl.days, b.openedAtMinute);
      const where = `match-v2.1 ${r.name} (${r.requests[order[0]].bearer} first)`;
      compare(`${where} winner`, r.winner, model.send(r.requests[order[0]]), {});
      compare(`${where} loser`, r.loser, model.send(r.requests[order[1]]), {});
      compare(`${where} loser after`, r.loserAfter, model.send({ method: "GET", path: "/v2/match", bearer: r.requests[order[1]].bearer, body: null }), {});
    }
  }
  for (const want of ["waiting_alone", "waiting_with_others_elsewhere", "offer_order_similar_wait_nearest_first", "offer_order_longer_wait_first", "read_excludes_own_ticket", "switch_pairs", "switch_no_ticket_waiting", "switch_to_later_ticket", "switch_already_matched", "switch_unknown_ticket"]) {
    if (!m.cases.some((c) => c.name === want)) out.push(`match-v2.1: no ${want} case`);
  }
  if (!m.races.some((r) => r.name === "two_switches_one_ticket")) out.push(`match-v2.1: no two_switches_one_ticket race`);
  return out;
}

// The referee of v3.1 (protocol.md "v3.1"), checked without chess: the wire arithmetic of every Game,
// each answer against the Errors table and the order of checks, every digest a non-Move entry states
// against the Move before it, and every Move's digest against the Game of games.json it follows.
const REFEREE_CODES = ["illegal_move", "wrong_result", "wrong_hash"];
const isDigest = (h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h);
const RESULTS = ["1-0", "0-1", "1/2-1/2"];

/** The order of the referee's checks as the table of "What the referee checks" lists them. */
function refereeOrder(md) {
  const start = md.indexOf("\n### What the referee checks\n");
  if (start < 0) return [];
  const end = md.indexOf("\n### ", start + 1);
  return [...md.slice(start, end).matchAll(/^\| 422 \| `([a-z_]+)` \|/gm)].map((m) => m[1]);
}

export function refereeProblems(r, md, games, startDigest) {
  const out = [];
  const errorsAt = md.indexOf("\n## Errors\n");
  const errors = errorTable(md.slice(errorsAt, md.indexOf("\n## ", errorsAt + 1)));
  for (const code of REFEREE_CODES) {
    if (errors.get(code) !== 422) out.push(`referee: ${code} is not a 422 in the Errors table`);
    if (!r.cases.some((c) => c.expect?.error?.code === code)) out.push(`referee: no case refuses with ${code}`);
  }
  if (JSON.stringify(refereeOrder(md)) !== JSON.stringify(REFEREE_CODES)) {
    out.push(`referee: "What the referee checks" lists ${refereeOrder(md).join(", ")}, not ${REFEREE_CODES.join(", ")}`);
  }
  // Every Position a Game of games.json passes through, by its Moves so far.
  const known = new Map();
  for (const g of games.cases) {
    if (g.start) continue;
    g.moves.forEach((_, i) => known.set(g.moves.slice(0, i + 1).join(" "), g.digests[i]));
  }
  for (const c of r.cases) {
    const at = `referee ${c.name}`;
    if (!PINS.includes(c.pin)) out.push(`${at}: pin ${c.pin} is no pin`);
    let ply = 0;
    let digest = startDigest;
    const moves = [];
    let closed = false;
    let final = false;
    const wire = (e, i, stored) => {
      if (e.seq !== i + 1) out.push(`${at}: entry ${i + 1} has seq ${e.seq}`);
      if (!isDigest(e.hash)) out.push(`${at}: entry ${e.seq} has no digest`);
      if (c.pin === "1.0" && "result" in e) out.push(`${at}: entry ${e.seq} of a v1 Game carries result`);
      if ("result" in e && !RESULTS.includes(e.result)) out.push(`${at}: entry ${e.seq} carries result ${e.result}`);
      if (e.kind === "move") {
        if (e.ply !== ply + 1) out.push(`${at}: Move ${e.seq} has ply ${e.ply}, not ${ply + 1}`);
        if (e.side !== (e.ply % 2 === 1 ? "white" : "black")) out.push(`${at}: Move ${e.seq} by ${e.side} at ply ${e.ply}`);
        if (closed) out.push(`${at}: Move ${e.seq} after the end`);
        if (c.pin !== "1.0" && e.end && !("result" in e)) out.push(`${at}: Move ${e.seq} ends a v2 Game with no result`);
        if (!e.end && "result" in e) out.push(`${at}: Move ${e.seq} carries result without end`);
        if (stored) {
          moves.push(e.uci);
          ply = e.ply;
          digest = e.hash;
          const want = known.get(moves.join(" "));
          if (want !== undefined && want !== e.hash) out.push(`${at}: Move ${e.seq} states ${e.hash}, games.json ${want}`);
          if (e.end) closed = final = true;
        }
      } else {
        if (e.ply !== ply) out.push(`${at}: ${e.kind} ${e.seq} has ply ${e.ply}, not ${ply}`);
        const wrongHash = !stored && c.expect?.error?.code === "wrong_hash";
        if (!wrongHash && e.hash !== digest) out.push(`${at}: ${e.kind} ${e.seq} states ${e.hash}, the Position is ${digest}`);
        if (stored && ["resign", "drawAccept", "claim"].includes(e.kind)) closed = true;
        if (e.kind === "timeResult" && !c.closedByTime) out.push(`${at}: a timeResult on a Game not closed by time`);
      }
    };
    c.entries.forEach((e, i) => wire(e, i, true));
    if (c.closedByTime && (closed || c.append.kind !== "timeResult")) out.push(`${at}: closedByTime with a closed log or no timeResult`);
    wire(c.append, c.entries.length, false);
    const x = c.expect ?? {};
    if (x.status === 201) {
      if (x.error) out.push(`${at}: a stored entry with an error`);
      continue;
    }
    if (x.status !== 422 || !REFEREE_CODES.includes(x.error?.code)) {
      out.push(`${at}: expects ${x.status} ${x.error?.code}, not a referee refusal`);
      continue;
    }
    const keys = Object.keys(x.error).sort().join(",");
    const want = { illegal_move: "code", wrong_result: "code,result", wrong_hash: "code,hash" }[x.error.code];
    if (keys !== want) out.push(`${at}: ${x.error.code} carries ${keys}, not ${want}`);
    if (x.error.code === "illegal_move" && c.append.kind !== "move") out.push(`${at}: illegal_move on a ${c.append.kind}`);
    if (x.error.code === "wrong_result") {
      if (x.error.result !== null && !RESULTS.includes(x.error.result)) out.push(`${at}: wrong_result gives ${x.error.result}`);
      const stated = c.append.end || c.append.kind === "timeResult" ? (c.append.result ?? "end") : null;
      if (c.append.kind === "timeResult" && x.error.result === null) out.push(`${at}: a time Result refused with no Result`);
      if (stated === x.error.result) out.push(`${at}: wrong_result gives the Result the entry states`);
    }
    if (x.error.code === "wrong_hash") {
      if (!isDigest(x.error.hash) || x.error.hash === c.append.hash) out.push(`${at}: wrong_hash gives ${x.error.hash}`);
      if (c.append.kind !== "move" && x.error.hash !== digest) out.push(`${at}: wrong_hash on a ${c.append.kind} gives ${x.error.hash}, the Position is ${digest}`);
    }
  }
  return out;
}

const md = read("protocol.md").toString("utf8");
const v3 = JSON.parse(read("vectors/requests-v3.json").toString("utf8"));
const codes = JSON.parse(read("vectors/log-code.json").toString("utf8"));
const m21 = JSON.parse(read("vectors/match-v2.1.json").toString("utf8"));
failures.push(...problems(v3, md, codes));
failures.push(...matchProblems(m21, md));
const referee = JSON.parse(read("vectors/referee-v3.1.json").toString("utf8"));
const games = JSON.parse(read("vectors/games.json").toString("utf8"));
const moves = JSON.parse(read("vectors/moves.json").toString("utf8"));
const startDigest = moves.cases.find((c) => c.name === "the start Position").digest;
failures.push(...refereeProblems(referee, md, games, startDigest));

/**
 * Every problem in [c] (contacts-v3.2.json), derived again through WebCrypto, a second code path
 * beside the generator's node:crypto ECDH.
 */
async function contactProblems(c, md) {
  const out = [];
  const { subtle } = globalThis.crypto;
  const P256 = { name: "ECDH", namedCurve: "P-256" };
  const bytes = (s) => Buffer.from(s, "base64url");
  const relayForm = (k) => k.length === 87 && /^[A-Za-z0-9_-]+$/.test(k) && bytes(k).length === 65 && bytes(k)[0] === 4 && bytes(k).toString("base64url") === k;
  const ecdh = async (own, other) => {
    const raw = bytes(own.contactKey);
    const jwk = { kty: "EC", crv: "P-256", d: Buffer.from(own.privateKey, "hex").toString("base64url"), x: raw.subarray(1, 33).toString("base64url"), y: raw.subarray(33).toString("base64url") };
    const priv = await subtle.importKey("jwk", jwk, P256, false, ["deriveBits"]);
    const pub = await subtle.importKey("raw", bytes(other.contactKey), P256, false, []);
    return Buffer.from(await subtle.deriveBits({ name: "ECDH", public: pub }, priv, 256));
  };
  for (const d of c.derivation) {
    const at = `contacts-v3.2 ${d.name}`;
    let z;
    try {
      z = await ecdh(d.white, d.black);
      const back = await ecdh(d.black, d.white);
      if (!back.equals(z)) out.push(`${at}: Black's private key and White's contactKey give another z`);
    } catch (e) {
      out.push(`${at}: the keys do not import (${e.message})`);
      continue;
    }
    if (z.toString("hex") !== d.z) out.push(`${at}: z is ${z.toString("hex")}`);
    const [lo, hi] = [d.white.contactKey, d.black.contactKey].sort();
    const info = `${c.kdf.infoPrefix}.${lo}.${hi}`;
    if (info !== d.info) out.push(`${at}: info is not the prefix and the two keys in ASCII order`);
    const ikm = await subtle.importKey("raw", z, "HKDF", false, ["deriveBits"]);
    const secret = Buffer.from(await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: Buffer.from(info, "ascii") }, ikm, 256));
    if (secret.toString("hex") !== d.secret) out.push(`${at}: the secret is ${secret.toString("hex")}`);
    const mac = await subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    for (const { n, id } of d.ids) {
      const want = Buffer.from(await subtle.sign("HMAC", mac, Buffer.from(String(n), "ascii"))).toString("hex");
      if (want !== id) out.push(`${at}: id(${n}) is ${want}`);
    }
    if (d.ids.map((i) => i.n).join() !== "1,2,3") out.push(`${at}: the ids are not n = 1 to 3`);
  }
  if (!c.derivation.some((d) => d.white.contactKey > d.black.contactKey)) out.push("contacts-v3.2: no pair where Black's key sorts first");
  const byteOrder = (k1, k2) => Buffer.compare(bytes(k1), bytes(k2)) < 0;
  if (!c.derivation.some((d) => (d.white.contactKey < d.black.contactKey) !== byteOrder(d.white.contactKey, d.black.contactKey))) out.push("contacts-v3.2: no pair whose ASCII order is not its byte order");
  if (!c.derivation.some((d) => d.z.startsWith("00"))) out.push("contacts-v3.2: no pair whose z starts with a zero byte");
  for (const k of c.keys) {
    const at = `contacts-v3.2 key ${k.name}`;
    const relay = relayForm(k.contactKey) ? "accept" : "400";
    if (relay !== k.relay) out.push(`${at}: the Relay's form check gives ${relay}`);
    let onCurve = relay === "accept";
    if (onCurve) {
      try {
        await subtle.importKey("raw", bytes(k.contactKey), P256, false, []);
      } catch {
        onCurve = false;
      }
    }
    if ((onCurve ? "accept" : "refuse") !== k.phone) out.push(`${at}: a phone would ${onCurve ? "accept" : "refuse"} it`);
  }
  if (!c.derivation.some((d) => [d.white, d.black].some((k) => bytes(k.contactKey)[1] === 0 || bytes(k.contactKey)[33] === 0))) out.push("contacts-v3.2: no contactKey whose X or Y starts with a zero byte");
  for (const want of ["x_not_reduced", "off_curve", "compressed_point", "padded", "non_canonical_last_character", "v2_half"]) {
    if (!c.keys.some((k) => k.name === want)) out.push(`contacts-v3.2: no ${want} key`);
  }
  if (!c.keys.some((k) => k.relay === "accept" && k.phone === "refuse")) out.push("contacts-v3.2: no key the Relay stores and a phone refuses");
  const table = errorTable(md);
  for (const a of c.appends) {
    const at = `contacts-v3.2 append ${a.name}`;
    if (a.expect.code && table.get(a.expect.code) !== a.expect.status) out.push(`${at}: ${a.expect.status} ${a.expect.code} is not in protocol.md "Errors"`);
    const key = a.append.contactKey;
    if (key !== undefined && a.append.kind === "contactOffer" && a.append.contact === undefined && !relayForm(key) && a.expect.status !== 400) out.push(`${at}: a contactKey of the wrong form is not refused`);
  }
  for (const want of ["offer_with_both_fields", "offer_with_neither_field", "retry_after_forgetting", "second_offer_same_seat"]) {
    if (!c.appends.some((a) => a.name === want)) out.push(`contacts-v3.2: no ${want} append`);
  }
  if (!md.includes(`\`${c.kdf.infoPrefix}\``)) out.push(`contacts-v3.2: protocol.md does not name the info prefix ${c.kdf.infoPrefix}`);
  return out;
}

const contacts = JSON.parse(read("vectors/contacts-v3.2.json").toString("utf8"));
failures.push(...(await contactProblems(contacts, md)));
const contactBreaks = [
  ["a secret changed", (c) => (c.derivation[0].secret = "0".repeat(64))],
  ["an id changed", (c) => (c.derivation[1].ids[2].id = "f".repeat(64))],
  ["info with the keys in Seat order", (c) => { const d = c.derivation.find((d) => d.white.contactKey > d.black.contactKey); d.info = `${c.kdf.infoPrefix}.${d.white.contactKey}.${d.black.contactKey}`; }],
  ["info with the keys in byte order", (c) => {
    const d = c.derivation.find((d) => d.name === "ascii_order_is_not_byte_order");
    const [lo, hi] = [d.white.contactKey, d.black.contactKey].sort((x, y) => Buffer.compare(Buffer.from(x, "base64url"), Buffer.from(y, "base64url")));
    d.info = `${c.kdf.infoPrefix}.${lo}.${hi}`;
  }],
  ["Black's private key swapped for another", (c) => (c.derivation[0].black.privateKey = c.derivation[1].black.privateKey)],
  ["z with its leading zero stripped", (c) => { const d = c.derivation.find((d) => d.z.startsWith("00")); d.z = d.z.slice(2); }],
  ["a retry after forgetting refused", (c) => (c.appends.find((a) => a.name === "retry_after_forgetting").expect = { status: 409, code: "seq_conflict" }) && c.appends.splice(c.appends.findIndex((a) => a.name === "retry_after_forgetting"), 1)],
  ["an append answered with a code the Errors table lacks", (c) => (c.appends[1].expect.code = "bad_contact")],
  ["an off-curve key a phone accepts", (c) => (c.keys.find((k) => k.name === "off_curve").phone = "accept")],
  ["a padded key the Relay accepts", (c) => (c.keys.find((k) => k.name === "padded").relay = "accept")],
];
for (const [what, change] of contactBreaks) {
  const broken = structuredClone(contacts);
  change(broken);
  if ((await contactProblems(broken, md)).length === 0) failures.push(`self-test: ${what} was not caught`);
}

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
  ["a page link with times above 40", (v) => v.page.links.push("/?sample=huge&times=41")],
  ["a page link with a Log code number in times", (v) => v.page.links.push("/?times=612345678")],
  ["a page link with a run of 7 digits in the path", (v) => v.page.links.push("/play/1234567")],
  ["a page link with 8 hex characters in the path", (v) => v.page.links.push("/play/f7b3d772")],
  ["a page link with an unknown query word", (v) => v.page.links.push("/?game=1")],
  ["a page path added to the vectors only", (v) => v.page.paths.push("/log/")],
  ["a query word added to the vectors only", (v) => (v.page.query.check = ["1", "2"])],
  ["an append whose v is not the Game's pin (request)", (v) => (v.requests.find((r) => r.name === "events_append").example.body.v = "1.0")],
  ["an append with v of no pin", (v) => (v.requests.find((r) => r.name === "events_append").example.body.v = "3.1")],
  ["an append of another pin that succeeds (case)", (v) => (v.cases.find((c) => c.name === "append_v3_on_v2_game").status = 201, v.cases.find((c) => c.name === "append_v3_on_v2_game").code = null)],
  ["a version_mismatch that names the wrong pin", (v) => (v.cases.find((c) => c.name === "append_v3_on_v2_game").extra.gameV = "3.0")],
  ["a create answer with no pin", (v) => delete v.requests.find((r) => r.name === "games_create").response.body.v],
  ["a create given the v3 pin while major 2 is served", (v) => (v.requests.find((r) => r.name === "games_create").response.body.v = "3.0")],
  ["a matched answer with no pin", (v) => delete v.requests.find((r) => r.name === "match_read").response.body.v],
  ["a ticket_matched error with no pin", (v) => delete v.requests.find((r) => r.name === "match_cancel").response.body.error.v],
  ["a sync result whose game says no pin", (v) => delete v.requests.find((r) => r.name === "sync").response.body.results.find((r) => r.ok).game.v],
  ["gameV 1.0 accepted", (v) => Object.assign(v.cases.find((c) => c.name === "v3_create_gamev_1"), { status: 201, code: null, extra: { v: "1.0" } })],
  ["a rematch of a 2.0 Game pinned 3.0 after the flip", (v) => (v.cases.find((c) => c.name === "v3_rematch_of_v2_game_after_flip").extra.v = "3.0")],
  ["the default pin not flipped after major 2 is retired", (v) => (v.cases.find((c) => c.name === "v3_create_default_after_flip").extra.v = "2.0")],
  ["a cross-major pairing pinned 3.0 while major 2 is served", (v) => (v.cases.find((c) => c.name === "cross_major_pairing").extra.v = "3.0")],
  ["an unknown v3 path answered 405", (v) => Object.assign(v.cases.find((c) => c.name === "not_found"), { status: 405, code: "method_not_allowed" })],
  ["a wrong method answered 404", (v) => Object.assign(v.cases.find((c) => c.name === "method_not_allowed"), { status: 404, code: "not_found" })],
  ["a rate limit with the wrong status", (v) => (v.cases.find((c) => c.name === "rate_limited_find").status = 400)],
  ["a rate-limit case back on an exact repeat count", (v) => { const c = v.cases.find((c) => c.name === "rate_limited_create"); delete c.rateLimit; c.repeat = 11; }],
  ["a rate-limit case expecting the refusal on request limit + 1", (v) => (v.cases.find((c) => c.name === "rate_limited_find").rateLimit.by = 31)],
  ["a rate-limit case allowing more than the margin", (v) => (v.cases.find((c) => c.name === "rate_limited_create").rateLimit.by = 20)],
  ["a rate-limit case with another limit than protocol.md's", (v) => Object.assign(v.cases.find((c) => c.name === "rate_limited_find").rateLimit, { limit: 10, by: 13 })],
  ["a rate-limit case with no Retry-After", (v) => delete v.cases.find((c) => c.name === "rate_limited_find").rateLimit.retryAfter],
  ["a rateLimit on a case that is not rate_limited", (v) => (v.cases.find((c) => c.name === "not_found").rateLimit = { limit: 10, windowSeconds: 60, by: 13, retryAfter: 60 })],
  ["the rate_limited_create case removed", (v) => (v.cases = v.cases.filter((c) => c.name !== "rate_limited_create"))],
  ["a bare ? not refused", (v) => (v.cases.find((c) => c.name === "empty_query_string").status = 200)],
  ["a live ticket whose last character is not canonical", (v) => v.live.valid.push({ header: v.live.invalid.find((c) => c.why.includes("canonical")).header, ticket: "x" })],
  ["the cross-major pairing case removed", (v) => (v.cases = v.cases.filter((c) => c.name !== "cross_major_pairing"))],
  ["a switch answer with no pin", (v) => delete v.requests.find((r) => r.name === "match_switch").response.body.v],
  ["a switch pairing given the Tickets' 3.0 while major 2 is served", (v) => (v.cases.find((c) => c.name === "switch_pairing_default_pin").extra.v = "3.0")],
  ["a switch whose 401 comes before a malformed timeControl", (v) => Object.assign(v.cases.find((c) => c.name === "switch_bad_time_control"), { status: 401, code: "bad_seat_secret" })],
  ["a well-formed switch with no bearer not answered 401", (v) => Object.assign(v.cases.find((c) => c.name === "switch_missing_bearer"), { status: 404, code: "ticket_not_found" })],
  ["a switch that succeeds with no matched answer", (v) => delete v.cases.find((c) => c.name === "switch_pairing_default_pin").extra],
  ["the switch's no_ticket_waiting case removed", (v) => (v.cases = v.cases.filter((c) => c.name !== "switch_no_ticket_waiting"))],
  ["a switch's ticket_matched with no pin", (v) => delete v.cases.find((c) => c.name === "switch_ticket_matched").extra.v],
  ["a switch's ticket_matched with no matched answer", (v) => delete v.cases.find((c) => c.name === "switch_ticket_matched").extra],
  ["a switch whose bearer opened no Ticket answered no_ticket_waiting", (v) => Object.assign(v.cases.find((c) => c.name === "switch_ticket_not_found"), { status: 409, code: "no_ticket_waiting" })],
  ["v3 waitingTimeControls listing the caller's own Time Control", (v) => v.cases.find((c) => c.name === "waiting_time_controls_v3").extra.waitingTimeControls.push({ kind: "correspondence", days: 3 })],
  ["v3 waitingTimeControls listing a Time Control no one waits at", (v) => (v.cases.find((c) => c.name === "waiting_time_controls_v3").extra.waitingTimeControls[0].days = 1)],
  ["the v3 waitingTimeControls case removed", (v) => (v.cases = v.cases.filter((c) => c.name !== "waiting_time_controls_v3"))],
];
for (const [what, change] of breaks) {
  const broken = clone();
  change(broken);
  if (problems(broken, md, codes).length === 0) failures.push(`self-test: ${what} was not caught`);
}
const proseBreaks = [
  ["a prose table row missing from the vectors", (m) => m.replace("| `POST /v3/find` |", "| `POST /v3/search` |")],
  ["the v3 switch row missing from the table", (m) => m.replace(/^\| `POST \/v3\/match\/switch` \|.*\n/m, "")],
  ["a page path added to the prose only", (m) => m.replace("- The page's paths are `/` and `/play/`.", "- The page's paths are `/`, `/log/` and `/play/`.")],
  ["a query word added to the prose only", (m) => m.replace("`check` with `1`.", "`check` with `1`; `game` with `1`.")],
  ["the prose's times bound raised", (m) => m.replace("whole number from 1 to 40", "whole number from 1 to 400")],
  ["another rate-limit margin in the prose", (m) => m.replace("RATE_LIMIT_MARGIN = 3.", "RATE_LIMIT_MARGIN = 5.")],
  ["the rate-limit margin gone from the prose", (m) => m.replace("RATE_LIMIT_MARGIN = 3.", "")],
];
for (const [what, change] of proseBreaks) {
  const changed = change(md);
  if (changed === md) failures.push(`self-test: ${what}: the prose it changes is gone`);
  else if (problems(v3, changed, codes).length === 0) failures.push(`self-test: ${what} was not caught`);
}

// The offer order itself, on lists v2's three Time Controls cannot make: groups never chain, the
// hour is inclusive, and inside a group nearer comes first, then shorter.
const minute = 60_000;
for (const [what, waiting, own, want] of [
  ["no chain", [{ days: 1, opened: 0 }, { days: 3, opened: 50 * minute }, { days: 7, opened: 100 * minute }], 5, [3, 1, 7]],
  ["exactly an hour is similar", [{ days: 1, opened: 0 }, { days: 3, opened: 60 * minute }], 7, [3, 1]],
  ["an hour and a millisecond is not", [{ days: 1, opened: 0 }, { days: 3, opened: 60 * minute + 1 }], 7, [1, 3]],
  ["equally near: shorter first", [{ days: 7, opened: 0 }, { days: 3, opened: 10 * minute }], 5, [3, 7]],
  ["same time: nearer first", [{ days: 1, opened: 0 }, { days: 7, opened: 0 }, { days: 14, opened: 200 * minute }], 3, [1, 7, 14]],
]) {
  const got = offerOrder(waiting, own);
  if (JSON.stringify(got) !== JSON.stringify(want)) failures.push(`offer order, ${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
}

const matchBreaks = [
  ["a similar wait not broken by nearest", (m) => m.cases.find((c) => c.name === "offer_order_similar_wait_nearest_first").response.body.waitingTimeControls.reverse()],
  ["a longer wait not first", (m) => m.cases.find((c) => c.name === "offer_order_longer_wait_first").response.body.waitingTimeControls.reverse()],
  ["61 minutes counted as a similar wait", (m) => (m.cases.find((c) => c.name === "offer_order_similar_wait_nearest_first").before[1].openedAtMinute = 61)],
  ["a vector with another similar wait", (m) => (m.similarWaitMs = 7_200_000)],
  ["waitingTimeControls out of order", (m) => m.cases.find((c) => c.name === "waiting_with_others_elsewhere").response.body.waitingTimeControls.reverse()],
  ["waitingTimeControls listing the caller's own Time Control", (m) => m.cases.find((c) => c.name === "read_excludes_own_ticket").response.body.waitingTimeControls.push({ kind: "correspondence", days: 3 })],
  ["an empty waitingTimeControls on the 2.0 answer", (m) => (m.cases.find((c) => c.name === "waiting_alone").response.body.waitingTimeControls = [])],
  ["a Time Control listed twice", (m) => m.cases.find((c) => c.name === "waiting_with_others_elsewhere").response.body.waitingTimeControls.push({ kind: "correspondence", days: 7 })],
  ["a switch that keeps the caller's Time Control", (m) => (m.cases.find((c) => c.name === "switch_pairs").response.body.timeControl.days = 3)],
  ["the waiting Ticket given the switcher's Time Control", (m) => (m.cases.find((c) => c.name === "switch_pairs").after[0].response.body.timeControl.days = 3)],
  ["a switch that pairs with a Ticket at another Time Control", (m) => (m.cases.find((c) => c.name === "switch_pairs").after[1].response.body = { status: "matched", gameId: "x", side: "white", timeControl: { kind: "correspondence", days: 1 }, startedAt: 1, serverTime: 1 })],
  ["the other waiting Ticket still told of the paired Time Control", (m) => (m.cases.find((c) => c.name === "switch_pairs").after[1].response.body.waitingTimeControls = [{ kind: "correspondence", days: 7 }])],
  ["a refused switch that loses the Ticket", (m) => (m.cases.find((c) => c.name === "switch_no_ticket_waiting").after[0].response = { status: 404, body: { error: { code: "ticket_not_found", message: "x" } } })],
  ["the refusal with another status", (m) => (m.cases.find((c) => c.name === "switch_no_ticket_waiting").response.status = 404)],
  ["a race both win", (m) => (m.races[0].loser = m.races[0].winner)],
  ["the waiting player told of a later Ticket", (m) => (m.cases.find((c) => c.name === "read_excludes_own_ticket").after[0].response.body.waitingTimeControls = [{ kind: "correspondence", days: 3 }])],
  ["a switch that joins a later Ticket", (m) => Object.assign(m.cases.find((c) => c.name === "switch_to_later_ticket").response, { status: 200, body: { status: "matched", gameId: "x", side: "white", timeControl: { kind: "correspondence", days: 7 }, startedAt: 1, serverTime: 1 } })],
  ["a race loser that stops waiting", (m) => (m.races[0].loserAfter = { status: 404, body: { error: { code: "ticket_not_found", message: "x" } } })],
];
for (const [what, change] of matchBreaks) {
  const broken = structuredClone(m21);
  change(broken);
  if (matchProblems(broken, md).length === 0) failures.push(`self-test: ${what} was not caught`);
}
for (const [what, change] of [
  ["the switch's Endpoints row removed", (t) => t.replace("| `POST /v2/match/switch` |", "| `POST /v2/match/move` |")],
  ["the refusal's Errors row removed", (t) => t.replace("| 409 | `no_ticket_waiting` |", "| 409 | `nobody_waiting` |")],
  ["another similar wait in the prose", (t) => t.replace("SIMILAR_WAIT_MS = 3,600,000 (1 hour)", "SIMILAR_WAIT_MS = 7,200,000 (2 hours)")],
]) {
  const changed = change(md);
  if (changed === md) failures.push(`self-test: ${what}: the prose it changes is gone`);
  else if (matchProblems(m21, changed).length === 0) failures.push(`self-test: ${what} was not caught`);
}

const refereeBreaks = [
  ["a refusal with an unknown code", (r) => (r.cases.find((c) => c.expect.status === 422).expect.error.code = "refused")],
  ["a refusal answered 409", (r) => (r.cases.find((c) => c.expect.status === 422).expect.status = 409)],
  ["a wrong_result with no result", (r) => delete r.cases.find((c) => c.expect.error?.code === "wrong_result").expect.error.result],
  ["a wrong_hash with no hash", (r) => delete r.cases.find((c) => c.expect.error?.code === "wrong_hash").expect.error.hash],
  ["a wrong_hash that gives the hash sent", (r) => { const c = r.cases.find((c) => c.expect.error?.code === "wrong_hash"); c.expect.error.hash = c.append.hash; }],
  ["every wrong_hash case removed", (r) => (r.cases = r.cases.filter((c) => c.expect.error?.code !== "wrong_hash"))],
  ["a stored entry out of seq", (r) => (r.cases.find((c) => c.entries.length > 2).entries[1].seq = 7)],
  ["a Move by the side not to move", (r) => (r.cases.find((c) => c.entries.length > 2).entries[1].side = "white")],
  ["a draw offer with the digest of another Position", (r) => (r.cases.find((c) => c.name === "a draw offer with the digest of the Position").append.hash = "1".repeat(64))],
  ["a Move whose digest disagrees with games.json", (r) => (r.cases[0].entries[0].hash = "1".repeat(64))],
  ["a v1 entry with result", (r) => (r.cases.find((c) => c.pin === "1.0" && c.append.end).append.result = "0-1")],
  ["a v2 final Move with no result", (r) => delete r.cases.find((c) => c.pin !== "1.0" && c.append.end && c.expect.status === 201).append.result],
  ["a timeResult on an open log", (r) => delete r.cases.find((c) => c.closedByTime).closedByTime],
  ["a wrong_result that gives the stated Result", (r) => { const c = r.cases.find((c) => c.name === "a draw stated on a checkmate"); c.expect.error.result = "1/2-1/2"; }],
  ["illegal_move on a draw offer", (r) => (r.cases.find((c) => c.name === "a draw offer with the digest of another Position").expect = { status: 422, error: { code: "illegal_move" } })],
];
for (const [what, change] of refereeBreaks) {
  const broken = structuredClone(referee);
  change(broken);
  if (refereeProblems(broken, md, games, startDigest).length === 0) failures.push(`self-test: ${what} was not caught`);
}
const refereeProseBreaks = [
  ["the illegal_move row removed from the Errors table", (t) => t.replace("| 422 | `illegal_move` | v3.1:", "| 409 | `illegal_move` | v3.1:")],
  ["the referee's checks listed in another order", (t) => t.replace(/(\n\| 422 \| `illegal_move` \| A `move`[^\n]*)(\n\| 422 \| `wrong_result` \|[^\n]*)/, "$2$1")],
];
for (const [what, change] of refereeProseBreaks) {
  const changed = change(md);
  if (changed === md) failures.push(`self-test: ${what}: the prose it changes is gone`);
  else if (refereeProblems(referee, changed, games, startDigest).length === 0) failures.push(`self-test: ${what} was not caught`);
}

if (failures.length) {
  for (const f of failures) console.error(`protocol: ${f}`);
  process.exit(1);
}
console.log(
  `protocol: ${json.length} JSON files parse; ${rulesCases} rules cases match vectors/manifest.json; the word list is the EFF short word list 1 (1296 words); ` +
    `${v3.requests.length} v3 requests match protocol.md and carry no id or Log code in their paths; ` +
    `${v3.cases.length} cases, ${v3.live.valid.length + v3.live.invalid.length + v3.live.refused.length} live lists and ${v3.page.links.length} page links check; ` +
    `${m21.cases.length} v2.1 match cases and ${m21.races.length} race replay on the Matchmaker model; the offer order holds; ` +
    `${referee.cases.length} referee cases check against games.json and the order of checks; ` +
    `${contacts.derivation.length} Contact derivations and ${contacts.keys.length} Contact keys check through WebCrypto; ` +
    `${breaks.length + proseBreaks.length + matchBreaks.length + 3 + refereeBreaks.length + refereeProseBreaks.length + contactBreaks.length} deliberate breaks are caught`,
);
