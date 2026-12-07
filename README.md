# ChessFax protocol

The contract between ChessFax, the relay at https://chessfax.com, and every client that plays
through it. The relay ([chessfax/relay](https://github.com/chessfax/relay)) and each client read
this repository; none of them reads another's code.

The protocol itself is [`protocol.md`](protocol.md). Ids in brackets in it, such as [PV42] or [W11],
are rulings: PV, W and the other relay ids are in chessfax/relay's `docs/decision-log.md`, and the
rest are in [yarosz/light-chess](https://github.com/yarosz/light-chess)'s
`docs/design/decision-log.md`.

| File | What it holds |
|---|---|
| `protocol.md` | The protocol: v1.0 and v2.0, their endpoints, errors and the Public Log. |
| `eff_short_wordlist_1.txt` | The EFF short word list 1 (CC BY 4.0, NOTICE), unchanged: the source of the Log code's words. A client that shows Log codes ships these bytes. |
| `vectors/digest.json` | FENs, their canonical FEN and the digest two clients compare. |
| `vectors/perft.json`, `moves.json`, `results.json`, `games.json`, `refusals.json` | The rules conformance suite: perft counts, legal Moves with their SAN, Results and the draw rules, whole Games, and what the rules refuse. Generated from the reference rules core; the format and the rules are in [`vectors/README.md`](vectors/README.md). |
| `vectors/manifest.json` | The rules files' format number, case counts and SHA-256, which every runner checks. |
| `vectors/log-entry.json` | The Public Log's test vector: a Log Entry, its canonical JSON and Entry Hash, two Log Days with their counts, Merkle roots and Fingerprints. |
| `vectors/log-code.json` | Log codes: Game ids, the numbers on the way, the word indices and the three words, and the edge cases. |
| `limits.json` | The largest WebSocket message and the presence timeout. |
| `commons.json` | The Commons' address, the one clients ship. |

## Using it

A client keeps a copy of these files at a tag (`v2.0.0` is protocol v2.0 as ChessFax serves it on
2026-12-06), names the tag in a `PROTOCOL_VERSION` file, and checks in its CI that its copy matches
the tag. Its tests read the vectors from that copy. Change a vector here first, tag it, then move
each client to the new tag.

`node scripts/check.mjs` checks that every JSON file parses, that case names in each vector file are
unique, that the rules files match `vectors/manifest.json`, and that the word list is unchanged. `scripts/cross-check.py` checks the rules vectors against
python-chess and the published perft counts (`vectors/README.md`).

## History

These files began in yarosz/light-chess, in `protocol/` and `docs/protocol.md`. The history of
`protocol/` came with them (`git subtree split`); the history of `protocol.md` before this
repository is in light-chess.

## Licence

MIT (LICENSE), except the word list (CC BY 4.0). See NOTICE.
