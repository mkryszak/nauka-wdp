#!/usr/bin/env python3
"""Waliduje spójność bazy pytań JSON w katalogu data/."""
from __future__ import annotations

import json
import sys
from pathlib import Path


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    data_dir = root / "data"
    chapters_path = data_dir / "chapters.json"

    if not chapters_path.exists():
        print("BŁĄD: brak pliku data/chapters.json")
        return 1

    with chapters_path.open("r", encoding="utf-8") as fh:
        meta = json.load(fh)

    errors = []
    seen_ids = set()
    total_questions = 0

    for ch in meta["chapters"]:
        q_path = data_dir / "questions" / ch["file"]
        if not q_path.exists():
            errors.append(f"Brak pliku dla rozdziału {ch['id']}: {q_path}")
            continue
        try:
            with q_path.open("r", encoding="utf-8") as fh:
                items = json.load(fh)
        except json.JSONDecodeError as exc:
            errors.append(f"Błąd składni JSON w {ch['file']}: {exc}")
            continue

        if not isinstance(items, list):
            errors.append(f"{ch['file']}: plik musi zawierać listę pytań")
            continue

        for idx, q in enumerate(items, start=1):
            prefix = f"{ch['file']} #{idx}"
            qid = q.get("id")
            if not qid or not isinstance(qid, str):
                errors.append(f"{prefix}: brak poprawnego pola 'id'")
            elif qid in seen_ids:
                errors.append(f"{prefix}: zduplikowane id '{qid}'")
            else:
                seen_ids.add(qid)

            if q.get("chapter") != ch["id"]:
                errors.append(f"{prefix} ({qid}): pole 'chapter'={q.get('chapter')} != {ch['id']}")

            if not q.get("question", "").strip():
                errors.append(f"{prefix} ({qid}): pusta treść pytania")

            options = q.get("options", [])
            if not isinstance(options, list) or len(options) < 2:
                errors.append(f"{prefix} ({qid}): pytanie musi mieć min. 2 opcje")
                continue

            opt_keys = []
            for opt in options:
                k = opt.get("key")
                t = opt.get("text", "").strip()
                if not k or not t:
                    errors.append(f"{prefix} ({qid}): opcja bez klucza lub treści")
                opt_keys.append(k)

            if len(opt_keys) != len(set(opt_keys)):
                errors.append(f"{prefix} ({qid}): zduplikowane klucze opcji: {opt_keys}")

            correct = q.get("correct")
            if not isinstance(correct, list):
                errors.append(f"{prefix} ({qid}): pole 'correct' musi być listą")
            else:
                if len(correct) != 1:
                    errors.append(
                        f"{prefix} ({qid}): pytanie jednokrotnego wyboru musi mieć dokładnie 1 poprawną odpowiedź, ma {len(correct)}: {correct}"
                    )
                invalid = [c for c in correct if c not in opt_keys]
                if invalid:
                    errors.append(f"{prefix} ({qid}): nieznane klucze w 'correct': {invalid}")
                if len(correct) != len(set(correct)):
                    errors.append(f"{prefix} ({qid}): duplikaty w 'correct': {correct}")

            total_questions += 1

    if errors:
        print(f"Znaleziono {len(errors)} błędów:")
        for err in errors:
            print(" -", err)
        return 1

    print(
        f"OK: {len(meta['chapters'])} rozdziałów, {total_questions} pytań — baza jest w pełni spójna."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
