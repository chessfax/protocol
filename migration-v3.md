# Moving to protocol v3.0

Protocol v3.0 takes every id out of request paths and query strings (`protocol.md`, "v3.0"). This
note lists what the Relay and each client must change, and in what order. It is a plan of work, not
part of the protocol.

## Order

1. Tag this repository `v3.0.0` once the protocol is merged.
2. The Relay serves v3 alongside v1 and v2, deployed to staging, then to production when the
   operator decides. Major 2 keeps working on production, unchanged, the whole time.
3. Each client moves to v3 and is released. No client is released before the Relay that serves v3 is
   on production.
4. The operator retires major 2 when "Retiring major 2" in `protocol.md` allows it.

## The Relay (chessfax/relay)

- `src/protocol.ts`: `MAJORS` becomes `[1, 2, 3]` and `PROTOCOL` becomes `"3.0"`. Parsers read the
  ids that moved into the body: `gameId`, `inviteCode`, `contactInviteId` and `day`.
- `src/index.ts`: a v3 route table with the fixed paths of "Request shapes (v3)". Each v3 handler
  reads the id from the body, then calls the same Durable Object method as its v2 handler. Rate
  limits are still counted before the body is read. The v2 and v1 routes stay as they are.
- Versions: a request on `/v3/` may act on a Game pinned to v2 or v3, and an append's `v` must equal
  the Game's `v`. Today `CorrespondenceGame` checks that the request's major equals the Game's major
  in `read`, `append`, `cancel`, `redeem` and `fetch`. Those checks become "the request's major
  serves the Game's major", from one table: major 1 serves 1, major 2 serves 2, major 3 serves 2
  and 3.
- `/v3/live`: the Worker parses `Sec-WebSocket-Protocol`, hashes the seat secret, and hands the Durable
  Object the hash in an internal header, as it hands `X-Relay-Major` today. The Durable Object's `101`
  answer carries `Sec-WebSocket-Protocol: chessfax.v3`.
- `src/matchmaker.ts`: a pairing is pinned to the lower major of the two Tickets, not the older
  Ticket's `v`.
- The Public Log: `POST /v3/log/day`, with no `Cache-Control`. There is no v3 entry read.
- Analytics: `major` `"v3"`. The route names are v2's.
- `public/page.js`, `public/log.js`, `scripts/verify-log.mjs` and `scripts/relay-smoke.mjs` read
  `GET /v3/log` and `POST /v3/log/day`. The page already keeps a link to one Game in the URL's
  fragment, so its links don't change.
- Tests: a v3 suite that sends every request in `vectors/requests-v3.json`, a v2 Game played on with
  v3 requests and still read by v2 requests, a v3 Game refused on `/v2/`, and a cross-major pairing.
  The v1 and v2 suites stay and must still pass.
- `docs/privacy.md`: say what Cloudflare's record contains for a v3 request (the kind of request,
  the address and the time, with no Game), and that requests from Chess 0.7.0 and from v1 Games still
  carry the Game id in the path.

## The Light Phone Tool (yarosz/light-chess)

- `protocol/` and `PROTOCOL_VERSION` move to tag `v3.0.0`.
- `relay/Protocol.kt`: the path a request takes no longer comes from the Game's `Major`. Requests
  about Games pinned to v2 or v3 go to `/v3/`, and requests about v1 Games go to `/v1/`. A Game keeps
  its pin, and an append keeps the Game's `v`, so the checks in `GameLog` and in the read of a view
  do not change. New Games are created as v3.
- `relay/RelayClient.kt`: the v3 paths, with ids in the body. `events` becomes a `/v3/sync` batch of
  one. `cancelInvite` and the Ticket cancel become `POST`.
- `correspondence/LiveConnection.kt`: the upgrade goes to `/v3/live` with the three
  `Sec-WebSocket-Protocol` values in place of `Authorization`.
- `correspondence/Correspondence.kt` `takeSeat`: a v3 redeem seats a v2 or v3 Game at once. A
  `version_mismatch` with `gameV: "1.0"` is still retried on `/v1/`.
- Contact Invites: `PUT`, `GET` and `DELETE` become the four `POST /v3/contact-invites/...` requests.
- Tests: a recording transport checks that every request the Tool sends is a method and path pair
  of `vectors/requests-v3.json`, with no query string. The existing relay tests run against both a
  v2 and a v3 Game.
- The release notes say that Chess 0.7.0 will show "Update Chess" once major 2 is retired, and that
  a Game's clock keeps running until the phone updates.

## The web client (chessfax/relay, `public/play/`)

The web client is light-chess PR #81, not merged. Rebuild it in chessfax/relay's `public/play/` on v3
directly, never on v2:

- Every read is `POST /v3/sync` and every append `POST /v3/events`, with the bearer.
- `/live` now works in a browser: `new WebSocket(url, ["chessfax.v3", "game." + gameId, "seat." +
  secret])`. PR #81 left `/live` out because a browser can't send `Authorization` on an upgrade.
- Its test (`scripts/relay-play-test.mjs` in PR #81) checks its requests against
  `vectors/requests-v3.json`.
- `protocol/vectors/games.json` from PR #81 belongs to the rules conformance suite in this repository,
  not to the web client.

## The Playdate client (yarosz/playdate-chess)

- `source/relay/client.lua` and `source/relay/transport.lua`: the v3 paths, with ids in the body. New
  Games carry `v: "3.0"`. Appends carry the Game's `v`.
- v3 has no `DELETE`. `source/relay/transport_playdate.lua` sends `DELETE` as raw HTTP/1.1 over
  `playdate.network.tcp`, because Lua's `http` object sends only `GET` and `POST`. That path, and its
  tests in `test/http_test.lua` and `test/transport_playdate_test.lua`, can be deleted once the
  client speaks only v3.
- It has no WebSocket, so it reads through `POST /v3/sync`, as it polls today.
- `test/fake_transport.lua` and `test/client_test.lua`: the expectations move to the v3 paths, and a
  test checks each path against `vectors/requests-v3.json`.

## The sample client (chessfax/sample-client, new)

A small command-line client that speaks only v3. It creates or redeems a Game, plays it to the end
through the Relay, and checks every request it sends against `vectors/requests-v3.json`. It is the
first client of the new request shapes, so build it first, against staging, as the test client for
the Relay's v3 work. Node 20.11's built-in WebSocket fails any socket that offers more than one
subprotocol, whatever the Relay answers, so the sample client's live socket needs a newer Node
or another WebSocket library, tested against staging.

## The Offer (light-chess PR #74)

PR #74 adds an Offer to Find an opponent as protocol 2.1: an `offer` field on the `waiting` answer of
`POST /v2/match`, and `POST /v2/match/accept` with the Ticket's bearer and a body of `{ v,
timeControl }`. Its accept already carries no id in its path. Rebuild it on v3 only, as v3.1:

- The protocol: a v3.1 section in this repository after `v3.0.0`, with `POST /v3/match/accept` and the
  `offer` field on the `waiting` answer of `POST /v3/match`. Protocol 2 gets no 2.1, so production's
  protocol 2 does not change.
- The Relay: in chessfax/relay, in the same release as v3.0. An accepted Offer pins its Game to the
  lower major of the two Tickets, as v3 pairing does.
- The Tool: the Offer screens from PR #74, on `POST /v3/match/accept`.

## What does not change

- The Public Log's entries, day records, Fingerprints, the Witness and the Log codes.
  `vectors/log-entry.json` and `vectors/log-code.json` are unchanged.
- The digest and `vectors/digest.json`.
- Protocol v1 and the Games of Chess 0.6.x.
