from __future__ import annotations

import os
import tempfile
import unittest

from app import create_app
from app.bank import score_question


class ScoringTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.sample_q = {
            "id": "test_1",
            "chapter": 1,
            "question": "Test",
            "options": [
                {"key": "A", "text": "Opcja A"},
                {"key": "B", "text": "Opcja B"},
                {"key": "C", "text": "Opcja C"},
                {"key": "D", "text": "Opcja D"},
            ],
            "correct": ["A", "C"],
        }

    def test_exact_match_gives_one_point(self) -> None:
        res = score_question(self.sample_q, ["C", "A"])
        self.assertTrue(res["is_correct"])
        self.assertEqual(res["points"], 1)
        self.assertEqual(res["option_states"]["A"], "correct_selected")
        self.assertEqual(res["option_states"]["B"], "neutral")
        self.assertEqual(res["option_states"]["C"], "correct_selected")

    def test_partial_match_gives_zero_points(self) -> None:
        res = score_question(self.sample_q, ["A"])
        self.assertFalse(res["is_correct"])
        self.assertEqual(res["points"], 0)
        self.assertEqual(res["option_states"]["C"], "missed")

    def test_extra_wrong_option_gives_zero_points(self) -> None:
        res = score_question(self.sample_q, ["A", "B", "C"])
        self.assertFalse(res["is_correct"])
        self.assertEqual(res["points"], 0)
        self.assertEqual(res["option_states"]["B"], "wrong_selected")

    def test_empty_correct_set_supported(self) -> None:
        q_zero = dict(self.sample_q, correct=[])
        self.assertEqual(score_question(q_zero, [])["points"], 1)
        self.assertEqual(score_question(q_zero, ["A"])["points"], 0)


class AppFlowTestCase(unittest.TestCase):
    def setUp(self) -> None:
        fd, self.db_path = tempfile.mkstemp(suffix=".db")
        os.close(fd)
        self.app = create_app({"TESTING": True, "DATABASE": self.db_path})
        self.client = self.app.test_client()

    def tearDown(self) -> None:
        for suffix in ("", "-wal", "-shm"):
            p = self.db_path + suffix
            if os.path.exists(p):
                os.remove(p)

    def test_static_pages_render(self) -> None:
        for path in ("/", "/dzial/1", "/dzial/15", "/egzamin", "/statystyki", "/kod", "/o-aplikacji"):
            resp = self.client.get(path)
            self.assertEqual(resp.status_code, 200, f"Failed on {path}")

    def test_study_and_mistakes_flow(self) -> None:
        # Start study on chapter 1 without shuffling so order is deterministic
        resp = self.client.post(
            "/start/nauka",
            data={"chapter_id": "1", "shuffle_questions": "0", "shuffle_options": "0"},
            follow_redirects=False,
        )
        self.assertEqual(resp.status_code, 302)
        loc = resp.headers["Location"]
        sess_id = int(loc.split("/sesja/")[1].split("?")[0])

        bank = self.app.extensions["question_bank"]
        q0 = bank.questions_by_chapter[1][0]
        q1 = bank.questions_by_chapter[1][1]

        # Answer q0 correctly
        r1 = self.client.post(
            f"/sesja/{sess_id}/odpowiedz",
            data={"q_index": "0", "selected": q0["correct"]},
            follow_redirects=True,
        )
        self.assertIn("[1 PKT]".encode("utf-8"), r1.data)

        # Answer q1 wrongly (empty selection)
        r2 = self.client.post(
            f"/sesja/{sess_id}/odpowiedz",
            data={"q_index": "1"},
            follow_redirects=True,
        )
        self.assertIn("[0 PKT]".encode("utf-8"), r2.data)

        # Repeat mistakes should create a 1-question session containing q1
        rm = self.client.post("/start/bledne", follow_redirects=True)
        self.assertEqual(rm.status_code, 200)
        self.assertIn(q1["id"].encode("utf-8"), rm.data)

    def test_exam_flow_and_user_isolation(self) -> None:
        resp = self.client.post(
            "/egzamin",
            data={
                "chapters": ["1", "8"],
                "question_count": "4",
                "time_limit": "30",
                "shuffle_options": "1",
            },
            follow_redirects=False,
        )
        self.assertEqual(resp.status_code, 302)
        loc = resp.headers["Location"]
        sess_id = int(loc.split("/sesja/")[1].split("?")[0])

        # Save question 0 and jump to question 2
        r_jump = self.client.post(
            f"/sesja/{sess_id}/odpowiedz",
            data={"q_index": "0", "selected": ["A"], "action": "goto:2"},
            follow_redirects=False,
        )
        self.assertEqual(r_jump.status_code, 302)
        self.assertIn("q=2", r_jump.headers["Location"])

        # Finish exam
        r_fin = self.client.post(
            f"/sesja/{sess_id}/odpowiedz",
            data={"q_index": "2", "selected": ["A", "B"], "action": "finish"},
            follow_redirects=True,
        )
        self.assertEqual(r_fin.status_code, 200)
        self.assertIn("Protokół z sesji".encode("utf-8"), r_fin.data)

        # Second anonymous user cannot access first user's session
        other_client = self.app.test_client()
        other_resp = other_client.get(f"/sesja/{sess_id}/wynik")
        self.assertEqual(other_resp.status_code, 404)


if __name__ == "__main__":
    unittest.main()
