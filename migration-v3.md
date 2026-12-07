# Moving to protocol v3.0

Protocol v3.0 takes every id out of request paths and query strings (`protocol.md`, "v3.0"). This
note lists what the Relay and each client must change, and in what order. It is a plan of work, not
part of the protocol.

## Order

1. Tag this repository `v3.0.0-rc.1` when the document merges. The Relay and the sample client build
   against the release candidate.
2. The Relay serves v3 alongside v1 and v2, deployed to staging only. Major 2 keeps working on
   production, unchanged.
3. The sample client runs every request and case of `vectors/requests-v3.json` against staging.
   Any change to the protocol that this run forces goes into this repository first.
4. Tag `v3.0.0` once the Relay on staging and the sample client have both passed the vectors.
5. The Relay that serves v3 is deployed to production when the operator decides. `/health` then
   answers `"protocol": "3.0"`.
6. Switch `scripts/verify-log.mjs` (and so the log-witness workflow, which runs `main`'s copy
   against production every day at 01:00 UTC) to the v3 log reads only after step 5. Until then it
   keeps reading `/v2/log`, which production serves throughout. Merging the switch before the
   production deploy would make the witness fail against a Relay that has no `/v3/` yet.
7. Each client moves to v3 and is released. No client is released before the Relay that serves v3
   is on production.
8. The operator retires major 2 when "Retiring a major" in `protocol.md` allows it.

`/health` must never report a protocol older than a route it serves. The Offer (below) is v3.1, so
it is not part of this order: it ships in a later Relay release.

## The Relay (chessfax/relay)

- `src/protocol.ts`: `MAJORS` becomes `[1, 2, 3]` and `PROTOCOL` becomes `"3.0"`.
  - `checkVersion(v, pathMajor)` today refuses any body `v` whose major is not the path's. Under
    `/v3/` it takes the rule of "Versions in v3": a body other than an append needs major 3 (another
    served major is `bad_request`, an unserved one `unsupported_version`); an append's `v` names
    the Game's pin. Under `/v1/` and `/v2/` it is unchanged.
  - `parseAppend(body, pathMajor)` today chooses the kinds from the path's major. Under `/v3/` it
    chooses them from the major of the append's `v`, which is the Game's pin, so a v1 Game is
    appended to with v1's kinds. The Durable Object then checks that major against the Game's pin
    (`409 version_mismatch`).
  - `parseCreate` takes an optional `gameV` under `/v3/` (`"1.0"` reads v1's `daysPerMove`; `"2.0"`
    is the default) and never pins `"3.0"` while major 2 is served.
  - New parsers read the ids that moved into the body: `gameId`, `inviteCode`, `contactInviteId`,
    `day` and `h`, giving the errors of "Request shapes (v3)".
- `src/index.ts`: a v3 route table with the fixed paths of "Request shapes (v3)", checked in the
  order of "Order of checks (v3)". A `/v3/` request with a query string is `400 bad_request`. Each
  v3 handler reads the id from the body, then calls the same Durable Object method as its v2
  handler. Rate limits are still counted before the body is read. The v2 and v1 routes stay as they
  are.
- `src/game.ts`: the checks that compare the request's major with the Game's
  (`majorOf(meta.v) !== major` in `read`, `cancel`, `fetch` and `redeem`) become "the request's
  major serves the Game's pin": major 1 serves pin 1, major 2 serves pin 2, major 3 serves every
  pin. The Game records, per Seat, the last request major it heard from that Seat, writing the row
  only on a change, and while it is open with a Seat on major 1 or 2 it writes the daily
  `seat_major` data point ("Retiring a major"). The count's time (the next UTC midnight) joins the
  soonest-of choice in `arm`, which already serves retention, the time decision and a pending
  publish; it never calls `setAlarm` on its own, so it cannot replace the alarm a production v2 Game
  relies on. `alarm()` and every request re-arm, so a Game created before this Relay joins the
  count at its first wake, at most 30 days after the deploy. `fetch` reads the Seat's hash from
  the Worker's internal header instead of `Authorization` on a v3 upgrade, and its `101` answer
  carries `Sec-WebSocket-Protocol: chessfax.v3`.
- `src/address-key.ts`: a second key, the ticket key, held in memory only like the address key, with
  `sealTicket(gameId, seatHash)` and `openTicket(ticket)`. `openTicket` refuses a forged, expired or
  reused ticket and remembers each nonce until its ticket expires. No new Durable Object class and
  no migration.
- `/v3/live`: the Worker parses the two values, opens the ticket through `AddressKey`, deletes
  `Sec-WebSocket-Protocol`, `Authorization` and `Cookie` from the request it forwards, overwrites
  `X-Relay-Major` and the Seat's hash header, and forwards the upgrade to the Game.
- `src/matchmaker.ts`: a pairing gets the default pin (`"2.0"` while major 2 is served), not the
  older Ticket's `v`. A Ticket records the request major it was last opened or read on. The
  `matched` answer and `409 ticket_matched` carry `v`.
- The Public Log: `POST /v3/log/day`, `POST /v3/log/entry` and `POST /v3/find`, each answered from
  the Workers Cache API under a synthetic key for 300 seconds ("The Public Log (v3)"). `/v3/find`
  needs ADR 0007 section 3's `code` and `open` columns in `PublicLog`, which no Relay has yet. There
  is no `/v2/find`.
- Analytics: `major` `"v3"`, the route names `live_ticket` and `find`, and the `seat_major` data
  point.
- `public/page.js`, `public/log.js` and `scripts/relay-smoke.mjs` read `GET /v3/log` and the v3 log
  reads. One-Game checks use `POST /v3/log/entry`. The page writes a search as `#q=`, still reads
  `?q=` and `?code=`, and replaces an old link's query with the fragment. `scripts/verify-log.mjs`
  moves to v3 at step 6 of the order, not before.
- Tests: a v3 suite that sends every request and case in `vectors/requests-v3.json`, including a v1
  and a v2 Game played on through `/v3/` and still read through their own majors, a v2 Game created
  through `/v3/` and joined through `/v2/`, a cross-major pairing, the live ticket (stale, forged,
  reused, key replaced), the cache of a sealed day, and the Seat-major record. The v1 and v2 suites
  stay and must still pass.
- `docs/privacy.md`: replace what it says about request paths with the text below.

### Text for `docs/privacy.md`

> **What Cloudflare's record of requests shows.** Cloudflare, which hosts ChessFax, keeps a record of
> every request for at least 31 days (its documentation says "at least 31 days" for HTTP request
> analytics on every plan). For a request from a client that speaks protocol v3, that record holds no
> Game id, Invite Code, join token, Contact Invite id, Log Day, Entry Hash, Log code or seat secret.
> It still holds:
>
> - your address and the time of the request, to the second;
> - the kind of request (for example "an append"), from its fixed path;
> - the status of the answer, and the size of the request and of the answer;
> - your user agent, which tells which kind of client you use;
> - for a sync, roughly how many Games it carried, from the size of the answer;
> - for the live connection, when it opened and how long it stayed open;
> - for a read of one whole day of the Public Log, which day, from the size of the answer;
> - for an old link to the public page with `?q=` or `?code=`, the code in that link;
> - while your Opponent's phone still uses protocol 1 or 2 (Chess 0.7.0 or earlier), your
>   Opponent's requests, which name the Game, and whose times alternate with yours.
>
> Two addresses that act on the same Game within seconds of each other can also be linked by their
> times alone.

## The Light Phone Tool (yarosz/light-chess)

- `protocol/` and `PROTOCOL_VERSION` move to tag `v3.0.0-rc.1` for development and `v3.0.0` for the
  release.
- `relay/Protocol.kt`: the path a request takes no longer comes from the Game's `Major`. Every
  request goes to `/v3/`, for a Game of any pin. A Game keeps its pin, and an append keeps the
  Game's `v`, so the checks in `GameLog` and in the read of a view do not change. New Games are
  created through `/v3/` without `gameV`; the rematch of a v1 Game sends `"gameV": "1.0"`.
- `relay/RelayClient.kt`: the v3 paths, with ids in the body. `events` becomes a `/v3/sync` batch
  of one. `cancelInvite` and the Ticket cancel become `POST`.
- `correspondence/LiveConnection.kt`: before each upgrade, `POST /v3/live/ticket`; the upgrade goes
  to `/v3/live` with `chessfax.v3` and `ticket.<ticket>` in place of `Authorization`, and a new
  ticket is asked for after every close.
- `correspondence/Correspondence.kt` `takeSeat`: a v3 redeem seats a Game of any pin at once. There
  is no retry on `/v1/`.
- Contact Invites: `PUT`, `GET` and `DELETE` become the four `POST /v3/contact-invites/...` requests.
- Tests: a recording transport checks that every request the Tool sends is a method and path pair
  of `vectors/requests-v3.json`, with no query string. The relay tests run against a v1, a v2 and a
  new Game.
- The release notes say that Chess 0.7.0 will show "Update Chess" once major 2 is retired, and that
  a Game's Deadline keeps running until the phone updates.

## The web client (chessfax/relay, `public/play/`)

The web client is light-chess PR #81, not merged. Rebuild it in chessfax/relay's `public/play/` on v3
directly, never on v2:

- Every read is `POST /v3/sync` and every append `POST /v3/events`, with the bearer.
- `/live` works in a browser: `POST /v3/live/ticket`, then
  `new WebSocket(url, ["chessfax.v3", "ticket." + ticket])`. PR #81 left `/live` out because a
  browser can't send `Authorization` on an upgrade. Chromium, Firefox and WebKit open this socket
  under the page's real `Content-Security-Policy` ("The live socket (v3)").
- Its routes keep every id and code in the fragment (`/play/#invite=ABCD-EFGH`), and its Games'
  ids and seat secrets in the browser's storage ("The page's own URLs").
- Its test (`scripts/relay-play-test.mjs` in PR #81) checks its requests and its URLs against
  `vectors/requests-v3.json`.
- `protocol/vectors/games.json` from PR #81 belongs to the rules conformance suite in this repository,
  not to the web client.

## The Playdate client (yarosz/playdate-chess)

What the Playdate can send, from Inside Playdate for SDK 3.1.2 (checked 2026-12-06): Lua's
`playdate.network.http` has `get(path, [headers])`, and `post(path, [headers], data)` and
`query(path, [headers], data)`, with no method argument; C's `playdate->network->http->query` takes
a `method`. The SDK has no WebSocket API. v3 uses only `GET` and `POST`, so the Lua client needs
nothing more.

- `source/relay/client.lua` and `source/relay/transport.lua`: the v3 paths, with ids in the body.
  New Games are created without `gameV`. Appends carry the Game's `v`.
- v3 has no `DELETE`. `source/relay/transport_playdate.lua` sends `DELETE` as raw HTTP/1.1 over
  `playdate.network.tcp`, because Lua's `http` object has no method argument. That path, and its
  tests in `test/http_test.lua` and `test/transport_playdate_test.lua`, can be deleted once the
  client speaks only v3.
- It has no WebSocket, so it reads through `POST /v3/sync`, as it polls today. Polling is a complete
  substitute for the socket, presence aside.
- `test/fake_transport.lua` and `test/client_test.lua`: the expectations move to the v3 paths, and a
  test checks each path against `vectors/requests-v3.json`.

## The sample client (chessfax/sample-client, new)

A small command-line client that speaks only v3. It creates or redeems a Game, plays it to the end
through the Relay, and runs every request and case of `vectors/requests-v3.json`. It is the first
client of the new request shapes, so build it first, against staging: step 3 of the order is its
run.

Node's built-in `WebSocket` decides which Node it needs. Checked 2026-12-06 against a local server
that selects `chessfax.v3`: on Node 20.11.1 (with `--experimental-websocket`) a socket that offers
one value opens, and a socket that offers two values fails, whether the second is a plain name or
a ticket; one reviewer of this design reproduced the same failure on Node 20.11.1. On Node 22.14.0
and 25.5.0 both open. The sample client needs Node 22 or later, or another WebSocket library.

## The Offer (light-chess PR #74)

PR #74 adds an Offer to Find an opponent as protocol 2.1: an `offer` field on the `waiting` answer of
`POST /v2/match`, and `POST /v2/match/accept` with the Ticket's bearer and a body of `{ v,
timeControl }`. Its accept already carries no id in its path. Rebuild it on v3 only, as v3.1, after
v3.0:

- The protocol: a v3.1 section in this repository, with `POST /v3/match/accept` and the `offer`
  field on the `waiting` answer of `POST /v3/match`, tagged `v3.1.0` before any Relay release that
  serves the route. Protocol 2 gets no 2.1, so production's protocol 2 does not change.
- The Relay: in a release after the one that serves v3.0, so that `/health` answers `"3.1"` from
  the first release that serves `/v3/match/accept`. An accepted Offer gets the default pin, as a
  v3 pairing does.
- The Tool: the Offer screens from PR #74, on `POST /v3/match/accept`.

## What does not change

- The Public Log's entries, day records, Fingerprints, the Witness and the Log codes.
  `vectors/log-entry.json` and `vectors/log-code.json` are unchanged.
- The digest and `vectors/digest.json`.
- Protocol v1 and v2 requests, answers and errors under their own paths, and the Games of Chess
  0.6.x and 0.7.0. Two additions reach v2 clients, which ignore them: `v` in the `matched` answer of
  `/v2/match`, and the default pin of a pairing.
