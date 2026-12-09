/* 資格タブ: 試験の選択、分野別練習、模試、復習。画面の部品は design/cert-tab の案（css/style.css）。
   UI の小道具は app.js が window.UI で公開する。記録は Store.state.cert（生成AIクイズの記録とは別）。 */
(function () {
  "use strict";
  var L = window.Logic, Store = window.Store, D = window.CERT_DATA;
  var MOCK_KEY = "genai-quiz-mock"; // 途中の模試。端末が画面を閉じても再開できるように、解くたびに保存する
  var PRACTICE_N = 12, WEAK_UNDER = 60;
  var LOOK = {
    "ccao-f": { short: "Associate", name: "Claude Certified Associate", accent: "var(--accent-associate)" },
    "ccdv-f": { short: "Developer", name: "Claude Certified Developer", accent: "var(--accent-developer)" },
    "ccar-f": { short: "Architect 基礎", name: "Claude Certified Architect 基礎", accent: "var(--accent-architect-f)" },
    "ccar-p": { short: "Architect 上級", name: "Claude Certified Architect 上級", accent: "var(--accent-architect-p)" },
  };
  var examById = {}; D.exams.forEach(function (e) { examById[e.id] = e; });
  var qById = {}; D.questions.forEach(function (q) { qById[q.id] = q; });

  var sess = null, result = null, timer = null;

  function h() { return window.UI.h.apply(null, arguments); }
  function today() { return L.dateStr(new Date()); }
  function PLAY(size) { return window.UI.svgEl('<polygon points="6,4 20,12 6,20" fill="currentColor"/>', "ico" + size, "0 0 24 24", ""); }

  /* ---------- 記録の集計 ---------- */
  function pool(examId, domain) {
    return D.questions.filter(function (q) { return q.exam === examId && (domain == null || q.domain === domain); });
  }
  function rate(examId, domain) {
    var n = 0, ok = 0;
    Store.state.cert.answers.forEach(function (a) {
      var q = qById[a.qid];
      if (!q || q.exam !== examId || (domain != null && q.domain !== domain)) return;
      n++; if (a.correct) ok++;
    });
    return n ? ok / n * 100 : null;
  }
  function pct(v) { return v == null ? "—" : v.toFixed(1) + "%"; }
  function due(examId) {
    return L.dueReviews(Store.state.cert.reviews, today()).filter(function (r) { return qById[r.qid] && qById[r.qid].exam === examId; });
  }
  function lastSeen() {
    var m = {};
    Store.state.cert.answers.forEach(function (a) { m[a.qid] = Math.max(m[a.qid] || 0, a.ts); });
    return m;
  }
  function mockSize(exam) { return Math.min(exam.questions, pool(exam.id).length); }

  /* ---------- 部品 ---------- */
  // 問題データの `コード` を code 要素にする。中身は文字として入れるので、HTML は解釈されない
  function rich(text) {
    // !`コマンド` は Claude Code の構文で、バッククォートも本文の一部なので残す
    return text.split(/(!?`[^`]+`)/).map(function (t, i) { return i % 2 ? h("code", { text: t.charAt(0) === "!" ? t : t.slice(1, -1) }) : t; });
  }
  function page(main, nav) {
    window.UI.mount(main.filter(Boolean), { nav: nav ? "cert" : null, side: h("span", { class: "schedule-tag", text: "2027年1〜2月受験予定" }) });
  }
  function pageHead(title, sub) {
    return h("div", { class: "page-head" }, [h("h1", { class: "page-title", text: title }), h("span", { class: "page-sub", text: sub })]);
  }
  function bar(value, color) {
    return h("div", { class: "bar-track" }, h("div", { class: "bar-fill", style: "width:" + (value || 0) + "%;background:" + (color || "var(--ink)") }));
  }
  function specs(items) {
    return h("div", { class: "hero-specs" }, items.map(function (s) {
      return h("div", { class: "spec-item" }, [h("span", { class: "spec-label", text: s[0] }), h("span", { class: "spec-value", text: s[1] })]);
    }));
  }
  function progress(label, value, color) {
    return h("div", { class: "hero-progress" }, [
      h("div", { class: "hero-progress-head" }, [h("span", { class: "hero-progress-label", text: label }), h("span", { class: "hero-progress-value", text: pct(value) })]),
      bar(value, color),
    ]);
  }
  function section(title, meta, kids) {
    return h("section", { class: "section-block", "aria-label": title }, [
      h("div", { class: "section-head" }, [h("h2", { class: "section-title", text: title }), meta ? h("span", { class: "section-meta", text: meta }) : null]),
      h("div", { class: "domain-list" }, kids),
    ]);
  }
  function domainBody(title, left, right, value, weak) {
    return h("div", { class: "domain-main" }, [
      h("div", { class: "domain-title", text: title }),
      h("div", { class: "domain-stats" }, [h("span", { class: "domain-weight", text: left }), h("span", { class: "domain-acc" + (weak ? " domain-acc-weak" : ""), text: right })]),
      bar(value),
    ]);
  }
  function cta(label, onclick, attrs) {
    return h("button", Object.assign({ class: "mock-cta", type: "button", onclick: onclick }, attrs), label);
  }

  /* ---------- 資格のホーム ---------- */
  function selected() { var id = Store.state.settings.certExam; return examById[id] ? id : D.exams[0].id; }
  function select(id) { Store.state.settings.certExam = id; Store.saveSettings(); viewHome(); var t = document.querySelector('.exam-chip[aria-selected="true"]'); if (t) t.focus({ preventScroll: true }); }

  function viewHome() {
    var id = selected(), exam = examById[id], look = LOOK[id];
    var ready = pool(id).length > 0, acc = rate(id), reviews = due(id).length;
    var saved = loadMock();

    var chips = h("section", { class: "exam-grid", role: "tablist", "aria-label": "Claude認定試験の選択" }, D.exams.map(function (e) {
      return h("button", { class: "exam-chip", type: "button", role: "tab", "aria-selected": e.id === id ? "true" : "false", style: "--chip-accent:" + LOOK[e.id].accent, onclick: function () { select(e.id); } }, [
        h("div", { class: "exam-chip-top" }, [h("span", { class: "exam-chip-code", text: e.code }), h("span", { class: "exam-chip-dot", "aria-hidden": "true" })]),
        h("span", { class: "exam-chip-name", text: LOOK[e.id].short }),
        h("div", { class: "exam-chip-foot" }, pool(e.id).length ? h("span", { class: "exam-chip-score", text: pct(rate(e.id)) }) : h("span", { class: "status-pill", text: "準備中" })),
      ]);
    }));

    var size = mockSize(exam), label = "問題は準備中です", onMock = null;
    if (saved && saved.exam === id) {
      var left = Math.ceil((saved.endsAt - Date.now()) / 60000);
      label = left > 0 ? "模擬試験を再開する（残り" + left + "分）" : "時間切れの模擬試験を採点する";
      onMock = function () { resumeMock(saved); };
    } else if (ready) {
      label = "模擬試験を始める（" + size + "問・" + exam.minutes + "分）";
      onMock = function () { askMock(exam, saved); };
    }
    var hero = h("section", { class: "hero-card" }, [
      h("div", { class: "hero-top" }, [
        h("div", { class: "hero-title-group" }, [h("h2", { class: "hero-code", text: exam.code }), h("span", { class: "hero-name", text: look.name })]),
        ready ? h("button", { class: "review-badge", type: "button", text: "復習 " + reviews + "問", disabled: reviews ? null : true, onclick: function () { startReview(id); } })
          : h("span", { class: "status-pill", text: "問題準備中" }),
      ]),
      specs([["出題数", exam.questions + "問"], ["制限時間", exam.minutes + "分"], ["合格基準", exam.pass_score + "/1000"]]),
      progress("現在の正答率", acc, look.accent),
      cta([PLAY(16), h("span", { text: label })], onMock, { disabled: onMock ? null : true }),
    ]);

    var rows = !ready
      ? [h("div", { class: "empty-card" }, h("span", { class: "empty-text", text: exam.code + " の分野別問題は現在準備中です。公開までお待ちください。" }))]
      : exam.domains.map(function (d) {
        var n = pool(id, d.domain).length, a = rate(id, d.domain);
        return h("div", { class: "domain-row", onclick: n ? function () { startPractice(id, d.domain); } : null }, [
          domainBody(d.ja, "配点 " + d.weight + "%", n ? "正答率 " + pct(a) : "準備中", a, a != null && a < WEAK_UNDER),
          h("button", { class: "play-btn", type: "button", "aria-label": d.ja + "を練習する", disabled: n ? null : true }, PLAY(12)),
        ]);
      });

    page([pageHead("資格", "Claude 認定試験"), chips, hero, section("分野別練習", "配点と正答率", rows)], true);
  }

  /* ---------- 出題を始める ---------- */
  function item(q) { return { q: q, perm: L.shuffle(q.choices.map(function (_, i) { return i; })), picked: [] }; }
  function begin(s) {
    if (!s.items.length) { window.UI.toast("出題できる問題がありません"); return; }
    sess = s;
    history.pushState({ quiz: true }, "", "#/cert-quiz");
    if (s.kind === "mock") { saveMock(); timer = setInterval(tick, 1000); }
    viewQuestion();
  }
  function startPractice(examId, domain) {
    var d = examById[examId].domains.filter(function (x) { return x.domain === domain; })[0];
    begin({ kind: "practice", exam: examId, domain: domain, title: d.ja, idx: 0, startedAt: Date.now(),
      items: L.certPick(pool(examId, domain), PRACTICE_N, lastSeen()).map(item) });
  }
  function startReview(examId) {
    begin({ kind: "review", exam: examId, title: "復習", idx: 0, startedAt: Date.now(),
      items: L.shuffle(due(examId).slice(0, PRACTICE_N)).map(function (r) { return item(qById[r.qid]); }) });
  }
  function askMock(exam, saved) {
    if (!saved) return startMock(exam);
    window.UI.ask(examById[saved.exam].code + " の模擬試験が途中です。捨てて " + exam.code + " を始めますか？", "捨てて始める", "キャンセル", true)
      .then(function (ok) { if (ok) startMock(exam); });
  }
  function startMock(exam) {
    var avail = {}; exam.domains.forEach(function (d) { avail[d.domain] = pool(exam.id, d.domain).length; });
    var share = L.certAllocate(mockSize(exam), exam.domains, avail), seen = lastSeen(), qs = [];
    exam.domains.forEach(function (d) { qs = qs.concat(L.certPick(pool(exam.id, d.domain), share[d.domain], seen)); });
    var now = Date.now();
    begin({ kind: "mock", exam: exam.id, title: "模擬試験", idx: 0, startedAt: now, endsAt: now + exam.minutes * 60000, items: L.shuffle(qs).map(item) });
  }

  /* ---------- 途中の模試の保存 ---------- */
  function saveMock() {
    try {
      localStorage.setItem(MOCK_KEY, JSON.stringify({ exam: sess.exam, idx: sess.idx, startedAt: sess.startedAt, endsAt: sess.endsAt,
        items: sess.items.map(function (it) { return { id: it.q.id, perm: it.perm, picked: it.picked }; }) }));
    } catch (e) { /* 保存できなくても、解き続けられる */ }
  }
  function loadMock() {
    try {
      var m = JSON.parse(localStorage.getItem(MOCK_KEY));
      if (!m || !examById[m.exam]) return null;
      // 問題データが更新されて、無くなった・選択肢の数が変わった問題は外す
      m.items = m.items.filter(function (x) { return qById[x.id] && qById[x.id].choices.length === x.perm.length; });
      return m.items.length ? m : null;
    } catch (e) { return null; }
  }
  function clearMock() { try { localStorage.removeItem(MOCK_KEY); } catch (e) { /* 何もしない */ } }
  function resumeMock(m) {
    var s = { kind: "mock", exam: m.exam, title: "模擬試験", idx: Math.min(m.idx, m.items.length - 1), startedAt: m.startedAt, endsAt: m.endsAt,
      items: m.items.map(function (x) { return { q: qById[x.id], perm: x.perm, picked: x.picked }; }) };
    if (Date.now() >= s.endsAt) { sess = s; history.pushState({ quiz: true }, "", "#/cert-quiz"); finish(); }
    else begin(s);
  }

  /* ---------- 出題 ---------- */
  function clock() {
    var s = Math.max(0, Math.ceil((sess.endsAt - Date.now()) / 1000)), m = Math.floor(s / 60);
    return "残り " + m + ":" + (s % 60 < 10 ? "0" : "") + (s % 60);
  }
  function tick() {
    if (!sess || sess.kind !== "mock") return;
    if (Date.now() >= sess.endsAt) {
      var m = document.querySelector(".modal"); if (m) m.remove();
      window.UI.toast("時間になりました。採点します");
      return finish();
    }
    var el = document.getElementById("cert-clock"); if (el) el.textContent = clock();
  }

  function questionTop() {
    var mock = sess.kind === "mock", n = sess.items.length;
    var done = mock ? sess.items.filter(complete).length : sess.idx + (sess.items[sess.idx].answered ? 1 : 0);
    return [
      h("div", { class: "quiz-top" }, [
        h("button", { class: "play-btn", type: "button", "aria-label": "中断する", text: "×", onclick: interrupt }),
        bar(done / n * 100, LOOK[sess.exam].accent),
        h("span", { class: "spec-value", text: (sess.idx + 1) + " / " + n }),
        mock ? h("span", { class: "schedule-tag", id: "cert-clock", role: "timer", text: clock() }) : null,
      ]),
      pageHead(sess.title, examById[sess.exam].code),
    ];
  }
  function complete(it) { return it.picked.length === it.q.answers.length; }

  // 選択肢の行。state は "" | "on"（選択中） | "right" | "wrong"
  function choiceRow(it, orig, pos, state, tag, onclick) {
    var multi = it.q.answers.length > 1;
    var attrs = { class: "domain-row choice-row " + state, style: "--chip-accent:" + (state === "wrong" ? "var(--review-ink)" : "var(--ink)") };
    if (onclick) Object.assign(attrs, { type: "button", role: multi ? "checkbox" : "radio", "aria-checked": state === "on" ? "true" : "false", onclick: onclick });
    return h(onclick ? "button" : "div", attrs, [
      h("span", { class: "play-btn", "aria-hidden": "true", text: "ABCDE".charAt(pos) }),
      h("span", { class: "domain-main" }, h("span", null, rich(it.q.choices[orig]))),
      tag,
    ]);
  }
  function questionCard(it) {
    return h("section", { class: "hero-card" }, [
      it.q.answers.length > 1 ? h("div", null, h("span", { class: "status-pill", text: "2つ選べ" })) : null,
      h("p", { class: "question-text" }, rich(it.q.question)),
    ]);
  }

  function viewQuestion() {
    if (!sess) return viewHome();
    var it = sess.items[sess.idx], mock = sess.kind === "mock", need = it.q.answers.length;
    var rows = h("div", { class: "domain-list", role: need > 1 ? "group" : "radiogroup", "aria-label": "選択肢" });
    var next = mock ? null : cta("回答する", submit, { disabled: true });
    function paint() {
      rows.replaceChildren.apply(rows, it.perm.map(function (orig, pos) {
        return choiceRow(it, orig, pos, it.picked.indexOf(orig) >= 0 ? "on" : "", null, function () { toggle(orig, pos); });
      }));
      if (next) next.disabled = !complete(it);
    }
    function toggle(orig, pos) {
      var i = it.picked.indexOf(orig);
      if (need === 1) it.picked = [orig];
      else if (i >= 0) it.picked.splice(i, 1);
      else { it.picked.push(orig); if (it.picked.length > need) it.picked.shift(); }
      paint();
      rows.children[pos].focus({ preventScroll: true });
      if (mock) { saveMock(); grid.replaceWith(grid = numberGrid()); }
    }
    paint();
    var grid = mock ? numberGrid() : null;
    page(questionTop().concat([
      questionCard(it), rows,
      mock ? h("div", { class: "pager" }, [
        cta("前の問題", function () { go(sess.idx - 1); }, { class: "mock-cta sub", disabled: sess.idx === 0 ? true : null }),
        cta("次の問題", function () { go(sess.idx + 1); }, { class: "mock-cta sub", disabled: sess.idx === sess.items.length - 1 ? true : null }),
      ]) : next,
      grid,
      mock ? cta("終了して採点する", askFinish) : null,
    ]));
  }
  function go(i) { sess.idx = i; saveMock(); viewQuestion(); }
  function numberGrid() {
    return h("section", { class: "section-block", "aria-label": "問題の一覧" }, [
      h("div", { class: "section-head" }, [h("h2", { class: "section-title", text: "問題の一覧" }), h("span", { class: "section-meta", text: "黒は回答済み" })]),
      h("div", { class: "number-grid" }, sess.items.map(function (it, i) {
        return h("button", { class: "play-btn" + (complete(it) ? " done" : ""), type: "button", text: String(i + 1), "aria-current": i === sess.idx ? "true" : null,
          "aria-label": "問題 " + (i + 1) + (complete(it) ? "（回答済み）" : "（未回答）"), onclick: function () { go(i); } });
      })),
    ]);
  }
  function askFinish() {
    var rest = sess.items.filter(function (it) { return !complete(it); }).length;
    window.UI.ask(rest ? "未回答が " + rest + "問あります。未回答は不正解になります。採点しますか？" : "採点しますか？", "採点する", "続ける")
      .then(function (ok) { if (ok && sess) finish(); });
  }

  /* ---------- 採点と記録 ---------- */
  function record(items, mode, mock) {
    var ts = Date.now(), td = today(), answers = [], reviews = {};
    items.forEach(function (it) {
      var q = it.q, ok = L.certCorrect(q, it.picked);
      answers.push({ qid: q.id, exam: q.exam, domain: q.domain, correct: ok, chosen: it.picked.slice(), mode: mode, ts: ts, date: td });
      var r = L.updateReview(Store.state.cert.reviews[q.id], ok, false, q.id, td);
      if (r !== undefined) reviews[q.id] = r;
    });
    Store.addCert(answers, reviews, mock);
  }

  function submit() {
    var it = sess && sess.items[sess.idx];
    if (!it || it.answered || !complete(it)) return;
    it.answered = true;
    record([it], sess.kind);
    viewFeedback();
  }

  function explanation(q) {
    return [
      h("p", null, rich(q.explanation)),
      h("a", { class: "source", href: q.source, target: "_blank", rel: "noopener", text: "出典：" + q.source }),
    ];
  }
  function viewFeedback() {
    var it = sess.items[sess.idx], q = it.q, ok = L.certCorrect(q, it.picked), last = sess.idx === sess.items.length - 1;
    var rows = it.perm.map(function (orig, pos) {
      var right = q.answers.indexOf(orig) >= 0, mine = it.picked.indexOf(orig) >= 0;
      var tag = right ? h("span", { class: "status-pill", text: "正解" }) : mine ? h("span", { class: "review-badge", text: "あなたの回答" }) : null;
      return choiceRow(it, orig, pos, right ? "right" : mine ? "wrong" : "", tag, null);
    });
    var next = cta(last ? "結果を見る" : "次の問題へ", function () { if (last) finish(); else { sess.idx++; viewQuestion(); } });
    page(questionTop().concat([
      questionCard(it),
      h("div", { class: "domain-list" }, rows),
      h("div", { class: "empty-card explain", role: "status" }, [
        h("span", { class: ok ? "status-pill" : "review-badge", text: ok ? "正解" : "不正解" }),
      ].concat(explanation(q))),
      next,
    ]));
    next.focus({ preventScroll: true });
  }

  function finish() {
    if (!sess) return;
    clearInterval(timer);
    var s = sess, mock = s.kind === "mock";
    var items = mock ? s.items : s.items.filter(function (it) { return it.answered; });
    var correct = items.filter(function (it) { return L.certCorrect(it.q, it.picked); }).length;
    var seconds = Math.round((Math.min(Date.now(), s.endsAt || Infinity) - s.startedAt) / 1000);
    if (mock) {
      clearMock();
      var domains = {};
      items.forEach(function (it) {
        var d = domains[it.q.domain] || (domains[it.q.domain] = { n: 0, ok: 0 });
        d.n++; if (L.certCorrect(it.q, it.picked)) d.ok++;
      });
      // 解いていない問題は、正答率と復習の記録には入れない（模試の点では不正解）
      record(items.filter(function (it) { return it.picked.length; }), "mock",
        { id: "m" + s.startedAt, exam: s.exam, ts: Date.now(), date: today(), total: items.length, correct: correct, seconds: seconds, domains: domains });
    }
    result = { kind: s.kind, exam: s.exam, domain: s.domain, title: s.title, items: items, correct: correct, seconds: seconds };
    sess = null;
    history.replaceState({}, "", "#/cert-result");
    viewResult();
  }

  /* ---------- 結果 ---------- */
  function viewResult() {
    var R = result;
    if (!R) { history.replaceState({}, "", "#/cert"); return viewHome(); }
    var exam = examById[R.exam], total = R.items.length;
    var rows = exam.domains.map(function (d) {
      var mine = R.items.filter(function (it) { return it.q.domain === d.domain; });
      if (!mine.length) return null;
      var ok = mine.filter(function (it) { return L.certCorrect(it.q, it.picked); }).length, v = ok / mine.length * 100;
      return h("div", { class: "domain-row result" }, domainBody(d.ja, "配点 " + d.weight + "%", "正答率 " + pct(v) + "（" + ok + "/" + mine.length + "）", v, v < WEAK_UNDER));
    }).filter(Boolean);
    var wrongs = R.items.filter(function (it) { return !L.certCorrect(it.q, it.picked); }).map(function (it) {
      var q = it.q;
      function texts(list) { return list.map(function (i) { return q.choices[i]; }).join(" ／ "); }
      return h("details", { class: "empty-card explain" }, [
        h("summary", null, rich(q.question)),
        h("p", { class: "domain-acc-weak" }, rich("あなたの回答：" + (it.picked.length ? texts(it.picked) : "未回答"))),
        h("p", { class: "domain-acc" }, rich("正解：" + texts(q.answers))),
      ].concat(explanation(q)));
    });
    var mm = Math.floor(R.seconds / 60), ss = R.seconds % 60;
    page([
      pageHead(R.title + "の結果", exam.code),
      h("section", { class: "hero-card" }, [
        progress("正答率", total ? R.correct / total * 100 : null, LOOK[R.exam].accent),
        specs([["正解", R.correct + "問"], ["出題数", total + "問"], ["所要時間", mm + "分" + (ss < 10 ? "0" : "") + ss + "秒"]]),
        cta("資格に戻る", function () { history.replaceState({}, "", "#/cert"); viewHome(); }),
      ]),
      section("分野別の結果", "配点と正答率", rows),
      wrongs.length ? section("間違えた問題", wrongs.length + "問", wrongs) : null,
    ]);
  }

  function interrupt() {
    if (!sess || document.querySelector(".modal")) return;
    var msg = sess.kind === "mock" ? "模擬試験をやめますか？ここまでの解答は記録されず、消えます。" : "ここまでの回答は記録されます。中断しますか？";
    window.UI.ask(msg, "中断する", "続ける", true).then(function (ok) {
      if (!ok || !sess) return;
      if (sess.kind === "mock") { clearMock(); clearInterval(timer); }
      sess = null;
      history.replaceState({}, "", "#/cert");
      viewHome();
    });
  }

  window.Cert = { viewHome: viewHome, viewResult: viewResult, active: function () { return !!sess; }, interrupt: interrupt };
})();
