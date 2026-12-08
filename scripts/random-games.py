"""Random Games from python-chess and the rules of vectors/README.md (readme_rules.py), one per line in
the shape rules/check-games.mjs reads (rules/README.md "Random Games"):

    python3 scripts/random-games.py --seed 42 --games 200 | node rules/check-games.mjs

A Game starts at the start Position or at a Position of vectors/perft.json or vectors/results.json, and
its Moves lean toward the edge cases: castling, en passant, promotions and checks are chosen more often,
and some Games step pieces back and forth until a Position repeats.
"""
import argparse
import json
import random
import sys
from pathlib import Path

import chess

from readme_rules import automatic, digest, on_time

VECTORS = Path(__file__).resolve().parent.parent / "vectors"
MAX_MOVES = 400


def starts():
    """The start Position, and every Position of perft.json and of results.json with no Result."""
    perft = json.loads((VECTORS / "perft.json").read_text())["cases"]
    results = json.loads((VECTORS / "results.json").read_text())["cases"]
    return [chess.STARTING_FEN] + [c["fen"] for c in perft] + [c["fen"] for c in results if c["result"] is None]


def weight(board, move):
    if board.is_castling(move) or board.is_en_passant(move):
        return 8
    if move.promotion:
        return 4
    if board.gives_check(move):
        return 3
    return 2 if board.is_capture(move) else 1


def choose(board, legal, rng, back_and_forth):
    """A Move of legal: the mover's last Move undone, with chance back_and_forth, else a weighted pick."""
    if len(board.move_stack) >= 2 and rng.random() < back_and_forth:
        last = board.move_stack[-2]
        back = chess.Move(last.to_square, last.from_square)
        if back in legal:
            return back
    return rng.choices(legal, weights=[weight(board, m) for m in legal])[0]


def game(seed, index, fens):
    rng = random.Random(f"{seed}:{index}")
    start = fens[0] if rng.random() < 0.5 else rng.choice(fens)
    back_and_forth = rng.choice([0, 0, 0.5, 0.9])
    board = chess.Board(start)
    moves, plies = [], []
    while True:
        legal = list(board.legal_moves)
        result = automatic(board)
        ply = {"legal": " ".join(sorted(m.uci() for m in legal)), "digest": digest(board),
               "halfmove": board.halfmove_clock, "result": result}
        if result is None:
            ply["onTime"] = on_time(board, board.turn)
        plies.append(ply)
        if result is not None or len(moves) == MAX_MOVES:
            break
        move = choose(board, legal, rng, back_and_forth)
        ply["san"] = board.san(move)
        moves.append(move.uci())
        board.push(move)
    line = {"by": f"python-chess {chess.__version__}", "seed": str(seed), "game": index}
    if start != chess.STARTING_FEN:
        line["start"] = start
    return {**line, "moves": moves, "plies": plies}


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--seed", required=True)
    parser.add_argument("--games", type=int, required=True)
    args = parser.parse_args()
    fens = starts()
    for index in range(args.games):
        print(json.dumps(game(args.seed, index, fens), separators=(",", ":")))
    sys.stdout.flush()


if __name__ == "__main__":
    main()
