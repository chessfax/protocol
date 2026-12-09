// Writes vectors/rating-v3.4.json: v3.4's rating note (bytes, Ed25519 signature, ids, tokens), the
// notes a Relay and a phone refuse, the Glicko-2 update and one note's life across overlapping Games.
// `node scripts/rating-vectors.mjs` writes the file; `--check` fails if the file differs.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { period, update, forfeit, START } from "../rating/glicko2.js";
import { b64u, decode, encodeBody, nextId, sign, signedBytes, spentTag, token, verify } from "../rating/note.js";

const OUT = new URL("../vectors/rating-v3.4.json", import.meta.url);
const hex = (b) => Buffer.from(b).toString("hex");
const sha = (s) => createHash("sha256").update(s).digest();
const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");

/** A fixed test key: its 32-byte seed is the SHA-256 of a label. */
async function testKey(kid) {
  const seed = sha(`chessfax rating vector key ${kid}`);
  const privateKey = await crypto.subtle.importKey("pkcs8", Buffer.concat([PKCS8_ED25519, seed]), { name: "Ed25519" }, true, ["sign"]);
  const jwk = await crypto.subtle.exportKey("jwk", privateKey);
  const publicKey = Buffer.from(jwk.x, "base64url");
  return { kid, seed: hex(seed), publicKey: b64u(publicKey), privateKey, raw: publicKey };
}

const seatHash = (label) => sha(sha(`seat ${label}`));

function shown(note) {
  return {
    kid: note.kid,
    rating: note.rating,
    deviation: note.deviation,
    volatility: note.volatility,
    games: note.games,
    conduct: note.conduct,
    day: note.day,
    id: hex(note.id),
    open: note.open.map(hex),
  };
}

async function signed(name, note, key) {
  const text = await sign(note, key.privateKey);
  const body = encodeBody(note);
  return { name, fields: shown(note), body: hex(body), signed: hex(signedBytes(body)), text };
}

async function build() {
  const k1 = await testKey(1);
  const k2 = await testKey(2);
  const k9 = await testKey(9);
  const seats = Object.fromEntries(await Promise.all("ABCDE".split("").map(async (s) => [s, seatHash(s)])));
  const tokens = Object.fromEntries(await Promise.all(Object.entries(seats).map(async ([s, h]) => [s, await token(h)])));

  // One note's life: Tickets for A, B and C, B won, C lost by resignation, A drawn; D cancelled, a
  // renewal, E's Game gone from the Relay (a forfeit). Opponents are what they showed at their Tickets.
  const life = [];
  let note = { kid: 1, ...START, games: 0, conduct: 0, day: "2026-12-14", id: await nextId(null, "match", seats.A), open: [tokens.A] };
  life.push({ request: "match", seat: "A", presented: "new", day: note.day, ...(await signed("after Ticket A", note, k1)) });
  const step = async (request, seat, day, change, opponent, conduct = 0) => {
    const id = await nextId(note.id, request, seat ? seats[seat] : undefined);
    const presented = await sign(note, k1.privateKey);
    let open = note.open;
    if (request === "match") open = [...open, tokens[seat]];
    if (request === "cancel" || request === "settle") open = open.filter((t) => hex(t) !== hex(tokens[seat]));
    note = { ...note, ...change, conduct: note.conduct + conduct, games: note.games + (change.games ?? 0), day, id, open };
    const entry = { request, seat: seat ?? null, presented, ...(opponent ? { opponent } : {}), ...(await signed(`after ${request}${seat ? ` ${seat}` : ""}`, note, k1)) };
    life.push(entry);
  };
  const rated = (opponent, score) => ({ ...update(note, opponent, score), games: 1 });
  await step("match", "B", "2026-12-14", {});
  await step("match", "C", "2026-12-15", {});
  const oppB = { rating: 150000, deviation: 35000 };
  await step("settle", "B", "2026-12-18", rated(oppB, 2), { ...oppB, score: 2, outcome: "rated" });
  const oppC = { rating: 141000, deviation: 12000 };
  await step("settle", "C", "2026-12-20", rated(oppC, 0), { ...oppC, score: 0, outcome: "rated" });
  const oppA = { rating: 162000, deviation: 8000 };
  await step("settle", "A", "2026-12-29", rated(oppA, 1), { ...oppA, score: 1, outcome: "rated" });
  await step("match", "D", "2027-01-02", {});
  await step("cancel", "D", "2027-01-02", {});
  await step("renew", null, "2027-03-20", {});
  await step("match", "E", "2027-03-21", {});
  await step("settle", "E", "2027-05-30", { ...forfeit(note), games: 1 }, { outcome: "forfeit" }, 1);

  const base = { kid: 1, rating: 162311, deviation: 29032, volatility: 60000, games: 1, conduct: 0, day: "2026-12-18", id: Buffer.alloc(16, 0x11), open: [] };
  const five = Object.values(tokens);
  const valid = [
    await signed("no open Game", base, k1),
    await signed("five open Games, written in ascending order", { ...base, open: five }, k1),
    await signed("the edges of every range", { ...base, rating: 400000, deviation: 3000, volatility: 100000, games: 4294967295, conduct: 65535, day: "2026-01-01" }, k1),
    await signed("signed by key 2", { ...base, kid: 2 }, k2),
  ];
  for (const v of valid) v.verifiesWith = v.fields.kid;

  const good = valid[0].text;
  const raw = Buffer.from(good, "base64url");
  const flip = (i) => {
    const b = Buffer.from(raw);
    b[i] ^= 1;
    return b.toString("base64url");
  };
  const unsigned = async (note) => b64u(Buffer.concat([encodeBody(note), Buffer.alloc(64)]));
  const resign = async (bodyBytes, key) => {
    const sig = new Uint8Array(await crypto.subtle.sign("Ed25519", key.privateKey, signedBytes(bodyBytes)));
    return b64u(Buffer.concat([bodyBytes, sig]));
  };
  const withBody = async (mutate) => {
    const body = Buffer.from(encodeBody(base));
    return resign(mutate(body), k1);
  };
  const refused = [
    { name: "a rating byte changed after signing", text: flip(5), relay: "bad_note" },
    { name: "a signature byte changed", text: flip(raw.length - 1), relay: "bad_note" },
    { name: "kid 9, a key the Relay never published", text: await sign({ ...base, kid: 9 }, k9.privateKey), relay: "bad_note" },
    { name: "kid 2 in the body, signed by key 1", text: await sign({ ...base, kid: 2 }, k1.privateKey), relay: "bad_note" },
    { name: "signed without the domain", text: b64u(Buffer.concat([encodeBody(base), new Uint8Array(await crypto.subtle.sign("Ed25519", k1.privateKey, encodeBody(base)))])), relay: "bad_note" },
    { name: "version 2", text: await withBody((b) => ((b[0] = 2), b)), relay: "bad_request" },
    { name: "rating above 4000", text: await withBody((b) => (b.writeUInt32BE(400001, 2), b)), relay: "bad_request" },
    { name: "deviation below 30", text: await withBody((b) => (b.writeUInt32BE(2999, 6), b)), relay: "bad_request" },
    { name: "volatility 0", text: await withBody((b) => (b.writeUInt32BE(0, 10), b)), relay: "bad_request" },
    { name: "open count 1 with no token", text: await withBody((b) => ((b[38] = 1), b)), relay: "bad_request" },
    { name: "six open Games", text: await resign(Buffer.concat([Buffer.from(encodeBody({ ...base, open: five })).fill(6, 38, 39), Buffer.alloc(16, 0xff)]), k1), relay: "bad_request" },
    { name: "open tokens out of order", text: await withBody(() => { const b = Buffer.from(encodeBody({ ...base, open: five.slice(0, 2) })); const t = Buffer.from(b.subarray(39, 55)); b.copy(b, 39, 55, 71); t.copy(b, 55); return b; }), relay: "bad_request" },
    { name: "the same token twice", text: await withBody(() => { const b = Buffer.from(encodeBody({ ...base, open: five.slice(0, 2) })); b.copy(b, 55, 39, 55); return b; }), relay: "bad_request" },
    { name: "a byte after the signature", text: Buffer.concat([raw, Buffer.from([0])]).toString("base64url"), relay: "bad_request" },
    { name: "padded base64url", text: `${good}${"=".repeat((4 - (good.length % 4)) % 4) || "===="}`, relay: "bad_request" },
    { name: "standard base64 alphabet", text: raw.toString("base64").replace(/=+$/, ""), relay: "bad_request" },
    { name: "too short to hold a signature", text: (await unsigned(base)).slice(0, 80), relay: "bad_request" },
  ].filter((r) => r.text !== good);
  for (const r of refused) {
    const d = decode(r.text);
    const keys = { 1: k1.raw, 2: k2.raw };
    const formOk = !d.error;
    const sigOk = formOk && keys[d.note.kid] ? await verify(d, keys[d.note.kid]) : false;
    const got = !formOk ? "bad_request" : sigOk ? "accept" : "bad_note";
    if (got !== r.relay) throw new Error(`refused case "${r.name}": the reference gives ${got}, the vector says ${r.relay}`);
  }
  for (const v of valid) {
    const d = decode(v.text);
    if (d.error || !(await verify(d, { 1: k1.raw, 2: k2.raw }[v.fields.kid]))) throw new Error(`valid case "${v.name}" does not verify`);
  }

  const glickman = period({ rating: 1500, deviation: 200, volatility: 0.06 }, [
    { rating: 1400, deviation: 30, score: 1 },
    { rating: 1550, deviation: 100, score: 0 },
    { rating: 1700, deviation: 300, score: 0 },
  ]);
  const players = [
    { name: "new", ...START },
    { name: "established", rating: 182345, deviation: 6012, volatility: 59990 },
    { name: "provisional", rating: 131000, deviation: 18000, volatility: 60100 },
    { name: "at the top", rating: 399990, deviation: 3000, volatility: 60000 },
    { name: "at the bottom", rating: 10010, deviation: 5000, volatility: 60000 },
  ];
  const opponents = [START, { rating: 182345, deviation: 6012 }, { rating: 110000, deviation: 3000 }, { rating: 400000, deviation: 3000 }];
  const updates = [];
  for (const p of players) {
    for (const o of opponents) {
      for (const score of [0, 1, 2]) {
        const player = { rating: p.rating, deviation: p.deviation, volatility: p.volatility };
        updates.push({ player: p.name, before: player, opponent: { rating: o.rating, deviation: o.deviation }, score, after: update(player, o, score) });
      }
    }
  }
  const forfeits = players.map((p) => {
    const player = { rating: p.rating, deviation: p.deviation, volatility: p.volatility };
    return { player: p.name, before: player, after: forfeit(player) };
  });

  const idCases = [
    { use: "match", previous: null, seat: "A" },
    { use: "match", previous: hex(base.id), seat: "B" },
    { use: "cancel", previous: hex(base.id), seat: "B" },
    { use: "settle", previous: hex(base.id), seat: "B" },
    { use: "renew", previous: hex(base.id), seat: null },
  ];
  for (const c of idCases) {
    c.seatHash = c.seat ? hex(seats[c.seat]) : null;
    c.id = hex(await nextId(c.previous === null ? null : Buffer.from(c.previous, "hex"), c.use, c.seat ? seats[c.seat] : undefined));
  }

  return {
    about:
      "Protocol v3.4's rating note. Every byte here comes from rating/note.js and rating/glicko2.js through scripts/rating-vectors.mjs; protocol.md \"v3.4\" is the rule. Units: rating and deviation in hundredths of a point, volatility in millionths. Seats are labels; seatHash is the SHA-256 of the SHA-256 of 'seat <label>', standing for the SHA-256 of a seat secret.",
    domain: "chessfax-note-3.4",
    keys: [k1, k2].map(({ kid, seed, publicKey }) => ({ kid, seed, publicKey })),
    unpublishedKey: { kid: k9.kid, seed: k9.seed, publicKey: k9.publicKey },
    seats: Object.fromEntries(Object.entries(seats).map(([s, h]) => [s, { seatHash: hex(h), token: hex(tokens[s]) }])),
    ids: idCases,
    spentTag: { id: hex(base.id), tag: hex(await spentTag(base.id)) },
    valid,
    refused,
    glicko: { tau: 0.5, epsilon: 0.000001, scale: 173.7178, glickman2013: { expected: { rating: 1464.06, deviation: 151.52, volatility: 0.05999 }, got: glickman }, updates, forfeits },
    life,
  };
}

const vectors = await build();
const md = readFileSync(new URL("../protocol.md", import.meta.url), "utf8").replace(/\n(?![|\n#`-])/g, " ");
const errors = new Map([...md.matchAll(/^\| (\d{3}) \| `([a-z_]+)` \|/gm)].map((m) => [m[2], Number(m[1])]));
const prose = [
  [`the domain \`${vectors.domain}\``, md.includes(`\`${vectors.domain}\``)],
  ["τ = 0.5, ε = 0.000001 and the scale 173.7178", md.includes("τ = 0.5, ε = 0.000001 and the scale 173.7178")],
  ["a forfeit 400 points below with deviation 30", md.includes("opponent 400 points below the player")],
  ...vectors.refused.map((r) => [`${r.relay} in "Errors"`, errors.has(r.relay)]),
];
const missing = prose.filter(([, ok]) => !ok).map(([what]) => what);
if (missing.length) {
  console.error(`protocol.md does not state: ${missing.join("; ")}`);
  process.exit(1);
}
const json = `${JSON.stringify(vectors, null, 1)}\n`;
if (process.argv.includes("--check")) {
  const now = readFileSync(OUT, "utf8");
  if (now !== json) {
    console.error("vectors/rating-v3.4.json is not what scripts/rating-vectors.mjs writes");
    process.exit(1);
  }
  console.log("vectors/rating-v3.4.json matches");
} else {
  writeFileSync(OUT, json);
  console.log("wrote vectors/rating-v3.4.json");
}
