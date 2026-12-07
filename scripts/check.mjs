// Checks what every client relies on: each JSON file parses, the word list is the EFF short word
// list 1, byte for byte, and no v3 request in vectors/requests-v3.json carries an id in its path.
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
const words = read("eff_short_wordlist_1.txt");
const sha = createHash("sha256").update(words).digest("hex");
if (sha !== WORDLIST_SHA256) failures.push(`eff_short_wordlist_1.txt changed: sha256 ${sha}`);
const lines = words.toString("utf8").trimEnd().split("\n");
if (lines.length !== 1296) failures.push(`eff_short_wordlist_1.txt has ${lines.length} lines, not 1296`);

const GAME_ID = /^[0-9a-f]{64}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const V3_PATH = /^\/v3(\/[a-z]+(-[a-z]+)*)*$/;
const v3 = JSON.parse(read("vectors/requests-v3.json").toString("utf8"));
const seen = new Set();
const leaves = (value) => (value && typeof value === "object" ? Object.values(value).flatMap(leaves) : [String(value)]);
for (const { name, method, path, example } of v3.requests) {
  const where = `requests-v3.json ${name}`;
  if (method !== "GET" && method !== "POST") failures.push(`${where}: method ${method}, not GET or POST`);
  if (path !== "/health" && !V3_PATH.test(path)) failures.push(`${where}: path ${path} has something other than lowercase words`);
  if (seen.has(`${method} ${path}`)) failures.push(`${where}: ${method} ${path} is listed twice`);
  seen.add(`${method} ${path}`);
  if (method === "GET" && example.body !== null) failures.push(`${where}: a GET has a body`);
  if (method === "POST" && typeof example.body?.v !== "string") failures.push(`${where}: a POST body has no v`);
  const values = [...leaves(example.body), ...leaves(example.headers).flatMap((h) => h.split(/[\s,]+/))].filter((x) => x.length >= 8);
  for (const value of values) {
    for (const piece of new Set([value, value.replace(/^(game|seat)\./, "")])) {
      if (piece.length >= 8 && path.includes(piece)) failures.push(`${where}: the path holds ${piece}`);
    }
  }
}
const parseLive = (header) => {
  const values = header.split(",").map((x) => x.trim());
  const games = values.filter((x) => x.startsWith("game.")).map((x) => x.slice(5));
  const seats = values.filter((x) => x.startsWith("seat.")).map((x) => x.slice(5));
  const ok =
    values.length === 3 && values.includes("chessfax.v3") && games.length === 1 && seats.length === 1 && GAME_ID.test(games[0]) && SECRET.test(seats[0]);
  return ok ? { gameId: games[0], seatSecret: seats[0] } : null;
};
for (const c of v3.live.valid) {
  const got = parseLive(c.header);
  if (got?.gameId !== c.gameId || got?.seatSecret !== c.seatSecret) failures.push(`requests-v3.json live: valid ${c.header} does not parse`);
}
for (const c of v3.live.invalid) if (parseLive(c.header)) failures.push(`requests-v3.json live: invalid (${c.why}) parses`);

if (failures.length) {
  for (const f of failures) console.error(`protocol: ${f}`);
  process.exit(1);
}
console.log(`protocol: ${json.length} JSON files parse; the word list is the EFF short word list 1 (1296 words); ${v3.requests.length} v3 requests carry no id in their paths`);
