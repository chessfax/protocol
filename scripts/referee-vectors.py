"""Writes vectors/referee-v3.1.json, the referee's cases (protocol.md "v3.1"), from the rules of
vectors/README.md (readme_rules.py, python-chess for the chess) and the Games of vectors/games.json.

    .venv/bin/python scripts/referee-vectors.py           # writes the file
    .venv/bin/python scripts/referee-vectors.py --check   # fails if the file is not what it writes

Each case is a Game from the start Position: `entries` are appended in order and each is stored;
`closedByTime`, when true, says the side to move's Deadline then passes; `append` is then sent, and
`expect` is the answer. Every value a case states (a digest, a Result, a refusal) is computed here,
and the script fails when a chosen input does not show what its name says.
"""
import hashlib
import json
import sys
from pathlib import Path

import chess

from readme_rules import automatic, digest, on_time, read_move

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "vectors" / "referee-v3.1.json"
GAMES = json.loads((ROOT / "vectors" / "games.json").read_text())["cases"]

ABOUT = (
    "The referee of protocol 3.1: Games from the start Position, their stored entries, one more "
    "append, and the Relay's answer. Written by scripts/referee-vectors.py; see protocol.md \"v3.1\"."
)
SIDES = {chess.WHITE: "white", chess.BLACK: "black"}
FAKE = "0" * 64


class Draft:
    """A Game being written as the wire entries a client sends, with the Position the referee sees."""

    def __init__(self, pin):
        self.pin = pin
        self.board = chess.Board()
        self.entries = []
        self.ply = 0
        self.ended = None

    def side_to_move(self):
        return SIDES[self.board.turn]

    def move_entry(self, uci):
        """The true entry for Move [uci], without storing it."""
        move = read_move(self.board, uci)
        assert move is not None and self.ended is None, f"{uci} is legal here"
        self.board.push(move)
        result = automatic(self.board)
        entry = {"side": SIDES[not self.board.turn], "seq": len(self.entries) + 1, "ply": self.ply + 1,
                 "kind": "move", "uci": uci, "hash": digest(self.board)}
        if result:
            entry["end"] = True
            if self.pin != "1.0":
                entry["result"] = result["result"]
        self.board.pop()
        return entry, result

    def play(self, *ucis):
        for uci in ucis:
            entry, result = self.move_entry(uci)
            self.board.push(chess.Move.from_uci(uci))
            self.entries.append(entry)
            self.ply += 1
            self.ended = result
        return self

    def other_entry(self, kind, side=None, **fields):
        entry = {"side": side or SIDES[not self.board.turn], "seq": len(self.entries) + 1, "ply": self.ply,
                 "kind": kind, "hash": digest(self.board)}
        entry.update(fields)
        return entry

    def add(self, kind, side=None, **fields):
        self.entries.append(self.other_entry(kind, side, **fields))
        return self


cases = []


def case(name, draft, append, expect, closed_by_time=False):
    c = {"name": name, "pin": draft.pin, "entries": list(draft.entries)}
    if closed_by_time:
        c["closedByTime"] = True
    c["append"] = append
    c["expect"] = expect
    cases.append(c)


STORED = {"status": 201}


def refused(code, **extra):
    return {"status": 422, "error": {"code": code, **extra}}


def game_named(reason, pick=min):
    """The shortest (or [pick]) Game of games.json from the start Position whose last Move gives [reason]."""
    found = [g for g in GAMES if "start" not in g and "events" not in g and (g["result"] or {}).get("reason") == reason]
    assert found, f"games.json has a Game from the start Position ending in {reason}"
    return pick(found, key=lambda g: len(g["moves"]))


# Stored: the final Move of a Game for each Result rule, and the other kinds with the true digest.
for reason, pin in [("checkmate", "3.0"), ("stalemate", "2.0"), ("insufficientMaterial", "3.0"),
                    ("repetition", "3.0"), ("fiftyMoveRule", "2.0")]:
    game = game_named(reason)
    d = Draft(pin).play(*game["moves"][:-1])
    entry, result = d.move_entry(game["moves"][-1])
    assert result and result["reason"] == reason, f"{game['name']} ends in {reason}"
    case(f"the final Move of a Game ending in {reason}, stated", d, entry, STORED)

d = Draft("1.0").play("f2f3", "e7e5", "g2g4")
entry, result = d.move_entry("d8h4")
assert result["reason"] == "checkmate" and "result" not in entry
case("a v1 Game: the checkmating Move with end and no result", d, entry, STORED)

d = Draft("3.0")
case("the first Move", d, d.move_entry("e2e4")[0], STORED)
d = Draft("3.0").play("e2e4")
case("a draw offer with the digest of the Position", d, d.other_entry("drawOffer", side="white"), STORED)
d = Draft("3.0").play("e2e4", "e7e5")
case("a resignation with the digest of the Position", d, d.other_entry("resign", side="white"), STORED)
d = Draft("3.0").play("f2f3", "e7e5", "g2g4", "d8h4")
case("a contact offer after checkmate, with the digest of the final Position", d,
     d.other_entry("contactOffer", side="white", contact="A" * 43), STORED)


def lone_king_prefix():
    """A Game of games.json cut where the side to move has more than a king, the other side a lone king,
    and the Game goes on."""
    for g in GAMES:
        if "start" in g or "events" in g:
            continue
        board = chess.Board()
        for i, uci in enumerate(g["moves"]):
            board.push(chess.Move.from_uci(uci))
            if automatic(board):
                break
            other = not board.turn
            if board.occupied_co[other] == board.kings & board.occupied_co[other]:
                return g["moves"][: i + 1]
    raise AssertionError("games.json has a Game that reaches a lone king with the Game going on")


lone = lone_king_prefix()
d = Draft("3.0").play(*lone)
loser = d.board.turn
draw = on_time(d.board, loser)["result"]
assert draw == "1/2-1/2"
case("a time Result against a lone king: a draw", d, d.other_entry("timeResult", side="white", result=draw), STORED,
     closed_by_time=True)
case("a time Result against a lone king stated as a win", d,
     d.other_entry("timeResult", side="white", result="1-0" if loser == chess.BLACK else "0-1"),
     refused("wrong_result", result="1/2-1/2"), closed_by_time=True)

d = Draft("3.0").play("e2e4", "e7e5", "g1f3")
win = on_time(d.board, d.board.turn)["result"]
assert win == "1-0"
case("a time Result: the side that did not run out wins", d, d.other_entry("timeResult", side="black", result=win),
     STORED, closed_by_time=True)
case("a time Result stated as a draw where the side that did not run out wins", d,
     d.other_entry("timeResult", side="black", result="1/2-1/2"), refused("wrong_result", result="1-0"),
     closed_by_time=True)
case("a time Result with a wrong hash", d, d.other_entry("timeResult", side="black", result=win, hash=FAKE),
     refused("wrong_hash", hash=digest(d.board)), closed_by_time=True)


# illegal_move: the Move is not in the legal set (the strict reader of vectors/README.md).
def illegal(name, pin, prefix, uci):
    d = Draft(pin).play(*prefix)
    assert read_move(d.board, uci) is None, f"{uci} is refused after {prefix}"
    append = {"side": d.side_to_move(), "seq": len(d.entries) + 1, "ply": d.ply + 1, "kind": "move", "uci": uci,
              "hash": FAKE}
    case(name, d, append, refused("illegal_move"))
    return d


illegal("a Move outside the legal set", "3.0", [], "e2e5")
illegal("a Move from an empty square", "3.0", [], "e3e4")
illegal("a promotion letter on a Move that is no promotion", "3.0", [], "e2e4q")
illegal("a king stepping into check", "3.0", ["e2e4", "d7d5", "d1g4"], "e8d7")
check_prefix = ["e2e4", "d7d5", "e4d5", "d8d5", "b1c3", "d5e5"]
d = Draft("3.0").play(*check_prefix)
assert d.board.is_check()
illegal("a Move that ignores check", "3.0", check_prefix, "a2a3")
pin_prefix = ["d2d4", "e7e5", "c2c3", "f8b4"]
d = Draft("3.0").play(*pin_prefix)
assert d.board.is_pinned(chess.WHITE, chess.C3)
illegal("a pinned pawn leaving the pin", "3.0", pin_prefix, "c3c4")
castle = ["e2e4", "e7e5", "g1f3", "b8c6", "f1c4", "g8f6"]
assert read_move(Draft("3.0").play(*castle).board, "e1g1") is not None
illegal("castling written as the king onto its own rook", "3.0", castle, "e1h1")
through = ["g1f3", "b7b6", "e2e3", "c8a6", "f1b5", "a6b5", "b1c3", "b5a6"]
d = Draft("3.0").play(*through)
assert d.board.is_attacked_by(chess.BLACK, chess.F1) and not d.board.is_check()
assert d.board.has_kingside_castling_rights(chess.WHITE) and not d.board.piece_at(chess.F1) and not d.board.piece_at(chess.G1)
illegal("castling through an attacked square", "3.0", through, "e1g1")
illegal("en passant with no double step just played", "3.0", ["e2e4", "a7a6", "e4e5", "d7d5", "a2a3", "a6a5"],
        "e5d6")
d = Draft("3.0").play("e2e4", "a7a6", "e4e5", "d7d5")
assert read_move(d.board, "e5d6") is not None


def promotion_prefix():
    """A Game of games.json cut before its first promotion."""
    for g in GAMES:
        if "start" in g or "events" in g:
            continue
        for i, uci in enumerate(g["moves"]):
            if len(uci) == 5:
                return g["moves"][:i], uci
    raise AssertionError("games.json has a Game from the start Position with a promotion")


prefix, promotion = promotion_prefix()
illegal("a pawn reaching the last rank with no promotion letter", "2.0", prefix, promotion[:4])
illegal("a v1 Game: a Move outside the legal set", "1.0", ["e2e4"], "e7e4")


# wrong_result: `end` or `result` disagree with the Result rules.
def stated(name, pin, prefix, uci, change, expected):
    d = Draft(pin).play(*prefix)
    entry, result = d.move_entry(uci)
    assert (result["result"] if result else None) == expected
    change(entry)
    case(name, d, entry, refused("wrong_result", result=expected))


def end_with(result):
    return lambda e: e.update(end=True, result=result)


def no_end(e):
    e.pop("end", None)
    e.pop("result", None)


stated("checkmate stated where there is none", "3.0", ["e2e4"], "e7e5", end_with("0-1"), None)
stated("a draw stated where the Game goes on", "2.0", ["e2e4", "e7e5"], "g1f3", end_with("1/2-1/2"), None)
stated("no Result stated after a checkmate", "3.0", ["f2f3", "e7e5", "g2g4"], "d8h4", no_end, "0-1")
stated("a draw stated on a checkmate", "3.0", ["f2f3", "e7e5", "g2g4"], "d8h4", end_with("1/2-1/2"), "0-1")
stalemate = game_named("stalemate")
mover_wins = "1-0" if len(stalemate["moves"]) % 2 == 1 else "0-1"
stated("a win stated on a stalemate", "3.0", stalemate["moves"][:-1], stalemate["moves"][-1], end_with(mover_wins),
       "1/2-1/2")
stated("no Result stated on a stalemate", "3.0", stalemate["moves"][:-1], stalemate["moves"][-1], no_end, "1/2-1/2")
repetition = game_named("repetition")
stated("a draw by repetition stated after two occurrences", "3.0", repetition["moves"][:-5], repetition["moves"][-5],
       end_with("1/2-1/2"), None)
stated("no Result stated on a third occurrence", "3.0", repetition["moves"][:-1], repetition["moves"][-1], no_end,
       "1/2-1/2")
stated("a v1 Game: no end on a checkmate", "1.0", ["f2f3", "e7e5", "g2g4"], "d8h4", no_end, "0-1")
stated("a v1 Game: end where the Game goes on", "1.0", ["e2e4"], "e7e5", lambda e: e.update(end=True), None)


# wrong_hash: the digest of another Position.
d = Draft("3.0")
entry, _ = d.move_entry("e2e4")
board = chess.Board()
board.push_uci("e2e4")
written = " ".join(board.fen(en_passant="fen").split(" ")[:4])
assert written.endswith(" e3"), "the FEN with an en passant square nobody can take"
case("a Move whose hash keeps an en passant square no pawn can take", d,
     dict(entry, hash=hashlib.sha256(written.encode()).hexdigest()), refused("wrong_hash", hash=entry["hash"]))
d = Draft("3.0").play("e2e4")
entry, _ = d.move_entry("e7e5")
case("a Move whose hash is the digest of the Position before it", d, dict(entry, hash=d.entries[-1]["hash"]),
     refused("wrong_hash", hash=entry["hash"]))
d = Draft("2.0").play("e2e4", "e7e5")
case("a draw offer with the digest of another Position", d, d.other_entry("drawOffer", side="black", hash=FAKE),
     refused("wrong_hash", hash=digest(d.board)))
d = Draft("3.0").play("e2e4")
case("a resignation with a wrong hash", d, d.other_entry("resign", side="black", hash=FAKE),
     refused("wrong_hash", hash=digest(d.board)))
d = Draft("3.0").play("f2f3", "e7e5", "g2g4", "d8h4")
case("a contact offer after checkmate with a wrong hash", d,
     d.other_entry("contactOffer", side="black", contact="B" * 43, hash=FAKE), refused("wrong_hash", hash=digest(d.board)))
d = Draft("1.0").play("e2e4")
entry, _ = d.move_entry("e7e5")
case("a v1 Game: a Move with a wrong hash", d, dict(entry, hash=FAKE), refused("wrong_hash", hash=entry["hash"]))

# The order of the checks.
d = Draft("3.0").play("e2e4")
case("an illegal Move with a wrong hash and a stated Result: illegal_move first", d,
     {"side": "black", "seq": 2, "ply": 2, "kind": "move", "uci": "e7e4", "hash": FAKE, "end": True, "result": "0-1"},
     refused("illegal_move"))
d = Draft("3.0").play("e2e4")
entry, _ = d.move_entry("e7e5")
case("a false Result with a wrong hash: wrong_result first", d, dict(entry, hash=FAKE, end=True, result="1/2-1/2"),
     refused("wrong_result", result=None))

names = [c["name"] for c in cases]
assert len(names) == len(set(names)), "case names are unique"
for code in ("illegal_move", "wrong_result", "wrong_hash"):
    assert any(c["expect"].get("error", {}).get("code") == code for c in cases), f"a case for {code}"

def dump(cases):
    """The file: one line per entry, so a long Game reads as a column of entries."""
    one = lambda value: json.dumps(value, separators=(", ", ": "))
    out = ["{", f'  "about": {one(ABOUT)},', '  "cases": [']
    for i, c in enumerate(cases):
        lines = ["    {", f'      "name": {one(c["name"])},', f'      "pin": {one(c["pin"])},']
        entries = ",\n".join(f"        {one(e)}" for e in c["entries"])
        lines.append(f'      "entries": [\n{entries}\n      ],' if c["entries"] else '      "entries": [],')
        if c.get("closedByTime"):
            lines.append('      "closedByTime": true,')
        lines.append(f'      "append": {one(c["append"])},')
        lines.append(f'      "expect": {one(c["expect"])}')
        lines.append("    }" + ("," if i < len(cases) - 1 else ""))
        out.extend(lines)
    out += ["  ]", "}"]
    text = "\n".join(out) + "\n"
    assert json.loads(text) == {"about": ABOUT, "cases": cases}
    return text


text = dump(cases)
if "--check" in sys.argv:
    if OUT.read_text() != text:
        print(f"{OUT.relative_to(ROOT)} is not what scripts/referee-vectors.py writes; run it again")
        sys.exit(1)
    print(f"referee-vectors: {OUT.relative_to(ROOT)} is current ({len(cases)} cases)")
else:
    OUT.write_text(text)
    print(f"referee-vectors: wrote {len(cases)} cases to {OUT.relative_to(ROOT)}")
