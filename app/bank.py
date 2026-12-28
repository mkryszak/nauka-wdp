from __future__ import annotations

import json
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Set, Tuple


class QuestionBank:
    """Ładuje rozdziały i bazę pytań z plików JSON w katalogu data/."""

    def __init__(self, data_dir: Path) -> None:
        self.data_dir = Path(data_dir)
        self.textbook: str = ""
        self.parts: List[dict] = []
        self.chapters: List[dict] = []
        self.chapters_by_id: Dict[int, dict] = {}
        self.questions: List[dict] = []
        self.questions_by_id: Dict[str, dict] = {}
        self.questions_by_chapter: Dict[int, List[dict]] = {}
        self.reload()

    def reload(self) -> None:
        chapters_file = self.data_dir / "chapters.json"
        with chapters_file.open("r", encoding="utf-8") as fh:
            meta = json.load(fh)

        self.textbook = meta["textbook"]
        self.parts = meta["parts"]
        self.chapters = meta["chapters"]
        self.chapters_by_id = {ch["id"]: ch for ch in self.chapters}
        self.questions = []
        self.questions_by_id = {}
        self.questions_by_chapter = {ch["id"]: [] for ch in self.chapters}

        questions_dir = self.data_dir / "questions"
        for ch in self.chapters:
            q_file = questions_dir / ch["file"]
            if not q_file.exists():
                continue
            with q_file.open("r", encoding="utf-8") as fh:
                items = json.load(fh)
            for item in items:
                qid = item["id"]
                if qid in self.questions_by_id:
                    raise ValueError(f"Zduplikowane ID pytania: {qid}")
                normalized = {
                    "id": qid,
                    "chapter": int(item["chapter"]),
                    "question": item["question"],
                    "options": item["options"],
                    "correct": list(item["correct"]),
                    "explanation": item.get("explanation", ""),
                }
                self.questions.append(normalized)
                self.questions_by_id[qid] = normalized
                self.questions_by_chapter.setdefault(normalized["chapter"], []).append(normalized)

    def get_chapter(self, chapter_id: int) -> Optional[dict]:
        return self.chapters_by_id.get(chapter_id)

    def get_question(self, question_id: str) -> Optional[dict]:
        return self.questions_by_id.get(question_id)

    def get_questions(self, chapter_ids: Optional[Iterable[int]] = None) -> List[dict]:
        if chapter_ids is None:
            return list(self.questions)
        allowed: Set[int] = {int(cid) for cid in chapter_ids}
        return [q for q in self.questions if q["chapter"] in allowed]

    def total_questions(self) -> int:
        return len(self.questions)


def score_question(question: dict, selected_keys: Iterable[str]) -> dict:
    """
    Zasada 0/1 (wszystko albo nic):
    1 pkt wyłącznie wtedy, gdy zbiór zaznaczonych odpowiedzi jest identyczny
    ze zbiorem odpowiedzi poprawnych.
    """
    valid_keys = {opt["key"] for opt in question["options"]}
    selected = {k for k in selected_keys if k in valid_keys}
    correct = set(question["correct"])

    is_correct = selected == correct
    option_states: Dict[str, str] = {}
    for opt in question["options"]:
        key = opt["key"]
        in_sel = key in selected
        in_cor = key in correct
        if in_sel and in_cor:
            option_states[key] = "correct_selected"
        elif in_sel and not in_cor:
            option_states[key] = "wrong_selected"
        elif not in_sel and in_cor:
            option_states[key] = "missed"
        else:
            option_states[key] = "neutral"

    return {
        "is_correct": is_correct,
        "points": 1 if is_correct else 0,
        "selected": sorted(selected),
        "correct": sorted(correct),
        "option_states": option_states,
    }


def compute_uw_grade(score: int, total: int) -> Tuple[str, str]:
    """Orientacyjna skala ocen (WPiA UW: próg zaliczenia 60%)."""
    if total <= 0:
        return "—", "brak danych"
    pct = (score / total) * 100.0
    if pct < 60.0:
        return "2,0", "niedostateczny (poniżej progu 60%)"
    if pct < 68.0:
        return "3,0", "dostateczny"
    if pct < 76.0:
        return "3,5", "dostateczny plus"
    if pct < 84.0:
        return "4,0", "dobry"
    if pct < 92.0:
        return "4,5", "dobry plus"
    return "5,0", "bardzo dobry"
