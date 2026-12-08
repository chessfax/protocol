#!/usr/bin/env node
// Plants one bug at a time in a copy of rules/chess.js and holds each copy to the vectors
// (scripts/rules-vectors.mjs) and to random Games from python-chess (rules/check-games.mjs): a
// planted bug the vectors do not catch is a hole in the suite.
//
//   PYTHON=<python with chess==1.11.2> node scripts/rules-mutations.mjs [games]
//
// Each bug replaces one line's text, found exactly once in chess.js. Prints, per bug, whether the
// vectors and the random Games ([games] of them, 200 unless given, seed 1) catch it, and exits
// non-zero if the vectors miss any bug, if its text is not found exactly once, or if the unchanged
// copy fails either. Not run in CI: it takes a few minutes.

import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RULES = join(ROOT, "rules");
const SOURCE = readFileSync(join(RULES, "chess.js"), "utf8");
const VECTORS = join(ROOT, "scripts", "rules-vectors.mjs");
const GAMES = process.argv[2] ?? "200";

const BUGS = [
  ["castling rights kept after a rook is captured on its corner",
    "for (const sq of [move.from, move.to]) for (const right", "for (const sq of [move.from]) for (const right"],
  ["the FEN fields leave out castling rights",
    'return `${ranks.join("/")} ${pos.white ? "w" : "b"} ${pos.castling || "-"} ${ep < 0 ? "-" : squareName(ep)}`;',
    'return `${ranks.join("/")} ${pos.white ? "w" : "b"} - ${ep < 0 ? "-" : squareName(ep)}`;'],
  ["the FEN fields leave out the side to move",
    'return `${ranks.join("/")} ${pos.white ? "w" : "b"} ${pos.castling || "-"} ${ep < 0 ? "-" : squareName(ep)}`;',
    'return `${ranks.join("/")} w ${pos.castling || "-"} ${ep < 0 ? "-" : squareName(ep)}`;'],
  ["the 50-move rule is tested before repetition",
    'if (repeated) return "repetition";', 'if (pos.halfmove >= 100) return "fifty-move"; if (repeated) return "repetition";'],
  ["the 50-move rule only at exactly 100",
    'if (pos.halfmove >= 100) return "fifty-move";', 'if (pos.halfmove === 100) return "fifty-move";'],
  ["king and knight against king and knight is a draw",
    'if (rest.length === 1) return "BN".includes(kind(rest[0]));',
    'if (rest.length === 1 || (rest.length === 2 && rest.every((p) => kind(p) === "N") && isWhite(rest[0]) !== isWhite(rest[1]))) return rest.every((p) => "BN".includes(kind(p)));'],
  ["castling SAN returned before its check suffix",
    'text = move.to > move.from ? "O-O" : "O-O-O";', 'return move.to > move.from ? "O-O" : "O-O-O";'],
  ["a promotion that mates is written with +",
    'if (inCheck(after)) text += legalMoves(after).length ? "+" : "#";',
    'if (inCheck(after)) text += legalMoves(after).length || move.promo ? "+" : "#";'],
  ["en passant that gives check has no suffix",
    'if (inCheck(after)) text += legalMoves(after).length ? "+" : "#";',
    'if (inCheck(after) && !(kind(piece) === "P" && move.to === pos.ep)) text += legalMoves(after).length ? "+" : "#";'],
  ["Moves accepted after a Result",
    "const legal = end ? [] : legalMoves(pos);", "const legal = legalMoves(pos);"],
  ["castling through an attacked square",
    "if (empty.some((s) => board[s]) || safe.some((s) => attacked(board, s, !white))) continue;",
    "if (empty.some((s) => board[s]) || attacked(board, safe[1], !white)) continue;"],
  ["castling out of check",
    "if (from !== home || attacked(board, home, !white)) return;", "if (from !== home) return;"],
  ["queenside castling refused when b1 is attacked",
    '[white ? "Q" : "q", home - 4, [home - 1, home - 2, home - 3], [home - 1, home - 2]],',
    '[white ? "Q" : "q", home - 4, [home - 1, home - 2, home - 3], [home - 1, home - 2, home - 3]],'],
  ["castling rights kept after a king Move",
    'const lost = { 0: "Q", 4: "KQ", 7: "K", 56: "q", 60: "kq", 63: "k" };', 'const lost = { 0: "Q", 4: "", 7: "K", 56: "q", 60: "", 63: "k" };'],
  ["bishops on both colours are insufficient material",
    "return shades.size === 1;", "return true;"],
  ["stalemate reported as checkmate",
    'if (!legalMoves(pos).length) return inCheck(pos) ? "checkmate" : "stalemate";', 'if (!legalMoves(pos).length) return "checkmate";'],
  ["en passant SAN without x",
    "const capture = Boolean(pos.board[move.to]) || (kind(piece) === \"P\" && move.to === pos.ep);", "const capture = Boolean(pos.board[move.to]);"],
  ["the halfmove clock not reset by a capture",
    'const halfmove = kind(piece) === "P" || captured ? 0 : pos.halfmove + 1;', 'const halfmove = kind(piece) === "P" ? 0 : pos.halfmove + 1;'],
  ["the FEN fields keep an en passant square with no legal capture",
    'legalMoves(pos).some((m) => m.to === pos.ep && kind(pos.board[m.from]) === "P") ? pos.ep : -1);',
    'true ? pos.ep : -1);'],
  ["a lone king wins on time",
    'if (left.length === 1) return "1/2-1/2";', 'if (left.length === 0) return "1/2-1/2";'],
  ["a king and knight draw on time",
    'if (left.length === 1) return "1/2-1/2";', 'if (left.length <= 2) return "1/2-1/2";'],
  ["promotion to a queen only",
    'if (Math.floor(to / 8) === last) for (const promo of "qrbn")', 'if (Math.floor(to / 8) === last) for (const promo of "q")'],
  ["SAN disambiguates by rank before file",
    "if (!rivals.some((m) => m.from % 8 === move.from % 8)) from = name[0];",
    "if (!rivals.some((m) => Math.floor(m.from / 8) === Math.floor(move.from / 8))) from = name[1];"],
  ["a promotion letter accepted on a Move that is no promotion",
    'm.promo === (text[4] ?? ""))', '(m.promo === (text[4] ?? "") || !m.promo))'],
];

const work = mkdtempSync(join(tmpdir(), "rules-mutations-"));
const games = join(work, "games.jsonl");
writeFileSync(games, execFileSync(process.env.PYTHON ?? "python3", [join(ROOT, "scripts", "random-games.py"), "--seed", "1", "--games", GAMES], { maxBuffer: 1 << 30 }));

function exec(args, stdin) {
  return new Promise((done) => {
    const child = spawn(process.execPath, args, { stdio: [stdin === undefined ? "ignore" : openSync(stdin, "r"), "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("close", (code) => done({ code, out }));
  });
}

async function run(name, source) {
  const dir = join(work, String(run.n = (run.n ?? 0) + 1).padStart(2, "0"));
  mkdirSync(dir);
  for (const file of ["check-games.mjs", "package.json"]) copyFileSync(join(RULES, file), join(dir, file));
  writeFileSync(join(dir, "chess.js"), source);
  const vectors = await exec([VECTORS, join(dir, "chess.js")]);
  const random = await exec([join(dir, "check-games.mjs")], games);
  return {
    name,
    vectors: vectors.code !== 0,
    random: random.code !== 0,
    first: vectors.out.split("\n").find((l) => l.includes(" | ")) ?? "",
    firstRandom: random.out.split("\n").slice(0, 2).join(" ").trim(),
  };
}

let bad = 0;
const jobs = [() => run("unchanged", SOURCE)];
for (const [name, find, replace] of BUGS) {
  const found = SOURCE.split(find).length - 1;
  if (found !== 1) {
    console.log(`TEXT NOT FOUND ONCE (${found}): ${name}`);
    bad++;
    continue;
  }
  jobs.push(() => run(name, SOURCE.replace(find, replace)));
}

const results = [];
let next = 0;
await Promise.all(Array.from({ length: Math.min(availableParallelism(), jobs.length) }, async () => {
  while (next < jobs.length) results.push(await jobs[next++]());
}));
rmSync(work, { recursive: true, force: true });

const control = results.find((r) => r.name === "unchanged");
if (control.vectors || control.random) {
  console.log(`the unchanged chess.js fails: ${control.first} ${control.firstRandom}`);
  bad++;
}
let byVectors = 0, byRandom = 0;
for (const [name] of BUGS) {
  const r = results.find((x) => x.name === name);
  if (!r) continue;
  byVectors += r.vectors;
  byRandom += r.random;
  if (!r.vectors) bad++;
  console.log(`${r.vectors ? "vectors catch" : "VECTORS MISS"}, ${r.random ? "random Games catch" : "random Games miss"}: ${name}`);
  if (r.random) console.log(`    ${r.firstRandom}`);
}
console.log(`rules-mutations: of ${BUGS.length} planted bugs, the vectors catch ${byVectors} and ${GAMES} random Games catch ${byRandom}`);
process.exit(bad ? 1 : 0);
