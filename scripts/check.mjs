// Checks what every client relies on: each JSON file parses, and the word list is the EFF short
// word list 1, byte for byte. Run: node scripts/check.mjs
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

if (failures.length) {
  for (const f of failures) console.error(`protocol: ${f}`);
  process.exit(1);
}
console.log(`protocol: ${json.length} JSON files parse; the word list is the EFF short word list 1 (1296 words)`);
