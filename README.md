# protocol

The files both sides of ChessFax read: the Tool (`tool/`) and the relay (`relay/`, its page and its
scripts). Neither side reads the other's folder; both read this one (`scripts/boundary-check.sh`,
decision log PV42). A client other than the Tool would pass the same vectors.

The protocol itself is [`docs/protocol.md`](../docs/protocol.md). It stays in `docs/` for now
because about thirty files link to it there; it moves here if the relay moves to its own repository
(relay/README.md "Built to stand alone").

| File | What it holds | Read by |
|---|---|---|
| `eff_short_wordlist_1.txt` | The EFF short word list 1 (CC BY 4.0, NOTICE), unchanged: the source of the Log code's words. The phone ships a copy in `tool/src/main/assets/logcode/`, the page serves one from `relay/public/`, and both are checked byte-identical to this file. | `LogCodeTest`, `scripts/relay-page-test.mjs`, `scripts/boundary-check.sh` |
| `vectors/digest.json` | FENs, their canonical FEN and the digest two phones compare. | `DigestTest` |
| `vectors/log-entry.json` | The Public Log's test vector: a Log Entry, its canonical JSON and Entry Hash, two Log Days with their counts, Merkle roots and Fingerprints. | `relay/test/v2/log.test.ts`, `scripts/verify-log.mjs --self-test`, `scripts/relay-page-test.mjs` |
| `vectors/log-code.json` | Log codes: Game ids, the numbers on the way, the word indices and the three words, and the edge cases. | `LogCodeTest`, `scripts/relay-page-test.mjs` |
| `limits.json` | The largest WebSocket message and the presence timeout. | `ProtocolTest`, `relay/test/v2/community.test.ts` (against `relay/src/protocol.ts`) |
| `commons.json` | The Commons' address, the one the Tool ships. | `BoundaryTest` (against `RelayConfig.URL`), `relay/test/v2/community.test.ts` (against `wrangler.jsonc`) |

To change a vector, change it here and run both sides' tests: `./gradlew :tool:testDebugUnitTest`,
`cd relay && npm test`, `node scripts/relay-page-test.mjs` and `node scripts/verify-log.mjs --self-test`.
