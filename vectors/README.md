# Test vectors

Every client of the protocol runs these files in its own tests. The rules files hold the chess rules
the protocol depends on: two phones of one Game must agree exactly on every legal Move, its SAN, the
digest after it and the Result. A rules core that fails any case can strike a legal Move or freeze a
Game as out of sync.

| File | What it holds |
|---|---|
| `digest.json` | FENs, their canonical FEN and their digest. |
| `perft.json` | Perft counts: the number of Move sequences of each depth from a Position. |
| `moves.json` | Every legal Move of a Position with its SAN, and the Position's canonical FEN and digest. |
| `results.json` | The Result of a Position as the start of a Game, and the Result if the side to move runs out of time. |
| `games.json` | Whole Games: Moves, the SAN of each, and the final canonical FEN, digest and Result. |
| `log-entry.json`, `log-code.json` | The Public Log and Log codes; see `protocol.md`. |

These files belong to no protocol major: v2 and any later major use the same rules.

## Where the values come from

The expected values in `perft.json`, `moves.json`, `results.json` and `games.json` are generated, not
written by hand. The generator is `ConformanceVectors.kt` in
[yarosz/light-chess](https://github.com/yarosz/light-chess), under
`tool/src/test/kotlin/com/yarosz/chess/rules/`: it holds the chosen inputs (FENs, Move lists, random
seeds) and asks that repository's rules core, the reference, for every value. To write the files
again, run this in a light-chess checkout:

```sh
scripts/conformance-vectors.sh <chessfax/protocol checkout>
```

The generator fails when a chosen input does not show what its name says, so a case named
"stalemate" is a stalemate.

`scripts/cross-check.py` checks the files against an independent source: python-chess for Moves,
SAN, canonical FEN, digests, Results and perft counts up to 250,000, and the published counts
(chessprogramming.org "Perft Results" and the TalkChess perft list) for the deepest perft counts. CI
runs it on every change.

## Common rules

Each file is one JSON object with `about` (a sentence) and `cases` (an array). Every case has a
`name`, which describes the case and is unique in its file.

- A **FEN** has six fields. A client reads it strictly; every FEN in these files is legal.
- A **Move** is written in UCI: the from square, the to square, and a lower-case promotion letter
  (`e2e4`, `e7e8q`). Castling is the king's two-square step (`e1g1`, `e1c1`), never the king onto
  its rook.
- **SAN** is standard algebraic notation as the rules core writes it: a piece letter for every piece
  but a pawn; `x` for a capture, en passant included; `=Q` for a promotion; `O-O` and `O-O-O`; a
  suffix of `+` for check or `#` for checkmate. When two pieces of one kind can reach the same
  square, the from file tells them apart if it differs, else the from rank, else the from square.
  Only legal Moves count as rivals, so a pinned piece is no rival. SAN carries no `!` or `?`.
- The **canonical FEN** keeps the en passant square only when an en passant capture is legal, and
  writes castling rights in `KQkq` order. The **digest** is SHA-256, lowercase hex, of the first four
  fields of the canonical FEN joined by single spaces (`protocol.md`).
- A **Result** is `null` while the Game goes on, or an object:

  ```json
  { "result": "1-0", "reason": "checkmate" }
  ```

  `result` is `"1-0"`, `"0-1"` or `"1/2-1/2"`, as on the wire. `reason` is one of `checkmate`,
  `stalemate`, `insufficientMaterial`, `repetition`, `fiftyMoveRule` or `time`.

## The Result rules

The rules core applies these rules after every Move, and to the start Position of a Game. They are
automatic: no player claims them. The first rule that holds gives the Result.

1. **Checkmate.** The side to move has no legal Move and is in check. The other side wins.
2. **Stalemate.** The side to move has no legal Move and is not in check. A draw.
3. **Insufficient material.** No pawn, rook or queen is on the board, and either there is at most one
   knight or bishop in all, or every piece but the kings is a bishop and every bishop stands on squares
   of one colour. Both sides' pieces count together. A draw.
4. **Repetition.** The Position after this Move has occurred three times in the Game, counting the
   start Position. Two Positions are the same when the first four fields of their canonical FEN are
   equal: so an en passant square with no legal capture does not make a Position differ, and lost
   castling rights do. A draw.
5. **The 50-move rule.** The halfmove clock is 100 or more. A draw.

The order matters: checkmate on the Move that brings the halfmove clock to 100 is checkmate, and a
stalemate with only a king and bishop left is a stalemate.

**Time.** When the side to move runs out of time, the other side wins with `reason` `time`. If the
other side has only its king left, the Game is a draw with `reason` `insufficientMaterial` instead.
Only a lone king draws: a king and knight still win on time.

## perft.json

```json
{ "name": "the start Position", "fen": "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
  "counts": [20, 400, 8902, 197281, 4865609] }
```

`counts[i]` is the number of distinct sequences of `i + 1` legal Moves from `fen`. Every count is
below 2^31, so a client with 32-bit integers can hold it. Perft counts every leaf, a checkmate or a
draw included: the Result rules do not stop it.

## moves.json

```json
{ "name": "...", "fen": "...", "canonicalFen": "...", "digest": "...",
  "moves": { "b1a3": "Na3", "b1c3": "Nc3", "e1g1": "O-O" } }
```

`moves` maps every legal Move of `fen`, and only those, to its SAN. Its keys are in ascending order;
the order of a client's own Move list does not matter. A checkmate or stalemate has `"moves": {}`.

## results.json

```json
{ "name": "...", "fen": "...", "result": null,
  "sideToMoveRunsOut": { "result": "0-1", "reason": "time" } }
```

`result` is the Result of a Game that starts at `fen`. Repetition cannot occur here; `games.json`
covers it. When `result` is `null`, `sideToMoveRunsOut` is the Result if the side to move runs out of
time at once; otherwise it is absent.

## games.json

```json
{ "name": "the shortest checkmate", "moves": ["f2f3", "e7e5", "g2g4", "d8h4"],
  "san": ["f3", "e5", "g4", "Qh4#"], "canonicalFen": "...", "digest": "...",
  "result": { "result": "0-1", "reason": "checkmate" } }
```

A Game starts at `start`, a FEN, or at the start Position when `start` is absent. Replay `moves` in
order. Each Move is legal, and the Game has no Result before its last Move. `san[i]` is the SAN of
`moves[i]`. `canonicalFen`, `digest` and `result` describe the Position after the last Move. Some
Games are random: each Move is chosen uniformly from the legal Moves with a seeded generator, played
until the Game has a Result.

## How to run the vectors in a client

1. Read each file from the client's copy of this repository.
2. For every case, compute each value with the client's own rules core.
3. Compare the values exactly: the Move set, every SAN string, every count, the canonical FEN, the
   digest and the Result.

If a client does not implement a value (a page that never computes a digest, for example), its runner
says which values it skips. Do not change a vector to make a client pass: a disagreement is a bug in a
client or in the reference, and the fix goes there.
