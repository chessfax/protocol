// Writes vectors/rating-v3.4.json: v3.4's rating note (bytes, Ed25519 signature, tokens), the notes a
// Relay refuses, the Glicko-2 update, and request scenarios replayed on a model of the Relay's store of
// notes written from protocol.md "v3.4". `node scripts/rating-vectors.mjs` writes the file; `--check`
// fails if the file differs, if the model breaks a rule of the spec, or if protocol.md stops stating
// what the vectors rely on.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { period, update, START } from "../rating/glicko2.js";
import { b64u, decode, encodeBody, sign, signedBytes, token, verify, dayNumber } from "../rating/note.js";

const OUT = new URL("../vectors/rating-v3.4.json", import.meta.url);
const hex = (b) => Buffer.from(b).toString("hex");
const sha = (s) => createHash("sha256").update(s).digest();
const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");
const TOKEN_KEY = sha("chessfax rating vector token key");
const OVERDUE_DAYS = 30;
const EXPIRY_DAYS = 180;

/** A fixed test key: its 32-byte seed is the SHA-256 of a label. */
async function testKey(kid) {
  const seed = sha(`chessfax rating vector key ${kid}`);
  const privateKey = await crypto.subtle.importKey("pkcs8", Buffer.concat([PKCS8_ED25519, seed]), { name: "Ed25519" }, true, ["sign"]);
  const jwk = await crypto.subtle.exportKey("jwk", privateKey);
  const raw = Buffer.from(jwk.x, "base64url");
  return { kid, seed: hex(seed), publicKey: b64u(raw), privateKey, raw };
}

const seatHash = (label) => sha(sha(`seat ${label}`));

function shown(note) {
  return { kid: note.kid, rating: note.rating, deviation: note.deviation, volatility: note.volatility, games: note.games, conduct: note.conduct, day: note.day, id: hex(note.id), open: note.open.map(hex) };
}

const fail = (code) => ({ status: code === "bad_note" ? 401 : code === "bad_request" ? 400 : 409, code });

/**
 * The Relay's store of notes and the Matchmaker's part in it, as protocol.md "v3.4" states them.
 * Ids are drawn from a counter so the vectors are fixed; a Relay draws them at random, and a replay
 * compares every field of an answer's note but `id`.
 */
class Relay {
  constructor(keys) {
    this.keys = keys;
    this.signing = keys[0];
    this.uses = new Map();
    this.results = new Map();
    this.tickets = new Map();
    this.opened = new Set();
    this.tokenOf = new Map();
    this.full = false;
    this.draws = 0;
    this.writes = 0;
  }

  async issue(fields, day) {
    for (const t of fields.open) {
      const r = this.results.get(hex(t));
      if (r && dayNumber(day) > dayNumber(r.day) + OVERDUE_DAYS) throw new Error(`a note of ${day} holds a token whose result was written ${r.day}: it would outlive the result`);
    }
    const id = new Uint8Array(sha(`note id ${++this.draws}`).subarray(0, 16));
    return sign({ ...fields, kid: this.signing.kid, day, id }, this.signing.privateKey);
  }

  /** A use or hold, unless it is past the used note's day + 181 and so deleted. */
  use(key, day) {
    const u = this.uses.get(key);
    return u && dayNumber(day) <= u.until ? u : undefined;
  }

  /** Steps 1 to 3 of the v3.4 order: the key and signature, a stored use or hold, the expiry. */
  async read(text, request, day) {
    const d = decode(text);
    if (d.error) return { refused: fail("bad_request") };
    const key = this.keys.find((k) => k.kid === d.note.kid);
    if (!key || !(await verify(d, key.raw))) return { refused: fail("bad_note") };
    const u = this.use(hex(d.note.id), day);
    if (u && u.request !== request) return { refused: fail("note_spent") };
    if (u?.answer) return { stored: u.answer };
    if (!u && dayNumber(day) > dayNumber(d.note.day) + EXPIRY_DAYS) return { refused: fail("note_expired") };
    return { note: d.note, held: u };
  }

  overdue(note, day) {
    return note.open.some((t) => {
      const r = this.results.get(hex(t));
      return r && !r.settled && dayNumber(day) > dayNumber(r.day) + OVERDUE_DAYS;
    });
  }

  /** The Matchmaker's step: open the Ticket with token [t] unless it already did, or another request did. */
  matchmaker(seat, t) {
    if (this.opened.has(hex(t))) return "opened";
    if (this.tickets.has(seat)) return "other";
    if (this.full) return "full";
    this.tickets.set(seat, t);
    this.tokenOf.set(seat, t);
    this.opened.add(hex(t));
    return "opened";
  }

  /** POST /v3/match. [hangUp] stops after the Matchmaker's step, as a client that hangs up. */
  async match(text, seat, at, day, hangUp) {
    const sh = hex(seatHash(seat));
    const request = `match ${sh}`;
    let note;
    let key;
    let held;
    if (text === "new") {
      key = `new ${sh}`;
      held = this.use(key, day);
      if (held?.answer) return held.answer;
      note = { ...START, games: 0, conduct: 0, open: [] };
    } else {
      const r = await this.read(text, request, day);
      if (r.refused || r.stored) return r.refused ?? r.stored;
      ({ note, held } = r);
      key = hex(note.id);
      if (!held) {
        if (note.open.length >= 5) return fail("note_full");
        if (this.overdue(note, day)) return fail("note_overdue");
      }
    }
    const until = (text === "new" ? dayNumber(day) : dayNumber(note.day)) + EXPIRY_DAYS + 1;
    if (!held) {
      held = { request, day, token: await token(TOKEN_KEY, seatHash(seat), at), until };
      this.uses.set(key, held);
    }
    const step = this.matchmaker(seat, held.token);
    if (step === "full" || step === "other") {
      this.uses.delete(key);
      return step === "full" ? { status: 429, code: "matchmaker_full" } : { status: "waiting" };
    }
    if (hangUp) return { hungUp: true };
    held.answer = { status: "waiting", note: await this.issue({ ...note, open: [...note.open, held.token] }, held.day), token: b64u(held.token) };
    return held.answer;
  }

  async settle(text, day) {
    const r = await this.read(text, "settle", day);
    if (r.refused || r.stored) return r.refused ?? r.stored;
    const { note } = r;
    const written = note.open
      .map((t) => ({ t, r: this.results.get(hex(t)) }))
      .filter((x) => x.r && !x.r.settled)
      .sort((x, y) => x.r.at - y.r.at || Buffer.compare(Buffer.from(x.t), Buffer.from(y.t)));
    if (!written.length) return fail("game_not_over");
    let fields = { ...note, open: note.open.filter((t) => !written.some((x) => x.t === t)) };
    const settled = [];
    for (const { t, r: result } of written) {
      if (result.outcome === "rated") {
        fields = { ...fields, ...update(fields, result.opponent, result.score), games: Math.min(4294967295, fields.games + 1), conduct: Math.min(65535, fields.conduct + result.conduct) };
        settled.push({ token: b64u(t), outcome: "rated", score: result.score, conduct: result.conduct });
      } else {
        settled.push({ token: b64u(t), outcome: "unrated" });
      }
      this.results.set(hex(t), { day: result.day, settled: true });
    }
    const answer = { note: await this.issue(fields, day), settled };
    this.uses.set(hex(note.id), { request: "settle", answer, until: dayNumber(note.day) + EXPIRY_DAYS + 1 });
    return answer;
  }

  async renew(text, day) {
    const r = await this.read(text, "renew", day);
    if (r.refused || r.stored) return r.refused ?? r.stored;
    if (this.overdue(r.note, day)) return fail("note_overdue");
    const answer = { note: await this.issue(r.note, day) };
    this.uses.set(hex(r.note.id), { request: "renew", answer, until: dayNumber(r.note.day) + EXPIRY_DAYS + 1 });
    return answer;
  }

  /** A Game closes, or a Ticket ends unpaired: the Relay writes the token's result, never twice. */
  end(seat, result, day) {
    const t = hex(this.tokenOf.get(seat));
    if (!this.results.has(t)) this.results.set(t, { ...result, day, at: ++this.writes });
  }

  /** The Matchmaker forgets a matched Ticket (7 days after pairing); the token stays opened. */
  forget(seat) {
    this.tickets.delete(seat);
  }
}

/**
 * Runs [steps] on a fresh Relay. A step is a request, `{ end }` (the Relay writes a result),
 * `{ forget }` (the Matchmaker forgets a matched Ticket), `{ rotate }`, `{ keys }` (the accepted
 * kids) or `{ full }` (the Matchmaker is full). A `note` of `"@<label>"` names the note an earlier
 * step's answer carried; `want` is the outcome the spec gives; `hangUp` makes the client hang up
 * after the Matchmaker's step.
 */
async function scenario(name, keys, steps) {
  const relay = new Relay(keys);
  const notes = {};
  const out = [];
  const ref = (v) => (typeof v === "string" && v.startsWith("@") ? notes[v.slice(1)] : v);
  for (const s of steps) {
    if (s.rotate) {
      relay.signing = keys.find((k) => k.kid === s.rotate);
      out.push({ rotate: s.rotate });
    } else if (s.keys) {
      relay.keys = keys.filter((k) => s.keys.includes(k.kid));
      out.push({ acceptedKids: s.keys });
    } else if (s.full !== undefined) {
      relay.full = s.full;
      out.push({ matchmakerFull: s.full });
    } else if (s.forget) {
      relay.forget(s.forget);
      out.push({ forget: s.forget });
    } else if (s.end) {
      relay.end(s.end, s.result, s.day);
      out.push({ end: s.end, day: s.day, result: s.result });
    } else {
      const note = ref(s.note);
      let answer;
      if (s.request === "match") answer = await relay.match(note, s.seat, Date.parse(`${s.day}T12:00:00Z`) + out.length, s.day, s.hangUp);
      else if (s.request === "settle") answer = await relay.settle(note, s.day);
      else answer = await relay.renew(note, s.day);
      if (answer.note && s.label) notes[s.label] = answer.note;
      const got = answer.code ?? (answer.hungUp ? "hung up" : "ok");
      if (s.want && got !== s.want) throw new Error(`scenario "${name}", ${s.request} on ${s.day}: the model gives ${got}, the spec says ${s.want}`);
      const body = { note, ...(s.seat ? { seat: s.seat, seatHash: hex(seatHash(s.seat)) } : {}) };
      const expect = answer.code || answer.hungUp ? answer : { ...answer, ...(answer.note ? { fields: shown(decode(answer.note).note) } : {}) };
      out.push({ request: s.request, day: s.day, ...(s.label ? { label: s.label } : {}), ...(s.hangUp ? { hangUp: true } : {}), body, expect });
    }
  }
  return { name, steps: out };
}

async function scenarios(k1, k2, k9) {
  const both = [k1, k2];
  const opp = (rating, deviation) => ({ rating, deviation });
  const won = { outcome: "rated", score: 2, conduct: 0, opponent: opp(150000, 35000) };
  return [
    await scenario("one note across three overlapping Games, a cancelled Ticket and a renewal under a new key", both, [
      { request: "match", note: "new", seat: "A", day: "2026-12-14", label: "n1", want: "ok" },
      { request: "match", note: "@n1", seat: "B", day: "2026-12-14", label: "n2", want: "ok" },
      { request: "match", note: "@n2", seat: "C", day: "2026-12-15", label: "n3", want: "ok" },
      { end: "B", day: "2026-12-18", result: won },
      { request: "settle", note: "@n3", day: "2026-12-18", label: "n4", want: "ok" },
      { end: "C", day: "2026-12-20", result: { outcome: "rated", score: 0, conduct: 1, opponent: opp(141000, 12000) } },
      { request: "settle", note: "@n4", day: "2026-12-20", label: "n5", want: "ok" },
      { end: "A", day: "2026-12-29", result: { outcome: "rated", score: 1, conduct: 0, opponent: opp(162000, 8000) } },
      { request: "settle", note: "@n5", day: "2026-12-29", label: "n6", want: "ok" },
      { request: "match", note: "@n6", seat: "D", day: "2027-01-02", label: "n7", want: "ok" },
      { end: "D", day: "2027-01-02", result: { outcome: "unrated" } },
      { request: "settle", note: "@n7", day: "2027-01-02", label: "n8", want: "ok" },
      { rotate: 2 },
      { request: "renew", note: "@n8", day: "2027-03-20", label: "n9", want: "ok" },
    ]),
    await scenario("a retry gets the stored answer after a rotation, through the used note's day + 181", both, [
      { request: "match", note: "new", seat: "A", day: "2026-12-14", label: "n1", want: "ok" },
      { request: "match", note: "new", seat: "A", day: "2026-12-15", want: "ok" },
      { end: "A", day: "2026-12-20", result: won },
      { request: "settle", note: "@n1", day: "2026-12-20", label: "lost", want: "ok" },
      { rotate: 2 },
      { request: "settle", note: "@n1", day: "2027-06-13", want: "ok" },
      { request: "renew", note: "@n1", day: "2027-06-13", want: "note_spent" },
      { request: "settle", note: "@n1", day: "2027-06-14", want: "note_expired" },
      { request: "renew", note: "@lost", day: "2026-12-21", want: "ok" },
    ]),
    await scenario("an older note is spent; a note expires at day + 180", both, [
      { request: "match", note: "new", seat: "A", day: "2026-12-14", label: "n1", want: "ok" },
      { end: "A", day: "2026-12-14", result: { outcome: "unrated" } },
      { request: "settle", note: "@n1", day: "2026-12-14", label: "n2", want: "ok" },
      { request: "renew", note: "@n1", day: "2026-12-15", want: "note_spent" },
      { request: "renew", note: "@n2", day: "2027-06-12", label: "n3", want: "ok" },
      { request: "renew", note: "@n3", day: "2027-12-10", want: "note_expired" },
      { request: "renew", note: "@n3", day: "2027-12-09", want: "ok" },
    ]),
    await scenario("five open Games, then note_full; nothing to settle", both, [
      { request: "match", note: "new", seat: "A", day: "2026-12-14", label: "n1", want: "ok" },
      { request: "match", note: "@n1", seat: "B", day: "2026-12-14", label: "n2", want: "ok" },
      { request: "match", note: "@n2", seat: "C", day: "2026-12-14", label: "n3", want: "ok" },
      { request: "match", note: "@n3", seat: "D", day: "2026-12-14", label: "n4", want: "ok" },
      { request: "match", note: "@n4", seat: "E", day: "2026-12-14", label: "n5", want: "ok" },
      { request: "match", note: "@n5", seat: "F", day: "2026-12-14", want: "note_full" },
      { request: "settle", note: "@n5", day: "2026-12-14", want: "game_not_over" },
      { request: "settle", note: "@n1", day: "2026-12-14", want: "note_spent" },
    ]),
    await scenario("away 40 days with two finished Games: overdue for a Ticket, one settle takes both in the order written", both, [
      { request: "match", note: "new", seat: "A", day: "2026-12-14", label: "n1", want: "ok" },
      { request: "match", note: "@n1", seat: "B", day: "2026-12-14", label: "n2", want: "ok" },
      { end: "B", day: "2026-12-20", result: { outcome: "rated", score: 0, conduct: 1, opponent: opp(120000, 9000) } },
      { end: "A", day: "2026-12-22", result: won },
      { request: "renew", note: "@n2", day: "2027-01-19", label: "n3", want: "ok" },
      { request: "renew", note: "@n3", day: "2027-01-20", want: "note_overdue" },
      { request: "match", note: "@n3", seat: "C", day: "2027-01-31", want: "note_overdue" },
      { request: "settle", note: "@n3", day: "2027-01-31", label: "n4", want: "ok" },
      { request: "match", note: "@n4", seat: "C", day: "2027-01-31", want: "ok" },
    ]),
    await scenario("a refused or ignored Ticket does not use the note", both, [
      { request: "match", note: "new", seat: "A", day: "2026-12-14", label: "n1", want: "ok" },
      { full: true },
      { request: "match", note: "@n1", seat: "B", day: "2026-12-14", want: "matchmaker_full" },
      { full: false },
      { request: "match", note: "@n1", seat: "A", day: "2026-12-14", want: "ok" },
      { request: "match", note: "@n1", seat: "B", day: "2026-12-14", want: "ok" },
    ]),
    await scenario("a client that hangs up after the Matchmaker's step gets its Game's token on a retry, however late", both, [
      { request: "match", note: "new", seat: "A", day: "2026-12-14", label: "n1", want: "ok" },
      { request: "match", note: "@n1", seat: "B", day: "2026-12-14", hangUp: true, want: "hung up" },
      { request: "renew", note: "@n1", day: "2026-12-15", want: "note_spent" },
      { end: "B", day: "2026-12-20", result: { outcome: "rated", score: 0, conduct: 0, opponent: opp(150000, 35000) } },
      { forget: "B" },
      { request: "match", note: "@n1", seat: "B", day: "2027-01-05", label: "n2", want: "ok" },
      { request: "settle", note: "@n2", day: "2027-01-05", want: "ok" },
    ]),
    await scenario("a hold finished months late answers a note of the hold's day; a result written again after its settle is ignored", both, [
      { request: "match", note: "new", seat: "A", day: "2026-12-14", label: "n1", want: "ok" },
      { request: "match", note: "@n1", seat: "B", day: "2026-12-14", hangUp: true, want: "hung up" },
      { end: "A", day: "2026-12-20", result: won },
      { end: "B", day: "2026-12-21", result: { outcome: "rated", score: 0, conduct: 1, opponent: opp(150000, 35000) } },
      { forget: "B" },
      { request: "match", note: "@n1", seat: "B", day: "2027-04-14", label: "n2", want: "ok" },
      { request: "renew", note: "@n2", day: "2027-04-14", want: "note_overdue" },
      { request: "settle", note: "@n2", day: "2027-04-14", label: "n3", want: "ok" },
      { end: "B", day: "2027-04-15", result: { outcome: "rated", score: 2, conduct: 0, opponent: opp(150000, 35000) } },
      { request: "settle", note: "@n3", day: "2027-04-15", want: "game_not_over" },
    ]),
    await scenario("a key taken out at once: its notes get bad_note", [k1, k2, k9], [
      { request: "match", note: "new", seat: "A", day: "2026-12-14", label: "n1", want: "ok" },
      { keys: [2] },
      { request: "renew", note: "@n1", day: "2026-12-15", want: "bad_note" },
    ]),
  ];
}

async function build() {
  const k1 = await testKey(1);
  const k2 = await testKey(2);
  const k9 = await testKey(9);
  const openedAt = (i) => 1797000000000 + i;
  const five = await Promise.all("ABCDE".split("").map((s, i) => token(TOKEN_KEY, seatHash(s), openedAt(i))));

  const base = { kid: 1, rating: 162311, deviation: 29032, volatility: 60000, games: 1, conduct: 0, day: "2026-12-18", id: new Uint8Array(16).fill(0x11), open: [] };
  const signed = async (name, note, key) => {
    const text = await sign(note, key.privateKey);
    const body = encodeBody(note);
    return { name, fields: shown(note), body: hex(body), signed: hex(signedBytes(body)), text };
  };
  const valid = [
    await signed("no open Game", base, k1),
    await signed("five open Games, written in ascending order", { ...base, open: five }, k1),
    await signed("the edges of every range", { ...base, rating: 400000, deviation: 3000, volatility: 100000, games: 4294967295, conduct: 65535, day: "2026-01-01" }, k1),
    await signed("signed by key 2", { ...base, kid: 2 }, k2),
  ];

  const good = valid[0].text;
  const raw = Buffer.from(good, "base64url");
  const flip = (i) => {
    const b = Buffer.from(raw);
    b[i] ^= 1;
    return b.toString("base64url");
  };
  const resign = async (bytes) => b64u(Buffer.concat([bytes, new Uint8Array(await crypto.subtle.sign("Ed25519", k1.privateKey, signedBytes(bytes)))]));
  const withBody = (note, mutate) => resign(mutate(Buffer.from(encodeBody(note))));
  const refused = [
    { name: "a rating byte changed after signing", text: flip(5), relay: "bad_note" },
    { name: "a signature byte changed", text: flip(raw.length - 1), relay: "bad_note" },
    { name: "kid 9, a key the Relay never published", text: await sign({ ...base, kid: 9 }, k9.privateKey), relay: "bad_note" },
    { name: "kid 2 in the body, signed by key 1", text: await sign({ ...base, kid: 2 }, k1.privateKey), relay: "bad_note" },
    { name: "signed without the domain", text: b64u(Buffer.concat([encodeBody(base), new Uint8Array(await crypto.subtle.sign("Ed25519", k1.privateKey, encodeBody(base)))])), relay: "bad_note" },
    { name: "version 2", text: await withBody(base, (b) => ((b[0] = 2), b)), relay: "bad_request" },
    { name: "kid 0", text: await withBody(base, (b) => ((b[1] = 0), b)), relay: "bad_request" },
    { name: "rating above 4000", text: await withBody(base, (b) => (b.writeUInt32BE(400001, 2), b)), relay: "bad_request" },
    { name: "deviation below 30", text: await withBody(base, (b) => (b.writeUInt32BE(2999, 6), b)), relay: "bad_request" },
    { name: "volatility 0", text: await withBody(base, (b) => (b.writeUInt32BE(0, 10), b)), relay: "bad_request" },
    { name: "open count 1 with no token", text: await withBody(base, (b) => ((b[38] = 1), b)), relay: "bad_request" },
    { name: "six open Games", text: await resign(Buffer.concat([Buffer.from(encodeBody({ ...base, open: five })).fill(6, 38, 39), Buffer.alloc(16, 0xff)])), relay: "bad_request" },
    {
      name: "open tokens out of order",
      text: await withBody({ ...base, open: five.slice(0, 2) }, (b) => {
        const t = Buffer.from(b.subarray(39, 55));
        b.copy(b, 39, 55, 71);
        t.copy(b, 55);
        return b;
      }),
      relay: "bad_request",
    },
    { name: "the same token twice", text: await withBody({ ...base, open: five.slice(0, 2) }, (b) => (b.copy(b, 55, 39, 55), b)), relay: "bad_request" },
    { name: "a byte after the signature", text: Buffer.concat([raw, Buffer.from([0])]).toString("base64url"), relay: "bad_request" },
    { name: "padded base64url", text: `${good}${"=".repeat((4 - (good.length % 4)) % 4) || "===="}`, relay: "bad_request" },
    { name: "standard base64 alphabet", text: raw.toString("base64").replace(/=+$/, ""), relay: "bad_request" },
    { name: "too short to hold a signature", text: good.slice(0, 80), relay: "bad_request" },
  ];
  const keys = { 1: k1.raw, 2: k2.raw };
  for (const r of refused) {
    if (r.text === good) throw new Error(`refused case "${r.name}" is the valid note`);
    const d = decode(r.text);
    const got = d.error ? "bad_request" : keys[d.note.kid] && (await verify(d, keys[d.note.kid])) ? "accept" : "bad_note";
    if (got !== r.relay) throw new Error(`refused case "${r.name}": the reference gives ${got}, the vector says ${r.relay}`);
  }
  for (const v of valid) {
    const d = decode(v.text);
    if (d.error || !(await verify(d, keys[v.fields.kid]))) throw new Error(`valid case "${v.name}" does not verify`);
  }

  const glickman = period({ rating: 1500, deviation: 200, volatility: 0.06 }, [
    { rating: 1400, deviation: 30, score: 1 },
    { rating: 1550, deviation: 100, score: 0 },
    { rating: 1700, deviation: 300, score: 0 },
  ]);
  const expected = { rating: 1464.06, deviation: 151.52, volatility: 0.05999 };
  for (const f of Object.keys(expected)) {
    if (Math.abs(glickman[f] - expected[f]) > (f === "volatility" ? 0.00001 : 0.01)) throw new Error(`Glickman's example: ${f} ${glickman[f]}, the paper says ${expected[f]}`);
  }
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
        const before = { rating: p.rating, deviation: p.deviation, volatility: p.volatility };
        updates.push({ player: p.name, before, opponent: { rating: o.rating, deviation: o.deviation }, score, after: update(before, o, score) });
      }
    }
  }

  return {
    about:
      "Protocol v3.4's rating note. Every value comes from rating/note.js and rating/glicko2.js through scripts/rating-vectors.mjs; protocol.md \"v3.4\" is the rule. Units: rating and deviation in hundredths of a point, volatility in millionths. A seat label X stands for a seat secret whose SHA-256 is seatHash = SHA-256(SHA-256('seat X')). In scenarios a request that opens a Ticket is taken at noon UTC of its day plus its step's index in milliseconds, the model draws ids from a counter where a Relay draws them at random, so a replay compares every field of an answer's note but id and checks its signature under the scenario's keys, and a retry's answer is the earlier answer byte for byte.",
    domain: "chessfax-note-3.4",
    keys: [k1, k2].map(({ kid, seed, publicKey }) => ({ kid, seed, publicKey })),
    unpublishedKey: { kid: k9.kid, seed: k9.seed, publicKey: k9.publicKey },
    tokenKey: hex(TOKEN_KEY),
    tokens: "ABCDE".split("").map((s, i) => ({ seat: s, seatHash: hex(seatHash(s)), openedAt: openedAt(i), token: hex(five[i]) })),
    valid,
    refused,
    glicko: { tau: 0.5, epsilon: 0.000001, scale: 173.7178, glickman2013: { expected, got: glickman }, updates },
    scenarios: await scenarios(k1, k2, k9),
  };
}

const vectors = await build();
const md = readFileSync(new URL("../protocol.md", import.meta.url), "utf8").replace(/\n(?![|\n#`-])/g, " ");
const errors = new Map([...md.matchAll(/^\| (\d{3}) \| `([a-z_]+)` \|/gm)].map((m) => [m[2], Number(m[1])]));
const codes = new Map([...vectors.refused.map((r) => [r.relay, r.relay === "bad_note" ? 401 : 400]), ...vectors.scenarios.flatMap((s) => s.steps.filter((x) => x.expect?.code).map((x) => [x.expect.code, x.expect.status]))]);
const prose = [
  [`the domain \`${vectors.domain}\``, md.includes(`\`${vectors.domain}\``)],
  ["τ = 0.5, ε = 0.000001 and the scale 173.7178", md.includes("τ = 0.5, ε = 0.000001 and the scale 173.7178")],
  [`overdue after ${OVERDUE_DAYS} days`, md.includes(`written more than ${OVERDUE_DAYS} days ago`)],
  [`expiry at day + ${EXPIRY_DAYS}`, md.includes(`accepted through day \`day\` + ${EXPIRY_DAYS} and refused from \`day\` + ${EXPIRY_DAYS + 1}`)],
  [`results kept ${OVERDUE_DAYS + EXPIRY_DAYS + 1} days`, md.includes(`kept until ${OVERDUE_DAYS + EXPIRY_DAYS + 1} days after it was written`)],
  ...[...codes].map(([c, status]) => [`${status} ${c} in "Errors"`, errors.get(c) === status]),
];
const missing = prose.filter(([, ok]) => !ok).map(([what]) => what);
if (missing.length) {
  console.error(`protocol.md does not state: ${missing.join("; ")}`);
  process.exit(1);
}
const json = `${JSON.stringify(vectors, null, 1)}\n`;
if (process.argv.includes("--check")) {
  if (readFileSync(OUT, "utf8") !== json) {
    console.error("vectors/rating-v3.4.json is not what scripts/rating-vectors.mjs writes");
    process.exit(1);
  }
  console.log(`vectors/rating-v3.4.json matches: ${vectors.valid.length} valid and ${vectors.refused.length} refused notes, ${vectors.glicko.updates.length} updates, ${vectors.scenarios.length} scenarios`);
} else {
  writeFileSync(OUT, json);
  console.log("wrote vectors/rating-v3.4.json");
}
