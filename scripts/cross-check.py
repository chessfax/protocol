"""Checks the rules conformance vectors against an independent source: python-chess
(https://python-chess.readthedocs.io), and the published perft counts.

    python3 -m venv .venv && .venv/bin/pip install chess==1.11.2
    .venv/bin/python scripts/cross-check.py

What is checked here and what rests on the reference alone is listed in vectors/README.md. The Game
Event rules (resignation, draw offers, time) and the time Result are written out below from the
README, not taken from python-chess, which has none of them.
"""
import hashlib
import json
import sys
from pathlib import Path

import chess

VECTORS = Path(__file__).resolve().parent.parent / "vectors"
FORMAT = 2
REQUIRED = {
    "perft.json": ["name", "fen", "counts"],
    "moves.json": ["name", "fen", "canonicalFen", "digest", "moves"],
    "results.json": ["name", "fen", "result"],
    "games.json": ["name", "moves", "san", "fens", "digests", "result"],
    "refusals.json": ["name"],
}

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

failures, differences, reference_only, checked = [], [], [], 0


def expect(got, want, what):
    global checked
    checked += 1
    if got != want:
        failures.append(f"{what}: python-chess {got!r}, vectors {want!r}")


def load(name):
    """A rules file's cases, once manifest.json vouches for its bytes and count and every case has its fields."""
    entry = MANIFEST["files"].get(name)
    if entry is None:
        failures.append(f"{name} is not in manifest.json")
        return []
    data = (VECTORS / name).read_bytes()
    expect(hashlib.sha256(data).hexdigest(), entry["sha256"], f"{name}: SHA-256")
    cases = json.loads(data)["cases"]
    expect(len(cases), entry["cases"], f"{name}: number of cases")
    for case in cases:
        missing = [f for f in REQUIRED[name] if f not in case]
        if missing:
            failures.append(f"{name} {case.get('name')}: no {', '.join(missing)}")
    return cases


MANIFEST = json.loads((VECTORS / "manifest.json").read_text())
expect(MANIFEST.get("format"), FORMAT, "manifest.json: format")
expect(sorted(MANIFEST["files"]), sorted(REQUIRED), "manifest.json: the rules files")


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


def core_insufficient(board):
    """The rules core's rule (vectors/README.md): at most one minor piece, or only bishops on one colour."""
    if board.pawns | board.rooks | board.queens:
        return False
    minors = board.knights | board.bishops
    if chess.popcount(minors) <= 1:
        return True
    return not board.knights and (not board.bishops & chess.BB_LIGHT_SQUARES or not board.bishops & chess.BB_DARK_SQUARES)


def automatic(board, insufficient=core_insufficient):
    """The Result the vectors' rules give board after a Move, in their order."""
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


def win(side, reason):
    return {"result": "1-0" if side == chess.WHITE else "0-1", "reason": reason}


def on_time(board, loser):
    """The time rule (vectors/README.md): the other side wins, unless it has only its king left."""
    winner = not loser
    if board.occupied_co[winner] == board.kings & board.occupied_co[winner]:
        return {"result": "1/2-1/2", "reason": "insufficientMaterial"}
    return win(winner, "time")


def read_move(board, text):
    """The strict reader: UCI text naming a legal Move exactly; castling only as the king's two-square step."""
    try:
        move = chess.Move.from_uci(text)
    except ValueError:
        return None
    if move not in board.legal_moves:
        return None
    if board.is_castling(move) and board.piece_at(move.to_square) is not None:
        return None
    return move


class Game:
    """A Game replayed from its Game Events with the README's rules; python-chess supplies the chess."""

    def __init__(self, start):
        self.board = chess.Board(start or chess.STARTING_FEN)
        self.result = automatic(self.board)
        self.offer = None
        self.sans = []

    def apply(self, event):
        """Applies event; returns False, changing nothing, when the rules refuse it."""
        if self.result is not None:
            return False
        if isinstance(event, str):
            move = read_move(self.board, event)
            if move is None:
                return False
            self.sans.append(self.board.san(move))
            mover = self.board.turn
            self.board.push(move)
            if self.offer is not None and self.offer != mover:
                self.offer = None
            self.result = automatic(self.board)
            return True
        side = chess.WHITE if event["side"] == "white" else chess.BLACK
        kind = event["kind"]
        if kind == "resign":
            self.result, self.offer = win(not side, "resignation"), None
        elif kind == "drawOffer":
            if self.offer is not None:
                return False
            self.offer = side
        elif kind in ("drawAccept", "drawDecline"):
            if self.offer != (not side):
                return False
            self.offer = None
            if kind == "drawAccept":
                self.result = {"result": "1/2-1/2", "reason": "agreement"}
        elif kind == "outOfTime":
            if side != self.board.turn:
                return False
            self.result, self.offer = on_time(self.board, side), None
        else:
            raise ValueError(f"no Game Event kind {kind}")
        return True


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
    expect(automatic(board), case["result"], f"results.json {case['name']}")
    if automatic(board, chess.Board.is_insufficient_material) != automatic(board):
        differences.append(f"results.json {case['name']}: python-chess's insufficient-material rule says "
                           f"{automatic(board, chess.Board.is_insufficient_material)}")
    expect(on_time(board, board.turn) if case["result"] is None else None, case.get("sideToMoveRunsOut"),
           f"results.json {case['name']}: the side to move runs out of time")

for case in load("games.json"):
    game = Game(case.get("start"))
    fens, digests = [], []
    for i, event in enumerate(case.get("events", case["moves"])):
        if game.result is not None:
            failures.append(f"games.json {case['name']}: a Result before Game Event {i + 1}")
            break
        if not game.apply(event):
            failures.append(f"games.json {case['name']}: Game Event {i + 1} ({event}) refused")
            break
        if isinstance(event, str):
            fens.append(canonical(game.board))
            digests.append(digest(game.board))
    expect([m.uci() for m in game.board.move_stack], case["moves"], f"games.json {case['name']}: Moves")
    expect(game.sans, case["san"], f"games.json {case['name']}: SAN")
    expect(fens, case["fens"], f"games.json {case['name']}: canonical FEN after each Move")
    expect(digests, case["digests"], f"games.json {case['name']}: digest after each Move")
    expect(game.result, case["result"], f"games.json {case['name']}: Result")
    last_is_move = isinstance(case.get("events", case["moves"])[-1], str)
    if last_is_move and case["result"] and case["result"]["reason"] == "insufficientMaterial" and not game.board.is_insufficient_material():
        differences.append(f"games.json {case['name']}: python-chess's insufficient-material rule says the Game goes on")

for case in load("refusals.json"):
    what = f"refusals.json {case['name']}"
    if "fen" in case:
        try:
            valid = chess.Board(case["fen"]).is_valid()
        except ValueError:
            valid = False
        if valid:
            reference_only.append(f"{what}: python-chess reads {case['fen']!r}")
        else:
            expect(False, False, what)
        continue
    game = Game(case.get("start"))
    if not all(game.apply(e) for e in case["events"]):
        failures.append(f"{what}: a Game Event before the refused one is refused")
        continue
    if "refused" in case:
        before = game.result
        expect(game.apply(case["refused"]), False, f"{what}: {case['refused']} refused")
        expect(game.result, before, f"{what}: the Result after a refused Game Event")
    else:
        expect(game.result, case["result"], f"{what}: the Result")
        expect(case["claimed"] != game.result, True, f"{what}: the stated Result is false")

for line in differences:
    print(f"known difference: {line}")
for line in reference_only:
    print(f"reference only: {line}")
for line in failures:
    print(f"FAIL {line}")
print(f"cross-check: {checked} checks against python-chess {chess.__version__} and the published perft counts, "
      f"{len(failures)} failed, {len(differences)} known differences, {len(reference_only)} resting on the reference alone")
sys.exit(1 if failures else 0)
