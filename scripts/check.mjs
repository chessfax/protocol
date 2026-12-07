// Checks what every client relies on: each JSON file parses, the rules files match
// vectors/manifest.json, and the word list is the EFF short word list 1, byte for byte. Run: node scripts/check.mjs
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
const words = read("eff_short_wordlist_1.txt");
const sha = createHash("sha256").update(words).digest("hex");
if (sha !== WORDLIST_SHA256) failures.push(`eff_short_wordlist_1.txt changed: sha256 ${sha}`);
const lines = words.toString("utf8").trimEnd().split("\n");
if (lines.length !== 1296) failures.push(`eff_short_wordlist_1.txt has ${lines.length} lines, not 1296`);

if (failures.length) {
  for (const f of failures) console.error(`protocol: ${f}`);
  process.exit(1);
}
console.log(`protocol: ${json.length} JSON files parse; ${rulesCases} rules cases match vectors/manifest.json; the word list is the EFF short word list 1 (1296 words)`);
