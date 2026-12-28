from __future__ import annotations

import json
import secrets
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Optional

from flask import current_app, g


TOKEN_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")


def generate_user_token() -> str:
    part1 = "".join(secrets.choice(TOKEN_ALPHABET) for _ in range(4))
    part2 = "".join(secrets.choice(TOKEN_ALPHABET) for _ in range(4))
    return f"WDP-{part1}-{part2}"


def get_db() -> sqlite3.Connection:
    if "db" not in g:
        db_path = Path(current_app.config["DATABASE"])
        db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(db_path), timeout=15.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA foreign_keys=ON;")
        g.db = conn
    return g.db


def close_db(e: Optional[BaseException] = None) -> None:
    db = g.pop("db", None)
    if db is not None:
        db.close()


def init_db() -> None:
    db = get_db()
    db.executescript(
        """
        CREATE TABLE IF NOT EXISTS users (
            token TEXT PRIMARY KEY,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS sessions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_token TEXT NOT NULL,
            mode TEXT NOT NULL,
            title TEXT NOT NULL,
            question_ids_json TEXT NOT NULL,
            option_orders_json TEXT NOT NULL,
            answers_json TEXT NOT NULL,
            checked_json TEXT NOT NULL,
            time_limit_minutes INTEGER,
            started_at TEXT NOT NULL,
            finished_at TEXT,
            score INTEGER NOT NULL DEFAULT 0,
            total INTEGER NOT NULL,
            FOREIGN KEY (user_token) REFERENCES users(token)
        );

        CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_token, id DESC);

        CREATE TABLE IF NOT EXISTS attempts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_token TEXT NOT NULL,
            session_id INTEGER NOT NULL,
            question_id TEXT NOT NULL,
            chapter_id INTEGER NOT NULL,
            selected_json TEXT NOT NULL,
            is_correct INTEGER NOT NULL,
            answered_at TEXT NOT NULL,
            FOREIGN KEY (user_token) REFERENCES users(token),
            FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_attempts_user_q ON attempts(user_token, question_id, id DESC);
        CREATE INDEX IF NOT EXISTS idx_attempts_user_ch ON attempts(user_token, chapter_id);
        """
    )
    db.commit()


def ensure_user(token: Optional[str]) -> str:
    db = get_db()
    if token:
        row = db.execute("SELECT token FROM users WHERE token = ?", (token,)).fetchone()
        if row is not None:
            return row["token"]

    for _ in range(10):
        new_token = generate_user_token()
        exists = db.execute("SELECT 1 FROM users WHERE token = ?", (new_token,)).fetchone()
        if not exists:
            db.execute(
                "INSERT INTO users (token, created_at) VALUES (?, ?)",
                (new_token, utc_now_iso()),
            )
            db.commit()
            return new_token
    raise RuntimeError("Nie udało się wygenerować unikalnego kodu użytkownika.")


def user_exists(token: str) -> bool:
    db = get_db()
    row = db.execute("SELECT 1 FROM users WHERE token = ?", (token,)).fetchone()
    return row is not None


def create_session(
    user_token: str,
    mode: str,
    title: str,
    question_ids: List[str],
    option_orders: Dict[str, List[str]],
    time_limit_minutes: Optional[int] = None,
) -> int:
    db = get_db()
    cur = db.execute(
        """
        INSERT INTO sessions (
            user_token, mode, title, question_ids_json, option_orders_json,
            answers_json, checked_json, time_limit_minutes, started_at, score, total
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
        """,
        (
            user_token,
            mode,
            title,
            json.dumps(question_ids, ensure_ascii=False),
            json.dumps(option_orders, ensure_ascii=False),
            json.dumps({}, ensure_ascii=False),
            json.dumps([], ensure_ascii=False),
            time_limit_minutes,
            utc_now_iso(),
            len(question_ids),
        ),
    )
    db.commit()
    return int(cur.lastrowid)


def get_session(session_id: int, user_token: str) -> Optional[dict]:
    db = get_db()
    row = db.execute(
        "SELECT * FROM sessions WHERE id = ? AND user_token = ?",
        (session_id, user_token),
    ).fetchone()
    if row is None:
        return None
    data = dict(row)
    data["question_ids"] = json.loads(data["question_ids_json"])
    data["option_orders"] = json.loads(data["option_orders_json"])
    data["answers"] = json.loads(data["answers_json"])
    data["checked"] = json.loads(data["checked_json"])
    return data


def update_session_state(
    session_id: int,
    user_token: str,
    answers: Dict[str, List[str]],
    checked: List[str],
    score: int,
    finished_at: Optional[str] = None,
) -> None:
    db = get_db()
    db.execute(
        """
        UPDATE sessions
        SET answers_json = ?, checked_json = ?, score = ?, finished_at = ?
        WHERE id = ? AND user_token = ?
        """,
        (
            json.dumps(answers, ensure_ascii=False),
            json.dumps(checked, ensure_ascii=False),
            score,
            finished_at,
            session_id,
            user_token,
        ),
    )
    db.commit()


def record_attempt(
    user_token: str,
    session_id: int,
    question_id: str,
    chapter_id: int,
    selected: List[str],
    is_correct: bool,
) -> None:
    db = get_db()
    db.execute(
        """
        INSERT INTO attempts (
            user_token, session_id, question_id, chapter_id, selected_json, is_correct, answered_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        (
            user_token,
            session_id,
            question_id,
            chapter_id,
            json.dumps(selected, ensure_ascii=False),
            1 if is_correct else 0,
            utc_now_iso(),
        ),
    )
    db.commit()


def get_latest_question_status(user_token: str) -> Dict[str, int]:
    """Zwraca mapę question_id -> is_correct (0 lub 1) dla ostatniego podejścia użytkownika."""
    db = get_db()
    rows = db.execute(
        """
        SELECT a.question_id, a.is_correct
        FROM attempts a
        INNER JOIN (
            SELECT question_id, MAX(id) AS max_id
            FROM attempts
            WHERE user_token = ?
            GROUP BY question_id
        ) latest ON a.id = latest.max_id
        """,
        (user_token,),
    ).fetchall()
    return {row["question_id"]: int(row["is_correct"]) for row in rows}


def get_chapter_attempt_stats(user_token: str) -> Dict[int, dict]:
    db = get_db()
    rows = db.execute(
        """
        SELECT chapter_id, COUNT(*) AS attempts_count, SUM(is_correct) AS correct_count
        FROM attempts
        WHERE user_token = ?
        GROUP BY chapter_id
        """,
        (user_token,),
    ).fetchall()
    result: Dict[int, dict] = {}
    for row in rows:
        cnt = int(row["attempts_count"])
        cor = int(row["correct_count"] or 0)
        result[int(row["chapter_id"])] = {
            "attempts": cnt,
            "correct": cor,
            "accuracy": round((cor / cnt) * 100) if cnt > 0 else None,
        }
    return result


def get_recent_sessions(user_token: str, limit: int = 30) -> List[dict]:
    db = get_db()
    rows = db.execute(
        """
        SELECT id, mode, title, started_at, finished_at, score, total, time_limit_minutes
        FROM sessions
        WHERE user_token = ?
        ORDER BY id DESC
        LIMIT ?
        """,
        (user_token, limit),
    ).fetchall()
    return [dict(r) for r in rows]


def reset_user_progress(user_token: str) -> None:
    db = get_db()
    db.execute("DELETE FROM attempts WHERE user_token = ?", (user_token,))
    db.execute("DELETE FROM sessions WHERE user_token = ?", (user_token,))
    db.commit()
