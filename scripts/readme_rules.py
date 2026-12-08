"""The rules of vectors/README.md written out in Python, with python-chess for the chess: the canonical
FEN and digest, the Result rules in their order, the time rule, the strict Move reader and the Game
Event rules. scripts/cross-check.py checks the rules files with them and scripts/referee-vectors.py
writes vectors/referee-v3.1.json with them.
"""
import hashlib

import chess


def canonical(board):
    return board.fen(en_passant="legal")


def digest(board):
    return hashlib.sha256(" ".join(canonical(board).split(" ")[:4]).encode()).hexdigest()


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
