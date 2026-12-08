/* 保存: IndexedDB（このブラウザにだけ保存される。サーバーには送らない）。
   IndexedDB が無い環境（プライベートモードなど）だけ localStorage で動く。
   読み込み後はメモリ上の state を正とし、変更を非同期に書き戻す。

   大事な決まり：IndexedDB を開けない・読めないときに、「空」として黙って進まない。
   （進むと、保存済みの記録が見えなくなり、新しい回答が別の場所に溜まって記録が二つに割れる）
   その場合は init が失敗し、画面が理由と再試行を出す。 */
(function () {
  "use strict";
  var DB_NAME = "genai-quiz", DB_VER = 2;
  var STORES = { answers: { autoIncrement: true }, sessions: { keyPath: "id" }, scores: { keyPath: "ts" }, reviews: { keyPath: "qid" }, meta: { keyPath: "key" }, checks: { autoIncrement: true }, study: { keyPath: "key" } };
  var LS_KEY = "genai-quiz-fallback";
  var READER_DEFAULT = { size: "m", font: "gothic", theme: "white" };

  function failed(reason) {
    var e = new Error(reason);
    e.kind = "failed";
    return e;
  }

  function emptyCert() { return { answers: [], reviews: {}, mocks: [] }; }

  function createStore(opts) {
    opts = opts || {};
    var openTimeoutMs = opts.openTimeoutMs || 20000; // 起動直後の端末は遅いことがある。短く見切らない
    var db = null;
    var mode = "idb"; // "idb" | "ls"（IndexedDB が無い環境）| "failed"（開けない・読めない。書き込まない）
    var state = { answers: [], sessions: [], scores: [], reviews: {}, checks: [], study: {}, cert: emptyCert(), settings: { includeDraft: false } };

    function normalize() {
      state.settings.reader = Object.assign({}, READER_DEFAULT, state.settings.reader);
      if (!Array.isArray(state.checks)) state.checks = [];
      if (!state.study || typeof state.study !== "object") state.study = {};
      state.cert = Object.assign(emptyCert(), state.cert);
    }
    // 資格の記録は、meta の1件にまとめて持つ。保存領域の版を上げないので、今の記録の形は変わらない。
    // shortcut: 1件を丸ごと書き直す。解答が数万件になったら専用の store に分ける（DB_VER を上げる）
    function saveCert() { write("meta", function (o) { o.put({ key: "cert", value: state.cert }); }); }
    // 別の場所の資格の記録を取り込む（同じ解答・模試は重ねない。復習予定は今あるものを優先）
    function mergeCert(c) {
      if (!c) return;
      var seen = {};
      state.cert.answers.forEach(function (a) { seen[a.qid + "|" + a.ts] = true; });
      (c.answers || []).forEach(function (a) { if (a && a.qid && !seen[a.qid + "|" + a.ts]) { seen[a.qid + "|" + a.ts] = true; state.cert.answers.push(a); } });
      (c.mocks || []).forEach(function (m) { if (m && m.id && !state.cert.mocks.some(function (x) { return x.id === m.id; })) state.cert.mocks.push(m); });
      Object.keys(c.reviews || {}).forEach(function (q) { if (!state.cert.reviews[q]) state.cert.reviews[q] = c.reviews[q]; });
      saveCert();
    }

    // 戻り値: db / null（IndexedDB が使えない環境）。開けないときは kind: "failed" で拒否する。
    function open() {
      return new Promise(function (resolve, reject) {
        var idb = window.indexedDB;
        if (!idb) return resolve(null);
        var finished = false, req;
        function done(fn, v) { if (!finished) { finished = true; clearTimeout(timer); fn(v); } }
        var timer = setTimeout(function () { done(reject, failed("保存領域を開くのに時間がかかりすぎています（" + Math.round(openTimeoutMs / 1000) + "秒）")); }, openTimeoutMs);
        try { req = idb.open(DB_NAME, DB_VER); } catch (e) { return done(resolve, null); }
        req.onupgradeneeded = function () {
          var d = req.result;
          Object.keys(STORES).forEach(function (n) {
            if (!d.objectStoreNames.contains(n)) d.createObjectStore(n, STORES[n]);
          });
        };
        req.onsuccess = function () {
          var d = req.result;
          d.onversionchange = function () { d.close(); }; // 新しい版のタブを塞がない
          done(resolve, d);
        };
        req.onerror = function () { done(reject, failed("保存領域を開けませんでした：" + (req.error && (req.error.name || req.error.message) || "不明"))); };
        // blocked（他のタブが古い版で開いている）は、失敗にせず、開くのを待つ
      });
    }

    function getAll(name) {
      return new Promise(function (resolve, reject) {
        try {
          var r = db.transaction(name).objectStore(name).getAll();
          r.onsuccess = function () { resolve(r.result); };
          r.onerror = function () { reject(failed("記録を読み込めませんでした（" + name + "）")); };
        } catch (e) { reject(failed("記録を読み込めませんでした（" + name + "）：" + e.name)); }
      });
    }
    function lsSave() {
      if (mode !== "ls") return;
      try { localStorage.setItem(LS_KEY, JSON.stringify(state)); } catch (e) { /* 容量超過など */ }
    }
    function write(name, fn) {
      if (mode === "failed") return; // 読めていない状態では書かない
      if (mode === "ls") return lsSave();
      try { fn(db.transaction(name, "readwrite").objectStore(name)); } catch (e) { /* 書き込みの失敗は、次回の読み込みで分かる */ }
    }
    function clearAll() {
      if (mode !== "idb") return Promise.resolve();
      return new Promise(function (resolve) {
        var names = Object.keys(STORES);
        var tx = db.transaction(names, "readwrite");
        names.forEach(function (n) { tx.objectStore(n).clear(); });
        tx.oncomplete = tx.onerror = tx.onabort = function () { resolve(); };
      });
    }

    // 以前、保存領域を開けずに簡易保存（localStorage）へ切り替わっていた間の記録が残っていたら、
    // IndexedDB の記録に取り込んで1つにまとめる（重なるものは除く）。取り込んだら簡易保存は片づける。
    function mergeFallback() {
      var raw = null, fb = null;
      try { raw = localStorage.getItem(LS_KEY); fb = raw && JSON.parse(raw); } catch (e) { return; }
      if (!fb || typeof fb !== "object") return;
      var seen = {};
      state.answers.forEach(function (a) { seen[a.qid + "|" + a.ts] = true; });
      (fb.answers || []).forEach(function (a) {
        if (a && a.qid && !seen[a.qid + "|" + a.ts]) { seen[a.qid + "|" + a.ts] = true; Store.addAnswer(a); }
      });
      var sess = {};
      state.sessions.forEach(function (x) { sess[x.id] = true; });
      (fb.sessions || []).forEach(function (x) { if (x && x.id && !sess[x.id]) { sess[x.id] = true; Store.addSession(x); } });
      var sc = {};
      state.scores.forEach(function (x) { sc[x.ts] = true; });
      (fb.scores || []).forEach(function (x) { if (x && x.ts && !sc[x.ts]) { sc[x.ts] = true; Store.addScore(x); } });
      Object.keys(fb.reviews || {}).forEach(function (q) { if (!state.reviews[q]) Store.setReview(q, fb.reviews[q]); });
      mergeCert(fb.cert);
      try { localStorage.removeItem(LS_KEY); } catch (e) { /* 何もしない */ }
    }

    var Store = {
      state: state,
      backend: "indexeddb",
      loadError: null,
      persisted: null,
      persistent: false,
      init: function () {
        return open().then(function (d) {
          db = d;
          if (!db) {
            mode = "ls";
            Store.backend = "localstorage";
            try {
              var raw = localStorage.getItem(LS_KEY);
              if (raw) Object.assign(state, JSON.parse(raw));
            } catch (e) { /* 空で始める */ }
            normalize();
            return;
          }
          Store.persistent = true;
          return Promise.all([getAll("answers"), getAll("sessions"), getAll("scores"), getAll("reviews"), getAll("meta"), getAll("checks"), getAll("study")]).then(function (r) {
            state.answers = r[0];
            state.sessions = r[1].sort(function (a, b) { return a.ts - b.ts; });
            state.scores = r[2].sort(function (a, b) { return a.ts - b.ts; });
            state.reviews = {};
            r[3].forEach(function (x) { state.reviews[x.qid] = x; });
            r[4].forEach(function (m) { if (m.key === "settings") Object.assign(state.settings, m.value); else if (m.key === "cert") state.cert = m.value; });
            state.checks = r[5];
            state.study = {};
            r[6].forEach(function (x) { state.study[x.key] = x.value; });
            normalize();
            mergeFallback();
            // ブラウザの容量整理で消されにくくなるよう、永続保存を要求する（許可されるかは端末次第）
            try {
              if (navigator.storage && navigator.storage.persist) {
                navigator.storage.persist().then(function (ok) { Store.persisted = !!ok; }, function () { /* 何もしない */ });
              }
            } catch (e) { /* 何もしない */ }
          });
        }).catch(function (e) {
          mode = "failed";
          Store.loadError = e;
          Store.persistent = false;
          throw (e && e.kind ? e : failed(String(e && e.message || e)));
        });
      },
      // 保存の状態（設定画面に出す）
      diagnostics: function () {
        var out = { backend: Store.backend, persisted: Store.persisted, usage: null, quota: null,
          counts: { answers: state.answers.length, reviews: Object.keys(state.reviews).length, sessions: state.sessions.length, checks: state.checks.length } };
        var tasks = [];
        try {
          if (navigator.storage && navigator.storage.persisted) tasks.push(navigator.storage.persisted().then(function (v) { out.persisted = !!v; }, function () {}));
          if (navigator.storage && navigator.storage.estimate) tasks.push(navigator.storage.estimate().then(function (e) { out.usage = e.usage; out.quota = e.quota; }, function () {}));
        } catch (e) { /* 何もしない */ }
        return Promise.all(tasks).then(function () { return out; });
      },
      addAnswer: function (a) {
        if (mode === "failed") return;
        state.answers.push(a);
        write("answers", function (s) { s.add(a); });
      },
      addSession: function (s) { if (mode === "failed") return; state.sessions.push(s); write("sessions", function (o) { o.put(s); }); },
      addScore: function (s) { if (mode === "failed") return; state.scores.push(s); write("scores", function (o) { o.put(s); }); },
      setReview: function (qid, r) {
        if (mode === "failed") return;
        if (r === null) { delete state.reviews[qid]; write("reviews", function (o) { o.delete(qid); }); }
        else if (r) { state.reviews[qid] = r; write("reviews", function (o) { o.put(r); }); }
      },
      addCheck: function (c) {
        if (mode === "failed") return;
        state.checks.push(c);
        write("checks", function (o) { o.add(c); });
      },
      setStudy: function (reportId, patch) {
        if (mode === "failed") return;
        state.study[reportId] = Object.assign({}, state.study[reportId], patch);
        write("study", function (o) { o.put({ key: reportId, value: state.study[reportId] }); });
      },
      // 資格の解答。reviews は {qid: 新しい予定 | null（卒業）}、mock は模試の結果（練習では無し）
      addCert: function (answers, reviews, mock) {
        if (mode === "failed") return;
        Array.prototype.push.apply(state.cert.answers, answers);
        Object.keys(reviews).forEach(function (q) { if (reviews[q]) state.cert.reviews[q] = reviews[q]; else delete state.cert.reviews[q]; });
        if (mock) state.cert.mocks.push(mock);
        saveCert();
      },
      saveSettings: function () { write("meta", function (o) { o.put({ key: "settings", value: state.settings }); }); },
      exportJson: function () {
        return JSON.stringify({ app: "genai-quiz", format: 1, exported_at: new Date().toISOString(),
          answers: state.answers, sessions: state.sessions, scores: state.scores,
          reviews: Object.keys(state.reviews).map(function (k) { return state.reviews[k]; }),
          checks: state.checks, study: state.study, cert: state.cert,
          settings: state.settings }, null, 1);
      },
      // 書き出しファイルの種類を調べる。"full"＝記録のバックアップ（上書きで復元）、
      // "analysis"＝分析用データ（回答と復習予定だけ。いまの記録に追加する）
      parseBackup: function (text) {
        var d = JSON.parse(text);
        if (d && d.app === "genai-quiz" && Array.isArray(d.answers)) return { kind: "full", data: d, answers: d.answers.length };
        if (d && d.app === "genai-quiz-analysis" && Array.isArray(d.answers)) return { kind: "analysis", data: d, answers: d.answers.length };
        throw new Error("このアプリの書き出しファイルではありません");
      },
      importJson: function (text) {
        if (mode === "failed") return Promise.reject(new Error("記録を読み込めていないため、いまは復元できません"));
        var p = Store.parseBackup(text), d = p.data;
        if (p.kind === "analysis") {
          // 分析用データからの復元：回答と復習予定を、いまの記録に追加する（既にあるものは重ねない）
          var seen = {};
          state.answers.forEach(function (a) { seen[a.qid + "|" + a.ts] = true; });
          var added = 0;
          d.answers.forEach(function (a) { if (!seen[a.qid + "|" + a.ts]) { seen[a.qid + "|" + a.ts] = true; Store.addAnswer(a); added++; } });
          (d.reviews || []).forEach(function (r) { if (r && r.qid && !state.reviews[r.qid]) Store.setReview(r.qid, r); });
          return Promise.resolve({ kind: "analysis", added: added });
        }
        // 資格が入っていない古いバックアップを読み込んでも、資格の記録は残す
        var cert = d.cert || state.cert;
        return clearAll().then(function () {
          state.answers = []; state.sessions = []; state.scores = []; state.reviews = {}; state.checks = []; state.study = {};
          state.cert = emptyCert(); mergeCert(cert);
          d.answers.forEach(function (a) { Store.addAnswer(a); });
          (d.sessions || []).forEach(function (s) { Store.addSession(s); });
          (d.scores || []).forEach(function (s) { Store.addScore(s); });
          (d.reviews || []).forEach(function (r) { Store.setReview(r.qid, r); });
          (d.checks || []).forEach(function (c) { Store.addCheck(c); });
          Object.keys(d.study || {}).forEach(function (k) { Store.setStudy(k, d.study[k]); });
          Object.assign(state.settings, d.settings || {});
          normalize();
          Store.saveSettings();
          return { kind: "full", added: d.answers.length };
        });
      },
      reset: function () {
        return clearAll().then(function () {
          state.answers = []; state.sessions = []; state.scores = []; state.reviews = {}; state.checks = []; state.study = {};
          state.cert = emptyCert();
          try { localStorage.removeItem(LS_KEY); localStorage.removeItem("genai-quiz-mock"); } catch (e) { /* 何もしない */ }
        });
      },
    };
    return Store;
  }

  window.createStore = createStore;
  window.Store = createStore();
})();
