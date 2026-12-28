from __future__ import annotations

import random
import re
from datetime import datetime, timezone
from typing import Dict, List, Optional

from flask import (
    Blueprint,
    abort,
    current_app,
    flash,
    g,
    make_response,
    redirect,
    render_template,
    request,
    url_for,
)

from .bank import QuestionBank, compute_uw_grade, score_question
from .db import (
    create_session,
    ensure_user,
    get_chapter_attempt_stats,
    get_latest_question_status,
    get_recent_sessions,
    get_session,
    record_attempt,
    reset_user_progress,
    update_session_state,
    user_exists,
    utc_now_iso,
)

bp = Blueprint("main", __name__)

COOKIE_NAME = "wdp_user_token"
TOKEN_RE = re.compile(r"^WDP-[A-Z0-9]{4}-[A-Z0-9]{4}$")


def get_bank() -> QuestionBank:
    return current_app.extensions["question_bank"]


@bp.before_app_request
def load_user_context() -> None:
    cookie_token = request.cookies.get(COOKIE_NAME)
    if cookie_token and not TOKEN_RE.match(cookie_token):
        cookie_token = None
    g.user_token = ensure_user(cookie_token)
    g.set_token_cookie = (g.user_token != cookie_token)


@bp.after_app_request
def persist_user_cookie(response):
    if getattr(g, "set_token_cookie", False) and getattr(g, "user_token", None):
        response.set_cookie(
            COOKIE_NAME,
            g.user_token,
            max_age=60 * 60 * 24 * 365,
            httponly=True,
            samesite="Lax",
            secure=current_app.config.get("COOKIE_SECURE", False),
        )
    return response


@bp.app_context_processor
def inject_globals() -> dict:
    bank = get_bank()
    token = getattr(g, "user_token", "")
    latest = get_latest_question_status(token) if token else {}
    mistakes_count = sum(1 for qid, ok in latest.items() if ok == 0 and bank.get_question(qid))
    mastered_count = sum(1 for qid, ok in latest.items() if ok == 1 and bank.get_question(qid))
    return {
        "textbook_name": bank.textbook,
        "user_token": token,
        "nav_mistakes_count": mistakes_count,
        "nav_mastered_count": mastered_count,
        "nav_total_questions": bank.total_questions(),
    }


def _build_option_orders(questions: List[dict], shuffle_options: bool) -> Dict[str, List[str]]:
    orders: Dict[str, List[str]] = {}
    for q in questions:
        keys = [opt["key"] for opt in q["options"]]
        if shuffle_options:
            random.shuffle(keys)
        orders[q["id"]] = keys
    return orders


def _ordered_options(question: dict, order_keys: Optional[List[str]]) -> List[dict]:
    by_key = {opt["key"]: opt for opt in question["options"]}
    if not order_keys:
        return list(question["options"])
    ordered = [by_key[k] for k in order_keys if k in by_key]
    for opt in question["options"]:
        if opt["key"] not in order_keys:
            ordered.append(opt)
    return ordered


def _remaining_seconds(sess: dict) -> Optional[int]:
    limit_min = sess.get("time_limit_minutes")
    if not limit_min:
        return None
    started = datetime.strptime(sess["started_at"], "%Y-%m-%d %H:%M:%S").replace(
        tzinfo=timezone.utc
    )
    elapsed = (datetime.now(timezone.utc) - started).total_seconds()
    return max(0, int(limit_min * 60 - elapsed))


def _finalize_session(sess: dict) -> None:
    if sess["finished_at"]:
        return
    bank = get_bank()
    answers = sess["answers"]
    checked = list(sess["checked"])
    checked_set = set(checked)
    score = 0

    for qid in sess["question_ids"]:
        q = bank.get_question(qid)
        if not q:
            continue
        selected = answers.get(qid, [])
        res = score_question(q, selected)
        score += res["points"]
        if sess["mode"] == "exam" or qid not in checked_set:
            if sess["mode"] == "exam":
                record_attempt(
                    g.user_token,
                    sess["id"],
                    qid,
                    q["chapter"],
                    res["selected"],
                    res["is_correct"],
                )
            if qid not in checked_set:
                checked.append(qid)
                checked_set.add(qid)

    update_session_state(
        sess["id"],
        g.user_token,
        answers,
        checked,
        score,
        finished_at=utc_now_iso(),
    )


@bp.route("/")
def index():
    bank = get_bank()
    latest = get_latest_question_status(g.user_token)
    ch_stats = get_chapter_attempt_stats(g.user_token)

    parts_view = []
    for part in bank.parts:
        part_chapters = []
        for ch in bank.chapters:
            if ch["part_id"] != part["id"]:
                continue
            qs = bank.questions_by_chapter.get(ch["id"], [])
            total = len(qs)
            mastered = sum(1 for q in qs if latest.get(q["id"]) == 1)
            wrong = sum(1 for q in qs if latest.get(q["id"]) == 0)
            st = ch_stats.get(ch["id"], {"attempts": 0, "correct": 0, "accuracy": None})
            part_chapters.append(
                {
                    **ch,
                    "total": total,
                    "mastered": mastered,
                    "wrong": wrong,
                    "attempts": st["attempts"],
                    "accuracy": st["accuracy"],
                }
            )
        parts_view.append({**part, "chapters": part_chapters})

    recent = get_recent_sessions(g.user_token, limit=5)
    return render_template("index.html", parts=parts_view, recent_sessions=recent)


@bp.route("/dzial/<int:chapter_id>")
def chapter_detail(chapter_id: int):
    bank = get_bank()
    chapter = bank.get_chapter(chapter_id)
    if not chapter:
        abort(404)
    qs = bank.questions_by_chapter.get(chapter_id, [])
    latest = get_latest_question_status(g.user_token)
    ch_stats = get_chapter_attempt_stats(g.user_token).get(
        chapter_id, {"attempts": 0, "correct": 0, "accuracy": None}
    )
    wrong_count = sum(1 for q in qs if latest.get(q["id"]) == 0)
    mastered_count = sum(1 for q in qs if latest.get(q["id"]) == 1)
    return render_template(
        "chapter.html",
        chapter=chapter,
        questions=qs,
        latest=latest,
        stats=ch_stats,
        wrong_count=wrong_count,
        mastered_count=mastered_count,
    )


@bp.route("/start/nauka", methods=["POST"])
def start_study():
    bank = get_bank()
    chapter_id = request.form.get("chapter_id", type=int)
    shuffle_questions = request.form.get("shuffle_questions", "1") == "1"
    shuffle_options = request.form.get("shuffle_options", "1") == "1"

    if chapter_id:
        chapter = bank.get_chapter(chapter_id)
        if not chapter:
            abort(404)
        qs = bank.get_questions([chapter_id])
        title = f"Nauka — Rozdział {chapter['roman']}: {chapter['title']}"
    else:
        qs = bank.get_questions()
        title = "Nauka — Wszystkie rozdziały"

    if not qs:
        flash("Brak pytań w wybranym zakresie.", "warning")
        return redirect(url_for("main.index"))

    if shuffle_questions:
        random.shuffle(qs)

    q_ids = [q["id"] for q in qs]
    opt_orders = _build_option_orders(qs, shuffle_options)
    sess_id = create_session(g.user_token, "study", title, q_ids, opt_orders)
    return redirect(url_for("main.view_session", session_id=sess_id, q=0))


@bp.route("/start/bledne", methods=["POST"])
def start_mistakes():
    bank = get_bank()
    chapter_id = request.form.get("chapter_id", type=int)
    from_session_id = request.form.get("from_session_id", type=int)

    qs: List[dict] = []
    if from_session_id:
        prev = get_session(from_session_id, g.user_token)
        if prev:
            for qid in prev["question_ids"]:
                q = bank.get_question(qid)
                if not q:
                    continue
                res = score_question(q, prev["answers"].get(qid, []))
                if not res["is_correct"]:
                    qs.append(q)
            title = f"Powtórka błędnych — {prev['title']}"
        else:
            title = "Powtórka błędnych pytań"
    else:
        latest = get_latest_question_status(g.user_token)
        pool = bank.get_questions([chapter_id]) if chapter_id else bank.get_questions()
        qs = [q for q in pool if latest.get(q["id"]) == 0]
        if chapter_id:
            ch = bank.get_chapter(chapter_id)
            title = f"Powtórka błędnych — Rozdział {ch['roman']}" if ch else "Powtórka błędnych"
        else:
            title = "Powtórka błędnych pytań (wszystkie działy)"

    if not qs:
        flash("Nie masz obecnie żadnych błędnych pytań do powtórki w tym zakresie.", "info")
        return redirect(url_for("main.index"))

    random.shuffle(qs)
    q_ids = [q["id"] for q in qs]
    opt_orders = _build_option_orders(qs, shuffle_options=True)
    sess_id = create_session(g.user_token, "mistakes", title, q_ids, opt_orders)
    return redirect(url_for("main.view_session", session_id=sess_id, q=0))


@bp.route("/egzamin", methods=["GET", "POST"])
def exam_config():
    bank = get_bank()
    if request.method == "POST":
        raw_chapters = request.form.getlist("chapters")
        selected_chapters = [int(c) for c in raw_chapters if c.isdigit()]
        if not selected_chapters:
            flash("Wybierz co najmniej jeden rozdział do egzaminu.", "warning")
            return redirect(url_for("main.exam_config"))

        pool = bank.get_questions(selected_chapters)
        if not pool:
            flash("Brak pytań w wybranych rozdziałach.", "warning")
            return redirect(url_for("main.exam_config"))

        count = request.form.get("question_count", type=int) or 20
        count = max(1, min(count, len(pool)))
        time_limit = request.form.get("time_limit", type=int)
        if time_limit is not None and time_limit <= 0:
            time_limit = None
        shuffle_options = request.form.get("shuffle_options") == "1"

        chosen = random.sample(pool, count)
        q_ids = [q["id"] for q in chosen]
        opt_orders = _build_option_orders(chosen, shuffle_options)

        if len(selected_chapters) == len(bank.chapters):
            scope_label = "cały materiał"
        elif len(selected_chapters) == 1:
            ch = bank.get_chapter(selected_chapters[0])
            scope_label = f"Rozdział {ch['roman']}" if ch else "1 rozdział"
        else:
            scope_label = f"{len(selected_chapters)} rozdziałów"

        title = f"Egzamin próbny ({count} pyt., {scope_label})"
        sess_id = create_session(
            g.user_token,
            "exam",
            title,
            q_ids,
            opt_orders,
            time_limit_minutes=time_limit,
        )
        return redirect(url_for("main.view_session", session_id=sess_id, q=0))

    parts_view = []
    for part in bank.parts:
        chs = [
            {**ch, "total": len(bank.questions_by_chapter.get(ch["id"], []))}
            for ch in bank.chapters
            if ch["part_id"] == part["id"]
        ]
        parts_view.append({**part, "chapters": chs})

    return render_template(
        "exam_config.html",
        parts=parts_view,
        total_questions=bank.total_questions(),
    )


@bp.route("/sesja/<int:session_id>")
def view_session(session_id: int):
    sess = get_session(session_id, g.user_token)
    if not sess:
        abort(404)
    if sess["finished_at"]:
        return redirect(url_for("main.session_result", session_id=session_id))

    if sess["mode"] == "exam":
        rem = _remaining_seconds(sess)
        if rem is not None and rem <= 0:
            _finalize_session(sess)
            flash("Upłynął wyznaczony czas egzaminu. Test został automatycznie sprawdzony.", "warning")
            return redirect(url_for("main.session_result", session_id=session_id))
    else:
        rem = None

    total = len(sess["question_ids"])
    if total == 0:
        abort(404)

    q_index = request.args.get("q", default=0, type=int)
    q_index = max(0, min(q_index, total - 1))
    qid = sess["question_ids"][q_index]

    bank = get_bank()
    question = bank.get_question(qid)
    if not question:
        abort(404)

    chapter = bank.get_chapter(question["chapter"])
    options = _ordered_options(question, sess["option_orders"].get(qid))
    selected = sess["answers"].get(qid, [])
    is_checked = qid in sess["checked"]
    eval_result = score_question(question, selected) if is_checked else None

    nav_items = []
    checked_set = set(sess["checked"])
    for idx, item_qid in enumerate(sess["question_ids"]):
        item_q = bank.get_question(item_qid)
        if sess["mode"] == "exam":
            if item_qid in sess["answers"]:
                status = "saved"
            else:
                status = "unanswered"
        else:
            if item_qid in checked_set and item_q:
                r = score_question(item_q, sess["answers"].get(item_qid, []))
                status = "ok" if r["is_correct"] else "bad"
            else:
                status = "unanswered"
        nav_items.append({"index": idx, "num": idx + 1, "status": status})

    all_checked = len(checked_set) >= total
    return render_template(
        "session.html",
        sess=sess,
        question=question,
        chapter=chapter,
        options=options,
        q_index=q_index,
        total=total,
        selected=selected,
        is_checked=is_checked,
        eval_result=eval_result,
        nav_items=nav_items,
        all_checked=all_checked,
        remaining_seconds=rem,
        answered_count=len(sess["answers"]),
    )


@bp.route("/sesja/<int:session_id>/odpowiedz", methods=["POST"])
def submit_answer(session_id: int):
    sess = get_session(session_id, g.user_token)
    if not sess:
        abort(404)
    if sess["finished_at"]:
        return redirect(url_for("main.session_result", session_id=session_id))

    total = len(sess["question_ids"])
    q_index = request.form.get("q_index", default=0, type=int)
    q_index = max(0, min(q_index, total - 1))
    qid = sess["question_ids"][q_index]
    action = request.form.get("action", "check")

    bank = get_bank()
    question = bank.get_question(qid)
    if not question:
        abort(404)

    selected = request.form.getlist("selected")
    answers = dict(sess["answers"])
    checked = list(sess["checked"])

    if sess["mode"] == "exam":
        answers[qid] = sorted(set(selected))
        update_session_state(sess["id"], g.user_token, answers, checked, sess["score"], None)
        sess["answers"] = answers

        if action == "finish":
            _finalize_session(sess)
            return redirect(url_for("main.session_result", session_id=session_id))
        if action == "prev":
            target = max(0, q_index - 1)
            return redirect(url_for("main.view_session", session_id=session_id, q=target))
        if action.startswith("goto:"):
            raw = action.split(":", 1)[1]
            target = int(raw) if raw.isdigit() else q_index
            target = max(0, min(target, total - 1))
            return redirect(url_for("main.view_session", session_id=session_id, q=target))
        # default: save and next
        target = min(total - 1, q_index + 1)
        return redirect(url_for("main.view_session", session_id=session_id, q=target))

    # Tryb nauki / powtórki błędnych: natychmiastowe sprawdzenie 0/1
    if qid not in checked:
        res = score_question(question, selected)
        answers[qid] = res["selected"]
        checked.append(qid)
        new_score = sess["score"] + res["points"]
        update_session_state(sess["id"], g.user_token, answers, checked, new_score, None)
        record_attempt(
            g.user_token,
            sess["id"],
            qid,
            question["chapter"],
            res["selected"],
            res["is_correct"],
        )

    return redirect(url_for("main.view_session", session_id=session_id, q=q_index))


@bp.route("/sesja/<int:session_id>/zakoncz", methods=["POST"])
def finish_session(session_id: int):
    sess = get_session(session_id, g.user_token)
    if not sess:
        abort(404)
    _finalize_session(sess)
    return redirect(url_for("main.session_result", session_id=session_id))


@bp.route("/sesja/<int:session_id>/wynik")
def session_result(session_id: int):
    sess = get_session(session_id, g.user_token)
    if not sess:
        abort(404)
    if not sess["finished_at"]:
        _finalize_session(sess)
        sess = get_session(session_id, g.user_token)

    bank = get_bank()
    review_items = []
    wrong_count = 0
    for idx, qid in enumerate(sess["question_ids"]):
        q = bank.get_question(qid)
        if not q:
            continue
        selected = sess["answers"].get(qid, [])
        res = score_question(q, selected)
        if not res["is_correct"]:
            wrong_count += 1
        review_items.append(
            {
                "num": idx + 1,
                "question": q,
                "chapter": bank.get_chapter(q["chapter"]),
                "options": _ordered_options(q, sess["option_orders"].get(qid)),
                "eval": res,
            }
        )

    total = sess["total"]
    score = sess["score"]
    percent = round((score / total) * 100, 1) if total > 0 else 0.0
    grade, grade_label = compute_uw_grade(score, total)

    return render_template(
        "result.html",
        sess=sess,
        review_items=review_items,
        percent=percent,
        grade=grade,
        grade_label=grade_label,
        wrong_count=wrong_count,
    )


@bp.route("/statystyki")
def stats():
    bank = get_bank()
    latest = get_latest_question_status(g.user_token)
    ch_stats = get_chapter_attempt_stats(g.user_token)
    recent = get_recent_sessions(g.user_token, limit=30)

    chapter_rows = []
    total_attempts = 0
    total_correct = 0
    for ch in bank.chapters:
        qs = bank.questions_by_chapter.get(ch["id"], [])
        st = ch_stats.get(ch["id"], {"attempts": 0, "correct": 0, "accuracy": None})
        total_attempts += st["attempts"]
        total_correct += st["correct"]
        chapter_rows.append(
            {
                **ch,
                "total": len(qs),
                "mastered": sum(1 for q in qs if latest.get(q["id"]) == 1),
                "wrong": sum(1 for q in qs if latest.get(q["id"]) == 0),
                "attempts": st["attempts"],
                "accuracy": st["accuracy"],
            }
        )

    overall_accuracy = (
        round((total_correct / total_attempts) * 100, 1) if total_attempts > 0 else None
    )
    wrong_questions = [
        {"question": q, "chapter": bank.get_chapter(q["chapter"])}
        for q in bank.questions
        if latest.get(q["id"]) == 0
    ]

    return render_template(
        "stats.html",
        chapter_rows=chapter_rows,
        recent_sessions=recent,
        total_attempts=total_attempts,
        total_correct=total_correct,
        overall_accuracy=overall_accuracy,
        wrong_questions=wrong_questions,
    )


@bp.route("/kod", methods=["GET", "POST"])
def account_code():
    if request.method == "POST":
        action = request.form.get("action")
        if action == "switch":
            entered = (request.form.get("code") or "").strip().upper()
            if not TOKEN_RE.match(entered):
                flash("Nieprawidłowy format kodu. Oczekiwany wzór: WDP-XXXX-XXXX.", "warning")
                return redirect(url_for("main.account_code"))
            if not user_exists(entered):
                flash("Nie znaleziono zapisanego postępu dla podanego kodu.", "warning")
                return redirect(url_for("main.account_code"))
            resp = make_response(redirect(url_for("main.account_code")))
            resp.set_cookie(
                COOKIE_NAME,
                entered,
                max_age=60 * 60 * 24 * 365,
                httponly=True,
                samesite="Lax",
                secure=current_app.config.get("COOKIE_SECURE", False),
            )
            flash(f"Przełączono na kod postępu: {entered}.", "success")
            return resp
        if action == "reset":
            reset_user_progress(g.user_token)
            flash("Wszystkie Twoje statystyki i historia podejść zostały wyzerowane.", "info")
            return redirect(url_for("main.account_code"))

    return render_template("account.html")


@bp.route("/o-aplikacji")
def about():
    bank = get_bank()
    return render_template("about.html", chapters_count=len(bank.chapters))
