(function () {
    "use strict";

    var STORAGE_KEY = "wdp_uw_static_state_v1";
    var LETTERS = ["A", "B", "C", "D", "E", "F", "G", "H"];

    var BANK = null;
    var CHAPTERS_BY_ID = {};
    var QUESTIONS_BY_ID = {};
    var QUESTIONS_BY_CHAPTER = {};

    var timerInterval = null;
    var flashMessage = null;
    var resultFilterMode = "all";

    function escapeHtml(str) {
        return String(str)
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    function nowFormatted() {
        var d = new Date();
        function pad(n) { return n < 10 ? "0" + n : String(n); }
        return (
            d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) +
            " " + pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds())
        );
    }

    function shuffleArray(arr) {
        var copy = arr.slice();
        for (var i = copy.length - 1; i > 0; i--) {
            var j = Math.floor(Math.random() * (i + 1));
            var tmp = copy[i];
            copy[i] = copy[j];
            copy[j] = tmp;
        }
        return copy;
    }

    function defaultState() {
        return {
            version: 1,
            nextSessionId: 1,
            latest: {},          // questionId -> 0 | 1
            chapterStats: {},    // chapterId -> { attempts, correct }
            sessions: []         // newest first (capped to 50)
        };
    }

    function loadState() {
        try {
            var raw = localStorage.getItem(STORAGE_KEY);
            if (!raw) return defaultState();
            var parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== "object") return defaultState();
            return {
                version: 1,
                nextSessionId: Number(parsed.nextSessionId) || 1,
                latest: parsed.latest && typeof parsed.latest === "object" ? parsed.latest : {},
                chapterStats: parsed.chapterStats && typeof parsed.chapterStats === "object" ? parsed.chapterStats : {},
                sessions: Array.isArray(parsed.sessions) ? parsed.sessions : []
            };
        } catch (e) {
            return defaultState();
        }
    }

    var state = loadState();

    function saveState() {
        if (state.sessions.length > 50) {
            state.sessions = state.sessions.slice(0, 50);
        }
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
        } catch (e) {
            // Jeśli przeglądarka ma limit pamięci, obetnij najstarsze sesje
            state.sessions = state.sessions.slice(0, 15);
            try {
                localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
            } catch (ignored) {}
        }
        updateNavBadge();
    }

    function setFlash(text, type) {
        flashMessage = { text: text, type: type || "info" };
    }

    function consumeFlashHtml() {
        if (!flashMessage) return "";
        var cls = "flash";
        if (flashMessage.type === "warning") cls += " flash-warning";
        if (flashMessage.type === "success") cls += " flash-success";
        var html = '<div class="' + cls + '">' + escapeHtml(flashMessage.text) + "</div>";
        flashMessage = null;
        return html;
    }

    function clearTimer() {
        if (timerInterval !== null) {
            clearInterval(timerInterval);
            timerInterval = null;
        }
    }

    // --- Punktacja 0/1 ("wszystko albo nic") ---
    function scoreQuestion(question, selectedKeys) {
        var validKeys = {};
        for (var i = 0; i < question.options.length; i++) {
            validKeys[question.options[i].key] = true;
        }
        var selectedSet = {};
        var selectedList = [];
        for (var j = 0; j < (selectedKeys || []).length; j++) {
            var k = selectedKeys[j];
            if (validKeys[k] && !selectedSet[k]) {
                selectedSet[k] = true;
                selectedList.push(k);
            }
        }
        selectedList.sort();

        var correctSet = {};
        var correctList = question.correct.slice().sort();
        for (var c = 0; c < correctList.length; c++) {
            correctSet[correctList[c]] = true;
        }

        var isCorrect = selectedList.length === correctList.length;
        if (isCorrect) {
            for (var m = 0; m < correctList.length; m++) {
                if (!selectedSet[correctList[m]]) {
                    isCorrect = false;
                    break;
                }
            }
        }

        var optionStates = {};
        for (var o = 0; o < question.options.length; o++) {
            var key = question.options[o].key;
            var inSel = !!selectedSet[key];
            var inCor = !!correctSet[key];
            if (inSel && inCor) optionStates[key] = "correct_selected";
            else if (inSel && !inCor) optionStates[key] = "wrong_selected";
            else if (!inSel && inCor) optionStates[key] = "missed";
            else optionStates[key] = "neutral";
        }

        return {
            isCorrect: isCorrect,
            points: isCorrect ? 1 : 0,
            selected: selectedList,
            correct: correctList,
            optionStates: optionStates
        };
    }

    function computeUwGrade(score, total) {
        if (total <= 0) return { grade: "—", label: "brak danych" };
        var pct = (score / total) * 100;
        if (pct < 60) return { grade: "2,0", label: "niedostateczny (poniżej progu 60%)" };
        if (pct < 68) return { grade: "3,0", label: "dostateczny" };
        if (pct < 76) return { grade: "3,5", label: "dostateczny plus" };
        if (pct < 84) return { grade: "4,0", label: "dobry" };
        if (pct < 92) return { grade: "4,5", label: "dobry plus" };
        return { grade: "5,0", label: "bardzo dobry" };
    }

    function recordAttempt(question, isCorrect) {
        state.latest[question.id] = isCorrect ? 1 : 0;
        var chKey = String(question.chapter);
        if (!state.chapterStats[chKey]) {
            state.chapterStats[chKey] = { attempts: 0, correct: 0 };
        }
        state.chapterStats[chKey].attempts += 1;
        if (isCorrect) {
            state.chapterStats[chKey].correct += 1;
        }
    }

    function countMistakes() {
        var count = 0;
        for (var qid in state.latest) {
            if (state.latest[qid] === 0 && QUESTIONS_BY_ID[qid]) count++;
        }
        return count;
    }

    function countMastered() {
        var count = 0;
        for (var qid in state.latest) {
            if (state.latest[qid] === 1 && QUESTIONS_BY_ID[qid]) count++;
        }
        return count;
    }

    function updateNavBadge() {
        var badge = document.getElementById("nav-mistakes-badge");
        if (!badge) return;
        var n = countMistakes();
        badge.innerHTML = n > 0 ? '<span class="nav-badge">' + n + "</span>" : "";
    }

    function setActiveNav(key) {
        var links = document.querySelectorAll("#main-nav a");
        for (var i = 0; i < links.length; i++) {
            if (links[i].getAttribute("data-nav") === key) {
                links[i].classList.add("active");
            } else {
                links[i].classList.remove("active");
            }
        }
    }

    function setBreadcrumb(html) {
        var el = document.getElementById("breadcrumb");
        if (el) el.innerHTML = html;
    }

    function orderedOptions(question, orderKeys) {
        if (!orderKeys || !orderKeys.length) return question.options.slice();
        var byKey = {};
        for (var i = 0; i < question.options.length; i++) {
            byKey[question.options[i].key] = question.options[i];
        }
        var out = [];
        var used = {};
        for (var j = 0; j < orderKeys.length; j++) {
            var k = orderKeys[j];
            if (byKey[k]) {
                out.push(byKey[k]);
                used[k] = true;
            }
        }
        for (var m = 0; m < question.options.length; m++) {
            if (!used[question.options[m].key]) out.push(question.options[m]);
        }
        return out;
    }

    function buildOptionOrders(questions, shuffleOptions) {
        var orders = {};
        for (var i = 0; i < questions.length; i++) {
            var keys = [];
            for (var j = 0; j < questions[i].options.length; j++) {
                keys.push(questions[i].options[j].key);
            }
            orders[questions[i].id] = shuffleOptions ? shuffleArray(keys) : keys;
        }
        return orders;
    }

    function findSession(id) {
        for (var i = 0; i < state.sessions.length; i++) {
            if (state.sessions[i].id === id) return state.sessions[i];
        }
        return null;
    }

    function createSession(mode, title, questions, shuffleOptions, timeLimitMinutes) {
        var qIds = [];
        for (var i = 0; i < questions.length; i++) qIds.push(questions[i].id);
        var sess = {
            id: state.nextSessionId++,
            mode: mode,
            title: title,
            questionIds: qIds,
            optionOrders: buildOptionOrders(questions, shuffleOptions),
            answers: {},
            checked: [],
            timeLimitMinutes: timeLimitMinutes || null,
            startedAt: nowFormatted(),
            startedEpoch: Date.now(),
            finishedAt: null,
            score: 0,
            total: qIds.length
        };
        state.sessions.unshift(sess);
        saveState();
        return sess.id;
    }

    function finalizeSession(sess) {
        if (sess.finishedAt) return;
        var checkedMap = {};
        for (var c = 0; c < sess.checked.length; c++) checkedMap[sess.checked[c]] = true;

        var score = 0;
        for (var i = 0; i < sess.questionIds.length; i++) {
            var qid = sess.questionIds[i];
            var q = QUESTIONS_BY_ID[qid];
            if (!q) continue;
            var res = scoreQuestion(q, sess.answers[qid] || []);
            score += res.points;
            if (sess.mode === "exam") {
                recordAttempt(q, res.isCorrect);
            }
            if (!checkedMap[qid]) {
                sess.checked.push(qid);
                checkedMap[qid] = true;
            }
        }
        sess.score = score;
        sess.finishedAt = nowFormatted();
        saveState();
    }

    function remainingSeconds(sess) {
        if (!sess.timeLimitMinutes) return null;
        var elapsedSec = (Date.now() - sess.startedEpoch) / 1000;
        return Math.max(0, Math.floor(sess.timeLimitMinutes * 60 - elapsedSec));
    }

    function navigate(hash) {
        if (window.location.hash === hash) {
            renderRoute();
        } else {
            window.location.hash = hash;
        }
    }

    // --- Akcje startowe ---
    function startStudy(chapterId, shuffleQuestions, shuffleOptions) {
        var qs;
        var title;
        if (chapterId) {
            var ch = CHAPTERS_BY_ID[chapterId];
            if (!ch) return;
            qs = (QUESTIONS_BY_CHAPTER[chapterId] || []).slice();
            title = "Nauka — Rozdział " + ch.roman + ": " + ch.title;
        } else {
            qs = BANK.questions.slice();
            title = "Nauka — Wszystkie rozdziały";
        }
        if (!qs.length) {
            setFlash("Brak pytań w wybranym zakresie.", "warning");
            navigate("#/");
            return;
        }
        if (shuffleQuestions) qs = shuffleArray(qs);
        var sid = createSession("study", title, qs, shuffleOptions, null);
        navigate("#/sesja/" + sid + "/0");
    }

    function startMistakes(chapterId, fromSessionId) {
        var qs = [];
        var title = "Powtórka błędnych pytań";
        if (fromSessionId) {
            var prev = findSession(fromSessionId);
            if (prev) {
                for (var i = 0; i < prev.questionIds.length; i++) {
                    var q = QUESTIONS_BY_ID[prev.questionIds[i]];
                    if (!q) continue;
                    var res = scoreQuestion(q, prev.answers[q.id] || []);
                    if (!res.isCorrect) qs.push(q);
                }
                title = "Powtórka błędnych — " + prev.title;
            }
        } else {
            var pool = chapterId ? (QUESTIONS_BY_CHAPTER[chapterId] || []) : BANK.questions;
            for (var j = 0; j < pool.length; j++) {
                if (state.latest[pool[j].id] === 0) qs.push(pool[j]);
            }
            if (chapterId && CHAPTERS_BY_ID[chapterId]) {
                title = "Powtórka błędnych — Rozdział " + CHAPTERS_BY_ID[chapterId].roman;
            } else {
                title = "Powtórka błędnych pytań (wszystkie działy)";
            }
        }

        if (!qs.length) {
            setFlash("Nie masz obecnie żadnych błędnych pytań do powtórki w tym zakresie.", "info");
            navigate("#/");
            return;
        }
        qs = shuffleArray(qs);
        var sid = createSession("mistakes", title, qs, true, null);
        navigate("#/sesja/" + sid + "/0");
    }

    // --- Widoki ---
    function renderIndex() {
        setActiveNav("index");
        setBreadcrumb("Strona główna &raquo; Spis działów podręcznika");
        document.title = "Spis działów — Wstęp do prawoznawstwa";

        var mistakes = countMistakes();
        var totalQ = BANK.questions.length;

        var html = consumeFlashHtml();
        html += '<div class="quick-actions">';

        html += '<div class="action-card">';
        html += "<h3>Egzamin próbny (symulacja)</h3>";
        html += "<p>Losowa pula pytań z wybranych lub wszystkich rozdziałów, opcjonalny limit czasu i protokół z oceną.</p>";
        html += '<a href="#/egzamin" class="btn btn-primary">Skonfiguruj egzamin &raquo;</a>';
        html += "</div>";

        html += '<div class="action-card">';
        html += "<h3>Nauka — cały materiał</h3>";
        html += "<p>Rozwiązuj wszystkie pytania z bazy (" + totalQ + " pyt.) z natychmiastowym sprawdzeniem i komentarzem.</p>";
        html += '<button type="button" class="btn" id="btn-study-all">Rozpocznij naukę &raquo;</button>';
        html += "</div>";

        html += '<div class="action-card">';
        html += "<h3>Powtórka błędnych pytań</h3>";
        if (mistakes > 0) {
            html += "<p>Masz obecnie <strong>" + mistakes + "</strong> pyt. z wynikiem 0 pkt w ostatnim podejściu.</p>";
            html += '<button type="button" class="btn btn-danger" id="btn-mistakes-all">Powtórz błędne (' + mistakes + ")</button>";
        } else {
            html += "<p>Brak zaległych błędnych pytań — dobra robota lub pora rozwiązać pierwszy dział!</p>";
            html += '<button type="button" class="btn" disabled>Powtórz błędne (0)</button>';
        }
        html += "</div>";
        html += "</div>";

        html += "<h2>Spis rozdziałów — Chauvin, Stawecki, Winczorek</h2>";
        html += '<table class="classic-table"><thead><tr>';
        html += '<th style="width:76px;" class="text-center">Rozdział</th>';
        html += "<th>Tytuł rozdziału</th>";
        html += '<th style="width:72px;" class="text-center">Pytań</th>';
        html += '<th style="width:108px;" class="text-center">Opanowane</th>';
        html += '<th style="width:94px;" class="text-center">Skuteczność</th>';
        html += '<th style="width:185px;" class="text-center">Akcje</th>';
        html += "</tr></thead><tbody>";

        for (var p = 0; p < BANK.parts.length; p++) {
            var part = BANK.parts[p];
            html += '<tr class="part-row"><td colspan="6">CZĘŚĆ ' + escapeHtml(part.roman) + ". " + escapeHtml(part.title) + "</td></tr>";
            for (var c = 0; c < BANK.chapters.length; c++) {
                var ch = BANK.chapters[c];
                if (ch.part_id !== part.id) continue;
                var qs = QUESTIONS_BY_CHAPTER[ch.id] || [];
                var mastered = 0;
                var wrong = 0;
                for (var q = 0; q < qs.length; q++) {
                    if (state.latest[qs[q].id] === 1) mastered++;
                    else if (state.latest[qs[q].id] === 0) wrong++;
                }
                var st = state.chapterStats[String(ch.id)] || { attempts: 0, correct: 0 };
                var acc = st.attempts > 0 ? Math.round((st.correct / st.attempts) * 100) : null;

                html += "<tr>";
                html += '<td class="text-center"><strong>Rozdz. ' + escapeHtml(ch.roman) + "</strong></td>";
                html += '<td><a href="#/dzial/' + ch.id + '"><strong>' + escapeHtml(ch.title) + "</strong></a>";
                if (wrong > 0) html += ' <span class="tag tag-bad">błędy: ' + wrong + "</span>";
                html += "</td>";
                html += '<td class="text-center">' + qs.length + "</td>";
                html += '<td class="text-center"><strong>' + mastered + "</strong> / " + qs.length + "</td>";
                html += '<td class="text-center">';
                if (acc !== null) {
                    var tagCls = acc >= 80 ? "tag-ok" : (acc >= 60 ? "tag-warn" : "tag-bad");
                    html += '<span class="tag ' + tagCls + '">' + acc + "%</span>";
                } else {
                    html += '<span class="muted">—</span>';
                }
                html += "</td>";
                html += '<td class="text-center">';
                html += '<button type="button" class="btn btn-primary btn-sm btn-study-ch" data-ch="' + ch.id + '">Ucz się</button> ';
                html += '<a href="#/dzial/' + ch.id + '" class="btn btn-sm">Podgląd</a>';
                html += "</td></tr>";
            }
        }
        html += "</tbody></table>";

        var recent = state.sessions.slice(0, 5);
        if (recent.length > 0) {
            html += '<div class="panel">';
            html += '<div class="panel-header"><span>Ostatnie sesje nauki i egzaminy</span>';
            html += '<a href="#/statystyki" style="font-size:11px;font-weight:normal;">Zobacz całą historię &raquo;</a></div>';
            html += '<div class="panel-body" style="padding:0;">';
            html += '<table class="classic-table" style="margin:0;border:none;"><thead><tr>';
            html += "<th>Data</th><th>Zakres / Tryb</th>";
            html += '<th class="text-center" style="width:110px;">Wynik</th>';
            html += '<th class="text-center" style="width:120px;">Status</th>';
            html += "</tr></thead><tbody>";
            for (var r = 0; r < recent.length; r++) {
                var s = recent[r];
                html += "<tr>";
                html += '<td style="width:155px;">' + escapeHtml(s.startedAt) + "</td>";
                html += "<td>" + escapeHtml(s.title) + "</td>";
                html += '<td class="text-center">' + (s.finishedAt ? ("<strong>" + s.score + " / " + s.total + "</strong>") : '<span class="muted">w trakcie</span>') + "</td>";
                html += '<td class="text-center">';
                if (s.finishedAt) {
                    html += '<a href="#/wynik/' + s.id + '" class="btn btn-sm">Protokół</a>';
                } else {
                    html += '<a href="#/sesja/' + s.id + '/0" class="btn btn-primary btn-sm">Kontynuuj</a>';
                }
                html += "</td></tr>";
            }
            html += "</tbody></table></div></div>";
        }

        var root = document.getElementById("app-root");
        root.innerHTML = html;

        var btnAll = document.getElementById("btn-study-all");
        if (btnAll) btnAll.addEventListener("click", function () { startStudy(null, true, true); });
        var btnMis = document.getElementById("btn-mistakes-all");
        if (btnMis) btnMis.addEventListener("click", function () { startMistakes(null, null); });
        var chBtns = root.querySelectorAll(".btn-study-ch");
        for (var i = 0; i < chBtns.length; i++) {
            chBtns[i].addEventListener("click", function () {
                startStudy(Number(this.getAttribute("data-ch")), true, true);
            });
        }
    }

    function renderChapter(chapterId) {
        var ch = CHAPTERS_BY_ID[chapterId];
        if (!ch) {
            navigate("#/");
            return;
        }
        setActiveNav("index");
        setBreadcrumb('<a href="#/">Strona główna</a> &raquo; Rozdział ' + escapeHtml(ch.roman) + ": " + escapeHtml(ch.title));
        document.title = "Rozdział " + ch.roman + ": " + ch.title + " — Wstęp do prawoznawstwa";

        var qs = QUESTIONS_BY_CHAPTER[ch.id] || [];
        var mastered = 0;
        var wrong = 0;
        for (var i = 0; i < qs.length; i++) {
            if (state.latest[qs[i].id] === 1) mastered++;
            else if (state.latest[qs[i].id] === 0) wrong++;
        }
        var st = state.chapterStats[String(ch.id)] || { attempts: 0, correct: 0 };
        var accText = st.attempts > 0 ? Math.round((st.correct / st.attempts) * 100) + "% (" + st.correct + "/" + st.attempts + ")" : "brak podejść";

        var html = consumeFlashHtml();
        html += "<h2>Rozdział " + escapeHtml(ch.roman) + ". " + escapeHtml(ch.title) + "</h2>";
        html += '<div class="panel">';
        html += '<div class="panel-header"><span>Rozpocznij naukę rozdziału</span><span>Pytań w dziale: ' + qs.length + "</span></div>";
        html += '<div class="panel-body">';
        html += '<p style="margin-top:0;">Opanowane w ostatnim podejściu: <strong>' + mastered + " / " + qs.length + "</strong> &nbsp;|&nbsp; Błędne do powtórki: <strong>" + wrong + "</strong> &nbsp;|&nbsp; Łączna skuteczność: <strong>" + accText + "</strong></p>";
        html += '<div style="display:flex;flex-wrap:wrap;gap:12px;align-items:center;">';
        html += '<label><input type="checkbox" id="ch-shuffle-q" checked> Losuj kolejność pytań</label>';
        html += '<label><input type="checkbox" id="ch-shuffle-o" checked> Losuj kolejność odpowiedzi (A–D)</label>';
        html += '<button type="button" class="btn btn-primary" id="btn-ch-start">Rozpocznij naukę &raquo;</button>';
        html += "</div>";
        if (wrong > 0) {
            html += '<div style="margin-top:10px;"><button type="button" class="btn btn-danger btn-sm" id="btn-ch-mistakes">Powtórz tylko błędne z tego rozdziału (' + wrong + ")</button></div>";
        }
        html += "</div></div>";

        html += "<h3>Wykaz pytań w rozdziale (tryb przeglądania)</h3>";
        html += '<p class="muted" style="margin-top:0;">Odpowiedzi są domyślnie ukryte — kliknij „Pokaż klucz i wyjaśnienie”, aby podejrzeć rozwiązanie.</p>';

        for (var j = 0; j < qs.length; j++) {
            var q = qs[j];
            var badgeHtml;
            if (state.latest[q.id] === 1) badgeHtml = '<span class="tag tag-ok">Opanowane (1 pkt)</span>';
            else if (state.latest[q.id] === 0) badgeHtml = '<span class="tag tag-bad">Do powtórki (0 pkt)</span>';
            else badgeHtml = '<span class="tag">Nierozwiązywane</span>';

            html += '<div class="panel">';
            html += '<div class="panel-header"><span>Pytanie ' + (j + 1) + ' <span class="muted">(' + escapeHtml(q.id) + ")</span></span><span>" + badgeHtml + "</span></div>";
            html += '<div class="panel-body">';
            html += '<p class="question-text" style="font-size:13px;">' + escapeHtml(q.question) + "</p>";
            html += '<ul style="margin:0 0 8px 18px;padding:0;">';
            for (var o = 0; o < q.options.length; o++) {
                html += "<li><strong>" + escapeHtml(q.options[o].key) + ".</strong> " + escapeHtml(q.options[o].text) + "</li>";
            }
            html += "</ul>";
            html += '<details><summary style="cursor:pointer;color:#1b4d89;font-weight:bold;font-size:11.5px;">Pokaż klucz i wyjaśnienie</summary>';
            html += '<div class="explanation-box" style="margin-top:8px;margin-bottom:0;">';
            html += "<div><strong>Poprawne odpowiedzi:</strong> " + (q.correct.length ? escapeHtml(q.correct.join(", ")) : "brak (0 poprawnych)") + "</div>";
            if (q.explanation) {
                html += '<div style="margin-top:4px;"><strong>Komentarz:</strong> ' + escapeHtml(q.explanation) + "</div>";
            }
            html += "</div></details></div></div>";
        }
        html += '<p><a href="#/">&laquo; Powrót do spisu działów</a></p>';

        document.getElementById("app-root").innerHTML = html;

        document.getElementById("btn-ch-start").addEventListener("click", function () {
            var sq = document.getElementById("ch-shuffle-q").checked;
            var so = document.getElementById("ch-shuffle-o").checked;
            startStudy(ch.id, sq, so);
        });
        var btnMis = document.getElementById("btn-ch-mistakes");
        if (btnMis) {
            btnMis.addEventListener("click", function () { startMistakes(ch.id, null); });
        }
    }

    function renderExamConfig() {
        setActiveNav("exam");
        setBreadcrumb('<a href="#/">Strona główna</a> &raquo; Konfiguracja egzaminu próbnego');
        document.title = "Egzamin próbny — Wstęp do prawoznawstwa";

        var totalQ = BANK.questions.length;
        var html = consumeFlashHtml();
        html += "<h2>Konfiguracja egzaminu próbnego (WPiA UW)</h2>";
        html += '<div class="flash"><strong>Zasady egzaminu:</strong> Każde pytanie jest pytaniem wielokrotnego wyboru. Za wskazanie <strong>wszystkich i wyłącznie poprawnych odpowiedzi</strong> otrzymujesz <strong>1 pkt</strong>, w przeciwnym razie <strong>0 pkt</strong>. Wynik i wyjaśnienia zobaczysz dopiero po zakończeniu egzaminu.</div>';

        html += '<form id="exam-config-form">';
        html += '<div class="panel"><div class="panel-header"><span>1. Parametry egzaminu</span></div><div class="panel-body">';
        html += '<table class="classic-table" style="margin-bottom:0;"><tbody>';
        html += '<tr><th style="width:240px;">Liczba pytań</th><td><select id="cfg-count">';
        html += '<option value="10">10 pytań (szybka kartkówka)</option>';
        html += '<option value="20">20 pytań (krótki test)</option>';
        html += '<option value="30" selected>30 pytań (standard)</option>';
        html += '<option value="40">40 pytań (symulacja egzaminu)</option>';
        html += '<option value="50">50 pytań (pełny egzamin WPiA UW)</option>';
        html += '<option value="60">60 pytań (egzamin rozszerzony)</option>';
        html += '<option value="' + totalQ + '">Wszystkie dostępne z wybranych działów (' + totalQ + " maks.)</option>";
        html += "</select></td></tr>";

        html += '<tr><th>Limit czasu</th><td><select id="cfg-time">';
        html += '<option value="0">Bez limitu czasu</option>';
        html += '<option value="15">15 minut</option>';
        html += '<option value="30" selected>30 minut</option>';
        html += '<option value="45">45 minut</option>';
        html += '<option value="60">60 minut</option>';
        html += "</select></td></tr>";

        html += '<tr><th>Kolejność odpowiedzi</th><td><label><input type="checkbox" id="cfg-shuffle-o" checked> Losuj kolejność opcji A–D w każdym pytaniu (zalecane)</label></td></tr>';
        html += "</tbody></table></div></div>";

        html += '<div class="panel"><div class="panel-header"><span>2. Zakres materiału (rozdziały podręcznika)</span>';
        html += '<div><button type="button" class="btn btn-sm" id="btn-sel-all">Zaznacz wszystkie</button> ';
        html += '<button type="button" class="btn btn-sm" id="btn-sel-none">Odznacz wszystkie</button></div></div>';
        html += '<div class="panel-body" style="padding:0;"><table class="classic-table" style="margin:0;border:none;"><tbody>';

        for (var p = 0; p < BANK.parts.length; p++) {
            var part = BANK.parts[p];
            html += '<tr class="part-row"><td colspan="3">CZĘŚĆ ' + escapeHtml(part.roman) + ". " + escapeHtml(part.title) + "</td></tr>";
            for (var c = 0; c < BANK.chapters.length; c++) {
                var ch = BANK.chapters[c];
                if (ch.part_id !== part.id) continue;
                var cnt = (QUESTIONS_BY_CHAPTER[ch.id] || []).length;
                html += '<tr><td class="text-center" style="width:36px;"><input type="checkbox" class="cfg-ch-box" value="' + ch.id + '" checked></td>';
                html += "<td><strong>Rozdział " + escapeHtml(ch.roman) + ".</strong> " + escapeHtml(ch.title) + "</td>";
                html += '<td class="text-right muted" style="width:90px;">' + cnt + " pyt.</td></tr>";
            }
        }
        html += "</tbody></table></div></div>";

        html += '<div class="toolbar"><a href="#/" class="btn">&laquo; Wróć do spisu</a>';
        html += '<button type="submit" class="btn btn-primary">Rozpocznij egzamin próbny &raquo;</button></div>';
        html += "</form>";

        document.getElementById("app-root").innerHTML = html;

        document.getElementById("btn-sel-all").addEventListener("click", function () {
            var boxes = document.querySelectorAll(".cfg-ch-box");
            for (var i = 0; i < boxes.length; i++) boxes[i].checked = true;
        });
        document.getElementById("btn-sel-none").addEventListener("click", function () {
            var boxes = document.querySelectorAll(".cfg-ch-box");
            for (var i = 0; i < boxes.length; i++) boxes[i].checked = false;
        });

        document.getElementById("exam-config-form").addEventListener("submit", function (e) {
            e.preventDefault();
            var boxes = document.querySelectorAll(".cfg-ch-box:checked");
            var selectedCh = [];
            for (var i = 0; i < boxes.length; i++) selectedCh.push(Number(boxes[i].value));
            if (!selectedCh.length) {
                setFlash("Wybierz co najmniej jeden rozdział do egzaminu.", "warning");
                renderExamConfig();
                return;
            }
            var pool = [];
            for (var j = 0; j < selectedCh.length; j++) {
                var list = QUESTIONS_BY_CHAPTER[selectedCh[j]] || [];
                for (var k = 0; k < list.length; k++) pool.push(list[k]);
            }
            var reqCount = Number(document.getElementById("cfg-count").value) || 30;
            var count = Math.max(1, Math.min(reqCount, pool.length));
            var timeLimit = Number(document.getElementById("cfg-time").value) || 0;
            var shuffleOpt = document.getElementById("cfg-shuffle-o").checked;

            var chosen = shuffleArray(pool).slice(0, count);
            var scopeLabel;
            if (selectedCh.length === BANK.chapters.length) scopeLabel = "cały materiał";
            else if (selectedCh.length === 1) scopeLabel = "Rozdział " + CHAPTERS_BY_ID[selectedCh[0]].roman;
            else scopeLabel = selectedCh.length + " rozdziałów";

            var title = "Egzamin próbny (" + count + " pyt., " + scopeLabel + ")";
            var sid = createSession("exam", title, chosen, shuffleOpt, timeLimit > 0 ? timeLimit : null);
            navigate("#/sesja/" + sid + "/0");
        });
    }

    function renderSession(sessionId, qIndex) {
        var sess = findSession(sessionId);
        if (!sess) {
            setFlash("Nie znaleziono wskazanej sesji.", "warning");
            navigate("#/");
            return;
        }
        if (sess.finishedAt) {
            navigate("#/wynik/" + sess.id);
            return;
        }

        if (sess.mode === "exam") {
            var remCheck = remainingSeconds(sess);
            if (remCheck !== null && remCheck <= 0) {
                finalizeSession(sess);
                setFlash("Upłynął wyznaczony czas egzaminu. Test został automatycznie sprawdzony.", "warning");
                navigate("#/wynik/" + sess.id);
                return;
            }
        }

        setActiveNav(sess.mode === "exam" ? "exam" : "index");
        var total = sess.questionIds.length;
        qIndex = Math.max(0, Math.min(qIndex || 0, total - 1));
        var qid = sess.questionIds[qIndex];
        var question = QUESTIONS_BY_ID[qid];
        if (!question) {
            navigate("#/");
            return;
        }
        var ch = CHAPTERS_BY_ID[question.chapter];
        var options = orderedOptions(question, sess.optionOrders[qid]);
        var selected = sess.answers[qid] || [];
        var checkedSet = {};
        for (var ci = 0; ci < sess.checked.length; ci++) checkedSet[sess.checked[ci]] = true;
        var isChecked = !!checkedSet[qid];
        var evalRes = isChecked ? scoreQuestion(question, selected) : null;
        var answeredCount = Object.keys(sess.answers).length;
        var doneCount = sess.mode === "exam" ? answeredCount : sess.checked.length;
        var pct = total > 0 ? Math.round((doneCount / total) * 100) : 0;

        setBreadcrumb('<a href="#/">Strona główna</a> &raquo; ' + escapeHtml(sess.title) + " &raquo; Pytanie " + (qIndex + 1) + " z " + total);
        document.title = sess.title + " (" + (qIndex + 1) + "/" + total + ") — Wstęp do prawoznawstwa";

        var html = consumeFlashHtml();

        // Górny pasek postępu sesji
        html += '<div class="panel"><div class="panel-header"><span>' + escapeHtml(sess.title) + "</span>";
        html += '<div style="display:flex;align-items:center;gap:10px;">';
        if (sess.mode === "exam") {
            html += "<span>Zapisano odpowiedzi: <strong>" + answeredCount + " / " + total + "</strong></span>";
            if (sess.timeLimitMinutes) {
                html += '<span id="exam-timer" class="exam-timer">--:--</span>';
            }
        } else {
            html += "<span>Wynik bieżący: <strong>" + sess.score + " / " + sess.checked.length + "</strong> pkt</span>";
        }
        html += "</div></div>";

        html += '<div class="panel-body">';
        html += '<div class="progress-bar"><div class="progress-fill" style="width:' + pct + '%;"></div></div>';
        html += '<div class="progress-text">Postęp sesji: ' + doneCount + " / " + total + " (" + pct + "%) &nbsp;|&nbsp; Pytanie bieżące: <strong>" + (qIndex + 1) + " z " + total + "</strong>";
        if (ch) html += " &nbsp;|&nbsp; Rozdział " + escapeHtml(ch.roman) + ": " + escapeHtml(ch.title);
        html += "</div></div></div>";

        // Siatka pytań
        html += '<div class="panel"><div class="panel-header">';
        if (sess.mode === "exam") {
            html += "<span>Nawigacja po pytaniach (kliknięcie numeru zapisuje bieżące zaznaczenia)</span>";
        } else {
            html += '<span>Pytania w sesji</span><button type="button" class="btn btn-sm" id="btn-finish-study">Zakończ i pokaż podsumowanie</button>';
        }
        html += '</div><div class="panel-body" style="padding:9px 12px;"><div class="q-grid" style="margin-bottom:0;">';

        for (var idx = 0; idx < total; idx++) {
            var itemQid = sess.questionIds[idx];
            var statusCls = "unanswered";
            if (sess.mode === "exam") {
                if (Object.prototype.hasOwnProperty.call(sess.answers, itemQid)) statusCls = "saved";
            } else if (checkedSet[itemQid] && QUESTIONS_BY_ID[itemQid]) {
                var r = scoreQuestion(QUESTIONS_BY_ID[itemQid], sess.answers[itemQid] || []);
                statusCls = r.isCorrect ? "ok" : "bad";
            }
            var curCls = idx === qIndex ? " current" : "";
            html += '<button type="button" class="q-cell ' + statusCls + curCls + ' btn-nav-q" data-idx="' + idx + '">' + (idx + 1) + "</button>";
        }
        html += "</div></div></div>";

        // Karta pytania
        html += '<div class="panel"><div class="panel-header"><span>Pytanie ' + (qIndex + 1) + " z " + total + '</span><span class="muted">ID: ' + escapeHtml(question.id) + "</span></div>";
        html += '<div class="panel-body">';
        html += '<p class="question-text">' + escapeHtml(question.question) + "</p>";

        if (sess.mode === "exam" || !isChecked) {
            html += '<p class="question-hint">' + (
                sess.mode === "exam"
                    ? "Zaznacz wszystkie poprawne odpowiedzi (może być 1, kilka lub wszystkie; pełny punkt tylko za komplet)."
                    : "Zaznacz wszystkie poprawne odpowiedzi i kliknij „Sprawdź odpowiedź”."
            ) + "</p>";
            html += '<div class="option-list">';
            for (var o = 0; o < options.length; o++) {
                var opt = options[o];
                var isSel = selected.indexOf(opt.key) !== -1;
                html += '<label class="option-row">';
                html += '<input type="checkbox" class="q-opt-cb" value="' + escapeHtml(opt.key) + '"' + (isSel ? " checked" : "") + ">";
                html += '<span class="option-key">' + LETTERS[o] + ".</span>";
                html += "<span>" + escapeHtml(opt.text) + "</span>";
                html += "</label>";
            }
            html += "</div>";

            html += '<div class="toolbar"><div>';
            if (qIndex > 0) {
                html += '<button type="button" class="btn" id="btn-prev">&laquo; Poprzednie</button> ';
            }
            if (sess.mode === "exam") {
                if (qIndex + 1 < total) {
                    html += '<button type="button" class="btn btn-primary" id="btn-exam-next">Zapisz i następne &raquo;</button>';
                } else {
                    html += '<button type="button" class="btn" id="btn-exam-save">Zapisz odpowiedź</button>';
                }
            }
            html += "</div><div>";
            if (sess.mode === "exam") {
                html += '<button type="button" class="btn btn-danger" id="btn-exam-finish">Zakończ egzamin i sprawdź &raquo;</button>';
            } else {
                html += '<button type="button" class="btn btn-primary" id="btn-study-check">Sprawdź odpowiedź (0/1 pkt)</button>';
            }
            html += "</div></div>";
        } else {
            // Sprawdzone pytanie w trybie nauki / powtórki
            if (evalRes.isCorrect) {
                html += '<div class="verdict-box verdict-ok">[1 PKT] Odpowiedź w pełni poprawna!</div>';
            } else {
                html += '<div class="verdict-box verdict-bad">[0 PKT] Odpowiedź niepełna lub błędna — do uzyskania 1 pkt wymagane są wszystkie i wyłącznie poprawne odpowiedzi.</div>';
            }

            html += '<div class="option-list">';
            for (var oi = 0; oi < options.length; oi++) {
                var op = options[oi];
                var st = evalRes.optionStates[op.key];
                var rowCls = "option-row opt-" + st.replace(/_/g, "-");
                var wasSel = evalRes.selected.indexOf(op.key) !== -1;
                var tagLabel = "";
                if (st === "correct_selected") tagLabel = "[+] Poprawna";
                else if (st === "wrong_selected") tagLabel = "[-] Błędnie zaznaczona";
                else if (st === "missed") tagLabel = "[!] Pominięta poprawna";

                html += '<div class="' + rowCls + '">';
                html += '<input type="checkbox" disabled' + (wasSel ? " checked" : "") + ">";
                html += '<span class="option-key">' + LETTERS[oi] + ".</span>";
                html += "<span>" + escapeHtml(op.text) + "</span>";
                html += '<span class="opt-tag">' + tagLabel + "</span>";
                html += "</div>";
            }
            html += "</div>";

            if (question.explanation) {
                html += '<div class="explanation-box"><strong>Komentarz (Chauvin, Stawecki, Winczorek):</strong> ' + escapeHtml(question.explanation) + "</div>";
            }

            html += '<div class="toolbar"><div>';
            if (qIndex > 0) {
                html += '<button type="button" class="btn" id="btn-prev">&laquo; Poprzednie</button>';
            }
            html += "</div><div>";
            if (qIndex + 1 < total) {
                html += '<button type="button" class="btn btn-primary" id="btn-study-next">Następne pytanie &raquo;</button> ';
            }
            if (sess.checked.length >= total || qIndex + 1 === total) {
                html += '<button type="button" class="btn ' + (qIndex + 1 === total ? "btn-primary" : "") + '" id="btn-finish-bottom">Podsumowanie sesji &raquo;</button>';
            }
            html += "</div></div>";
        }

        html += "</div></div>";
        document.getElementById("app-root").innerHTML = html;

        function readCheckedKeys() {
            var cbs = document.querySelectorAll(".q-opt-cb:checked");
            var keys = [];
            for (var i = 0; i < cbs.length; i++) keys.push(cbs[i].value);
            return keys.sort();
        }

        function saveCurrentExamAnswer() {
            sess.answers[qid] = readCheckedKeys();
            saveState();
        }

        // Zdarzenia nawigacji siatki
        var navBtns = document.querySelectorAll(".btn-nav-q");
        for (var nb = 0; nb < navBtns.length; nb++) {
            navBtns[nb].addEventListener("click", function () {
                var target = Number(this.getAttribute("data-idx"));
                if (sess.mode === "exam") saveCurrentExamAnswer();
                navigate("#/sesja/" + sess.id + "/" + target);
            });
        }

        var btnPrev = document.getElementById("btn-prev");
        if (btnPrev) {
            btnPrev.addEventListener("click", function () {
                if (sess.mode === "exam") saveCurrentExamAnswer();
                navigate("#/sesja/" + sess.id + "/" + Math.max(0, qIndex - 1));
            });
        }

        if (sess.mode === "exam") {
            var btnExamNext = document.getElementById("btn-exam-next");
            if (btnExamNext) {
                btnExamNext.addEventListener("click", function () {
                    saveCurrentExamAnswer();
                    navigate("#/sesja/" + sess.id + "/" + Math.min(total - 1, qIndex + 1));
                });
            }
            var btnExamSave = document.getElementById("btn-exam-save");
            if (btnExamSave) {
                btnExamSave.addEventListener("click", function () {
                    saveCurrentExamAnswer();
                    renderSession(sess.id, qIndex);
                });
            }
            var btnExamFinish = document.getElementById("btn-exam-finish");
            if (btnExamFinish) {
                btnExamFinish.addEventListener("click", function () {
                    saveCurrentExamAnswer();
                    if (!window.confirm("Czy na pewno zakończyć egzamin i przejść do sprawdzenia wyników?")) return;
                    finalizeSession(sess);
                    navigate("#/wynik/" + sess.id);
                });
            }

            // Zegar egzaminacyjny
            if (sess.timeLimitMinutes) {
                var timerEl = document.getElementById("exam-timer");
                function tickTimer() {
                    var rem = remainingSeconds(sess);
                    if (rem === null) return;
                    if (rem <= 0) {
                        clearTimer();
                        saveCurrentExamAnswer();
                        finalizeSession(sess);
                        setFlash("Upłynął wyznaczony czas egzaminu. Test został automatycznie sprawdzony.", "warning");
                        navigate("#/wynik/" + sess.id);
                        return;
                    }
                    var m = Math.floor(rem / 60);
                    var s = rem % 60;
                    if (timerEl) {
                        timerEl.textContent = "Pozostały czas: " + (m < 10 ? "0" : "") + m + ":" + (s < 10 ? "0" : "") + s;
                        if (rem <= 180) timerEl.classList.add("urgent");
                    }
                }
                tickTimer();
                timerInterval = setInterval(tickTimer, 1000);
            }
        } else {
            var btnCheck = document.getElementById("btn-study-check");
            if (btnCheck) {
                btnCheck.addEventListener("click", function () {
                    var chosenKeys = readCheckedKeys();
                    var res = scoreQuestion(question, chosenKeys);
                    sess.answers[qid] = res.selected;
                    if (!checkedSet[qid]) {
                        sess.checked.push(qid);
                        sess.score += res.points;
                        recordAttempt(question, res.isCorrect);
                    }
                    saveState();
                    renderSession(sess.id, qIndex);
                });
            }
            var btnNext = document.getElementById("btn-study-next");
            if (btnNext) {
                btnNext.addEventListener("click", function () {
                    navigate("#/sesja/" + sess.id + "/" + Math.min(total - 1, qIndex + 1));
                });
            }
            var finishHandler = function () {
                finalizeSession(sess);
                navigate("#/wynik/" + sess.id);
            };
            var btnFinTop = document.getElementById("btn-finish-study");
            if (btnFinTop) btnFinTop.addEventListener("click", finishHandler);
            var btnFinBot = document.getElementById("btn-finish-bottom");
            if (btnFinBot) btnFinBot.addEventListener("click", finishHandler);
        }
    }

    function renderResult(sessionId) {
        var sess = findSession(sessionId);
        if (!sess) {
            setFlash("Nie znaleziono protokołu dla wskazanej sesji.", "warning");
            navigate("#/");
            return;
        }
        if (!sess.finishedAt) finalizeSession(sess);

        setActiveNav(sess.mode === "exam" ? "exam" : "stats");
        setBreadcrumb('<a href="#/">Strona główna</a> &raquo; Protokół wyniku (' + escapeHtml(sess.title) + ")");
        document.title = "Protokół: " + sess.title + " — Wstęp do prawoznawstwa";

        var items = [];
        var wrongCount = 0;
        for (var i = 0; i < sess.questionIds.length; i++) {
            var qid = sess.questionIds[i];
            var q = QUESTIONS_BY_ID[qid];
            if (!q) continue;
            var res = scoreQuestion(q, sess.answers[qid] || []);
            if (!res.isCorrect) wrongCount++;
            items.push({
                num: i + 1,
                question: q,
                chapter: CHAPTERS_BY_ID[q.chapter],
                options: orderedOptions(q, sess.optionOrders[qid]),
                evalRes: res
            });
        }

        var pct = sess.total > 0 ? Math.round((sess.score / sess.total) * 1000) / 10 : 0;
        var g = computeUwGrade(sess.score, sess.total);

        var html = consumeFlashHtml();
        html += "<h2>Protokół z sesji: " + escapeHtml(sess.title) + "</h2>";

        html += '<div class="summary-grid">';
        html += '<div class="summary-box"><span class="big">' + sess.score + " / " + sess.total + '</span><span class="lbl">Uzyskane punkty (0/1)</span></div>';
        html += '<div class="summary-box"><span class="big">' + pct + '%</span><span class="lbl">Wynik procentowy</span></div>';
        html += '<div class="summary-box"><span class="big">' + escapeHtml(g.grade) + '</span><span class="lbl">Ocena orientacyjna (' + escapeHtml(g.label) + ")</span></div>";
        html += '<div class="summary-box"><span class="big">' + wrongCount + '</span><span class="lbl">Pytań z wynikiem 0 pkt</span></div>';
        html += "</div>";

        html += '<div class="panel"><div class="panel-body" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">';
        html += '<div class="muted" style="font-size:11.5px;">Rozpoczęto: <strong>' + escapeHtml(sess.startedAt) + "</strong> &nbsp;|&nbsp; Zakończono: <strong>" + escapeHtml(sess.finishedAt) + "</strong></div>";
        html += "<div>";
        if (wrongCount > 0) {
            html += '<button type="button" class="btn btn-danger" id="btn-repeat-wrong">Powtórz tylko błędne z tej sesji (' + wrongCount + ")</button> ";
        }
        html += '<a href="#/egzamin" class="btn">Nowy egzamin</a> ';
        html += '<a href="#/" class="btn btn-primary">Spis działów</a>';
        html += "</div></div></div>";

        html += '<div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:8px;">';
        html += '<h3 style="margin:0;">Szczegółowe sprawdzenie odpowiedzi</h3>';
        if (wrongCount > 0) {
            html += "<div>";
            html += '<button type="button" class="btn btn-sm ' + (resultFilterMode === "all" ? "btn-primary" : "") + '" id="btn-flt-all">Wszystkie (' + items.length + ")</button> ";
            html += '<button type="button" class="btn btn-sm ' + (resultFilterMode === "wrong" ? "btn-primary" : "") + '" id="btn-flt-wrong">Tylko błędne (' + wrongCount + ")</button>";
            html += "</div>";
        }
        html += "</div>";

        html += '<p class="muted" style="margin-top:0;">Legenda: <span class="tag tag-ok">[+] Poprawnie zaznaczona</span> <span class="tag tag-bad">[-] Błędnie zaznaczona</span> <span class="tag tag-warn">[!] Pominięta poprawna</span></p>';

        for (var j = 0; j < items.length; j++) {
            var it = items[j];
            if (resultFilterMode === "wrong" && it.evalRes.isCorrect) continue;

            html += '<div class="panel"><div class="panel-header"><span>Pytanie ' + it.num;
            if (it.chapter) html += ' &mdash; <span class="muted">Rozdział ' + escapeHtml(it.chapter.roman) + ": " + escapeHtml(it.chapter.title) + "</span>";
            html += "</span><span>";
            html += it.evalRes.isCorrect ? '<span class="tag tag-ok">1 pkt (POPRAWNA)</span>' : '<span class="tag tag-bad">0 pkt (BŁĘDNA)</span>';
            html += "</span></div><div class=\"panel-body\">";
            html += '<p class="question-text" style="font-size:13px;">' + escapeHtml(it.question.question) + "</p>";
            html += '<div class="option-list" style="margin-bottom:10px;">';
            for (var k = 0; k < it.options.length; k++) {
                var opt = it.options[k];
                var st = it.evalRes.optionStates[opt.key];
                var wasSel = it.evalRes.selected.indexOf(opt.key) !== -1;
                var lbl = "";
                if (st === "correct_selected") lbl = "[+] Poprawna";
                else if (st === "wrong_selected") lbl = "[-] Błędnie zaznaczona";
                else if (st === "missed") lbl = "[!] Pominięta poprawna";

                html += '<div class="option-row opt-' + st.replace(/_/g, "-") + '">';
                html += '<input type="checkbox" disabled' + (wasSel ? " checked" : "") + ">";
                html += '<span class="option-key">' + LETTERS[k] + ".</span>";
                html += "<span>" + escapeHtml(opt.text) + "</span>";
                html += '<span class="opt-tag">' + lbl + "</span>";
                html += "</div>";
            }
            html += "</div>";
            if (it.question.explanation) {
                html += '<div class="explanation-box" style="margin-bottom:0;"><strong>Komentarz:</strong> ' + escapeHtml(it.question.explanation) + "</div>";
            }
            html += "</div></div>";
        }

        document.getElementById("app-root").innerHTML = html;

        var btnRep = document.getElementById("btn-repeat-wrong");
        if (btnRep) {
            btnRep.addEventListener("click", function () { startMistakes(null, sess.id); });
        }
        var btnFltAll = document.getElementById("btn-flt-all");
        if (btnFltAll) {
            btnFltAll.addEventListener("click", function () { resultFilterMode = "all"; renderResult(sess.id); });
        }
        var btnFltWrong = document.getElementById("btn-flt-wrong");
        if (btnFltWrong) {
            btnFltWrong.addEventListener("click", function () { resultFilterMode = "wrong"; renderResult(sess.id); });
        }
    }

    function renderStats() {
        setActiveNav("stats");
        setBreadcrumb('<a href="#/">Strona główna</a> &raquo; Statystyki i pytania błędne');
        document.title = "Statystyki i błędy — Wstęp do prawoznawstwa";

        var totalAttempts = 0;
        var totalCorrect = 0;
        for (var chKey in state.chapterStats) {
            totalAttempts += state.chapterStats[chKey].attempts || 0;
            totalCorrect += state.chapterStats[chKey].correct || 0;
        }
        var overallAcc = totalAttempts > 0 ? (Math.round((totalCorrect / totalAttempts) * 1000) / 10) + "%" : "—";

        var wrongQuestions = [];
        for (var i = 0; i < BANK.questions.length; i++) {
            var q = BANK.questions[i];
            if (state.latest[q.id] === 0) wrongQuestions.push(q);
        }

        var html = consumeFlashHtml();
        html += "<h2>Statystyki nauki i historia podejść</h2>";

        html += '<div class="summary-grid">';
        html += '<div class="summary-box"><span class="big">' + countMastered() + " / " + BANK.questions.length + '</span><span class="lbl">Opanowanych pytań</span></div>';
        html += '<div class="summary-box"><span class="big">' + wrongQuestions.length + '</span><span class="lbl">Pytań do powtórki (0 pkt)</span></div>';
        html += '<div class="summary-box"><span class="big">' + totalAttempts + '</span><span class="lbl">Wszystkich odpowiedzi</span></div>';
        html += '<div class="summary-box"><span class="big">' + overallAcc + '</span><span class="lbl">Skuteczność łączna (0/1)</span></div>';
        html += "</div>";

        if (wrongQuestions.length > 0) {
            html += '<div class="panel"><div class="panel-header"><span>Pytania wymagające powtórki (' + wrongQuestions.length + ")</span>";
            html += '<button type="button" class="btn btn-danger btn-sm" id="btn-stats-mistakes">Powtórz wszystkie błędne &raquo;</button></div>';
            html += '<div class="panel-body" style="padding:0;"><table class="classic-table" style="margin:0;border:none;"><thead><tr>';
            html += '<th style="width:90px;" class="text-center">Rozdział</th><th>Treść pytania</th><th style="width:90px;" class="text-center">ID</th>';
            html += "</tr></thead><tbody>";
            for (var w = 0; w < wrongQuestions.length; w++) {
                var wq = wrongQuestions[w];
                var wch = CHAPTERS_BY_ID[wq.chapter];
                html += '<tr><td class="text-center"><a href="#/dzial/' + wch.id + '">Rozdz. ' + escapeHtml(wch.roman) + "</a></td>";
                html += "<td>" + escapeHtml(wq.question) + "</td>";
                html += '<td class="text-center muted">' + escapeHtml(wq.id) + "</td></tr>";
            }
            html += "</tbody></table></div></div>";
        }

        html += "<h3>Skuteczność w poszczególnych rozdziałach</h3>";
        html += '<table class="classic-table"><thead><tr>';
        html += '<th style="width:75px;" class="text-center">Rozdz.</th><th>Tytuł rozdziału</th>';
        html += '<th style="width:95px;" class="text-center">Opanowane</th>';
        html += '<th style="width:90px;" class="text-center">Błędne</th>';
        html += '<th style="width:85px;" class="text-center">Podejść</th>';
        html += '<th style="width:100px;" class="text-center">Skuteczność</th>';
        html += "</tr></thead><tbody>";

        for (var c = 0; c < BANK.chapters.length; c++) {
            var ch = BANK.chapters[c];
            var qs = QUESTIONS_BY_CHAPTER[ch.id] || [];
            var mastered = 0;
            var wrong = 0;
            for (var qi = 0; qi < qs.length; qi++) {
                if (state.latest[qs[qi].id] === 1) mastered++;
                else if (state.latest[qs[qi].id] === 0) wrong++;
            }
            var st = state.chapterStats[String(ch.id)] || { attempts: 0, correct: 0 };
            var acc = st.attempts > 0 ? Math.round((st.correct / st.attempts) * 100) + "%" : '<span class="muted">—</span>';

            html += "<tr>";
            html += '<td class="text-center"><strong>' + escapeHtml(ch.roman) + "</strong></td>";
            html += '<td><a href="#/dzial/' + ch.id + '">' + escapeHtml(ch.title) + "</a></td>";
            html += '<td class="text-center">' + mastered + " / " + qs.length + "</td>";
            html += '<td class="text-center">' + (wrong > 0 ? '<span class="tag tag-bad">' + wrong + "</span>" : "0") + "</td>";
            html += '<td class="text-center">' + st.attempts + "</td>";
            html += '<td class="text-center">' + (st.attempts > 0 ? "<strong>" + acc + "</strong>" : acc) + "</td>";
            html += "</tr>";
        }
        html += "</tbody></table>";

        html += "<h3>Historia sesji i egzaminów próbnych</h3>";
        if (state.sessions.length > 0) {
            html += '<table class="classic-table"><thead><tr>';
            html += '<th style="width:155px;">Data</th><th style="width:90px;" class="text-center">Tryb</th><th>Opis sesji</th>';
            html += '<th style="width:110px;" class="text-center">Wynik</th><th style="width:110px;" class="text-center">Akcja</th>';
            html += "</tr></thead><tbody>";
            for (var s = 0; s < state.sessions.length; s++) {
                var sess = state.sessions[s];
                var modeTag = sess.mode === "exam"
                    ? '<span class="tag">Egzamin</span>'
                    : (sess.mode === "mistakes" ? '<span class="tag tag-bad">Powtórka</span>' : '<span class="tag tag-ok">Nauka</span>');
                html += "<tr>";
                html += "<td>" + escapeHtml(sess.startedAt) + "</td>";
                html += '<td class="text-center">' + modeTag + "</td>";
                html += "<td>" + escapeHtml(sess.title) + "</td>";
                html += '<td class="text-center">' + (sess.finishedAt ? ("<strong>" + sess.score + " / " + sess.total + "</strong>") : '<span class="muted">w trakcie</span>') + "</td>";
                html += '<td class="text-center">' + (sess.finishedAt ? '<a href="#/wynik/' + sess.id + '" class="btn btn-sm">Protokół</a>' : '<a href="#/sesja/' + sess.id + '/0" class="btn btn-primary btn-sm">Kontynuuj</a>') + "</td>";
                html += "</tr>";
            }
            html += "</tbody></table>";
        } else {
            html += '<p class="muted">Nie masz jeszcze żadnych zapisanych sesji. Wybierz rozdział na stronie głównej, aby zacząć naukę.</p>';
        }

        document.getElementById("app-root").innerHTML = html;

        var btnMis = document.getElementById("btn-stats-mistakes");
        if (btnMis) btnMis.addEventListener("click", function () { startMistakes(null, null); });
    }

    function renderBackup() {
        setActiveNav("backup");
        setBreadcrumb('<a href="#/">Strona główna</a> &raquo; Kopia zapasowa i zerowanie postępów');
        document.title = "Kopia postępu — Wstęp do prawoznawstwa";

        var html = consumeFlashHtml();
        html += "<h2>Zapisywanie i przenoszenie postępów</h2>";

        html += '<div class="panel"><div class="panel-header"><span>Kopia zapasowa (plik JSON)</span></div><div class="panel-body">';
        html += '<p style="margin-top:0;">Wszystkie Twoje wyniki, statystyki i lista błędnych pytań zapisują się automatycznie lokalnie w tej przeglądarce (bez konta i bez wysyłania danych na serwer). Jeśli chcesz przenieść postęp na telefon lub inny komputer, pobierz plik kopii i wczytaj go na drugim urządzeniu.</p>';
        html += '<div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;">';
        html += '<button type="button" class="btn btn-primary" id="btn-export-file">Pobierz kopię postępu (.json)</button>';
        html += '<label class="btn" style="margin:0;">Wczytaj kopię z pliku (.json)<input type="file" id="input-import-file" accept=".json,application/json" style="display:none;"></label>';
        html += "</div></div></div>";

        html += '<div class="panel"><div class="panel-header"><span>Zerowanie statystyk</span></div><div class="panel-body">';
        html += '<p style="margin-top:0;">Chcesz przerobić cały podręcznik od zera? Możesz wyczyścić wszystkie zapisane podejścia i historię egzaminów w tej przeglądarce.</p>';
        html += '<button type="button" class="btn btn-danger" id="btn-reset-progress">Wyzeruj moje statystyki</button>';
        html += "</div></div>";

        document.getElementById("app-root").innerHTML = html;

        document.getElementById("btn-export-file").addEventListener("click", function () {
            var blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json;charset=utf-8" });
            var url = URL.createObjectURL(blob);
            var a = document.createElement("a");
            a.href = url;
            a.download = "postep-wdp.json";
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
        });

        document.getElementById("input-import-file").addEventListener("change", function (ev) {
            var file = ev.target.files && ev.target.files[0];
            if (!file) return;
            var reader = new FileReader();
            reader.onload = function () {
                try {
                    var parsed = JSON.parse(String(reader.result));
                    if (!parsed || typeof parsed !== "object" || typeof parsed.latest !== "object") {
                        throw new Error("invalid");
                    }
                    state = {
                        version: 1,
                        nextSessionId: Number(parsed.nextSessionId) || 1,
                        latest: parsed.latest || {},
                        chapterStats: parsed.chapterStats || {},
                        sessions: Array.isArray(parsed.sessions) ? parsed.sessions : []
                    };
                    saveState();
                    setFlash("Kopia postępu została pomyślnie wczytana.", "success");
                    renderBackup();
                } catch (err) {
                    setFlash("Nie udało się odczytać pliku — wybierz poprawny plik kopii postępu (.json).", "warning");
                    renderBackup();
                }
            };
            reader.readAsText(file, "utf-8");
        });

        document.getElementById("btn-reset-progress").addEventListener("click", function () {
            if (!window.confirm("Czy na pewno wyzerować wszystkie Twoje statystyki i historię sesji? Tej operacji nie można cofnąć.")) return;
            state = defaultState();
            saveState();
            setFlash("Wszystkie statystyki i historia podejść zostały wyzerowane.", "info");
            renderBackup();
        });
    }

    function renderAbout() {
        setActiveNav("about");
        setBreadcrumb('<a href="#/">Strona główna</a> &raquo; Zasady');
        document.title = "Zasady — Wstęp do prawoznawstwa";

        var html = consumeFlashHtml();
        html += "<h2>Zasady działania</h2>";
        html += '<div class="panel"><div class="panel-header"><span>Podręcznik i punktacja</span></div><div class="panel-body">';
        html += '<ul style="margin-top:0;margin-bottom:0;">';
        html += "<li><strong>Podstawa merytoryczna:</strong> " + escapeHtml(BANK.textbook) + " (" + BANK.chapters.length + " rozdziałów, " + BANK.questions.length + " pytań, program egzaminu na WPiA UW).</li>";
        html += "<li><strong>Typ pytań:</strong> wyłącznie pytania zamknięte wielokrotnego wyboru.</li>";
        html += "<li><strong>Punktacja 0/1 („wszystko albo nic”):</strong> 1 punkt przyznawany jest wyłącznie wtedy, gdy zaznaczono <em>wszystkie</em> poprawne odpowiedzi i <em>żadnej</em> błędnej. Brak choćby jednej poprawnej lub zaznaczenie nadmiarowej daje 0 pkt.</li>";
        html += "<li><strong>Powtórka błędów:</strong> każde pytanie, w którym w ostatnim podejściu uzyskano 0 pkt, trafia automatycznie na listę do powtórki aż do momentu poprawnego rozwiązania (1 pkt).</li>";
        html += "</ul></div></div>";

        document.getElementById("app-root").innerHTML = html;
    }

    // --- Router hash-based (działa na GitHub Pages bez konfiguracji serwera) ---
    function renderRoute() {
        clearTimer();
        var hash = window.location.hash || "#/";
        if (hash.charAt(0) === "#") hash = hash.slice(1);
        if (!hash || hash === "/") {
            renderIndex();
            return;
        }
        var parts = hash.replace(/^\/+/, "").split("/");
        if (parts[0] === "dzial" && parts[1]) {
            renderChapter(Number(parts[1]));
        } else if (parts[0] === "egzamin") {
            renderExamConfig();
        } else if (parts[0] === "sesja" && parts[1]) {
            renderSession(Number(parts[1]), Number(parts[2] || 0));
        } else if (parts[0] === "wynik" && parts[1]) {
            resultFilterMode = "all";
            renderResult(Number(parts[1]));
        } else if (parts[0] === "statystyki") {
            renderStats();
        } else if (parts[0] === "kopia") {
            renderBackup();
        } else if (parts[0] === "o-aplikacji") {
            renderAbout();
        } else {
            renderIndex();
        }
        window.scrollTo(0, 0);
    }

    function initWithBank(bank) {
        BANK = bank;
        CHAPTERS_BY_ID = {};
        QUESTIONS_BY_ID = {};
        QUESTIONS_BY_CHAPTER = {};

        for (var c = 0; c < BANK.chapters.length; c++) {
            var ch = BANK.chapters[c];
            CHAPTERS_BY_ID[ch.id] = ch;
            QUESTIONS_BY_CHAPTER[ch.id] = [];
        }
        for (var q = 0; q < BANK.questions.length; q++) {
            var item = BANK.questions[q];
            QUESTIONS_BY_ID[item.id] = item;
            if (!QUESTIONS_BY_CHAPTER[item.chapter]) QUESTIONS_BY_CHAPTER[item.chapter] = [];
            QUESTIONS_BY_CHAPTER[item.chapter].push(item);
        }

        updateNavBadge();
        window.addEventListener("hashchange", renderRoute);
        renderRoute();
    }

    function bootstrap() {
        if (window.WDP_BANK) {
            initWithBank(window.WDP_BANK);
            return;
        }
        fetch("data/bank.json")
            .then(function (r) { return r.json(); })
            .then(initWithBank)
            .catch(function () {
                document.getElementById("app-root").innerHTML =
                    '<div class="flash flash-warning">Nie udało się wczytać bazy pytań. Uruchom <code>python3 scripts/build_static.py</code>.</div>';
            });
    }

    bootstrap();
})();
