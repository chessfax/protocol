// Writes vectors/cancel-v3.5.json. It holds v3.5's cancelled Game as request scenarios and races, replayed
// on a model of one Game's Durable Object written from protocol.md "v3.5". `node scripts/cancel-vectors.mjs`
// writes the file. `--check` fails if the file differs, if an answer breaks a rule of the spec, or if
// protocol.md stops stating what the vectors rely on. It then breaks the vectors and the prose on
// purpose and checks that each break is caught.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { positionKey, replay } from "../rules/chess.js";

const OUT = new URL("../vectors/cancel-v3.5.json", import.meta.url);
const DAY = 86_400_000;
const HOUR = 3_600_000;
const HALF_DAY = 43_200_000;
const TOMBSTONE_DAYS = 30;
const DAYS = 3;
const STARTED_AT = Date.UTC(2026, 11, 14, 12);
const CREATED_AT = STARTED_AT - HOUR;
const CANCEL = "POST /v3/games/cancel";
const APPEND = "POST /v3/events";
const SYNC = "POST /v3/sync";
const TICKET = "POST /v3/live/ticket";
const V2_READ = "GET /v2/games/{gameId}/events?since=0";

const sha = (s) => createHash("sha256").update(s).digest();
const hex = (s) => sha(s).toString("hex");
const digest = (moves) => createHash("sha256").update(positionKey(replay(moves).plies.at(-1).pos)).digest("hex");
const contactKey = JSON.parse(readFileSync(new URL("../vectors/contacts-v3.2.json", import.meta.url), "utf8")).derivation[0].white.contactKey;
const SEATS = Object.fromEntries(["white", "black", "other"].map((s) => [s, sha(`chessfax cancel vector seat ${s}`).toString("base64url")]));

/**
 * The checks of a cancel, in the order protocol.md "Cancelling a Game" lists them. Each gives the
 * fields its refusal adds, or null when it passes.
 */
const CHECKS = [
  { status: 404, code: "game_not_found", adds: ["cancelled"], test: (g, as, now) => g.missing(now) },
  { status: 401, code: "bad_seat_secret", adds: [], test: (g, as) => (g.seat(as) ? null : {}) },
  { status: 409, code: "game_not_started", adds: [], test: (g) => (g.s.kind === "waiting" ? {} : null) },
  { status: 409, code: "version_mismatch", adds: ["gameV"], test: (g) => (g.pin === "1.0" ? { gameV: g.pin } : null) },
  { status: 409, code: "game_closed", adds: [], test: (g) => (g.s.kind === "closed" && g.s.ended.reason !== "time" ? {} : null) },
  { status: 409, code: "time_up", adds: ["deadline", "side"], test: (g, as, now, effects) => g.timeUp(now, effects) },
  { status: 409, code: "move_played", adds: [], test: (g) => (g.entries.some((e) => e.kind === "move") ? {} : null) },
  { status: 403, code: "cancel_not_allowed", adds: [], test: (g, as) => (g.rated && as === "white" ? {} : null) },
  { status: 409, code: "cancel_too_early", adds: ["opensAt"], test: (g, as, now) => (g.rated && as === "black" && now < g.opensAt ? { opensAt: g.opensAt } : null) },
];

/** When Black may first cancel a rated Game, half of White's first Deadline after the start. */
const opensAt = (game) => game.startedAt + Math.min(DAY, game.days * HALF_DAY);

const refuse = (status, code, extra = {}) => ({ status, error: { code, ...extra } });

/**
 * One Game's Durable Object. Its state `s` is none (never created), waiting, open, closed (with
 * `ended`, and `deadline` when closed by time), cancelled (with `cancelledAt`) or gone (the cancel's
 * tombstone deleted). It takes one request at a time. `tokens` and `rated` stay separate because a Game
 * with one note holds that note's token but carries no `rating`.
 */
class Game {
  constructor(setup) {
    this.entries = [];
    if (!setup) {
      this.s = { kind: "none" };
      return;
    }
    this.pin = setup.pin;
    this.tokens = setup.tokens ?? null;
    this.rated = setup.rated ?? false;
    this.days = setup.days;
    if (setup.startedAt) this.opensAt = opensAt(setup);
    this.s = setup.startedAt ? { kind: "open" } : { kind: "waiting", creator: setup.creator };
  }

  missing(now) {
    if (this.s.kind === "cancelled" && now >= this.s.cancelledAt + TOMBSTONE_DAYS * DAY) this.s = { kind: "gone" };
    if (this.s.kind === "cancelled") return { cancelled: true };
    return this.s.kind === "none" || this.s.kind === "gone" ? {} : null;
  }

  seat(as) {
    if (this.s.kind === "waiting") return as === this.s.creator ? as : null;
    return as === "white" || as === "black" ? as : null;
  }

  latestPly() {
    return this.entries.at(-1)?.ply ?? 0;
  }

  toMove() {
    return this.latestPly() % 2 === 0 ? "white" : "black";
  }

  deadline() {
    const lastMove = this.entries.findLast((e) => e.kind === "move");
    return (lastMove?.serverTime ?? STARTED_AT) + this.days * DAY;
  }

  /** Ends the Game. A Game with tokens writes each token's result, unrated while it holds no Move. */
  close(ended, effects, deadline) {
    this.s = { kind: "closed", ended, ...(deadline ? { deadline } : {}) };
    if (!this.tokens) return;
    if (this.entries.some((e) => e.kind === "move")) throw new Error("a rated result is not modelled here");
    effects.results = unrated(this.tokens);
  }

  /** `deadline` and `side` when the log is closed by time, or closes by time now. */
  timeUp(now, effects = {}) {
    if (this.s.kind === "open" && now >= this.deadline()) this.close({ reason: "time", side: this.toMove() }, effects, this.deadline());
    return this.s.kind === "closed" && this.s.ended.reason === "time" ? { deadline: this.s.deadline, side: this.s.ended.side } : null;
  }

  cancel(as, now, effects) {
    for (const c of CHECKS) {
      const extra = c.test(this, as, now, effects);
      if (extra) return refuse(c.status, c.code, extra);
    }
    this.entries = [];
    this.s = { kind: "cancelled", cancelledAt: now };
    effects.liveSockets = 4004;
    if (this.tokens) effects.results = unrated(this.tokens);
    return { status: 200, body: { cancelled: true } };
  }

  /** The Game and the Seat, as every request that names the Game checks them first. */
  found(as, now) {
    const missing = this.missing(now);
    if (missing) return refuse(404, "game_not_found", missing);
    if (!this.seat(as)) return refuse(401, "bad_seat_secret");
    return null;
  }

  append(as, body, now, effects) {
    const first = this.found(as, now);
    if (first) return first;
    if (this.s.kind === "waiting") return refuse(409, "game_not_started");
    if (body.v !== this.pin) return refuse(409, "version_mismatch", { gameV: this.pin });
    const stored = this.entries[body.seq - 1];
    if (stored && stored.side === as && stored.kind === body.kind && stored.ply === body.ply && stored.uci === body.uci && stored.hash === body.hash) return { status: 200, body: { entry: shown(stored) } };
    if (body.kind !== "contactOffer") {
      if (this.s.kind === "closed" && this.s.ended.reason !== "time") return refuse(409, "game_closed");
      const up = this.timeUp(now, effects);
      if (up) return refuse(409, "time_up", up);
    }
    if (body.seq !== this.entries.length + 1) return refuse(409, "seq_conflict", { latestSeq: this.entries.length });
    if (body.ply !== this.latestPly() + (body.kind === "move" ? 1 : 0)) return refuse(400, "bad_request");
    if (body.kind === "move" && as !== this.toMove()) return refuse(403, "not_your_turn");
    if (body.kind === "contactOffer" && this.entries.some((e) => e.kind === "contactOffer" && e.side === as)) return refuse(409, "contact_already_offered");
    const entry = { seq: body.seq, ply: body.ply, kind: body.kind, side: as, ...(body.uci ? { uci: body.uci } : {}), hash: body.hash, serverTime: now };
    this.entries.push(entry);
    if (body.kind === "resign") this.close({ reason: "resignation", side: as }, effects);
    return { status: 201, body: { entry: shown(entry) } };
  }

  /** The Game as a read shows it, after closing an open log past its Deadline. */
  read(now, effects) {
    if (this.s.kind !== "waiting") this.timeUp(now, effects);
    const status = { waiting: "waiting", open: "active", closed: "closed" }[this.s.kind];
    return { status, latestSeq: this.entries.length, latestPly: this.latestPly(), deadline: this.s.kind === "open" ? this.deadline() : null, ended: this.s.kind === "closed" ? this.s.ended : null };
  }

  sync(as, now, effects) {
    const refused = this.found(as, now);
    const result = refused ? { ok: false, error: refused.error } : { ok: true, game: this.read(now, effects) };
    return { status: 200, body: { results: [result] } };
  }

  v2read(as, now, effects) {
    return this.found(as, now) ?? { status: 200, body: this.read(now, effects) };
  }

  ticket(as, now) {
    const refused = this.found(as, now) ?? (this.s.kind === "waiting" ? refuse(409, "game_not_started") : null);
    return refused ?? { status: 200, body: { ticket: "<a fresh live ticket>" } };
  }

  /** The Durable Object's alarm. An open log closes at its Deadline, and a tombstone goes at 30 days. */
  alarm(now, effects) {
    if (this.s.kind === "open") this.timeUp(now, effects);
    this.missing(now);
  }
}

const shown = (e) => ({ seq: e.seq, ply: e.ply, kind: e.kind, side: e.side, serverTime: e.serverTime });
const unrated = (tokens) => Object.entries(tokens).map(([seat, token]) => ({ seat, token, outcome: "unrated" }));

const at = (hours) => STARTED_AT + hours * HOUR;
const cancel = (as, t, want) => ({ type: "cancel", as, at: t, want });
const move = (as, t, seq, moves, want) => ({ type: "append", as, at: t, want, kind: "move", seq, ply: moves.length, uci: moves.at(-1), hash: digest(moves) });
const resign = (as, t, seq, moves, want) => ({ type: "append", as, at: t, want, kind: "resign", seq, ply: moves.length, hash: digest(moves) });
const offer = (as, t, seq, moves, want) => ({ type: "append", as, at: t, want, kind: "contactOffer", seq, ply: moves.length, hash: digest(moves) });
const sync = (as, t, want) => ({ type: "sync", as, at: t, want });
const ticket = (as, t, want) => ({ type: "ticket", as, at: t, want });
const v2read = (as, t, want) => ({ type: "v2read", as, at: t, want });
const alarm = (t) => ({ type: "alarm", at: t });

const token = (seat) => sha(`token ${seat}`).subarray(0, 16).toString("base64url");

/** A Game as the vectors show it. `notes` counts the Tickets that had a note, and two make it rated. */
function gameSetup({ pin = "2.0", started = true, notes = 0, days = DAYS }) {
  return {
    pin,
    days,
    createdAt: CREATED_AT,
    startedAt: started ? STARTED_AT : null,
    ...(started ? {} : { creator: "white" }),
    ...(notes === 2 ? { rated: true, tokens: { white: token("white"), black: token("black") } } : {}),
    ...(notes === 1 ? { tokens: { black: token("black") } } : {}),
  };
}

/** The request a step sends, as the vectors show it. */
function describe(s, gameId, pin) {
  const shown = { at: s.at, as: s.as };
  if (s.type === "cancel") return { ...shown, request: CANCEL, body: { v: "3.5", gameId } };
  if (s.type === "append") {
    const body = { v: pin, gameId, seq: s.seq, ply: s.ply, kind: s.kind, ...(s.uci ? { uci: s.uci } : {}), hash: s.hash, ...(s.kind === "contactOffer" ? { contactKey } : {}) };
    return { ...shown, request: APPEND, body };
  }
  if (s.type === "sync") return { ...shown, request: SYNC, body: { v: "3.5", games: [{ gameId, since: 0 }] } };
  if (s.type === "ticket") return { ...shown, request: TICKET, body: { v: "3.5", gameId } };
  return { ...shown, request: V2_READ, body: null };
}

/** Takes one step on [g] and gives it with its answer. */
function take(g, gameId, pin, s, where) {
  const effects = {};
  const withEffects = (x) => (Object.keys(effects).length ? { ...x, effects } : x);
  if (s.type === "alarm") {
    g.alarm(s.at, effects);
    return withEffects({ at: s.at, alarm: true });
  }
  const shown = describe(s, gameId, pin);
  const answer = {
    cancel: () => g.cancel(s.as, s.at, effects),
    append: () => g.append(s.as, shown.body, s.at, effects),
    sync: () => g.sync(s.as, s.at, effects),
    ticket: () => g.ticket(s.as, s.at),
    v2read: () => g.v2read(s.as, s.at, effects),
  }[s.type]();
  if (s.type === "cancel" && answer.status === 200) answer.body.gameId = gameId;
  if (s.type === "sync") answer.body.results[0] = { gameId, ...answer.body.results[0] };
  const got = answer.error?.code ?? answer.body?.results?.[0]?.error?.code ?? "ok";
  if (s.want && got !== s.want) throw new Error(`${where}, ${shown.request} by ${s.as} at ${s.at}: the model gives ${got}, the spec says ${s.want}`);
  return withEffects({ ...shown, expect: answer });
}

function scenario(name, setup, steps) {
  const gameId = hex(`chessfax cancel vector game ${name}`);
  const game = setup && gameSetup(setup);
  const g = new Game(game);
  return { name, gameId, game, steps: steps.map((s) => take(g, gameId, game?.pin, s, `scenario "${name}"`)) };
}

/** Two requests the Durable Object takes at the same Relay time, in each order, each on a fresh Game. */
function race(name, setup, requests, orders, after) {
  const gameId = hex(`chessfax cancel vector race ${name}`);
  const game = gameSetup(setup);
  const shownOrders = orders.map(({ first, want, after: own }) => {
    const g = new Game(game);
    const where = `race "${name}", ${first} first`;
    const order = first === "a" ? ["a", "b"] : ["b", "a"];
    const taken = order.map((k, i) => take(g, gameId, game.pin, { ...requests[k], want: want[i] }, where));
    const effects = taken.some((t) => t.effects) ? { effects: taken.map((t) => t.effects ?? null) } : {};
    return { order, answers: taken.map((t) => t.expect), ...effects, after: (own ?? after).map((s) => take(g, gameId, game.pin, s, where)) };
  });
  const shownRequests = Object.fromEntries(Object.entries(requests).map(([k, s]) => [k, describe(s, gameId, game.pin)]));
  return { name, gameId, game, requests: shownRequests, orders: shownOrders };
}

const deadline0 = STARTED_AT + DAYS * DAY;
const opens0 = STARTED_AT + Math.min(DAY, DAYS * HALF_DAY);

function build() {
  const scenarios = [
    scenario("Black cancels before White's first Move, and every later request gets the tombstone", {}, [
      sync("white", at(1), "ok"),
      cancel("black", at(2), "ok"),
      sync("white", at(3), "game_not_found"),
      move("white", at(4), 1, ["e2e4"], "game_not_found"),
      cancel("black", at(5), "game_not_found"),
      ticket("white", at(6), "game_not_found"),
      v2read("black", at(7), "game_not_found"),
      cancel("other", at(8), "game_not_found"),
    ]),
    scenario("White cancels", {}, [cancel("white", at(1), "ok"), sync("black", at(2), "game_not_found")]),
    scenario("a contactOffer from each Seat does not end the window", {}, [
      offer("black", at(1), 1, [], "ok"),
      offer("white", at(2), 2, [], "ok"),
      cancel("white", at(3), "ok"),
    ]),
    scenario("after White's first Move, either Seat's cancel gets move_played and the Game goes on", {}, [
      move("white", at(1), 1, ["e2e4"], "ok"),
      cancel("black", at(2), "move_played"),
      cancel("white", at(3), "move_played"),
      sync("black", at(4), "ok"),
      move("black", at(5), 2, ["e2e4", "e7e5"], "ok"),
    ]),
    scenario("a log closed by resignation at ply 0 gets game_closed", {}, [
      resign("black", at(1), 1, [], "ok"),
      cancel("white", at(2), "game_closed"),
      sync("white", at(3), "ok"),
    ]),
    scenario("at White's Deadline at ply 0 a cancel gets time_up, and the log closes by time", {}, [
      cancel("black", deadline0, "time_up"),
      sync("white", deadline0 + 1, "ok"),
      cancel("white", deadline0 + DAY, "time_up"),
    ]),
    scenario("a cancel 1 ms before White's Deadline succeeds", {}, [cancel("black", deadline0 - 1, "ok")]),
    scenario("past White's Deadline the alarm closes the log, and a cancel gets time_up", {}, [
      alarm(deadline0),
      cancel("white", deadline0 + HOUR, "time_up"),
    ]),
    scenario("after a Move and past Black's Deadline, time_up comes before move_played", {}, [
      move("white", at(1), 1, ["e2e4"], "ok"),
      cancel("black", at(1) + DAYS * DAY, "time_up"),
      sync("white", at(1) + DAYS * DAY + 1, "ok"),
    ]),
    scenario("after a Move and a resignation, game_closed comes before move_played", {}, [
      move("white", at(1), 1, ["e2e4"], "ok"),
      resign("black", at(2), 2, ["e2e4"], "ok"),
      cancel("white", at(3), "game_closed"),
    ]),
    scenario("a bearer that is neither Seat's gets bad_seat_secret, and the Game can still be cancelled", {}, [
      cancel("other", at(1), "bad_seat_secret"),
      cancel("white", at(2), "ok"),
    ]),
    scenario("a waiting invite gets game_not_started from its creator and bad_seat_secret from anyone else", { started: false }, [
      cancel("other", CREATED_AT + 1, "bad_seat_secret"),
      cancel("white", CREATED_AT + 2, "game_not_started"),
    ]),
    scenario("a Game pinned 1.0 gets version_mismatch", { pin: "1.0" }, [cancel("black", at(1), "version_mismatch")]),
    scenario("a v1 invite nobody redeemed gets game_not_started before version_mismatch", { pin: "1.0", started: false }, [
      cancel("white", CREATED_AT + 1, "game_not_started"),
    ]),
    scenario("a v1 Game resigned at ply 0 gets version_mismatch before game_closed", { pin: "1.0" }, [
      resign("white", at(1), 1, [], "ok"),
      cancel("black", at(2), "version_mismatch"),
    ]),
    scenario("an unknown gameId gets game_not_found without cancelled", null, [cancel("white", at(1), "game_not_found"), sync("white", at(2), "game_not_found")]),
    scenario("the tombstone is deleted 30 days after the cancel", {}, [
      cancel("white", at(1), "ok"),
      sync("black", at(1) + TOMBSTONE_DAYS * DAY - 1, "game_not_found"),
      alarm(at(1) + TOMBSTONE_DAYS * DAY),
      sync("black", at(1) + (TOMBSTONE_DAYS + 1) * DAY, "game_not_found"),
      cancel("white", at(1) + (TOMBSTONE_DAYS + 1) * DAY, "game_not_found"),
    ]),
    scenario("a rated Game's cancel by Black at exactly opensAt succeeds and writes unrated for both tokens", { notes: 2 }, [
      offer("white", at(1), 1, [], "ok"),
      cancel("black", opens0, "ok"),
      sync("white", opens0 + 1, "game_not_found"),
    ]),
    scenario("in a rated Game White's cancel gets cancel_not_allowed, before opensAt and after it", { notes: 2 }, [
      cancel("white", at(1), "cancel_not_allowed"),
      sync("black", at(2), "ok"),
      cancel("white", opens0 + HOUR, "cancel_not_allowed"),
    ]),
    scenario("in a rated Game Black's cancel before opensAt gets cancel_too_early with opensAt, also 1 ms before", { notes: 2 }, [
      cancel("black", STARTED_AT, "cancel_too_early"),
      sync("white", at(1), "ok"),
      cancel("black", opens0 - 1, "cancel_too_early"),
    ]),
    scenario("a rated Game at 1 day per Move opens Black's cancel 12 hours after the start", { notes: 2, days: 1 }, [
      cancel("black", STARTED_AT + 12 * HOUR - 1, "cancel_too_early"),
      cancel("black", STARTED_AT + 12 * HOUR, "ok"),
    ]),
    scenario("a rated Game at 7 days per Move opens Black's cancel 24 hours after the start", { notes: 2, days: 7 }, [
      cancel("black", STARTED_AT + 24 * HOUR - 1, "cancel_too_early"),
      cancel("black", STARTED_AT + 24 * HOUR, "ok"),
    ]),
    scenario("a Game with one note holds its token but no rating, and White cancels at once", { notes: 1 }, [
      cancel("white", STARTED_AT, "ok"),
      sync("black", at(1), "game_not_found"),
    ]),
    scenario("in a rated Game after a Move, both Seats get move_played before the rated checks", { notes: 2 }, [
      move("white", at(1), 1, ["e2e4"], "ok"),
      cancel("black", at(2), "move_played"),
      cancel("white", at(3), "move_played"),
    ]),
    scenario("in a rated Game at White's Deadline, White's cancel gets time_up before cancel_not_allowed", { notes: 2 }, [
      cancel("white", deadline0, "time_up"),
      cancel("white", deadline0 + DAY, "time_up"),
    ]),
  ];

  const races = [
    race(
      "Black's cancel and White's first Move",
      {},
      { a: cancel("black", at(1)), b: move("white", at(1), 1, ["e2e4"]) },
      [
        { first: "a", want: ["ok", "game_not_found"] },
        { first: "b", want: ["ok", "move_played"], after: [sync("black", at(2), "ok")] },
      ],
      [sync("white", at(2), "game_not_found")],
    ),
    race(
      "a cancel from each Seat",
      {},
      { a: cancel("white", at(1)), b: cancel("black", at(1)) },
      [
        { first: "a", want: ["ok", "game_not_found"] },
        { first: "b", want: ["ok", "game_not_found"] },
      ],
      [sync("white", at(2), "game_not_found")],
    ),
    race(
      "White's cancel and Black's resignation at ply 0",
      {},
      { a: cancel("white", at(1)), b: resign("black", at(1), 1, []) },
      [
        { first: "a", want: ["ok", "game_not_found"] },
        { first: "b", want: ["ok", "game_closed"], after: [sync("white", at(2), "ok")] },
      ],
      [sync("white", at(2), "game_not_found")],
    ),
  ];

  return {
    about:
      "Protocol v3.5's cancelled Game. Every answer comes from a model of one Game's Durable Object in scripts/cancel-vectors.mjs; protocol.md \"v3.5\" is the rule. " +
      "Times are the Relay's clock in ms. Every Game was created at createdAt and started at startedAt, unless startedAt is null, with a Correspondence Time Control of `days` days and no Outage Grace. A `game` of null is a Game id no Game ever had. A path's {gameId} is the Game's gameId. " +
      "A step's `as` names the seat secret it carries (seats.white, seats.black, or seats.other, which is neither Seat's). It is the bearer, or in a /v3/sync batch the Game's seatSecret, which the body leaves out. " +
      "A replay compares `status`, the error's `code` and every other field shown, never `message`. A live ticket's value is not compared. " +
      "A Game with `rated` is a rated Game, whose reads carry `rating` because both Tickets had a note. `tokens` are the tokens the Game holds, one for each Ticket that had a note. " +
      "Black may cancel a rated Game from opensAt = startedAt + min(86,400,000, days × 43,200,000), and White never may. " +
      "`effects` are what the Relay does besides answering. `liveSockets` closes both live sockets with that code, and `results` writes each token's result to the store of notes. " +
      "`checks` is the order of a cancel's checks, the first that fails answers. A race's two requests reach the Durable Object at the same time, and it takes them in `order`.",
    seats: SEATS,
    tombstoneDays: TOMBSTONE_DAYS,
    checks: CHECKS.map(({ status, code, adds }) => ({ status, code, adds })),
    scenarios,
    races,
  };
}

/** The numbered checks under "Cancelling a Game", with the fields each says its refusal adds. */
function proseChecks(md) {
  const section = md.slice(md.indexOf("### Cancelling a Game"), md.indexOf("### What a cancel does"));
  const items = section.split(/\n(?=\d+\. )/).slice(1).map((item) => item.split(/\n\n/)[0]);
  return items.map((item) => {
    const m = item.match(/^\d+\. `(\d{3}) ([a-z_]+)`/);
    if (!m) return { item: item.slice(0, 40) };
    return { status: Number(m[1]), code: m[2], adds: ["cancelled", "gameV", "deadline", "side", "opensAt"].filter((f) => item.includes(`\`${f}`)) };
  });
}

const errorsTable = (md) => new Map([...md.matchAll(/^\| (\d{3}) \| `([a-z_]+)` \|/gm)].map((m) => [m[2], Number(m[1])]));

/** Every timeline as one list of steps. A timeline is a scenario, or one order of a race. */
function timelines(v) {
  const out = v.scenarios.map((s) => ({ name: `scenario "${s.name}"`, game: s.game, steps: s.steps }));
  for (const r of v.races) {
    for (const o of r.orders) {
      const taken = o.order.map((k, i) => ({ ...r.requests[k], expect: o.answers[i], ...(o.effects?.[i] ? { effects: o.effects[i] } : {}) }));
      out.push({ name: `race "${r.name}", ${o.order.join(" then ")}`, game: r.game, steps: [...taken, ...o.after] });
    }
  }
  return out;
}

const errorOf = (x) => x.expect.error ?? x.expect.body?.results?.[0]?.error;
const won = (expect) => expect.status < 300 && !expect.body?.results?.[0]?.error;

/** What is wrong with [v] against [md], checked without the model. */
function problems(v, md) {
  const out = [];
  const table = errorsTable(md);
  const prose = proseChecks(md);
  if (JSON.stringify(prose) !== JSON.stringify(v.checks)) out.push(`the cancel's checks in protocol.md ${JSON.stringify(prose)} are not the vectors' ${JSON.stringify(v.checks)}`);
  for (const c of v.checks) if (table.get(c.code) !== c.status) out.push(`check ${c.code} is ${c.status}, the Errors table says ${table.get(c.code)}`);
  const facts = [
    ["the cancel's row", "| `POST /v3/games/cancel` | seat (bearer) | `gameId` |"],
    ["the cancel's answer", '200 { "cancelled": true, "gameId": "5f0c…" }'],
    ["the sockets' close code", "closes both live sockets with code `4004`"],
    ["the unrated results", "writes the result `unrated` for each token the Game holds"],
    ["the tombstone's life", `${v.tombstoneDays} days after the cancel, then deleted. A request before the cancel's \`serverTime\` + ${v.tombstoneDays} × 86,400,000 ms gets \`cancelled: true\`. A request after that gets \`404 game_not_found\` without \`cancelled\`.`],
    ["the tombstone in the Errors table", `adds \`cancelled: true\` for ${v.tombstoneDays} days`],
    ["the rated Game", "A **rated Game** here is a Game whose reads carry `rating`, because both Tickets had a note"],
    ["when Black's cancel opens", "`opensAt` = `startedAt` + min(86,400,000, `days` × 43,200,000)"],
    ["the owner's wait", "`min(24 h, half the first-move time)`"],
    ["that a cancel at opensAt passes", "A cancel at or past `opensAt` passes this rule."],
  ];
  for (const [what, text] of facts) if (!md.includes(text)) out.push(`protocol.md does not state ${what}: ${text}`);

  for (const t of timelines(v)) {
    let cancelledAt = null;
    let moved = false;
    let timeUp = null;
    for (const x of t.steps) {
      if (x.alarm) continue;
      const where = `${t.name}, ${x.request} by ${x.as} at ${x.at}`;
      const e = errorOf(x);
      const tomb = cancelledAt !== null && x.at < cancelledAt + v.tombstoneDays * DAY;
      if (x.expect.error && table.get(e.code) !== x.expect.status) out.push(`${where}: ${x.expect.status} ${e.code}, the Errors table says ${table.get(e.code)}`);
      if (e?.code === "game_not_found") {
        if (tomb ? e.cancelled !== true : "cancelled" in e) out.push(`${where}: game_not_found ${tomb ? "without" : "with"} cancelled`);
      } else if (cancelledAt !== null) out.push(`${where}: a request after the cancel answered ${e?.code ?? x.expect.status}`);
      if (e?.code === "time_up") {
        if (typeof e.deadline !== "number" || !["white", "black"].includes(e.side)) out.push(`${where}: time_up without deadline and side`);
        timeUp = e.side;
      }
      if (e?.code === "version_mismatch" && !e.gameV) out.push(`${where}: version_mismatch without gameV`);
      if (e?.code === "move_played" && !moved) out.push(`${where}: move_played on a log with no Move`);
      const opens = t.game?.startedAt ? opensAt(t.game) : null;
      if (e?.code === "cancel_not_allowed" && (!t.game?.rated || x.as !== "white" || moved)) out.push(`${where}: cancel_not_allowed, not White's cancel of a rated Game with no Move`);
      if (e?.code === "cancel_too_early") {
        if (!t.game?.rated || x.as !== "black" || moved || x.at >= opens) out.push(`${where}: cancel_too_early, not Black's cancel of a rated Game with no Move before opensAt`);
        if (e.opensAt !== opens) out.push(`${where}: cancel_too_early with opensAt ${e.opensAt}, not ${opens}`);
      }
      if (x.request === CANCEL && !e) {
        if (x.expect.status !== 200 || x.expect.body?.cancelled !== true || x.expect.body.gameId !== x.body.gameId) out.push(`${where}: a cancel answered ${JSON.stringify(x.expect)}`);
        if (moved) out.push(`${where}: a cancel won after a Move`);
        if (cancelledAt !== null) out.push(`${where}: a second cancel won`);
        if (t.game?.rated && x.as === "white") out.push(`${where}: White's cancel of a rated Game won`);
        if (t.game?.rated && x.at < opens) out.push(`${where}: a cancel of a rated Game won before opensAt`);
        if (x.effects?.liveSockets !== 4004) out.push(`${where}: a cancel that leaves the live sockets open`);
        const want = t.game?.tokens ? Object.entries(t.game.tokens).map(([seat, token]) => ({ seat, token, outcome: "unrated" })) : undefined;
        if (JSON.stringify(x.effects?.results) !== JSON.stringify(want)) out.push(`${where}: results ${JSON.stringify(x.effects?.results)}, not ${JSON.stringify(want)}`);
        cancelledAt = x.at;
      }
      if (x.body?.kind === "move" && !e) moved = true;
      const game = x.expect.body?.results?.[0]?.game ?? (x.request === V2_READ && !e ? x.expect.body : null);
      if (game && timeUp && (game.status !== "closed" || game.ended?.reason !== "time" || game.ended.side !== timeUp)) out.push(`${where}: a read after time_up shows ${JSON.stringify(game)}`);
    }
  }
  for (const r of v.races) {
    for (const o of r.orders) {
      if (!won(o.answers[0]) || won(o.answers[1])) out.push(`race "${r.name}", ${o.order.join(" then ")}: the first request must win and the second lose`);
    }
  }
  return out;
}

const vectors = build();
const md = readFileSync(new URL("../protocol.md", import.meta.url), "utf8");
const found = problems(vectors, md);
if (JSON.stringify(vectors.checks) !== JSON.stringify(CHECKS.map(({ status, code, adds }) => ({ status, code, adds })))) found.push("the vectors' checks are not the model's");
if (found.length) {
  for (const p of found) console.error(`cancel-v3.5: ${p}`);
  process.exit(1);
}
const json = `${JSON.stringify(vectors, null, 1)}\n`;
if (!process.argv.includes("--check")) {
  writeFileSync(OUT, json);
  console.log("wrote vectors/cancel-v3.5.json");
  process.exit(0);
}
if (readFileSync(OUT, "utf8") !== json) {
  console.error("vectors/cancel-v3.5.json is not what scripts/cancel-vectors.mjs writes");
  process.exit(1);
}

// Each break below must be caught, or the check has stopped checking it.
const step = (v, scenario, pred) => v.scenarios.find((s) => s.name.startsWith(scenario)).steps.find(pred);
const first = "Black cancels before White's first Move";
/** Makes the step [pred] finds win, with every effect a winning cancel has. It must be the last step, so only the rated rules can catch it. */
function wins(v, scenario, pred) {
  const s = v.scenarios.find((y) => y.name.startsWith(scenario));
  const x = s.steps.find(pred);
  if (x !== s.steps.at(-1)) throw new Error(`the break needs the last step of "${scenario}"`);
  x.expect = { status: 200, body: { cancelled: true, gameId: s.gameId } };
  x.effects = { liveSockets: 4004, results: Object.entries(s.game.tokens).map(([seat, t]) => ({ seat, token: t, outcome: "unrated" })) };
}
const breaks = [
  ["a race both win", (v) => (v.races[0].orders[0].answers[1] = { status: 201, body: { entry: {} } })],
  ["the second request of a race wins", (v) => v.races[1].orders[1].answers.reverse()],
  ["move_played answered 200", (v) => (step(v, "after White's first Move", (x) => x.expect.error?.code === "move_played").expect = { status: 200, body: { cancelled: true, gameId: v.scenarios[3].gameId } })],
  ["the cancelled flag missing on a tombstone", (v) => delete step(v, first, (x) => x.request === TICKET).expect.error.cancelled],
  ["the tombstone still flagged after 30 days", (v) => (step(v, "the tombstone is deleted", (x) => x.request === CANCEL && x.expect.error).expect.error.cancelled = true)],
  ["the cancelled flag on a Game never created", (v) => (step(v, "an unknown gameId", (x) => x.request === CANCEL).expect.error.cancelled = true)],
  ["the tombstone gone a millisecond early", (v) => delete step(v, "the tombstone is deleted", (x) => x.request === SYNC).expect.body.results[0].error.cancelled],
  ["a second cancel answered 200", (v) => (step(v, first, (x) => x.request === CANCEL && x.as === "black" && x.expect.error).expect = { status: 200, body: { cancelled: true, gameId: v.scenarios[0].gameId } })],
  ["a Move stored after the cancel", (v) => (step(v, first, (x) => x.request === APPEND).expect = { status: 201, body: { entry: {} } })],
  ["a cancel answer without gameId", (v) => delete step(v, "White cancels", (x) => x.request === CANCEL).expect.body.gameId],
  ["a cancel that leaves the live sockets open", (v) => delete step(v, "White cancels", (x) => x.request === CANCEL).effects],
  ["time_up without deadline", (v) => delete step(v, "at White's Deadline", (x) => x.request === CANCEL).expect.error.deadline],
  ["version_mismatch without gameV", (v) => delete step(v, "a Game pinned 1.0", (x) => x.request === CANCEL).expect.error.gameV],
  ["move_played answered 400", (v) => (step(v, "after White's first Move", (x) => x.expect.error?.code === "move_played").expect.status = 400)],
  ["a rated Game's cancel that writes no result", (v) => delete step(v, "a rated Game's cancel", (x) => x.request === CANCEL).effects.results],
  ["an unrated Game's cancel that writes results", (v) => (step(v, "White cancels", (x) => x.request === CANCEL).effects.results = [])],
  ["the log still open after time_up", (v) => (step(v, "at White's Deadline", (x) => x.request === SYNC).expect.body.results[0].game.status = "active")],
  ["the vectors' checks in another order", (v) => v.checks.splice(5, 2, v.checks[6], v.checks[5])],
  ["cancel_too_early without opensAt", (v) => delete step(v, "in a rated Game Black's cancel", (x) => x.request === CANCEL).expect.error.opensAt],
  ["opensAt off by one", (v) => (step(v, "in a rated Game Black's cancel", (x) => x.request === CANCEL).expect.error.opensAt += 1)],
  ["a 7-day Game's wait not capped at 24 hours", (v) => { const x = step(v, "a rated Game at 7 days", (y) => y.at === STARTED_AT + 24 * HOUR); x.expect = { status: 409, error: { code: "cancel_too_early", opensAt: STARTED_AT + 7 * HALF_DAY } }; delete x.effects; }],
  ["a 1-day Game allowed 1 ms before 12 hours", (v) => { const x = step(v, "a rated Game at 1 day", (y) => y.at === STARTED_AT + 12 * HOUR - 1); x.expect = { status: 200, body: { cancelled: true, gameId: v.scenarios.find((s) => s.name.startsWith("a rated Game at 1 day")).gameId } }; }],
  ["Black allowed 1 ms before opensAt", (v) => wins(v, "in a rated Game Black's cancel", (x) => x.request === CANCEL && x.at === opens0 - 1)],
  ["White allowed in a rated Game", (v) => wins(v, "in a rated Game White's cancel", (x) => x.request === CANCEL && x.at > opens0)],
  ["a Game with one note refused", (v) => {
    const x = step(v, "a Game with one note", (y) => y.request === CANCEL);
    x.expect = { status: 403, error: { code: "cancel_not_allowed" } };
    delete x.effects;
    v.scenarios.find((s) => s.name.startsWith("a Game with one note")).steps.pop();
  }],
];
const proseBreaks = [
  ["the check order swapped in the prose", (m) => m.replace("5. `409 game_closed`", "5. `409 TMP`").replace("6. `409 time_up`", "6. `409 game_closed`").replace("5. `409 TMP`", "5. `409 time_up`")],
  ["move_played and time_up swapped in the prose", (m) => m.replace("6. `409 time_up` with `deadline` and `side`", "6. `409 move_played`").replace("7. `409 move_played`", "7. `409 time_up` with `deadline` and `side`")],
  ["cancelled dropped from the first check", (m) => m.replace("A cancelled Game adds `cancelled: true`", "A cancelled Game adds nothing")],
  ["gameV dropped from version_mismatch", (m) => m.replace("4. `409 version_mismatch` with `gameV`", "4. `409 version_mismatch`")],
  ["move_played's status changed in the Errors table", (m) => m.replace("| 409 | `move_played` |", "| 410 | `move_played` |")],
  ["another tombstone life in the prose", (m) => m.replace("30 days after the cancel, then deleted", "60 days after the cancel, then deleted")],
  ["another close code in the prose", (m) => m.replace("closes both live sockets with code `4004`", "closes both live sockets with code `4000`")],
  ["the rated checks before move_played in the prose", (m) =>
    m.replace("7. `409 move_played` when the log holds a `move` entry.\n", "").replace("time is before `opensAt`.\n", "time is before `opensAt`.\n7. `409 move_played` when the log holds a `move` entry.\n")],
];
const failures = [];
for (const [what, change] of breaks) {
  const broken = structuredClone(vectors);
  change(broken);
  if (problems(broken, md).length === 0) failures.push(`self-test: ${what} was not caught`);
}
for (const [what, change] of proseBreaks) {
  const changed = change(md);
  if (changed === md) failures.push(`self-test: ${what}: the prose it changes is gone`);
  else if (problems(vectors, changed).length === 0) failures.push(`self-test: ${what} was not caught`);
}
if (failures.length) {
  for (const f of failures) console.error(`cancel-v3.5: ${f}`);
  process.exit(1);
}
const steps = timelines(vectors).reduce((n, t) => n + t.steps.length, 0);
console.log(`vectors/cancel-v3.5.json matches: ${vectors.scenarios.length} scenarios and ${vectors.races.length} races (${steps} steps), ${breaks.length + proseBreaks.length} deliberate breaks are caught`);
