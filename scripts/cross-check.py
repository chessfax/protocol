"""Checks the rules conformance vectors against an independent source: python-chess
(https://python-chess.readthedocs.io), and the published perft counts.

    python3 -m venv .venv && .venv/bin/pip install chess==1.11.2
    .venv/bin/python scripts/cross-check.py

python-chess's insufficient-material rule is not the rules core's (vectors/README.md): where they
differ the case is listed as a known difference, not a failure. The time Result has no python-chess
counterpart and is not checked here.
"""
import hashlib
import json
import sys
from pathlib import Path

import chess

VECTORS = Path(__file__).resolve().parent.parent / "vectors"

# Perft counts at the deepest depth in perft.json, as published: chessprogramming.org "Perft Results"
# for the start Position, Kiwipete and positions 3 to 6, and the TalkChess perft list for the rest.
PUBLISHED = {
    "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1": 4865609,
    "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1": 4085603,
    "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1": 674624,
    "r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1": 422333,
    "r2q1rk1/pP1p2pp/Q4n2/bbp1p3/Np6/1B3NBn/pPPP1PPP/R3K2R b KQ - 0 1": 422333,
    "rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8": 2103487,
    "r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10": 3894594,
    "3k4/3p4/8/K1P4r/8/8/8/8 b - - 0 1": 1134888,
    "8/8/1k6/2b5/2pP4/8/5K2/8 b - d3 0 1": 1440467,
    "5k2/8/8/8/8/8/8/4K2R w K - 0 1": 661072,
    "3k4/8/8/8/8/8/8/R3K3 w Q - 0 1": 803711,
    "r3k2r/1b4bq/8/8/8/8/7B/R3K2R w KQkq - 0 1": 1274206,
    "r3k2r/8/3Q4/8/8/5q2/8/R3K2R b KQkq - 0 1": 1720476,
    "2K2r2/4P3/8/8/8/8/8/3k4 w - - 0 1": 3821001,
    "4k3/1P6/8/8/8/8/K7/8 w - - 0 1": 217342,
    "8/P1k5/K7/8/8/8/8/8 w - - 0 1": 92683,
    "K1k5/8/P7/8/8/8/8/8 w - - 0 1": 2217,
    "8/k1P5/8/1K6/8/8/8/8 w - - 0 1": 567584,
    "8/8/2k5/5q2/5n2/8/5K2/8 b - - 0 1": 23527,
}

failures, differences, checked = [], [], 0


def load(name):
    return json.loads((VECTORS / name).read_text())["cases"]


def canonical(board):
    return board.fen(en_passant="legal")


def digest(board):
    return hashlib.sha256(" ".join(canonical(board).split(" ")[:4]).encode()).hexdigest()


def perft(board, depth):
    if depth == 1:
        return board.legal_moves.count()
    total = 0
    for move in board.legal_moves:
        board.push(move)
        total += perft(board, depth - 1)
        board.pop()
    return total


def result(board, insufficient):
    """The Result the vectors' rules give board, in their order; insufficient is the rule to use."""
    if board.is_checkmate():
        return {"result": "0-1" if board.turn == chess.WHITE else "1-0", "reason": "checkmate"}
    if board.is_stalemate():
        return {"result": "1/2-1/2", "reason": "stalemate"}
    if insufficient(board):
        return {"result": "1/2-1/2", "reason": "insufficientMaterial"}
    if board.is_repetition(3):
        return {"result": "1/2-1/2", "reason": "repetition"}
    if board.halfmove_clock >= 100:
        return {"result": "1/2-1/2", "reason": "fiftyMoveRule"}
    return None


def core_insufficient(board):
    """The rules core's rule (vectors/README.md): at most one minor piece, or only bishops on one colour."""
    if board.pawns | board.rooks | board.queens:
        return False
    minors = board.knights | board.bishops
    if chess.popcount(minors) <= 1:
        return True
    return not board.knights and (not board.bishops & chess.BB_LIGHT_SQUARES or not board.bishops & chess.BB_DARK_SQUARES)


def expect(got, want, what):
    global checked
    checked += 1
    if got != want:
        failures.append(f"{what}: python-chess {got!r}, vectors {want!r}")


for case in load("perft.json"):
    board = chess.Board(case["fen"])
    expect(PUBLISHED.get(case["fen"]), case["counts"][-1], f"perft.json {case['name']}: published count")
    for depth, count in enumerate(case["counts"], 1):
        if count <= 250_000:
            expect(perft(board, depth), count, f"perft.json {case['name']} depth {depth}")

for case in load("moves.json"):
    board = chess.Board(case["fen"])
    expect(canonical(board), case["canonicalFen"], f"moves.json {case['name']}: canonical FEN")
    expect(digest(board), case["digest"], f"moves.json {case['name']}: digest")
    moves = {m.uci(): board.san(m) for m in sorted(board.legal_moves, key=lambda m: m.uci())}
    expect(moves, case["moves"], f"moves.json {case['name']}: Moves and SAN")

for case in load("results.json"):
    board = chess.Board(case["fen"])
    expect(result(board, core_insufficient), case["result"], f"results.json {case['name']}")
    if result(board, chess.Board.is_insufficient_material) != result(board, core_insufficient):
        differences.append(f"results.json {case['name']}: python-chess's insufficient-material rule says "
                           f"{result(board, chess.Board.is_insufficient_material)}")

for case in load("games.json"):
    board = chess.Board(case.get("start", chess.STARTING_FEN))
    sans = []
    for i, text in enumerate(case["moves"]):
        if result(board, core_insufficient) is not None:
            failures.append(f"games.json {case['name']}: over before ply {i + 1}")
            break
        move = chess.Move.from_uci(text)
        if move not in board.legal_moves:
            failures.append(f"games.json {case['name']}: {text} not legal at ply {i + 1}")
            break
        sans.append(board.san(move))
        board.push(move)
    expect(sans, case["san"], f"games.json {case['name']}: SAN")
    expect(canonical(board), case["canonicalFen"], f"games.json {case['name']}: canonical FEN")
    expect(digest(board), case["digest"], f"games.json {case['name']}: digest")
    expect(result(board, core_insufficient), case["result"], f"games.json {case['name']}: Result")
    if result(board, chess.Board.is_insufficient_material) != case["result"]:
        differences.append(f"games.json {case['name']}: python-chess's insufficient-material rule says "
                           f"{result(board, chess.Board.is_insufficient_material)}")

for line in differences:
    print(f"known difference: {line}")
for line in failures:
    print(f"FAIL {line}")
print(f"cross-check: {checked} checks against python-chess {chess.__version__} and the published perft counts, "
      f"{len(failures)} failed, {len(differences)} known differences")
sys.exit(1 if failures else 0)
