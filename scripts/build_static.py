#!/usr/bin/env python3
"""
Buduje statyczną wersję aplikacji gotową pod GitHub Pages w katalogu docs/.
Waliduje bazę pytań z data/questions/, pakuje ją do docs/data/bank.js oraz docs/data/bank.json
i synchronizuje arkusz stylów app/static/style.css -> docs/style.css.
"""
from __future__ import annotations

import json
import shutil
import sys
from pathlib import Path

from validate_questions import main as validate_main


def build() -> int:
    root = Path(__file__).resolve().parent.parent
    if validate_main() != 0:
        print("Przerwano budowanie z powodu błędów w bazie pytań.", file=sys.stderr)
        return 1

    data_dir = root / "data"
    docs_dir = root / "docs"
    docs_data_dir = docs_dir / "data"
    docs_data_dir.mkdir(parents=True, exist_ok=True)

    with (data_dir / "chapters.json").open("r", encoding="utf-8") as fh:
        meta = json.load(fh)

    questions = []
    for ch in meta["chapters"]:
        q_path = data_dir / "questions" / ch["file"]
        with q_path.open("r", encoding="utf-8") as fh:
            items = json.load(fh)
        for item in items:
            questions.append(
                {
                    "id": item["id"],
                    "chapter": int(item["chapter"]),
                    "question": item["question"],
                    "options": item["options"],
                    "correct": list(item["correct"]),
                    "explanation": item.get("explanation", ""),
                }
            )

    bundle = {
        "textbook": meta["textbook"],
        "parts": meta["parts"],
        "chapters": [
            {
                "id": ch["id"],
                "roman": ch["roman"],
                "part_id": ch["part_id"],
                "title": ch["title"],
            }
            for ch in meta["chapters"]
        ],
        "questions": questions,
    }

    bank_json_path = docs_data_dir / "bank.json"
    bank_json_text = json.dumps(bundle, ensure_ascii=False, separators=(",", ":"))
    bank_json_path.write_text(bank_json_text, encoding="utf-8")

    bank_js_path = docs_data_dir / "bank.js"
    bank_js_path.write_text(f"window.WDP_BANK = {bank_json_text};\n", encoding="utf-8")

    src_css = root / "app" / "static" / "style.css"
    dst_css = docs_dir / "style.css"
    shutil.copyfile(src_css, dst_css)

    # Zapobiega przetwarzaniu katalogu docs/ przez Jekylla na GitHub Pages
    (docs_dir / ".nojekyll").write_text("", encoding="utf-8")

    print(
        f"Zbudowano statyczną wersję w docs/: {len(bundle['chapters'])} rozdziałów, "
        f"{len(bundle['questions'])} pytań ({bank_js_path.stat().st_size // 1024} KB)."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(build())
