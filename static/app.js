// ---------- tab switching ----------

const tabButtons = document.querySelectorAll(".tab-btn");
const tabPanels = document.querySelectorAll(".tab-panel");

// タブの切り替えをブラウザの履歴に積み、Alt+←/→・マウスの戻る/進む・Androidの戻るで
// 前のタブへ戻れるようにする(2026-09-28)。popstateからの呼び出しは履歴を積まない
function switchTab(tabId, { fromHistory = false } = {}) {
  const prevTab = document.querySelector(".tab-panel.active")?.id;
  if (!fromHistory && prevTab !== tabId) history.pushState({ tab: tabId }, "");
  tabButtons.forEach((b) => b.classList.toggle("active", b.dataset.tab === tabId));
  tabPanels.forEach((p) => p.classList.toggle("active", p.id === tabId));
  // PCサイドバーの字下げサブ項目は、親タブが開いている時だけ選択中の色を付ける
  document.querySelectorAll(".side-subs").forEach((g) => g.classList.toggle("active", g.dataset.parent === tabId));
  if (typeof timerSubject !== "undefined" && timerSubject && !overlayMinimized) {
    minimizeFocusOverlay();
  }
  // タブが非表示(display:none)の間はグリッドの位置が測れず、マスに入る帯の本数も決められないため、
  // Calendarタブが表示された瞬間に描き直す(onCalendarTabShownはapp.js後方で定義)
  if (tabId === "tab-calendar") onCalendarTabShown();
  if (tabId !== "tab-calendar" && typeof closeCalSheet === "function") closeCalSheet();
  if (tabId === "tab-todo" && typeof loadTodayPanel === "function") loadTodayPanel();
  if (tabId === "tab-mood" && prevTab !== tabId && typeof resetMoodTabPicker === "function") resetMoodTabPicker();
}

tabButtons.forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

history.replaceState({ tab: document.querySelector(".tab-panel.active")?.id }, "");
window.addEventListener("popstate", (e) => {
  if (e.state?.tab) switchTab(e.state.tab, { fromHistory: true });
});

document.getElementById("daily-min-banner").addEventListener("click", () => switchTab("tab-study"));

// Alt+数字でタブバーの並び順通りに切り替える(重複表示されているデスクトップ/モバイル navから
// タブIDの並びだけ重複排除して使う)。2026-10-03にCtrl+数字から変更し、Drill・Stack・vocab-appと
// そろえた(Ctrl+数字は普通のブラウザタブで開くとブラウザのタブ切替に先取りされる)。
// Alt+数字はe.keyが配列によって変わりうるためe.codeで見る
document.addEventListener("keydown", (e) => {
  if (!e.altKey || e.ctrlKey || e.metaKey || !/^Digit[1-9]$/.test(e.code)) return;
  const orderedTabIds = [...new Set([...tabButtons].map((b) => b.dataset.tab))];
  const targetTabId = orderedTabIds[Number(e.code.slice(5)) - 1];
  if (!targetTabId) return;
  e.preventDefault();
  switchTab(targetTabId);
});

// ---------- collapsible history sections ----------
// 生ログの一覧(学習ログ履歴・発動ログ履歴・睡眠履歴)は普段あまり見ない情報でスクロールを
// 稼ぐだけだったため、既存の「完了済みToDo」の折りたたみと同じ見た目・挙動でデフォルト非表示にする。
// 戻り値は「件数を渡して見出し文言だけ更新する」関数(呼ぶ側は開閉状態を意識しなくてよい)。
function initCollapsibleSection(headerId, listId, label, defaultExpanded = false) {
  let expanded = defaultExpanded;
  let count = 0;
  const header = document.getElementById(headerId);
  const list = document.getElementById(listId);
  header.classList.add("collapsible");
  function render() {
    header.textContent = `${expanded ? "▼" : "▶"} ${label} (${count})`;
    list.style.display = expanded ? "" : "none";
  }
  header.addEventListener("click", () => {
    expanded = !expanded;
    render();
  });
  render();
  return (newCount) => {
    count = newCount;
    render();
  };
}

const updateStudyLogHeader = initCollapsibleSection("study-log-header", "study-log-list", "Log History");
const updateActivationListHeader = initCollapsibleSection("activation-list-header", "activation-list", "History");
// PC幅(1024px以上)では睡眠履歴をグラフの右の列に置いているので、畳まずに最初から開く(2026-10-04、
// 畳んだままだと右の列が見出し1行だけになり、また右が空いてしまう)
const updateSleepLogHeader = initCollapsibleSection("sleep-log-header", "sleep-log-list", "History",
  window.matchMedia("(min-width: 1024px)").matches);

// ---------- helpers ----------

// api()呼び出し中であることを画面上部の細いバーで示す。「押しても反応がわからない」対策。
// 一瞬で終わるリクエストでチラつかないよう、表示は少し遅らせて出す。
let apiInFlight = 0;
let apiProgressShowTimer = null;

function apiProgressStart() {
  apiInFlight++;
  if (apiInFlight === 1) {
    clearTimeout(apiProgressShowTimer);
    apiProgressShowTimer = setTimeout(() => {
      document.getElementById("top-progress-bar")?.classList.remove("hidden");
    }, 200);
  }
}

function apiProgressEnd() {
  apiInFlight = Math.max(0, apiInFlight - 1);
  if (apiInFlight === 0) {
    clearTimeout(apiProgressShowTimer);
    document.getElementById("top-progress-bar")?.classList.add("hidden");
  }
}

// ---------- 起動時キャッシュ(体感速度改善) ----------
// サーバー(Turso)が正のデータ置き場であることは変えない。直前に取得した内容だけを
// 端末のIndexedDBに保存しておき、起動直後はまずそれを描画→裏で本物のfetchが終わったら
// 上書きする(stale-while-revalidate)。オフライン対応が目的ではないので、
// キャッシュの読み書きが失敗しても本来のfetchには一切影響させない(全部try/catchで握りつぶす)。
const CACHE_DB_NAME = "compass-cache";
const CACHE_STORE_NAME = "api-cache";
let cacheDbPromise = null;

function openCacheDb() {
  if (!cacheDbPromise) {
    cacheDbPromise = new Promise((resolve, reject) => {
      if (!("indexedDB" in window)) { reject(new Error("no indexedDB")); return; }
      const req = indexedDB.open(CACHE_DB_NAME, 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore(CACHE_STORE_NAME, { keyPath: "path" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return cacheDbPromise;
}

async function cacheGet(path) {
  try {
    const db = await openCacheDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(CACHE_STORE_NAME, "readonly");
      const req = tx.objectStore(CACHE_STORE_NAME).get(path);
      req.onsuccess = () => resolve(req.result ? req.result.data : undefined);
      req.onerror = () => reject(req.error);
    });
  } catch (err) {
    return undefined;
  }
}

async function cacheSet(path, data) {
  try {
    const db = await openCacheDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(CACHE_STORE_NAME, "readwrite");
      tx.objectStore(CACHE_STORE_NAME).put({ path, data });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    // キャッシュ書き込みの失敗は無視してよい(次回起動時に恩恵がないだけ)
  }
}

// 同じGETが同時に複数の場所から呼ばれた時(例: Stop後のグラフ更新と「今日の勉強時間」パネルが
// どちらも/api/study-logs/dailyと/progressを取りに行く)は、1本の通信を共有する(2026-09-29)。
// サーバーはTursoの返事待ちの間ほかのリクエストを実質1件ずつしか捌けず、重複分がそのまま待ち時間になっていた
const inflightGets = new Map();

function api(path, options = {}, retries = 3) {
  const isGet = !options.method || options.method.toUpperCase() === "GET";
  if (!isGet) return apiRequest(path, options, retries);
  const existing = inflightGets.get(path);
  if (existing) return existing;
  const p = apiRequest(path, options, retries).finally(() => inflightGets.delete(path));
  inflightGets.set(path, p);
  return p;
}

// timeoutMs: 返事が来ないまま待ち続けないよう、その時間で打ち切って失敗扱いにする(気分のDone、2026-10-06)
// shouldRetry: リトライ直前(待機後)に再確認し、falseなら古いリトライを打ち切る(スリープ復帰後の再送防止、2026-12-16)
async function apiRequest(path, options = {}, retries = 3) {
  const { timeoutMs, shouldRetry, ...fetchOptions } = options;
  apiProgressStart();
  try {
    for (let attempt = 0; ; attempt++) {
      if (attempt > 0 && shouldRetry && !shouldRetry(attempt)) {
        throw new Error("Retry aborted");
      }
      const abort = timeoutMs ? new AbortController() : null;
      const abortTimer = abort && setTimeout(() => abort.abort(), timeoutMs);
      try {
        const res = await fetch(path, {
          headers: { "Content-Type": "application/json" },
          ...fetchOptions,
          ...(abort ? { signal: abort.signal } : {}),
        });
        if (!res.ok) throw new Error(`API error: ${res.status}`);
        const data = await res.json();
        if (!options.method || options.method.toUpperCase() === "GET") {
          cacheSet(path, data); // 起動高速化用キャッシュへの書き込み。失敗してもawaitしない
        }
        return data;
      } catch (err) {
        if (attempt >= retries) throw err;
        if (shouldRetry && !shouldRetry(attempt + 1)) throw err;
        await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
      } finally {
        clearTimeout(abortTimer);
      }
    }
  } finally {
    apiProgressEnd();
  }
}

// 上のキャッシュを使ったstale-while-revalidateの汎用版(2026-09-28)。前回取得した内容があれば
// まずそれでrender→サーバーの最新が届いたらもう一度render。renderは最大2回呼ばれる前提で書くこと。
// サーバーの方が先に返ってきた場合は、古いキャッシュで上書きしないよう描画を捨てる。
// サーバー取得に失敗した時は、キャッシュで描けていればエラーにしない(古くても何も出ないよりまし)。
async function apiCached(path, render) {
  let fresh = false;
  let paintedFromCache = false;
  cacheGet(path).then((data) => {
    if (fresh || data === undefined) return;
    try {
      render(data);
      paintedFromCache = true;
    } catch (err) {
      console.error(`cache render failed: ${path}`, err);
    }
  });
  let data;
  try {
    data = await api(path);
  } catch (err) {
    if (paintedFromCache) {
      console.error(`refresh failed, keeping cached view: ${path}`, err);
      return undefined;
    }
    throw err;
  }
  fresh = true;
  render(data);
  return data;
}

// フォームの二重送信防止: 送信ボタンをリクエスト中は無効化し、
// 「反応が無いように見えてもう一度押す」→2重に記録される、を防ぐ。
function guardedSubmit(form, handler) {
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (form.dataset.submitting === "1") return;
    form.dataset.submitting = "1";
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    try {
      await handler(e);
    } finally {
      form.dataset.submitting = "";
      if (submitBtn) submitBtn.disabled = false;
    }
  });
}

// フォーム外のボタン(就寝/発動ログの開始・終了など)向けの同じ仕組み。
// これらは処理中に押しても状態変数の更新がリクエスト完了後になるため、
// ボタン無効化なしだと連打でレコードが二重に作成されうる。
function guardedClick(el, handler) {
  el.addEventListener("click", async (e) => {
    if (el.dataset.busy === "1") return;
    el.dataset.busy = "1";
    el.disabled = true;
    try {
      await handler(e);
    } finally {
      el.dataset.busy = "";
      el.disabled = false;
    }
  });
}

// 保存失敗を知らせる非ブロッキング通知(2026-09-05導入)。楽観的更新の失敗時、
// alert()だとその瞬間フォーカスを奪って別操作の邪魔になるため、自動で消える控えめな表示にする。
let toastTimer = null;
// action = { label, onClick } を渡すと「元に戻す」のようなボタン付きのトーストになる
function showToast(message, action = null, durationMs = 4000) {
  let el = document.getElementById("toast-banner");
  if (!el) {
    el = document.createElement("div");
    el.id = "toast-banner";
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.classList.toggle("has-action", !!action);
  if (action) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "toast-action";
    btn.textContent = action.label;
    btn.addEventListener("click", () => {
      el.classList.remove("show");
      action.onClick();
    });
    el.appendChild(btn);
  }
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), durationMs);
}

// 取り消せる削除(2026-09-27): ゴミ箱ボタンは▶・スキップの隣にあり押し間違えやすいので、
// 画面からは即消すがサーバーへのDELETEは5秒待ち、その間は「Undo」で戻せるようにする。
// アプリを閉じる/切り替える(visibilityState=hidden)時点で待機中の削除は即送信する。
const UNDO_WINDOW_MS = 5000;
let pendingDeletes = [];

function undoableDelete(message, { apply, revert, commit }) {
  apply();
  const entry = { done: false };
  entry.run = async () => {
    if (entry.done) return;
    entry.done = true;
    clearTimeout(entry.timer);
    pendingDeletes = pendingDeletes.filter((e) => e !== entry);
    try {
      await commit();
    } catch (err) {
      revert();
      showToast("Couldn't save. Check your connection and try again.");
    }
  };
  entry.timer = setTimeout(entry.run, UNDO_WINDOW_MS);
  pendingDeletes.push(entry);
  showToast(message, {
    label: "Undo",
    onClick: () => {
      if (entry.done) return;
      entry.done = true;
      clearTimeout(entry.timer);
      pendingDeletes = pendingDeletes.filter((e) => e !== entry);
      revert();
    },
  }, UNDO_WINDOW_MS);
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") pendingDeletes.slice().forEach((e) => e.run());
});

// 楽観的更新の共通処理(2026-09-05導入): サーバーの応答を待ってから画面を更新するのではなく、
// 成功する前提でローカル状態を即座に書き換えて再描画し(apply)、保存(request)は裏で進める。
// 失敗したらrevertで元の状態に戻し、トーストで知らせる。1件のオブジェクトの更新/配列からの
// 追加・削除など、呼び出し側でapply/revertに必要な情報を閉じ込めて渡す想定。
async function optimistic(apply, revert, request) {
  apply();
  try {
    return await request();
  } catch (err) {
    revert();
    showToast("Couldn't save. Check your connection and try again.");
    throw err;
  }
}

function formatLocalDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function todayStr() {
  return formatLocalDate(new Date());
}

// スクリーンタイム予算の日付。予算は3時(27時)に切り替わるので、3時より前なら前日の日付を使う
// (main.pyのSCREEN_BUDGET_DAY_START_HOUR参照)
const SCREEN_BUDGET_DAY_START_HOUR = 3;
function screenBudgetDateStr() {
  const d = new Date();
  if (d.getHours() < SCREEN_BUDGET_DAY_START_HOUR) d.setDate(d.getDate() - 1);
  return formatLocalDate(d);
}

// ---------- todos ----------

const PRIORITY_LABEL = { high: "High", medium: "Med", low: "Low" };

function nowHHMM() {
  const d = new Date();
  return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
}

function isOverdue(t) {
  if (t.done || t.skipped || !t.due_date) return false;
  const today = todayStr();
  if (t.due_date < today) return true;
  if (t.due_date === today && t.due_time) return t.due_time < nowHHMM();
  return false;
}

const WEEKDAY_ORDER = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const WEEKDAY_LABEL = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };

// テキストに混ぜ込む小アイコン。絵文字はOS/端末で見た目がバラつく上ダークモードで浮くため、
// 他のアイコンボタンと同じstroke SVGに統一している(class="inline-icon"でstyle.css側の余白調整)。
const ICONS = {
  repeat:
    '<svg class="inline-icon" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>',
  calendar:
    '<svg class="inline-icon" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>',
  note:
    '<svg class="inline-icon" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
  check:
    '<svg class="inline-icon" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
  alert:
    '<svg class="inline-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
  moon:
    '<svg class="inline-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
  sun:
    '<svg class="inline-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>',
  clock:
    '<svg class="inline-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
  // 再生/削除ボタン用。.inline-iconの既定色(muted寄り)は使わず、ボタン自身のcolorをそのまま継承させる
  play: '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><polygon points="7 4 20 12 7 20 7 4"/></svg>',
  pause:
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>',
  stop:
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><rect x="4" y="4" width="16" height="16" rx="2"/></svg>',
  trash:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16"/><path d="M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2"/><path d="M18 7l-.9 12.1a2 2 0 0 1-2 1.9H8.9a2 2 0 0 1-2-1.9L6 7"/></svg>',
  // スキップ(「翌日に持ち越さないが削除もしない」)用。メディアプレイヤーの「次へ送る」アイコンを流用
  skip:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="5 4 15 12 5 20"/><line x1="19" y1="5" x2="19" y2="19"/></svg>',
  lock:
    '<svg class="inline-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
  edit:
    '<svg class="inline-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>',
  link:
    '<svg class="inline-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>',
  compass:
    '<svg class="inline-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/></svg>',
  book:
    '<svg class="inline-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>',
  smartphone:
    '<svg class="inline-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="2" width="14" height="20" rx="2" ry="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>',
  smile:
    '<svg class="inline-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/></svg>',
  rain:
    '<svg class="inline-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242"/><path d="M16 14v6"/><path d="M8 14v6"/><path d="M12 16v6"/></svg>',
  thermo:
    '<svg class="inline-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4v10.54a4 4 0 1 1-4 0V4a2 2 0 0 1 4 0Z"/></svg>',
  target:
    '<svg class="inline-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/></svg>',
  search:
    '<svg class="inline-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>',
  xCircle:
    '<svg class="inline-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>',
  star:
    '<svg class="inline-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>',
  battery:
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="16" height="10" rx="2"/><line x1="22" y1="11" x2="22" y2="13"/><line x1="6" y1="11" x2="6" y2="13"/></svg>',
  zap:
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
  user:
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>',
  meh:
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="8" y1="15" x2="16" y2="15"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/></svg>',
  heart:
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/></svg>',
  award:
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="6"/><path d="M15.477 12.89 17 22l-5-3-5 3 1.523-9.11"/></svg>',
  activity:
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>',
  layers:
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>',
  bookOpen:
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>',
  messageCircle:
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/></svg>',
  users:
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
  home:
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>',
};


function recurrenceLabel(recurrence) {
  if (!recurrence) return "";
  const days = recurrence.split(",");
  if (days.length === 7) return ` ${ICONS.repeat}Daily`;
  const weekdaysOnly = ["mon", "tue", "wed", "thu", "fri"];
  if (days.length === 5 && weekdaysOnly.every((d) => days.includes(d))) return ` ${ICONS.repeat}Weekdays`;
  const sorted = WEEKDAY_ORDER.filter((d) => days.includes(d));
  return ` ${ICONS.repeat}` + sorted.map((d) => WEEKDAY_LABEL[d]).join("");
}

function computeReschedule(t, kind) {
  // kind: "+30" | "+60" | "tomorrow"
  if (kind === "tomorrow") {
    return { due_date: addDaysToDate(t.due_date, 1), due_time: t.due_time || null };
  }
  const minutes = kind === "+30" ? 30 : 60;
  if (!t.due_time) {
    return { due_date: addDaysToDate(t.due_date, 0), due_time: null };
  }
  const base = new Date(`${t.due_date}T${t.due_time}:00`);
  base.setMinutes(base.getMinutes() + minutes);
  return { due_date: formatLocalDate(base), due_time: String(base.getHours()).padStart(2, "0") + ":" + String(base.getMinutes()).padStart(2, "0") };
}

// ---------- ToDo 単一更新ハブ(app-design-rules §3.5、2026-12-13統一) ----------
// ToDo一覧(allTodos)とカレンダー(calTodosCache)で同じToDoを別キャッシュで持っていたため、
// 片側からの完了・スキップ・削除・編集がもう片側やScreen予算・Life Treeへ反映漏れしていた。
// すべてのToDo変更はこのハブを通して両キャッシュ・全ビューへ一括反映する。
function syncTodoInCaches(todoId, patch) {
  let touched = false;
  const applyPatch = (item) => {
    if (typeof patch === "function") patch(item);
    else Object.assign(item, patch);
    touched = true;
  };
  const a = allTodos.find((x) => x.id === todoId);
  if (a) applyPatch(a);
  const c = calTodosCache.find((x) => x.id === todoId);
  if (c && c !== a) applyPatch(c);
  else if (!c && a && a.due_date) {
    calTodosCache = [...calTodosCache, a];
    touched = true;
  }
  if (c && !c.due_date) {
    calTodosCache = calTodosCache.filter((x) => x.id !== todoId);
    touched = true;
  }
  if (touched) {
    renderTodos();
    if (calMonthData.size || calTodosCache.length) renderCalendarView();
  }
}

function afterTodoMutation({ recurrenceReload = false, refreshCalendar = false } = {}) {
  loadTodoStats();
  loadScreenBudget();
  if (typeof loadLifeTree === "function" && document.querySelector('#tab-todo .todo-subpanel[data-sub="tree"]:not(.hidden)')) {
    loadLifeTree();
  }
  if (recurrenceReload) {
    loadTodos();
    refreshCalTodos();
  } else if (refreshCalendar) {
    refreshCalTodos();
  }
}

// 完了・スキップは相互排他(サーバー側の仕様に合わせる: [main.py](../main.py)の
// toggle_todo/skip_todo参照)。楽観的に即時反映し、繰り返しToDoを完了/スキップした時だけ
// (次回分が1件増えるため)裏でloadTodos()を呼んで拾う。それ以外は再取得しない。
async function toggleTodoDone(t) {
  // ワークアウトのToDoは記録から自動で済みになる。チェック欄・スワイプ・Xのどれからでも、手では切り替えずに
  // ワークアウトを開く(手で付けると、ワークアウト側の累計日数とずれるため)
  if (isWorkoutTodo(t)) {
    renderTodos(); // スワイプで横に動かした行を元に戻す
    if (t.done) showToast("Checked automatically from your Workout log");
    else openWorkoutApp();
    return;
  }
  const prev = { done: t.done, completed_at: t.completed_at, skipped: t.skipped, skipped_at: t.skipped_at };
  const nextDone = t.done ? 0 : 1;
  const nextPatch = {
    done: nextDone,
    completed_at: nextDone ? new Date().toISOString() : null,
    skipped: nextDone ? 0 : t.skipped,
    skipped_at: nextDone ? null : t.skipped_at,
  };
  await optimistic(
    () => { syncTodoInCaches(t.id, nextPatch); },
    () => { syncTodoInCaches(t.id, prev); },
    async () => {
      await api(`/api/todos/${t.id}/toggle`, { method: "POST" });
      afterTodoMutation({ recurrenceReload: !!(t.recurrence && nextDone) });
    },
  );
}

async function toggleTodoSkip(t) {
  const prev = { done: t.done, completed_at: t.completed_at, skipped: t.skipped, skipped_at: t.skipped_at };
  const nextSkipped = t.skipped ? 0 : 1;
  const nextPatch = {
    skipped: nextSkipped,
    skipped_at: nextSkipped ? new Date().toISOString() : null,
    done: nextSkipped ? 0 : t.done,
    completed_at: nextSkipped ? null : t.completed_at,
  };
  await optimistic(
    () => { syncTodoInCaches(t.id, nextPatch); },
    () => { syncTodoInCaches(t.id, prev); },
    async () => {
      await api(`/api/todos/${t.id}/skip`, { method: "POST" });
      afterTodoMutation({ recurrenceReload: !!(t.recurrence && nextSkipped) });
    },
  );
}

function deleteTodo(t) {
  const todoId = t.id;
  const allIdx = allTodos.findIndex((x) => x.id === todoId);
  const allItem = allIdx !== -1 ? allTodos[allIdx] : null;
  const calIdx = calTodosCache.findIndex((x) => x.id === todoId);
  const calItem = calIdx !== -1 ? calTodosCache[calIdx] : null;
  undoableDelete(`Deleted "${t.title}"`, {
    apply: () => {
      if (allItem) allTodos = allTodos.filter((x) => x.id !== todoId);
      if (calItem) calTodosCache = calTodosCache.filter((x) => x.id !== todoId);
      renderTodos();
      if (calItem) renderCalendarView();
    },
    revert: () => {
      if (allItem && !allTodos.some((x) => x.id === todoId)) {
        allTodos.splice(Math.min(allIdx, allTodos.length), 0, allItem);
      }
      if (calItem && !calTodosCache.some((x) => x.id === todoId)) {
        calTodosCache.splice(Math.min(calIdx, calTodosCache.length), 0, calItem);
      }
      renderTodos();
      if (calItem) renderCalendarView();
    },
    commit: async () => {
      await api(`/api/todos/${todoId}`, { method: "DELETE" });
      afterTodoMutation();
    },
  });
}

// スワイプで完了⇄未完了(右)・スキップ⇄解除(左)を切り替えるジェスチャー。ボタン・チェックボックスの
// 上から始まった操作はドラッグとして扱わない(タップの邪魔をしない)。
// しきい値を超えたらそれぞれの処理を呼び、そうでなければ元の位置へ戻す。
// 一定以上ドラッグした場合は、指を離した直後に発火するclickイベント(詳細パネルを開く処理)を
// 1回だけ握りつぶす。そうしないとスワイプ操作のたびに詳細パネルも一緒に開いてしまう。
function attachSwipeGestures(li, content, completeBg, skipBg, t, onTap) {
  const threshold = 0.32;
  const dragMinDistance = 6;
  let dragging = false;
  let startX = 0;
  let dx = 0;
  let width = 0;
  let suppressNextClick = false;

  function onDown(e) {
    if (e.target.closest("button, input, a")) return;
    dragging = true;
    startX = e.clientX;
    dx = 0;
    width = li.offsetWidth;
    content.style.transition = "none";
  }
  function onMove(e) {
    if (!dragging) return;
    dx = e.clientX - startX; // 右=完了トグル、左=スキップトグル
    completeBg.style.display = dx >= 0 ? "flex" : "none";
    skipBg.style.display = dx < 0 ? "flex" : "none";
    content.style.transform = `translateX(${dx}px)`;
  }
  function onUp() {
    if (!dragging) return;
    dragging = false;
    content.style.transition = "transform 0.2s ease";
    if (Math.abs(dx) > dragMinDistance) suppressNextClick = true;
    if (dx > width * threshold) {
      content.style.transform = `translateX(${width}px)`;
      setTimeout(() => toggleTodoDone(t), 140);
    } else if (dx < -width * threshold) {
      content.style.transform = `translateX(-${width}px)`;
      setTimeout(() => toggleTodoSkip(t), 140);
    } else {
      content.style.transform = "translateX(0)";
    }
    dx = 0;
  }

  content.style.touchAction = "pan-y";
  content.addEventListener("pointerdown", onDown);
  content.addEventListener("pointermove", onMove);
  content.addEventListener("pointerup", onUp);
  content.addEventListener("pointercancel", onUp);

  li.addEventListener("click", () => {
    if (suppressNextClick) {
      suppressNextClick = false;
      return;
    }
    onTap();
  });
}

// カードの後ろ倒しボタン(PC)と詳細パネルのボタン(スマホ)の両方から使う
async function rescheduleTodo(t, kind) {
  const { due_date, due_time } = computeReschedule(t, kind);
  const prev = { due_date: t.due_date, due_time: t.due_time };
  await optimistic(
    () => { syncTodoInCaches(t.id, { due_date, due_time }); },
    () => { syncTodoInCaches(t.id, prev); },
    async () => {
      await api(`/api/todos/${t.id}/due`, { method: "PUT", body: JSON.stringify({ due_date, due_time }) });
      afterTodoMutation({ refreshCalendar: true });
    },
  );
}

function canReschedule(t) {
  // 毎日のワークアウトToDoは後ろ倒ししない(時刻を付けるとその時刻で期限切れになり、明日へ送ると今日の分が消える)
  return !t.done && !t.skipped && t.due_date && (isOverdue(t) || t.due_date === todayStr()) && !isWorkoutTodo(t);
}

function renderTodoItem(t, list) {
  const li = document.createElement("li");
  // id無し=追加直後に手元で先に出した仮の行(サーバーのidが届くまで操作させない。2026-09-29)
  if (t.id == null) {
    li.classList.add("todo-pending");
    li.inert = true;
  }
  if (t.id != null) li.dataset.todoId = t.id;
  if (t.id != null && t.id === kbSelectedTodoId) li.classList.add("kb-selected");
  if (t.done) li.classList.add("done");
  if (t.skipped) li.classList.add("skipped");
  const overdue = isOverdue(t);
  if (overdue) li.classList.add("overdue");
  if (!t.done && !t.skipped && t.due_date === todayStr() && !overdue) li.classList.add("due-today");
  if (t.priority === "high") li.classList.add("priority-high");
  // 今日が期限のものは「Today」見出しの下に並ぶので日付は重複。時刻があれば時刻だけ残す(2026-09-27)
  const dueLabel = !t.due_date ? ""
    : t.due_date === todayStr() ? (t.due_time ? `${ICONS.clock} ${t.due_time}` : "")
    : `${ICONS.calendar} ${t.due_date}${t.due_time ? " " + t.due_time : ""}`;
  const recurLabel = recurrenceLabel(t.recurrence);
  const priorityLabel = t.priority && t.priority !== "medium" ? `[${PRIORITY_LABEL[t.priority] || t.priority}] ` : "";
  const noteMark = t.note ? ` ${ICONS.note}` : "";
  const showReschedule = canReschedule(t);
  const dotColor = t.category ? colorFor(t.category) : "var(--border)";
  li.innerHTML = `
    <div class="todo-swipe-bg ${t.done ? "undo" : "complete"}">
      ${t.done ? `${ICONS.repeat} Mark incomplete` : `${ICONS.check} Mark complete`}
    </div>
    <div class="todo-swipe-bg skip-bg ${t.skipped ? "unskip" : "skip"}">
      ${t.skipped ? `${ICONS.repeat} Unskip` : `${ICONS.skip} Skip`}
    </div>
    <div class="todo-swipe-content">
      <div class="todo-card-top">
        <input type="checkbox" ${t.done ? "checked" : ""}>
        <span class="todo-card-dot" style="background:${dotColor}"></span>
        <div class="todo-card-main">
          <span class="todo-card-title" title="${escapeHtml(t.title)}">${priorityLabel}${escapeHtml(t.title)}${noteMark}</span>
          <span class="todo-card-meta">${t.category || ""} ${dueLabel}${recurLabel}${t.skipped ? " · Skipped" : ""}${countsAsStudyTodo(t) ? "" : " · Not counted"}${isWorkoutTodo(t) && !t.done && !t.skipped ? " · Auto-checked by Workout" : ""}${lifeGoalChip(t)}</span>
        </div>
        <div class="todo-card-actions">
          ${showReschedule ? `
            <div class="reschedule-row">
              <button type="button" class="reschedule-btn" data-kind="+30">+30 min</button>
              <button type="button" class="reschedule-btn" data-kind="+60">+1 hr</button>
              <button type="button" class="reschedule-btn" data-kind="tomorrow">Tomorrow</button>
            </div>
          ` : ""}
          ${!t.done && !t.skipped && t.category && !isWorkoutTodo(t) ? `<button class="play-btn" title="Start recording">${ICONS.play}</button>` : ""}
          ${!t.done ? `<button class="skip-btn" title="${t.skipped ? "Unskip" : "Skip (don't carry over, keep record)"}">${ICONS.skip}</button>` : ""}
          <button class="delete-btn" title="Delete">${ICONS.trash}</button>
        </div>
      </div>
    </div>
  `;
  li.querySelector("input").addEventListener("click", (e) => {
    e.stopPropagation();
    toggleTodoDone(t);
  });
  const playBtn = li.querySelector(".play-btn");
  if (playBtn) {
    playBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openStartPanel(t.category, t.id);
    });
  }
  const skipBtn = li.querySelector(".skip-btn");
  if (skipBtn) {
    skipBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleTodoSkip(t);
    });
  }
  li.querySelector(".delete-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    deleteTodo(t);
  });
  li.querySelectorAll(".reschedule-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      rescheduleTodo(t, btn.dataset.kind);
    });
  });
  attachSwipeGestures(
    li,
    li.querySelector(".todo-swipe-content"),
    li.querySelector(".todo-swipe-bg:not(.skip-bg)"),
    li.querySelector(".skip-bg"),
    t,
    () => openTodoDetail(t)
  );
  li.classList.add("clickable");
  list.appendChild(li);
}

function todoGroupOf(t) {
  if (t.done) return "done";
  if (t.skipped) return "skipped";
  if (!t.due_date) return "none";
  const today = todayStr();
  if (isOverdue(t)) return "overdue";
  if (t.due_date === today) return "today";
  const weekAhead = new Date();
  weekAhead.setDate(weekAhead.getDate() + 7);
  if (t.due_date <= formatLocalDate(weekAhead)) return "week";
  return "later";
}

let allTodos = [];
let lifeTree = null; // /api/life-treeの内容(人生ツリー)。ToDoの行のラベルとTree画面で使う
let kbSelectedTodoId = null; // ToDoタブでキーボード選択中のtodo(handleTodoKey参照)
let doneExpanded = false;
let skippedExpanded = false;

function applyTodoFilters(todos) {
  const search = document.getElementById("todo-search").value.trim().toLowerCase();
  const category = document.getElementById("todo-filter-category").value;
  const todayOnly = document.getElementById("todo-filter-today").checked;
  const today = todayStr();
  return todos.filter((t) => {
    if (search && !t.title.toLowerCase().includes(search)) return false;
    if (category && t.category !== category) return false;
    if (todayOnly && !(t.due_date === today || (!t.due_date && !t.done))) return false;
    return true;
  });
}

function renderTodos() {
  const todos = applyTodoFilters(allTodos);
  const groupsEl = document.getElementById("todo-groups");
  groupsEl.innerHTML = "";

  const groups = { overdue: [], today: [], week: [], later: [], none: [], done: [], skipped: [] };
  todos.forEach((t) => groups[todoGroupOf(t)].push(t));

  const sections = [
    ["overdue", "Overdue"],
    ["today", "Today"],
    ["week", "This week"],
    ["later", "Later"],
    ["none", "No due date"],
    ["done", "Done"],
    ["skipped", "Skipped"],
  ];
  const collapsedState = { done: doneExpanded, skipped: skippedExpanded };

  sections.forEach(([key, label]) => {
    if (groups[key].length === 0) return;
    const h = document.createElement("h3");
    if (key === "done" || key === "skipped") {
      h.classList.add("collapsible");
      h.textContent = `${collapsedState[key] ? "▼" : "▶"} ${label}(${groups[key].length})`;
      h.addEventListener("click", () => {
        if (key === "done") doneExpanded = !doneExpanded;
        else skippedExpanded = !skippedExpanded;
        renderTodos();
      });
    } else {
      h.textContent = `${label}(${groups[key].length})`;
    }
    groupsEl.appendChild(h);
    const ul = document.createElement("ul");
    ul.className = "list";
    if ((key === "done" || key === "skipped") && !collapsedState[key]) ul.style.display = "none";
    groups[key].forEach((t) => renderTodoItem(t, ul));
    groupsEl.appendChild(ul);
  });

  if (todos.length === 0) {
    groupsEl.innerHTML = "<p class='meta'>No matching tasks</p>";
  }

  // 毎日のワークアウトToDoは明日へ送らない(送ると、このボタンが他のToDoが無い日も毎日出てしまう)
  const deferCandidates = [...groups.overdue, ...groups.today].filter((t) => t.priority !== "high" && !isWorkoutTodo(t));
  const deferBtn = document.getElementById("defer-today-btn");
  deferBtn.classList.toggle("hidden", deferCandidates.length === 0);
  deferBtn.onclick = async () => {
    if (!confirm(`Push ${deferCandidates.length} non-high-priority task(s) to tomorrow?`)) return;
    const prevList = deferCandidates.map((t) => ({ t, due_date: t.due_date }));
    await optimistic(
      () => { deferCandidates.forEach((t) => { t.due_date = addDaysToDate(todayStr(), 1); }); renderTodos(); },
      () => { prevList.forEach(({ t, due_date }) => { t.due_date = due_date; }); renderTodos(); },
      async () => {
        await Promise.all(
          deferCandidates.map((t) =>
            api(`/api/todos/${t.id}/due`, {
              method: "PUT",
              body: JSON.stringify({ due_date: t.due_date, due_time: t.due_time || null }),
            })
          )
        );
        loadCalendar();
      },
    );
  };
}

// paintCache: 起動時だけtrue(2026-11-06)。前回の一覧を先に描く。期限切れは、このあと自動でスキップされるものなので
// 描く時点で最初から「スキップ済み」として隠す(スキップされるまで一覧に残って見えるのを防ぐ)。
// 起動以外(操作のあとの取り直し)で古いキャッシュを一瞬でも描くとちらつくので使わない
async function loadTodos({ paintCache = false } = {}) {
  let fresh = false;
  if (paintCache) {
    cacheGet("/api/todos?recent_days=30").then((cached) => {
      if (fresh || !Array.isArray(cached)) return;
      allTodos = cached.map((t) => (!t.done && !t.skipped && isOverdue(t) && !isWorkoutTodo(t) ? { ...t, skipped: true } : t));
      renderTodos();
    });
  }
  allTodos = await api("/api/todos?recent_days=30");
  fresh = true;
  renderTodos();
}

// ---- ワークアウト連携(2026-10-30) ----
// 毎日の「ワークアウト(2分〜)」ToDoは、ワークアウトアプリの記録で自動で済みになる(main.pyのworkout_sync)。
// 計画: Vault アプリ開発/Compass/2026-10-30_CompassのToDoにワークアウトを出す計画.md
const WORKOUT_TODO_TITLE = "ワークアウト(2分〜)"; // main.pyのWORKOUT_TODO_TITLEと同じ
const WORKOUT_APP_URL = "https://workout-three-delta.vercel.app/";
function isWorkoutTodo(t) {
  return t.title === WORKOUT_TODO_TITLE;
}
function openWorkoutApp() {
  window.open(WORKOUT_APP_URL, "_blank", "noopener");
}

// 未完了のワークアウトToDoがあれば、ワークアウトの記録と照らして済みにする。済みになった分があれば
// 次回分の行も増えているので取り直す。戻り値はサーバーの応答(通信できなければnull)
async function syncWorkoutTodos({ fresh = false } = {}) {
  if (!allTodos.some((t) => t.id != null && isWorkoutTodo(t) && !t.done && !t.skipped)) return null;
  let r;
  try {
    r = await api(`/api/workout/sync${fresh ? "?fresh=1" : ""}`, { method: "POST" });
  } catch (err) {
    console.error("workout sync failed:", err);
    return null;
  }
  if (r.done_ids.length) {
    await loadTodos();
    loadLifeTree().catch(() => {});
  }
  return r;
}

// 画面に戻ってきた時は、1分のキャッシュを使わずにすぐ確かめる。ワークアウトをホーム画面のアイコンから
// 直接開いてやった場合も、戻った直後に済みにするため(未完了のワークアウトToDoがある時だけ通信する)
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    syncWorkoutTodos({ fresh: true });
    loadDeviceLockStatuses();
    loadScreenBudget();
  }
});

// 期限(due_date/due_time)を過ぎても未完了・未スキップのまま残っているToDoは、次にアプリを
// 開いた時に警告した上で自動的にスキップ扱いにする(いつまでも一覧に残り続けて埋もれるのを防ぐ)。
// isOverdue()は既にdone/skippedを除外しているので、ここでの対象はまだ手つかずの期限切れのみ。
// ワークアウトのToDoは例外: 警告を出さずに黙ってスキップする(休んだ翌日に失敗を見せない)。また、
// オフラインで記録して後から同期された日を「やらなかった」にしないよう、スキップの前にキャッシュなしで
// ワークアウトに確かめ直し、確かめられなかった時は今回はスキップしない(次に開いた時にもう一度)。
// 戻り値はスキップした件数(呼び出し元が他の表示を取り直すかの判断に使う)
// 2026-11-06: 起動の待ち時間を減らすため、(1)alertで止めずトーストで知らせる (2)スキップは先に画面へ反映し、
// サーバーへの送信は裏で行う(失敗した分は元に戻して次に開いた時に再試行) (3)ワークアウトの確かめ直し
// (別アプリへの通信)はそれ以外のスキップの後ろに回す。呼び出し側はawaitしなくてよい
async function autoSkipOverdueTodos() {
  const overdueOf = () => allTodos.filter((t) => t.id != null && !t.done && !t.skipped && isOverdue(t));
  let anyRecurring = false;
  let skippedCount = 0;

  // 画面に先に反映→サーバーへ送る。送れなかった分は未スキップに戻す
  const skipAll = async (list) => {
    if (!list.length) return;
    list.forEach((t) => {
      t.skipped = true;
      t.done = false;
    });
    renderTodos();
    const results = await Promise.allSettled(
      list.map((t) => api(`/api/todos/${t.id}/skip?reason=overdue`, { method: "POST" }))
    );
    // 送信中にloadTodosが一覧を取り直していると、list内のオブジェクトはもう画面の一覧のものではない
    // (取り直しの返事が送信前の状態だと巻き戻る)。なのでidで今の一覧に結果を当て直す
    const okIds = new Set();
    const failedIds = new Set();
    results.forEach((r, i) => {
      if (r.status === "fulfilled") {
        skippedCount++;
        okIds.add(list[i].id);
        if (list[i].recurrence) anyRecurring = true;
      } else {
        console.error("auto-skip failed:", r.reason);
        failedIds.add(list[i].id);
      }
    });
    allTodos.forEach((t) => {
      if (okIds.has(t.id)) {
        t.skipped = true;
        t.done = false;
      } else if (failedIds.has(t.id)) {
        t.skipped = false;
      }
    });
    renderTodos();
  };

  const loud = overdueOf().filter((t) => !isWorkoutTodo(t));
  if (loud.length) {
    const names = loud.map((t) => t.title);
    showToast(`Skipped ${loud.length} overdue: ${names.slice(0, 2).join(", ")}${names.length > 2 ? ` +${names.length - 2}` : ""}`, null, 6000);
  }
  await skipAll(loud);

  // ワークアウトは警告なしで黙ってスキップする。先に確かめ直し、確かめられなかった時は今回はスキップしない
  if (overdueOf().some(isWorkoutTodo)) {
    const r = await syncWorkoutTodos({ fresh: true }); // 記録があった日の分は、ここで済みになって一覧から外れる
    if (r && (r.ok || !r.configured)) await skipAll(overdueOf().filter(isWorkoutTodo));
  }

  // 繰り返しToDoは/skip側で次回分の行がサーバーに追加生成されるため、その分を拾うために再取得する
  if (anyRecurring) loadTodos();
  if (skippedCount) loadTodoStats();
  return skippedCount;
}

["todo-search", "todo-filter-category", "todo-filter-today"].forEach((id) => {
  document.getElementById(id).addEventListener("input", renderTodos);
});

function renderTodoStats(stats) {
  const el = document.getElementById("todo-stats");
  const maxDaily = Math.max(1, ...stats.daily.map((d) => d.c));
  const barsHtml = stats.daily
    .map((d) => `
      <div class="stat-bar-row">
        <span class="meta">${d.d.slice(5)}</span>
        <div class="stat-bar-track"><div class="stat-bar-fill" style="width:${(d.c / maxDaily) * 100}%"></div></div>
        <span class="meta">${d.c}</span>
      </div>
    `)
    .join("");
  el.innerHTML = `
    <p>Completed: ${stats.done}/${stats.total} (${stats.rate}%)</p>
    ${stats.missed ? `<p class="meta">${stats.missed} missed (overdue, counted as not done)</p>` : ""}
    ${stats.skipped ? `<p class="meta">${stats.skipped} skipped by choice (not counted)</p>` : ""}
    ${stats.daily.length ? `<p class="meta">Completions in the last 7 days</p>${barsHtml}` : ""}
  `;
}

async function loadTodoStats() {
  const stats = await api("/api/todos/stats");
  renderTodoStats(stats);
}

// ---------- ToDoタブ横の「今日の予定」「今日の勉強時間」(PC幅のみ表示, 2026-09-27) ----------
// PCではToDoが数件だと右側が空白だらけだったため、その日の行動に直結する情報で埋める。
// 予定は「始めるきっかけ」、科目別の勉強時間は「やった分がすぐ見えるごほうび」として置く。
let lastTodayScheduleEvents = [];

async function loadTodayPanel() {
  const today = todayStr();
  const [y, m] = today.split("-").map(Number);
  const renderEvents = (rows) => {
    lastTodayScheduleEvents = rows.filter((e) => (e.occurrence_date || e.date) === today);
    renderTodaySchedule(lastTodayScheduleEvents.filter((e) => !pendingEventDeleteIds.has(e.id)));
  };
  let latestDaily = null;
  let latestProgress = null;
  const tryRenderStudy = () => {
    if (latestDaily !== null && latestProgress !== null) {
      renderTodayStudy(latestDaily.filter((r) => r.d === today && r.total_minutes > 0), latestProgress);
    }
  };
  const [eventsRes, dailyRes, progressRes] = await Promise.allSettled([
    apiCached(`/api/events?year=${y}&month=${m}`, renderEvents),
    apiCached("/api/study-logs/daily", (rows) => { latestDaily = rows; tryRenderStudy(); }),
    apiCached("/api/study-logs/progress", (p) => { latestProgress = p; tryRenderStudy(); }),
  ]);
  if (eventsRes.status === "rejected" && !lastTodayScheduleEvents.length) renderTodaySchedule(null);
  if (dailyRes.status === "rejected" || progressRes.status === "rejected") {
    if (latestDaily === null || latestProgress === null) renderTodayStudy(null, null);
  }
}

function renderTodaySchedule(events) {
  const el = document.getElementById("today-schedule");
  if (events === null) {
    el.innerHTML = `<p class="today-empty">Couldn't load events</p>`;
    return;
  }
  events.sort((a, b) => (a.start_time || "").localeCompare(b.start_time || ""));
  el.innerHTML = `
    ${events.map((e, i) => `
      <button type="button" class="today-event" data-i="${i}">
        <span class="today-event-time">${e.start_time || "All day"}</span>
        <i style="background:${eventColor(e)}"></i>
        <span class="today-event-title">${escapeHtml(e.title)}</span>
      </button>`).join("") || `<p class="today-empty">No events today</p>`}
    <button type="button" class="link-btn" id="today-add-event">+ Add event</button>
  `;
  el.querySelectorAll(".today-event").forEach((btn) => {
    btn.addEventListener("click", () => openEventDetail(events[Number(btn.dataset.i)]));
  });
  el.querySelector("#today-add-event").addEventListener("click", () => {
    openEventAddPanel({ date: todayStr() });
  });
}

function renderTodayStudy(rows, progress) {
  const el = document.getElementById("today-study");
  if (rows === null || progress === null) {
    el.innerHTML = `<p class="today-empty">Couldn't load study time</p>`;
    return;
  }
  const max = Math.max(1, ...rows.map((r) => r.total_minutes));
  el.innerHTML = `
    <div class="today-study-total">${progress.today_minutes} <span>${progress.daily_minimum_minutes ? `/ ${progress.daily_minimum_minutes} ` : ""}min</span></div>
    ${rows.map((r) => `
      <div class="today-study-row">
        <span class="today-study-subject">${escapeHtml(r.subject)}</span>
        <span class="today-study-bar"><i style="width:${(r.total_minutes / max) * 100}%;background:${colorFor(r.subject)}"></i></span>
        <span class="today-study-min">${r.total_minutes} min</span>
      </div>`).join("") || `<p class="today-empty">Nothing yet today</p>`}
  `;
}

document.getElementById("today-study").addEventListener("click", () => switchTab("tab-study"));

const todoAddPanel = document.getElementById("todo-add-panel");
const todoAddBackdrop = document.getElementById("todo-add-backdrop");

function openTodoAddPanel() {
  todoAddPanel.classList.remove("hidden");
  todoAddBackdrop.classList.remove("hidden");
  showCalTouched["todo-show-cal"] = false;
  syncShowCalDefault("todo-show-cal", selectedRecurrenceDays.size > 0);
  document.getElementById("todo-title").focus();
}

function closeTodoAddPanel() {
  todoAddPanel.classList.add("hidden");
  todoAddBackdrop.classList.add("hidden");
}

document.getElementById("todo-add-close").addEventListener("click", closeTodoAddPanel);
todoAddBackdrop.addEventListener("click", closeTodoAddPanel);

document.querySelectorAll("[data-quick]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const dateInput = document.getElementById(btn.dataset.quickTarget || "todo-due-date");
    const quick = btn.dataset.quick;
    if (quick === "clear") {
      dateInput.value = "";
      return;
    }
    const d = new Date();
    if (quick === "tomorrow") d.setDate(d.getDate() + 1);
    if (quick === "nextweek") d.setDate(d.getDate() + 7);
    dateInput.value = formatLocalDate(d);
  });
});

// ---------- show on calendar (2026-10-02) ----------
// 月カレンダーのマス目にそのToDoを出すか。初期値は「単発ならON・繰り返しならOFF」で、
// 手で切り替えるまでは繰り返しの設定に合わせて自動で変わる(毎回判断する手間を省くため)。
// 値の無い古いキャッシュ(列の追加前)も同じ規則で扱う
function showsOnCalendar(t) {
  return t.show_on_calendar == null ? !t.recurrence : !!t.show_on_calendar;
}

const showCalTouched = { "todo-show-cal": false, "todo-detail-show-cal": false };

function syncShowCalDefault(id, hasRecurrence) {
  if (!showCalTouched[id]) document.getElementById(id).checked = !hasRecurrence;
}

Object.keys(showCalTouched).forEach((id) => {
  document.getElementById(id).addEventListener("change", () => {
    showCalTouched[id] = true;
  });
});

// ---------- recurrence weekday picker ----------

const selectedRecurrenceDays = new Set();

// 以前は".weekday-btn"を画面全体から拾っていて、予定やToDo詳細の曜日ボタンの見た目まで書き換えていた
function setRecurrenceDays(days) {
  selectedRecurrenceDays.clear();
  days.forEach((d) => selectedRecurrenceDays.add(d));
  document.querySelectorAll("#todo-recurrence-picker .weekday-btn").forEach((btn) => {
    btn.classList.toggle("active", selectedRecurrenceDays.has(btn.dataset.day));
  });
  syncShowCalDefault("todo-show-cal", selectedRecurrenceDays.size > 0);
}

document.querySelectorAll("#todo-recurrence-picker .weekday-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const day = btn.dataset.day;
    if (selectedRecurrenceDays.has(day)) {
      selectedRecurrenceDays.delete(day);
    } else {
      selectedRecurrenceDays.add(day);
    }
    btn.classList.toggle("active", selectedRecurrenceDays.has(day));
    syncShowCalDefault("todo-show-cal", selectedRecurrenceDays.size > 0);
  });
});

document.querySelectorAll("#todo-form [data-recur-preset]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const preset = btn.dataset.recurPreset;
    if (preset === "daily") setRecurrenceDays(WEEKDAY_ORDER);
    else if (preset === "weekdays") setRecurrenceDays(["mon", "tue", "wed", "thu", "fri"]);
    else setRecurrenceDays([]);
  });
});

const selectedDetailRecurrenceDays = new Set();

function setDetailRecurrenceDays(days) {
  selectedDetailRecurrenceDays.clear();
  days.forEach((d) => selectedDetailRecurrenceDays.add(d));
  document.querySelectorAll("#todo-detail-recurrence-picker .weekday-btn").forEach((btn) => {
    btn.classList.toggle("active", selectedDetailRecurrenceDays.has(btn.dataset.day));
  });
  syncShowCalDefault("todo-detail-show-cal", selectedDetailRecurrenceDays.size > 0);
}

document.querySelectorAll("#todo-detail-recurrence-picker .weekday-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const day = btn.dataset.day;
    if (selectedDetailRecurrenceDays.has(day)) {
      selectedDetailRecurrenceDays.delete(day);
    } else {
      selectedDetailRecurrenceDays.add(day);
    }
    btn.classList.toggle("active", selectedDetailRecurrenceDays.has(day));
    syncShowCalDefault("todo-detail-show-cal", selectedDetailRecurrenceDays.size > 0);
  });
});

document.querySelectorAll("#todo-detail-form [data-recur-preset]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const preset = btn.dataset.recurPreset;
    if (preset === "daily") setDetailRecurrenceDays(WEEKDAY_ORDER);
    else if (preset === "weekdays") setDetailRecurrenceDays(["mon", "tue", "wed", "thu", "fri"]);
    else setDetailRecurrenceDays([]);
  });
});

// ---------- category management ----------

const CATEGORY_COLOR_PALETTE = ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181", "#9085e9", "#e66767"];
let allCategories = [];
let categoryColorMap = {};

function colorFor(subjectName) {
  return categoryColorMap[subjectName] || "#6b7280";
}

// 予定の色: その予定だけの上書き(events.color)があればそれ、なければカテゴリの色
function eventColor(ev) {
  return ev.color || colorFor(ev.category || "");
}

// preferCache: 起動時用。前回のカテゴリーが端末に残っていればそれで即描画して返り、
// 最新の取得は裏で続ける(起動処理全体がこの1往復を待たされないように、2026-09-28)。
// カテゴリーを編集した直後など、最新を確実に反映したい呼び出し元は従来通りawaitで待てる。
async function loadCategories({ preferCache = false } = {}) {
  if (preferCache) {
    const cached = await cacheGet("/api/categories");
    if (cached) {
      applyCategories(cached);
      api("/api/categories").then(applyCategories).catch((err) => console.error("categories refresh failed:", err));
      return;
    }
  }
  applyCategories(await api("/api/categories"));
}

// スマホ利用時間・ToDo達成率の計算に入るToDoか(main.pyのSTUDY_TODO_FILTERと同じ判定)
// カテゴリ未取得の間や、counts_as_study列が無い古いキャッシュでは印を出さない(誤って「Not counted」と出さないため)
function countsAsStudyTodo(t) {
  if (!allCategories.length) return true;
  const cat = allCategories.find((c) => c.name === t.category);
  if (!cat) return false;
  return cat.counts_as_study === undefined || !!cat.counts_as_study;
}

function applyCategories(cats) {
  allCategories = cats;

  // 色はカテゴリごとに保存した固定色(2026-11-05〜)。未設定の古いキャッシュだけ、従来の並び順の自動配色
  categoryColorMap = {};
  cats.forEach((c, i) => {
    categoryColorMap[c.name] = c.color || CATEGORY_COLOR_PALETTE[i % CATEGORY_COLOR_PALETTE.length];
  });

  renderQuickSubjects(cats);
  populateEventCategorySelect(cats);

  const list = document.getElementById("category-list");
  list.innerHTML = "";
  cats.forEach((c) => renderCategoryItem(c, list));

  const addSelect = document.getElementById("todo-category");
  const detailSelect = document.getElementById("todo-detail-category");
  const filterSelect = document.getElementById("todo-filter-category");
  const addCurrent = addSelect.value;
  const detailCurrent = detailSelect.value;
  const filterCurrent = filterSelect.value;
  const optionsHtml = cats.map((c) => `<option value="${escapeHtml(c.name)}">${escapeHtml(c.name)}</option>`).join("");
  // 追加・編集フォームは「カテゴリなし」を先頭(=初期値)に置く。選び忘れた生活ToDo(玉ねぎを買う等)が
  // 先頭のEnglish扱いになって勉強の達成率に混ざるのを防ぐため(2026-10-02)
  const noCategoryOption = `<option value="">No category</option>`;
  addSelect.innerHTML = noCategoryOption + optionsHtml;
  detailSelect.innerHTML = noCategoryOption + optionsHtml;
  filterSelect.innerHTML = `<option value="">Category: All</option>` + optionsHtml;
  addSelect.value = "";
  if (cats.some((c) => c.name === addCurrent)) addSelect.value = addCurrent;
  if (cats.some((c) => c.name === detailCurrent)) detailSelect.value = detailCurrent;
  filterSelect.value = filterCurrent;
  renderTodos(); // カテゴリの「Study」設定が変わると各ToDoの「Not counted」表示も変わるため
}

function renderCategoryItem(cat, list) {
  const li = document.createElement("li");
  li.innerHTML = `
    <button type="button" class="cat-color-dot" style="background:${colorFor(cat.name)}" title="Color" aria-label="Change color"></button>
    <input type="text" class="category-name-input" value="${escapeHtml(cat.name)}">
    <label class="checkbox-label" title="Count tasks in this category toward screen budget & completion rate">
      <input type="checkbox" class="category-study-toggle" ${cat.counts_as_study ? "checked" : ""}> Study
    </label>
    <button class="delete-btn" title="Delete" aria-label="Delete ${escapeHtml(cat.name)}">×</button>
  `;
  const input = li.querySelector(".category-name-input");
  const colorDot = li.querySelector(".cat-color-dot");
  colorDot.addEventListener("click", () => {
    const open = li.querySelector(".cat-color-pop");
    if (open) {
      open.remove();
      return;
    }
    const pop = document.createElement("div");
    pop.className = "cat-color-pop";
    pop.innerHTML = CATEGORY_COLOR_PALETTE.map(
      (c) => `<button type="button" class="color-swatch${colorFor(cat.name) === c ? " active" : ""}" data-color="${c}" style="background:${c}" aria-label="${c}"></button>`,
    ).join("");
    pop.querySelectorAll("button").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const prev = cat.color;
        const color = btn.dataset.color;
        cat.color = color;
        categoryColorMap[cat.name] = color;
        colorDot.style.background = color;
        pop.remove();
        renderCategoryChips("event-category");
        renderCategoryChips("event-detail-category");
        renderQuickSubjects(allCategories);
        renderTodos();
        renderCalendarView();
        loadTodayPanel();
        try {
          await api(`/api/categories/${cat.id}`, { method: "PUT", body: JSON.stringify({ color }) });
          loadStudyChart();
          loadStudyLogList();
          if (typeof loadOverview === "function") loadOverview();
        } catch (err) {
          cat.color = prev;
          if (prev) categoryColorMap[cat.name] = prev;
          colorDot.style.background = colorFor(cat.name);
          renderTodos();
          renderCalendarView();
          loadTodayPanel();
          showToast("Couldn't change color. Try again.");
        }
      });
    });
    li.appendChild(pop);
  });
  const studyToggle = li.querySelector(".category-study-toggle");
  studyToggle.addEventListener("change", async () => {
    const prev = cat.counts_as_study;
    cat.counts_as_study = studyToggle.checked ? 1 : 0;
    renderQuickSubjects(allCategories);
    renderTodos(); // 「Not counted」表示を即時に切り替える
    try {
      await api(`/api/categories/${cat.id}`, {
        method: "PUT",
        body: JSON.stringify({ counts_as_study: studyToggle.checked }),
      });
      loadTodoStats();
      loadScreenBudget();
    } catch (err) {
      cat.counts_as_study = prev;
      studyToggle.checked = !!prev;
      renderQuickSubjects(allCategories);
      renderTodos();
      showToast("Couldn't update setting. Try again.");
    }
  });
  input.addEventListener("change", async () => {
    const newName = input.value.trim();
    if (!newName || newName === cat.name) {
      input.value = cat.name;
      return;
    }
    const oldName = cat.name;
    cat.name = newName; // 体感を即時にする。選択肢(todo-category等)の再構築はfinallyのloadCategoriesに任せる
    try {
      await api(`/api/categories/${cat.id}`, { method: "PUT", body: JSON.stringify({ name: newName }) });
      loadTodos();
      loadCalendar();
      reloadStudyViews();
    } catch (err) {
      cat.name = oldName;
      showToast("Couldn't rename category. Try again.");
    } finally {
      loadCategories();
    }
  });
  li.querySelector(".delete-btn").addEventListener("click", async () => {
    // 科目ボタン・フィルターから丸ごと消えるので、設定画面での押し間違いに備えて確認を挟む(2026-09-27)
    if (!confirm(`Delete the category "${cat.name}"?`)) return;
    const idx = allCategories.indexOf(cat);
    li.remove();
    if (idx !== -1) allCategories.splice(idx, 1);
    try {
      await api(`/api/categories/${cat.id}`, { method: "DELETE" });
    } catch (err) {
      showToast("Couldn't delete. Check your connection and try again.");
    } finally {
      loadCategories();
    }
  });
  list.appendChild(li);
}

guardedSubmit(document.getElementById("category-form"), async (e) => {
  const name = document.getElementById("category-name").value.trim();
  if (!name) return;
  document.getElementById("category-name").value = "";
  try {
    await api("/api/categories", { method: "POST", body: JSON.stringify({ name }) });
  } catch (err) {
    document.getElementById("category-name").value = name;
    showToast(`Couldn't add "${name}". Try again.`);
  } finally {
    loadCategories();
  }
});

// ---------- settings panel ----------

const settingsPanel = document.getElementById("settings-panel");
const settingsBackdrop = document.getElementById("settings-backdrop");

function openSettingsPanel() {
  settingsPanel.classList.remove("hidden");
  settingsBackdrop.classList.remove("hidden");
}

function closeSettingsPanel() {
  settingsPanel.classList.add("hidden");
  settingsBackdrop.classList.add("hidden");
}

document.getElementById("settings-close").addEventListener("click", closeSettingsPanel);
settingsBackdrop.addEventListener("click", closeSettingsPanel);

const RELEASES = [
  {
    id: "2026-12-13-pc-lock",
    date: "13/12/2026",
    title: "Timed PC lock (Strict & Study modes)",
    items: [
      "Extended Device Lock (S then P) and Study Start Panel to lock your PC (or both Phone and PC) by duration or until a set time",
      "Added Strict (Windows lock screen) and Study apps ok (study apps and whitelisted study sites only) modes synced with FocusGuard",
      "Added early PC unlock via Mio's approval page PIN",
    ],
  },
  {
    id: "2026-12-13",
    date: "13/12/2026",
    title: "Cross-tab symmetry, bug fixes & unified controls",
    items: [
      "Unified ToDo updates across ToDo List, Calendar Day Detail, and Before Bed so completing, skipping, editing, or deleting always syncs immediately to Calendar, Screen Budget, and Life Tree",
      "Added Complete and Start Timer actions to Edit Task, Show-on-calendar tasks & study marks to Calendar Week view, manual Sleep Log entry in Sleep > History, and Edit/Delete for past 14-day Mood logs",
      "Unified Calendar Day Detail shortcuts (X, P, Shift+S, Delete on tasks), fixed Ctrl+Enter across panels and / search from ToDo > Tree, and fixed recurring events in Today's schedule and Mood chart clicks",
    ],
  },
  {
    id: "2026-11-20",
    date: "20/11/2026",
    title: "UI refresh, Light mode & instant Phone Lock",
    items: [
      "Refined Deep Navy palette with full Light / Dark / Auto theme support in Settings > Appearance",
      "Unified Lucide line icons, added + FAB on ToDo, streamlined the Record menu and Start Study options, and fixed Scores card overflow",
      "Phone Lock on Android now triggers local lock immediately via Utility before syncing with the server",
    ],
  },
  {
    id: "2026-11-19",
    date: "19/11/2026",
    title: "Phone lock & update notes",
    items: [
      "Added Phone Lock (duration or until clock time, Strict or Study apps ok) with automatic Do Not Disturb and Mio PIN unlock on /approve",
      "Added a Lock phone option directly inside the study timer start panel",
      "Added this update banner and full changelog history in Settings > App Info",
    ],
  },
  {
    id: "2026-11-06",
    date: "06/11/2026",
    title: "Study > Screen & faster morning launch",
    items: [
      "Added Study > Screen to inspect phone, PC, and tablet usage by hour, app, and 7-day trend",
      "Morning wake-up prompt now opens immediately from cached sleep state and suggests bedtime chips from last night's phone use",
    ],
  },
  {
    id: "2026-11-04",
    date: "04/11/2026",
    title: "Evening gate & morning overview",
    items: [
      "Added morning 7-day study overview and evening YouTube/Instagram gate with 2 weekly skips",
      "Added Sunday-start calendar, multi-day events, and fixed category colors",
    ],
  },
];

const SEEN_RELEASE_KEY = "compass:seenRelease";
const LATEST_RELEASE = RELEASES[0];

function hasUnseenRelease() {
  try {
    return localStorage.getItem(SEEN_RELEASE_KEY) !== LATEST_RELEASE.id;
  } catch {
    return false;
  }
}

function markReleaseSeen() {
  try {
    localStorage.setItem(SEEN_RELEASE_KEY, LATEST_RELEASE.id);
  } catch {
    // 端末に書けなくても画面上の非表示は維持する
  }
}

function formatBuildTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const day = String(d.getDate()).padStart(2, "0");
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const year = d.getFullYear();
  const h24 = d.getHours();
  const ampm = h24 >= 12 ? "pm" : "am";
  const h12 = h24 % 12 || 12;
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${day}/${month}/${year}, ${h12}:${min} ${ampm}`;
}

function initUpdateNotice() {
  const banner = document.getElementById("update-banner");
  const dateEl = document.getElementById("update-banner-date");
  const titleEl = document.getElementById("update-banner-title");
  if (banner && dateEl && titleEl) {
    dateEl.textContent = `Updated (${LATEST_RELEASE.date}):`;
    titleEl.textContent = LATEST_RELEASE.title;
    banner.classList.toggle("hidden", !hasUnseenRelease());
  }
  const latestBox = document.getElementById("settings-latest-release");
  if (latestBox) {
    latestBox.innerHTML = `
      <div class="latest-release-head">
        <span>${escapeHtml(LATEST_RELEASE.title)}</span>
        <span class="meta">${escapeHtml(LATEST_RELEASE.date)}</span>
      </div>
      <ul class="latest-release-items">
        ${LATEST_RELEASE.items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}
      </ul>`;
  }
}

function openChangelogPanel() {
  markReleaseSeen();
  document.getElementById("update-banner")?.classList.add("hidden");
  const list = document.getElementById("changelog-list");
  if (list) {
    list.innerHTML = RELEASES.map((rel, idx) => `
      <div class="changelog-card">
        <div class="changelog-card-head">
          <span>${escapeHtml(rel.title)}${idx === 0 ? '<span class="changelog-badge">Latest</span>' : ""}</span>
          <span class="meta">${escapeHtml(rel.date)}</span>
        </div>
        <ul>${rel.items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>
      </div>`).join("");
  }
  document.getElementById("changelog-backdrop")?.classList.remove("hidden");
  document.getElementById("changelog-panel")?.classList.remove("hidden");
}

function closeChangelogPanel() {
  document.getElementById("changelog-backdrop")?.classList.add("hidden");
  document.getElementById("changelog-panel")?.classList.add("hidden");
}

document.getElementById("update-banner-open")?.addEventListener("click", openChangelogPanel);
document.getElementById("update-banner-close")?.addEventListener("click", () => {
  markReleaseSeen();
  document.getElementById("update-banner")?.classList.add("hidden");
});
document.getElementById("changelog-open-btn")?.addEventListener("click", () => {
  closeSettingsPanel();
  openChangelogPanel();
});
document.getElementById("changelog-close")?.addEventListener("click", closeChangelogPanel);
document.getElementById("changelog-backdrop")?.addEventListener("click", closeChangelogPanel);

async function updateLastUpdated() {
  const el = document.getElementById("settings-last-updated");
  try {
    const { lastUpdated } = await api("/api/build-info");
    el.textContent = `Last updated: ${formatBuildTime(lastUpdated)}`;
  } catch {
    el.textContent = "Last updated: unavailable";
  }
}
initUpdateNotice();
updateLastUpdated();

document.getElementById("todo-time-toggle").addEventListener("click", () => {
  const timeInput = document.getElementById("todo-due-time");
  const notifySelect = document.getElementById("todo-notify");
  const toggleBtn = document.getElementById("todo-time-toggle");
  const showing = timeInput.style.display !== "none";
  if (showing) {
    timeInput.style.display = "none";
    timeInput.value = "";
    notifySelect.style.display = "none";
    notifySelect.value = "";
    toggleBtn.textContent = "+ Add time";
  } else {
    timeInput.style.display = "";
    notifySelect.style.display = "";
    toggleBtn.textContent = "− Remove time";
    timeInput.focus();
    if (timeInput.showPicker) {
      try {
        timeInput.showPicker();
      } catch (err) {
        // showPicker can throw if not called from a direct user gesture on some browsers; ignore
      }
    }
  }
});

document.getElementById("todo-detail-time-toggle").addEventListener("click", () => {
  const timeInput = document.getElementById("todo-detail-due-time");
  const notifySelect = document.getElementById("todo-detail-notify");
  const toggleBtn = document.getElementById("todo-detail-time-toggle");
  const showing = timeInput.style.display !== "none";
  if (showing) {
    timeInput.style.display = "none";
    timeInput.value = "";
    notifySelect.style.display = "none";
    notifySelect.value = "";
    toggleBtn.textContent = "+ Add time";
  } else {
    timeInput.style.display = "";
    notifySelect.style.display = "";
    toggleBtn.textContent = "− Remove time";
    timeInput.focus();
    if (timeInput.showPicker) {
      try {
        timeInput.showPicker();
      } catch (err) {
        // showPicker can throw if not called from a direct user gesture on some browsers; ignore
      }
    }
  }
});

guardedSubmit(document.getElementById("todo-form"), async (e) => {
  const title = document.getElementById("todo-title").value.trim();
  const category = document.getElementById("todo-category").value || null;
  const priority = document.getElementById("todo-priority").value;
  const due_date = document.getElementById("todo-due-date").value || null;
  const due_time = document.getElementById("todo-due-time").value || null;
  const notifyVal = document.getElementById("todo-notify").value;
  const notify_offset_minutes = due_time && notifyVal !== "" ? parseInt(notifyVal, 10) : null;
  const recurrence =
    selectedRecurrenceDays.size > 0 ? WEEKDAY_ORDER.filter((d) => selectedRecurrenceDays.has(d)).join(",") : null;
  const note = document.getElementById("todo-note").value.trim() || null;
  const show_on_calendar = document.getElementById("todo-show-cal").checked;
  if (!title) return;
  const payload = { title, category, priority, due_date, due_time, recurrence, notify_offset_minutes, note, show_on_calendar };
  // 保存を待たずフォームを閉じる(「受け付けた」感を即座に出す)。保存自体はこの後裏で進む
  document.getElementById("todo-title").value = "";
  document.getElementById("todo-category").value = ""; // 毎回「カテゴリなし」に戻す(前回の科目を引き継がない)
  document.getElementById("todo-due-date").value = "";
  document.getElementById("todo-due-time").value = "";
  document.getElementById("todo-due-time").style.display = "none";
  document.getElementById("todo-notify").value = "";
  document.getElementById("todo-notify").style.display = "none";
  document.getElementById("todo-note").value = "";
  document.getElementById("todo-time-toggle").textContent = "+ Add time";
  showCalTouched["todo-show-cal"] = false;
  setRecurrenceDays([]);
  closeTodoAddPanel();
  // 保存と一覧の取り直しを待たず、仮の行として先に一覧へ出す(2026-09-29)
  const tempTodo = {
    ...payload, id: null, done: 0, skipped: 0, created_at: null, completed_at: null,
    notified_at: null, skipped_at: null, skip_reason: null,
  };
  allTodos = [tempTodo, ...allTodos];
  renderTodos();
  try {
    const created = await api("/api/todos", { method: "POST", body: JSON.stringify(payload) });
    if (created?.id != null) {
      tempTodo.id = created.id;
      if (due_date && !calTodosCache.includes(tempTodo)) calTodosCache = [...calTodosCache, tempTodo];
      renderTodos();
      renderCalendarView();
    }
    afterTodoMutation({ recurrenceReload: true });
  } catch (err) {
    allTodos = allTodos.filter((t) => t !== tempTodo);
    renderTodos();
    showToast(`Couldn't add "${title}". Try again.`);
  }
});

// ---------- todo detail panel ----------

let currentDetailTodoId = null;

function openTodoDetail(t) {
  currentDetailTodoId = t.id;
  document.getElementById("todo-detail-title").value = t.title;
  document.getElementById("todo-detail-category").value = t.category || "";
  document.getElementById("todo-detail-priority").value = t.priority || "medium";
  document.getElementById("todo-detail-due-date").value = t.due_date || "";
  const timeInput = document.getElementById("todo-detail-due-time");
  const notifySelect = document.getElementById("todo-detail-notify");
  const toggleBtn = document.getElementById("todo-detail-time-toggle");
  if (t.due_time) {
    timeInput.style.display = "";
    notifySelect.style.display = "";
    toggleBtn.textContent = "− Remove time";
    timeInput.value = t.due_time;
    notifySelect.value = t.notify_offset_minutes != null ? String(t.notify_offset_minutes) : "";
  } else {
    timeInput.style.display = "none";
    notifySelect.style.display = "none";
    toggleBtn.textContent = "+ Add time";
    timeInput.value = "";
    notifySelect.value = "";
  }
  showCalTouched["todo-detail-show-cal"] = true; // 下の曜日の反映で、保存済みの値を上書きしないように
  setDetailRecurrenceDays(t.recurrence ? t.recurrence.split(",") : []);
  document.getElementById("todo-detail-show-cal").checked = showsOnCalendar(t);
  showCalTouched["todo-detail-show-cal"] = false;
  document.getElementById("todo-detail-note").value = t.note || "";
  document.getElementById("todo-detail-status").textContent = "";
  document.getElementById("todo-detail-reschedule").classList.toggle("hidden", !canReschedule(t));
  const completeBtn = document.getElementById("todo-detail-complete");
  if (completeBtn) {
    completeBtn.classList.toggle("hidden", isWorkoutTodo(t));
    completeBtn.textContent = t.done ? "Mark undone" : "Complete";
  }
  const timerBtn = document.getElementById("todo-detail-timer");
  if (timerBtn) {
    timerBtn.classList.toggle("hidden", !!t.done || !!t.skipped || isWorkoutTodo(t));
  }
  const skipBtn = document.getElementById("todo-detail-skip");
  skipBtn.classList.toggle("hidden", !!t.done);
  skipBtn.textContent = t.skipped ? "Unskip" : "Skip";
  document.getElementById("todo-detail-panel").classList.remove("hidden");
  document.getElementById("todo-detail-backdrop").classList.remove("hidden");
}

function closeTodoDetail() {
  document.getElementById("todo-detail-panel").classList.add("hidden");
  document.getElementById("todo-detail-backdrop").classList.add("hidden");
  currentDetailTodoId = null;
}

document.getElementById("todo-detail-close").addEventListener("click", closeTodoDetail);

function currentDetailTodo() {
  return allTodos.find((x) => x.id === currentDetailTodoId) || calTodosCache.find((x) => x.id === currentDetailTodoId);
}

document.querySelectorAll("[data-detail-reschedule]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const t = currentDetailTodo();
    if (!t) return;
    closeTodoDetail();
    rescheduleTodo(t, btn.dataset.detailReschedule);
  });
});

document.getElementById("todo-detail-complete")?.addEventListener("click", () => {
  const t = currentDetailTodo();
  if (!t) return;
  closeTodoDetail();
  toggleTodoDone(t);
});

document.getElementById("todo-detail-timer")?.addEventListener("click", () => {
  const t = currentDetailTodo();
  if (!t) return;
  closeTodoDetail();
  openStartPanel(t.category || t.title, t.id);
});

document.getElementById("todo-detail-skip").addEventListener("click", () => {
  const t = currentDetailTodo();
  if (!t) return;
  closeTodoDetail();
  toggleTodoSkip(t);
});

document.getElementById("todo-detail-delete").addEventListener("click", () => {
  const t = currentDetailTodo();
  if (!t) return;
  closeTodoDetail();
  deleteTodo(t);
});
document.getElementById("todo-detail-backdrop").addEventListener("click", closeTodoDetail);

guardedSubmit(document.getElementById("todo-detail-form"), async (e) => {
  if (!currentDetailTodoId) return;
  const title = document.getElementById("todo-detail-title").value.trim();
  const category = document.getElementById("todo-detail-category").value || null;
  const priority = document.getElementById("todo-detail-priority").value;
  const due_date = document.getElementById("todo-detail-due-date").value || null;
  const due_time = document.getElementById("todo-detail-due-time").value || null;
  const notifyVal = document.getElementById("todo-detail-notify").value;
  const notify_offset_minutes = due_time && notifyVal !== "" ? parseInt(notifyVal, 10) : null;
  const recurrence =
    selectedDetailRecurrenceDays.size > 0
      ? WEEKDAY_ORDER.filter((d) => selectedDetailRecurrenceDays.has(d)).join(",")
      : null;
  const note = document.getElementById("todo-detail-note").value.trim() || null;
  const show_on_calendar = document.getElementById("todo-detail-show-cal").checked;
  if (!title) return;
  const payload = { title, category, priority, due_date, due_time, recurrence, notify_offset_minutes, note, show_on_calendar };
  const todoId = currentDetailTodoId;
  const t = currentDetailTodo();
  const prev = t ? { ...t } : null;
  document.getElementById("todo-detail-status").textContent = "Saved";
  closeTodoDetail();
  await optimistic(
    () => { if (t) syncTodoInCaches(todoId, payload); },
    () => { if (t && prev) syncTodoInCaches(todoId, prev); },
    async () => {
      await api(`/api/todos/${todoId}`, { method: "PUT", body: JSON.stringify(payload) });
      afterTodoMutation({ refreshCalendar: true });
    },
  );
});

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str;
  // innerHTMLは<>&しか変えないので、title="${...}"のような属性値に入れても抜け出せないよう引用符も変える
  return div.innerHTML.replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// ---------- study logs ----------

// ⚡メニューの「Study」に科目を並べる(2026-10-02)。以前はStudyタブ上部の科目ボタンと
// 右下▶のミニメニューの2か所にあったが、記録の入口を⚡1か所にまとめたため、ここだけにした
function renderQuickSubjects(cats) {
  const container = document.getElementById("quick-subjects");
  const studyCats = (cats || []).filter((c) => c.counts_as_study);
  const visibleCats = studyCats.length ? studyCats : (cats || []);
  container.innerHTML = visibleCats
    .map(
      (c) =>
        `<button type="button" class="subject-btn" data-subject="${escapeHtml(c.name)}" style="--subject-color:${colorFor(c.name)}">${escapeHtml(c.name)}</button>`
    )
    .join("");
  container.querySelectorAll(".subject-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      closeQuickPanel();
      openStartPanel(btn.dataset.subject, null);
    });
  });
}

function localDatetimeNow() {
  const now = new Date();
  now.setMinutes(now.getMinutes() - now.getTimezoneOffset());
  return now.toISOString().slice(0, 16); // "YYYY-MM-DDTHH:MM"
}

function nowLocalTimestamp() {
  return `${localDatetimeNow().replace("T", " ")}:00`; // "YYYY-MM-DD HH:MM:SS"
}

function formatElapsed(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = String(Math.floor(totalSec / 60)).padStart(2, "0");
  const sec = String(totalSec % 60).padStart(2, "0");
  return `${min}:${sec}`;
}

// ---------- session start panel (mode / duration / clock-only) ----------

let pendingStart = null; // { subject, todoId }
let startMode = "countup";
let startTrigger = null;

const startBackdrop = document.getElementById("start-backdrop");
const startPanel = document.getElementById("start-panel");

function syncStartOptionsSummary() {
  const el = document.getElementById("start-options-summary");
  if (!el) return;
  const active = [];
  if (document.getElementById("start-clockonly").checked) active.push("Clock-only");
  if (document.getElementById("start-keep-awake").checked) active.push("Keep awake");
  if (document.getElementById("start-reset-on-reopen").checked) active.push("Reset");
  el.textContent = active.length ? active.join(" · ") : "Default";
}

["start-clockonly", "start-keep-awake", "start-reset-on-reopen"].forEach((id) => {
  document.getElementById(id)?.addEventListener("change", syncStartOptionsSummary);
});

function openStartPanel(subject, todoId) {
  if (timerSubject) {
    showToast("A timer is already running");
    return;
  }
  pendingStart = { subject, todoId };
  document.getElementById("start-subject-name").textContent = `Start Study · ${subject}`;
  // 前回その科目で選んだモード・時間・チェック項目を復元する(毎回選び直す手間を省く、2026-09-27)。
  // 「きっかけ」は毎回その時の理由を記録するためのものなので、あえて復元しない
  const prefs = loadStartPrefs(subject);
  // 前回たまたまCountdownを使った設定が記憶され、次回以降も意図せずCountdown(例: 105:00)から
  // 始まって「前回の続きから再開している」と錯覚するのを防ぐため、開く時は毎回Timer(countup)を初期選択にする。
  // Countdownに切り替えた時の分数(prefs.minutes)や他のオプションはそのまま記憶・復元する(2026-11-20)
  setStartMode("countup");
  document.getElementById("start-duration-input").value = prefs.minutes;
  document.getElementById("start-clockonly").checked = prefs.clockOnly;
  document.getElementById("start-keep-awake").checked = prefs.keepAwake;
  document.getElementById("start-reset-on-reopen").checked = prefs.resetOnReopen;
  document.getElementById("start-phone-lock").checked = !!prefs.phoneLock;
  setStartPhoneLockMode(prefs.phoneLockMode || "strict");
  document.getElementById("start-phone-lock-minutes").value = prefs.phoneLockMinutes || 45;
  syncStartPhoneLockVisibility();
  document.getElementById("start-pc-lock").checked = !!prefs.pcLock;
  setStartPcLockMode(prefs.pcLockMode || "strict");
  document.getElementById("start-pc-lock-minutes").value = prefs.pcLockMinutes || 45;
  syncStartPcLockVisibility();
  syncStartOptionsSummary();
  const fold = document.getElementById("start-options-fold");
  if (fold) fold.open = false;
  startTrigger = null;
  document.querySelectorAll("#start-trigger-picker .reason-btn").forEach((b) => {
    b.classList.remove("active");
  });
  startBackdrop.classList.remove("hidden");
  startPanel.classList.remove("hidden");
  // パネル内にフォーカスがないと下のEnter→Startが効かない(キーイベントがパネルに届かない)ため
  document.getElementById("start-begin-btn").focus({ preventScroll: true });
}

function closeStartPanel() {
  pendingStart = null;
  startBackdrop.classList.add("hidden");
  startPanel.classList.add("hidden");
}

document.getElementById("start-close").addEventListener("click", closeStartPanel);
startBackdrop.addEventListener("click", closeStartPanel);

// 端末ごとの使い勝手の記憶なのでlocalStorageで十分(画面スリープ防止などは端末によって欲しい値が違う)
const START_PREFS_KEY = "startPrefs";
const DEFAULT_START_PREFS = {
  mode: "countup",
  minutes: 25,
  clockOnly: false,
  keepAwake: false,
  resetOnReopen: false,
  phoneLock: false,
  phoneLockMode: "strict",
  phoneLockMinutes: 45,
  pcLock: false,
  pcLockMode: "strict",
  pcLockMinutes: 45,
};
let startPhoneLockMode = "strict";
let startPcLockMode = "strict";

function setStartPhoneLockMode(mode) {
  startPhoneLockMode = mode === "study" ? "study" : "strict";
  document.querySelectorAll("#start-phone-lock-mode .period-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.lockMode === startPhoneLockMode);
  });
}

function syncStartPhoneLockVisibility() {
  const checked = document.getElementById("start-phone-lock").checked;
  document.getElementById("start-phone-lock-options").classList.toggle("hidden", !checked);
  document.getElementById("start-phone-lock-duration-row").classList.toggle("hidden", !checked || startMode === "countdown");
}

function setStartPcLockMode(mode) {
  startPcLockMode = mode === "study" ? "study" : "strict";
  document.querySelectorAll("#start-pc-lock-mode .period-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.lockMode === startPcLockMode);
  });
}

function syncStartPcLockVisibility() {
  const checked = document.getElementById("start-pc-lock").checked;
  document.getElementById("start-pc-lock-options").classList.toggle("hidden", !checked);
  document.getElementById("start-pc-lock-duration-row").classList.toggle("hidden", !checked || startMode === "countdown");
}

document.getElementById("start-phone-lock").addEventListener("change", syncStartPhoneLockVisibility);
document.querySelectorAll("#start-phone-lock-mode .period-btn").forEach((btn) => {
  btn.addEventListener("click", () => setStartPhoneLockMode(btn.dataset.lockMode));
});
document.querySelectorAll("#start-phone-lock-duration-row [data-lock-minutes]").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.getElementById("start-phone-lock-minutes").value = btn.dataset.lockMinutes;
  });
});

document.getElementById("start-pc-lock").addEventListener("change", syncStartPcLockVisibility);
document.querySelectorAll("#start-pc-lock-mode .period-btn").forEach((btn) => {
  btn.addEventListener("click", () => setStartPcLockMode(btn.dataset.lockMode));
});
document.querySelectorAll("#start-pc-lock-duration-row [data-lock-minutes]").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.getElementById("start-pc-lock-minutes").value = btn.dataset.lockMinutes;
  });
});

function loadStartPrefs(subject) {
  try {
    const all = JSON.parse(localStorage.getItem(START_PREFS_KEY) || "{}");
    return { ...DEFAULT_START_PREFS, ...(all[subject] || {}) };
  } catch {
    return { ...DEFAULT_START_PREFS };
  }
}

function saveStartPrefs(subject, prefs) {
  try {
    const all = JSON.parse(localStorage.getItem(START_PREFS_KEY) || "{}");
    all[subject] = prefs;
    localStorage.setItem(START_PREFS_KEY, JSON.stringify(all));
  } catch {
    // 保存できなくても開始自体は続ける
  }
}

function setStartMode(mode) {
  startMode = mode;
  document.querySelectorAll("#start-mode-toggle .period-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.mode === mode);
  });
  document.getElementById("start-duration-row").classList.toggle("hidden", mode !== "countdown");
  syncStartPhoneLockVisibility();
  syncStartPcLockVisibility();
}

document.querySelectorAll("#start-mode-toggle .period-btn").forEach((btn) => {
  btn.addEventListener("click", () => setStartMode(btn.dataset.mode));
});

document.querySelectorAll("#start-duration-row [data-minutes]").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.getElementById("start-duration-input").value = btn.dataset.minutes;
  });
});

document.querySelectorAll("#start-trigger-picker .reason-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const isSame = startTrigger === btn.dataset.trigger;
    startTrigger = isSame ? null : btn.dataset.trigger;
    document.querySelectorAll("#start-trigger-picker .reason-btn").forEach((b) => {
      b.classList.toggle("active", b === btn && !isSame);
    });
  });
});

document.getElementById("start-begin-btn").addEventListener("click", () => {
  if (!pendingStart) return;
  const { subject, todoId } = pendingStart;
  const clockOnly = document.getElementById("start-clockonly").checked;
  const keepAwake = document.getElementById("start-keep-awake").checked;
  const resetOnReopen = document.getElementById("start-reset-on-reopen").checked;
  const phoneLock = document.getElementById("start-phone-lock").checked;
  const pcLock = document.getElementById("start-pc-lock").checked;
  const countdownMinutes = parseInt(document.getElementById("start-duration-input").value, 10);
  const phoneLockMinutes = startMode === "countdown"
    ? countdownMinutes
    : parseInt(document.getElementById("start-phone-lock-minutes").value, 10);
  const pcLockMinutes = startMode === "countdown"
    ? countdownMinutes
    : parseInt(document.getElementById("start-pc-lock-minutes").value, 10);
  if (phoneLock && (!phoneLockMinutes || phoneLockMinutes < 1 || phoneLockMinutes > 720)) {
    showToast("Enter a phone lock duration between 1 and 720 min");
    return;
  }
  if (pcLock && (!pcLockMinutes || pcLockMinutes < 1 || pcLockMinutes > 720)) {
    showToast("Enter a PC lock duration between 1 and 720 min");
    return;
  }
  let targetMs = null;
  if (startMode === "countdown") {
    const minutes = countdownMinutes;
    if (!minutes || minutes <= 0) {
      showToast("Enter a countdown duration (min)");
      return;
    }
    targetMs = minutes * 60000;
    // countdown completion relies on a real system notification (see notifyLocal) to reach the
    // user even if the tab is backgrounded/screen locked; ask for permission up front so it's
    // ready by the time the countdown ends, instead of only via the settings-tab toggle.
    if ("Notification" in window && Notification.permission === "default") {
      Notification.requestPermission();
    }
  }
  const trigger = startTrigger;
  saveStartPrefs(subject, {
    mode: startMode,
    minutes: countdownMinutes || DEFAULT_START_PREFS.minutes,
    clockOnly,
    keepAwake,
    resetOnReopen,
    phoneLock,
    phoneLockMode: startPhoneLockMode,
    phoneLockMinutes: parseInt(document.getElementById("start-phone-lock-minutes").value, 10) || 45,
    pcLock,
    pcLockMode: startPcLockMode,
    pcLockMinutes: parseInt(document.getElementById("start-pc-lock-minutes").value, 10) || 45,
  });
  closeStartPanel();
  if (phoneLock) {
    startPhoneLock(phoneLockMinutes, startPhoneLockMode).catch(() => {});
  }
  if (pcLock) {
    startPcLock(pcLockMinutes, startPcLockMode).catch(() => {});
  }
  beginSession(subject, todoId, startMode, targetMs, clockOnly, trigger, keepAwake, resetOnReopen);
});

// このパネルが開いている間はEnterでStartを押したことにする(数値入力にフォーカスがあっても同様)
startPanel.addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  e.preventDefault();
  document.getElementById("start-begin-btn").click();
});

// ---------- focus timer (start / pause / resume / stop / minimize) ----------

let timerInterval = null;
let timerSubject = null;
let activeTodoId = null;
let accumulatedMs = 0;
let segmentStart = null;
let isPaused = false;
let sessionMode = "countup"; // "countup" | "countdown"
let sessionTargetMs = null;
let sessionClockOnly = false;
let sessionKeepAwake = false; // user-selected "don't let the screen sleep" option, independent of clock-only
// user-selected "reset to 0:00 instead of restoring elapsed time" option. Applied both on a real
// page reload (restoreSession(), below) and on returning from the background (visibilitychange,
// near pauseSession()) — a reload alone isn't enough in practice, since switching to another app
// and back rarely reloads the page at all (the browser/PWA process just stays alive).
let sessionResetOnReopen = false;
let lastResetOnReopenAt = 0; // debounce: avoid a double reset+toast if both triggers fire close together
let sessionCompleted = false;
let overlayMinimized = false;
let sessionStartTrigger = null;
// このセッションの番号。ほかの端末から止めた時(remote-end)の照合と二重記録の防止に使う(2026-10-03)
let sessionId = null;

function newSessionId() {
  if (window.crypto?.randomUUID) return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const RING_CIRCUMFERENCE = 2 * Math.PI * 54;
const RING_PERIOD_MS = 25 * 60 * 1000; // countup ring completes one lap every 25 min, purely decorative
const FOCUS_SESSION_KEY = "focusSession";
// longer/heavier than a typical notification buzz so a countdown finishing reads as more
// urgent than a routine ping; still a single fixed pattern (no repeat/loop, browsers don't
// allow web content to keep vibrating after a notification is shown).
const SESSION_END_VIBRATE_PATTERN = [300, 150, 300, 150, 300, 150, 300, 150, 300];

function currentElapsedMs() {
  return accumulatedMs + (segmentStart ? Date.now() - segmentStart : 0);
}

// セッション開始・一時停止・カウントダウン同期のリトライ猶予。タブがスリープから数時間後に
// 復帰した際、古いセッションの開始/一時停止リクエストが再送されるのを防ぐ(2026-12-16)
const SESSION_SYNC_RETRY_WINDOW_MS = 60 * 1000;

function makeSessionRetryGuard(expectedSessionId) {
  const sentAt = Date.now();
  return () =>
    (!expectedSessionId || sessionId === expectedSessionId) &&
    Date.now() - sentAt < SESSION_SYNC_RETRY_WINDOW_MS;
}

// keeps the server aware of the countdown's true end time so the existing push-notification
// cron (already polling for ToDo/event reminders) can catch completion even if this tab is
// fully backgrounded/suspended and its own setInterval never runs notifyLocal(). Best-effort:
// pass remainingSeconds=null to clear tracking (pause/stop), a number to (re)arm it.
function syncFocusSessionServer(remainingSeconds, subject) {
  api("/api/focus-session/sync", {
    method: "POST",
    body: JSON.stringify({ remaining_seconds: remainingSeconds, subject: subject || null }),
    shouldRetry: remainingSeconds !== null ? makeSessionRetryGuard(sessionId) : undefined,
  }).catch(() => {});
}

// JpBlocker(Android側のアプリブロック連携)向けに「今セッション中か」を反映する。上の
// syncFocusSessionServerとは別物(あちらはカウントダウンのみ・push通知の保険用途)。こちらは
// カウントアップ/カウントダウン問わず開始〜終了を送る。一時停止中は呼ばない(ブロック維持のため)。
//
// active:false(セッション終了・破棄)はkeepalive:trueで送る: 破棄ボタン押下直後にPWAを
// 閉じる/タブを切り替えるとページが即破棄され、通常のfetchは送信途中で打ち切られうる。
// その場合サーバー側はsession_activeが1のまま残り、JpBlocker側のマナーモード解除・
// ブロック解除が永久に発火しなくなる(実際に約14時間このバグでスタックした実績あり)。
// keepalive:trueならページが閉じてもブラウザがリクエスト送信を引き継いで完了させる。
// この端末の種別。他端末のpeer-session-bannerに「どの端末で計測中か」を出すために開始時に送る(2026-10-03)。
// Androidタブレットの「PC版サイト」表示ではUAが"X11; Linux"になるので、タッチ対応のLinuxもtabletとみなす
function detectDeviceKind() {
  const ua = navigator.userAgent || "";
  if (/iPhone|iPod/.test(ua)) return "phone";
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? "phone" : "tablet";
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return "tablet";
  if (/Linux/.test(ua) && !/Windows/.test(ua) && navigator.maxTouchPoints > 0) return "tablet";
  return "pc";
}
const THIS_DEVICE_KIND = detectDeviceKind();

// extraはsession_id(開始・終了とも)と、開始時のtodo_id/note/start_trigger。ほかの端末が
// 代わりに記録する時に同じ内容の記録を作れるよう、開始時にサーバーへ預けておく(2026-10-03)
function syncSessionActiveFlag(active, subject, extra = {}) {
  api("/api/focus-session/active", {
    method: "POST",
    body: JSON.stringify({ active, subject: subject || null, device: active ? THIS_DEVICE_KIND : null, ...extra }),
    keepalive: true,
    shouldRetry: active ? makeSessionRetryGuard(extra.session_id || sessionId) : undefined,
  }).catch(() => {});
}

// pause/resumeを別デバイス側の表示(下のpeer-session-banner、およびFocusGuardの常駐バッジ)に
// 伝える。syncSessionActiveFlag()のactiveはpause中もtrueのまま保つ(ブロック維持のため)ので、
// 「pause中かどうか」自体はこちらで別に送る。elapsedMsはpause/resumeを押した瞬間の
// currentElapsedMs()(pause中はaccumulatedMsそのもの)。
// pause(true)はclock-onlyセッションのvisibilitychangeハンドラ(バックグラウンド移行の瞬間)から
// 同期的に呼ばれる = ページが送信途中で破棄されうるタイミングと重なる。keepaliveなしだと
// このfetchが送信完了前にタブ/PWAが閉じられて失われ、サーバー側はsession_paused=falseのまま
// 残り、peer-session-bannerが「Paused」ではなく経過時間表示のまま延々スタックする
// (syncSessionActiveFlagで既に対策済みの同じバグ系統、2026-09-07に発現を確認)。
function syncFocusSessionPause(paused, elapsedMs) {
  const currentSessionId = sessionId;
  api("/api/focus-session/pause", {
    method: "POST",
    body: JSON.stringify({ paused, elapsed_ms: Math.round(elapsedMs), session_id: currentSessionId }),
    keepalive: true,
    shouldRetry: makeSessionRetryGuard(currentSessionId),
  }).catch(() => {});
}

// 「今フォーカスタイマーが動いている状態」自体をもう一方のデバイス(スマホ⇄PC)へリアルタイムに
// 同期表示するのは難しい(タイマーはローカルのJS変数+localStorageのみで管理、共有DBには
// syncSessionActiveFlag()が送るsession_active等のフラグしかない)ため、代わりに上記フラグを
// 定期ポーリングして「今どこかのデバイスでセッション中か+経過時間」を分かりやすく表示する。
// このデバイス自身がタイマーを動かしている間はミニバー/オーバーレイで既に見えているので出さない。
// 経過時間の表示・更新はupdateActivationBanner()と同じ構成(ポーリングは重い呼び出しなので粗く、
// 見た目のtickはローカル計算で細かく)。
let peerSessionPollInterval = null;
let peerSessionTickInterval = null;
let peerSessionSubject = null;
let peerSessionStartedAt = null; // Date | null
let peerSessionPaused = false;
let peerSessionSourceText = ""; // " · Stack" / " · phone"など。この端末のCompassで始めたものは空
let peerSessionStatus = null; // /api/focus-session/currentの最新の返事(計測中の時だけ)。止めるパネルが使う

const PEER_SESSION_SOURCE_LABEL = { stack: "Stack", "vocab-app": "vocab-app" };
const PEER_SESSION_DEVICE_LABEL = { phone: "phone", pc: "PC", tablet: "tablet" };

// どこで計測中かの添え書き。Compass本体なら開始端末名(この端末自身なら何も付けない)、
// Stack/vocab-appならアプリ名。旧版のクライアント・サーバーで情報が無い時も何も付けない
function peerSessionSourceSuffix(status) {
  if (status.source === "compass") {
    if (!status.device || status.device === THIS_DEVICE_KIND) return "";
    return ` · ${PEER_SESSION_DEVICE_LABEL[status.device] || status.device}`;
  }
  const label = PEER_SESSION_SOURCE_LABEL[status.source];
  return label ? ` · ${label}` : "";
}

function updatePeerSessionBanner() {
  const banner = document.getElementById("peer-session-banner");
  const label = document.getElementById("peer-session-banner-label");
  if (!peerSessionStartedAt) {
    banner.classList.add("hidden");
    return;
  }
  // Compassのタイマーだけ押して止められる。Stack・vocab-appの旗は画面を開いている間の印で、
  // タイマーではないので押しても何もしない(2026-10-03)
  const clickable = peerSessionStatus?.source === "compass";
  banner.classList.toggle("clickable", clickable);
  banner.setAttribute("role", clickable ? "button" : "status");
  banner.tabIndex = clickable ? 0 : -1;
  const subjectText = peerSessionSubject ? ` · ${peerSessionSubject}` : "";
  // paused中はstarted_atからの単純経過計算が実時間とズレていく(pause中も時計が動き続ける
  // ため)ので、経過分数を出さず止まっていることが分かる表示に切り替える。resumeされると
  // サーバー側がstarted_atを巻き戻してくれる(main.py focus_session_pause参照)ので、次の
  // ポーリングで元の経過分数表示に自然に戻る。
  if (peerSessionPaused) {
    label.innerHTML = `${ICONS.clock}${peerSessionSubject || "Studying"} · Paused${peerSessionSourceText}`;
    banner.classList.remove("hidden");
    return;
  }
  const elapsedMin = Math.max(0, Math.floor((Date.now() - peerSessionStartedAt.getTime()) / 60000));
  label.innerHTML = `${ICONS.clock}${peerSessionSubject || "Studying"} · ${formatLogDuration(elapsedMin)}${peerSessionSourceText}`;
  banner.title = `Studying now${peerSessionSourceText ? ` (${peerSessionSourceText.slice(3)})` : ""}${subjectText}`;
  banner.classList.remove("hidden");
}

async function checkPeerSession() {
  if (timerSubject) {
    // this device already has its own timer showing; don't also poll/display the peer banner
    peerSessionStartedAt = null;
    peerSessionStatus = null;
    if (peerSessionTickInterval) {
      clearInterval(peerSessionTickInterval);
      peerSessionTickInterval = null;
    }
    updatePeerSessionBanner();
    closePeerStopPanel();
    // ただし、この端末のセッションがほかの端末で止められていないかは見る(2026-10-03)
    if (sessionId) checkRemoteEnded();
    return;
  }
  let status;
  try {
    status = await api("/api/focus-session/current");
  } catch {
    return; // best-effort; leave the banner as it was on a network hiccup
  }
  if (timerSubject) return; // 返事を待つ間にこの端末でタイマーを始めた
  peerSessionStatus = status && status.active ? status : null;
  if (status && status.active) {
    peerSessionSubject = status.subject || null;
    peerSessionPaused = !!status.paused;
    peerSessionSourceText = peerSessionSourceSuffix(status);
    // Unlike other timestamps in this app (which the client writes in its own local time via
    // nowLocalTimestamp()), session_started_at is written server-side by main.py's datetime.now()
    // - i.e. the server's (UTC) clock, not this device's local time. Parsing it the same way as
    // those client-local strings double-counted this device's UTC offset as elapsed time (e.g.
    // NZ's UTC+12 showed up as a phantom +12h on top of the real elapsed minutes). Appending "Z"
    // tells Date() to parse it as UTC instead of local time.
    // ↑の"Z"方式はサーバーがUTCで動くRender前提で、ローカル運用(PCがNZ時間)では経過が常に0分になっていた。
    // サーバーが経過秒数(elapsed_seconds)を返す場合はそれを優先する(2026-09-27)
    if (typeof status.elapsed_seconds === "number") {
      peerSessionStartedAt = new Date(Date.now() - status.elapsed_seconds * 1000);
    } else {
      peerSessionStartedAt = status.started_at ? new Date(status.started_at.replace(" ", "T") + "Z") : new Date();
    }
    if (!peerSessionTickInterval) {
      peerSessionTickInterval = setInterval(updatePeerSessionBanner, 30000);
    }
  } else {
    peerSessionStartedAt = null;
    peerSessionPaused = false;
    if (peerSessionTickInterval) {
      clearInterval(peerSessionTickInterval);
      peerSessionTickInterval = null;
    }
  }
  updatePeerSessionBanner();
  refreshPeerStopPanel();
}

function startPeerSessionPolling() {
  checkPeerSession();
  if (!peerSessionPollInterval) {
    peerSessionPollInterval = setInterval(() => {
      if (!document.hidden) checkPeerSession();
    }, 30000);
  }
}

// ---------- ほかの端末からCompassのタイマーを止める(2026-10-03) ----------
// 止める側がサーバー(/api/focus-session/remote-end)でその場で記録して終了する。始めた端末は
// 後でremote_endedを見て、記録はせずに自分のタイマーを片付ける(下のcheckRemoteEnded)。

// 始めた端末側: 自分のセッションがほかの端末で止められていたら片付けて知らせる
async function checkRemoteEnded() {
  const mySessionId = sessionId;
  let status;
  try {
    status = await api("/api/focus-session/current");
  } catch {
    return;
  }
  if (!timerSubject || sessionId !== mySessionId) return; // 返事を待つ間に自分で止めた/始め直した
  if (status.active && status.session_id === mySessionId) return;
  const ended = status.remote_ended;
  // 一致しない(サーバーの4時間自動切れ等)時は今までどおり何もしない
  if (!ended || ended.session_id !== mySessionId) return;
  const hadTodo = !!activeTodoId;
  resetSessionState({ syncServer: false });
  const where = PEER_SESSION_DEVICE_LABEL[ended.device] || "another device";
  if (ended.action === "save") {
    showToast(`Stopped on ${where} · ${formatLogDuration(ended.minutes)} saved`, null, 6000);
    reloadStudyViews();
    if (hadTodo) loadTodos(); // 止めた端末で「完了」にしていれば、こちらの一覧にも反映する
  } else {
    showToast(`Discarded on ${where}`, null, 6000);
  }
  checkPeerSession(); // 自分のタイマーが無くなったので、ほかの端末の帯の表示に戻す
}

const peerStopPanel = document.getElementById("peer-stop-panel");
const peerStopBackdrop = document.getElementById("peer-stop-backdrop");
let peerStopTick = null;
let peerStopBusy = false;

function formatClock(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, "0");
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function peerStopElapsedSeconds() {
  const st = peerSessionStatus;
  if (!st) return 0;
  if (st.paused) return st.paused_elapsed_seconds ?? 0;
  return peerSessionStartedAt ? (Date.now() - peerSessionStartedAt.getTime()) / 1000 : 0;
}

function renderPeerStopPanel() {
  const st = peerSessionStatus;
  if (!st) return;
  const where = PEER_SESSION_DEVICE_LABEL[st.device] || "another device";
  const from = st.note ? ` · from ToDo「${st.note}」` : "";
  document.getElementById("peer-stop-source").textContent = `${st.paused ? "Paused" : "Running"} on ${where}${from}`;
  document.getElementById("peer-stop-subject").textContent = st.subject || "Studying";
  // 一時停止中でも旧版のサーバー・クライアント(経過を残していない)の時は時間を出さない
  const unknown = st.paused && st.paused_elapsed_seconds == null;
  document.getElementById("peer-stop-elapsed").textContent = unknown ? "Paused" : formatClock(peerStopElapsedSeconds());
  // session_idが無い = 旧版のCompassで始めたセッション。旧版の端末は後から自分でも記録するので、
  // ここで止めると二重になる。止めるボタンは押せなくする
  const legacy = !st.session_id;
  document.getElementById("peer-stop-legacy").textContent = `Open Compass on ${where} once to update`;
  document.getElementById("peer-stop-legacy").classList.toggle("hidden", !legacy);
  document.getElementById("peer-stop-save").disabled = legacy || peerStopBusy;
  document.getElementById("peer-stop-discard").disabled = legacy || peerStopBusy;
}

function openPeerStopPanel() {
  if (peerSessionStatus?.source !== "compass" || timerSubject) return;
  peerStopBusy = false;
  renderPeerStopPanel();
  peerStopPanel.classList.remove("hidden");
  peerStopBackdrop.classList.remove("hidden");
  clearInterval(peerStopTick);
  peerStopTick = setInterval(renderPeerStopPanel, 1000);
  document.getElementById("peer-stop-save").focus({ preventScroll: true });
  checkPeerSession(); // 帯の情報は最大30秒前のものなので、開いた時に取り直す
}

function closePeerStopPanel() {
  if (peerStopPanel.classList.contains("hidden")) return;
  peerStopPanel.classList.add("hidden");
  peerStopBackdrop.classList.add("hidden");
  clearInterval(peerStopTick);
  peerStopTick = null;
}

// ポーリングの結果をパネルに反映する。開いている間にセッションが終わったら閉じる
function refreshPeerStopPanel() {
  if (peerStopPanel.classList.contains("hidden") || peerStopBusy) return;
  if (peerSessionStatus?.source !== "compass") {
    closePeerStopPanel();
    return;
  }
  renderPeerStopPanel();
}

async function peerStopSession(action) {
  const st = peerSessionStatus;
  if (!st?.session_id || peerStopBusy) return;
  if (action === "discard" && !confirm("Discard this session without saving it?")) return;
  peerStopBusy = true;
  renderPeerStopPanel();
  let result;
  try {
    result = await api("/api/focus-session/remote-end", {
      method: "POST",
      body: JSON.stringify({ session_id: st.session_id, action, device: THIS_DEVICE_KIND }),
    }, 0);
  } catch {
    // 409(もう終わっている)か通信の失敗。返事だけ失われて実は止まっている場合もあるので確かめる
    let cur = null;
    try {
      cur = await api("/api/focus-session/current");
    } catch {}
    if (cur?.remote_ended?.session_id === st.session_id && cur.remote_ended.action === action) {
      result = { ...cur.remote_ended, todo_id: st.todo_id };
    } else if (cur && !(cur.active && cur.session_id === st.session_id)) {
      peerStopBusy = false;
      closePeerStopPanel();
      showToast("This session already ended");
      checkPeerSession();
      return;
    } else {
      peerStopBusy = false;
      renderPeerStopPanel();
      showToast("Couldn't stop the session. Try again");
      return;
    }
  }
  peerStopBusy = false;
  closePeerStopPanel();
  peerSessionStatus = null;
  peerSessionStartedAt = null;
  updatePeerSessionBanner();
  if (action === "save") {
    showToast(`${st.subject || "Session"} · ${formatLogDuration(result.minutes)} saved`);
    if (result.todo_id && confirm("Mark this task complete?")) {
      const t = allTodos.find((x) => x.id === result.todo_id);
      if (t) {
        if (!t.done) toggleTodoDone(t);
      } else {
        api(`/api/todos/${result.todo_id}/toggle`, { method: "POST" }).then(() => { loadTodos(); loadTodoStats(); });
      }
    }
    reloadStudyViews();
  } else {
    showToast("Session discarded");
  }
  checkPeerSession();
}

document.getElementById("peer-session-banner").addEventListener("click", openPeerStopPanel);
document.getElementById("peer-session-banner").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.currentTarget.classList.contains("clickable")) {
    e.preventDefault();
    openPeerStopPanel();
  }
});
document.getElementById("peer-stop-close").addEventListener("click", closePeerStopPanel);
peerStopBackdrop.addEventListener("click", closePeerStopPanel);
// Stop & saveはformの送信にしてある: 既存のCtrl+Enter(開いているパネルのformを送信)がそのまま効く
document.getElementById("peer-stop-form").addEventListener("submit", (e) => {
  e.preventDefault();
  peerStopSession("save");
});
document.getElementById("peer-stop-discard").addEventListener("click", () => peerStopSession("discard"));

// timer state lives in plain JS vars, which a page reload (manual refresh, PWA relaunch,
// server cold-start forcing a reconnect) wipes out; persist it so restoreSession() can rebuild
// the running clock from wall-clock timestamps instead of losing it silently.
function persistSession() {
  if (!timerSubject) {
    localStorage.removeItem(FOCUS_SESSION_KEY);
    return;
  }
  localStorage.setItem(
    FOCUS_SESSION_KEY,
    JSON.stringify({
      subject: timerSubject,
      todoId: activeTodoId,
      accumulatedMs,
      segmentStart,
      isPaused,
      sessionMode,
      sessionTargetMs,
      sessionClockOnly,
      sessionKeepAwake,
      sessionResetOnReopen,
      sessionCompleted,
      overlayMinimized,
      sessionStartTrigger,
      sessionId,
    })
  );
}

// Shared by restoreSession() (a genuine page reload) and the visibilitychange handler below
// (returning from the background without a reload — by far the more common "reopen" in practice,
// e.g. switching to another app and back). Resets elapsed time to 0 while keeping the same
// subject/session running, re-arms the countdown push-notification tracking, and toasts about it.
function applyResetOnReopenIfNeeded() {
  if (!sessionResetOnReopen || !timerSubject) return false;
  const now = Date.now();
  if (now - lastResetOnReopenAt < 2000) return false; // both triggers landing together shouldn't double-fire
  lastResetOnReopenAt = now;
  accumulatedMs = 0;
  segmentStart = isPaused ? null : now;
  sessionCompleted = false;
  persistSession();
  // サーバー側の経過時間も0に戻す(ほかの端末の帯・止めた時の分数がこの端末の表示とずれないように)
  syncFocusSessionPause(isPaused, 0);
  if (sessionMode === "countdown") {
    syncFocusSessionServer(isPaused ? null : Math.round(sessionTargetMs / 1000), timerSubject);
  }
  updateFocusDisplay();
  showToast("Timer reset to 0:00");
  return true;
}

function restoreSession() {
  const raw = localStorage.getItem(FOCUS_SESSION_KEY);
  if (!raw) return;
  let saved;
  try {
    saved = JSON.parse(raw);
  } catch {
    localStorage.removeItem(FOCUS_SESSION_KEY);
    return;
  }
  if (!saved.subject) {
    localStorage.removeItem(FOCUS_SESSION_KEY);
    return;
  }

  timerSubject = saved.subject;
  activeTodoId = saved.todoId;
  accumulatedMs = saved.accumulatedMs;
  segmentStart = saved.segmentStart;
  isPaused = saved.isPaused;
  sessionMode = saved.sessionMode;
  sessionTargetMs = saved.sessionTargetMs;
  sessionClockOnly = saved.sessionClockOnly;
  sessionKeepAwake = !!saved.sessionKeepAwake;
  sessionResetOnReopen = !!saved.sessionResetOnReopen;
  sessionCompleted = !!saved.sessionCompleted;
  overlayMinimized = saved.overlayMinimized;
  sessionStartTrigger = saved.sessionStartTrigger || null;
  sessionId = saved.sessionId || null; // 機能追加前に始めたセッションには無い

  applyResetOnReopenIfNeeded();

  if (overlayMinimized) {
    showMiniBar();
  } else {
    openFocusOverlay();
  }
  syncFocusOpenBodyClass();
  updatePauseUI();
  if (!isPaused) {
    startTimerTick();
    if (sessionClockOnly || sessionKeepAwake) requestWakeLock();
  }
}

function beginSession(subject, todoId, mode, targetMs, clockOnly, trigger, keepAwake, resetOnReopen) {
  timerSubject = subject;
  activeTodoId = todoId;
  accumulatedMs = 0;
  segmentStart = Date.now();
  isPaused = false;
  sessionMode = mode;
  sessionTargetMs = targetMs;
  sessionClockOnly = clockOnly;
  sessionKeepAwake = !!keepAwake;
  sessionResetOnReopen = !!resetOnReopen;
  sessionCompleted = false;
  overlayMinimized = false;
  sessionStartTrigger = trigger || null;
  sessionId = newSessionId();
  openFocusOverlay();
  startTimerTick();
  persistSession();
  if (clockOnly || keepAwake) {
    requestWakeLock();
  }
  if (mode === "countdown") {
    syncFocusSessionServer(Math.round(targetMs / 1000), subject);
  }
  const linkedTodo = todoId ? allTodos.find((x) => x.id === todoId) : null;
  syncSessionActiveFlag(true, subject, {
    session_id: sessionId,
    todo_id: todoId || null,
    note: linkedTodo ? linkedTodo.title : null,
    start_trigger: sessionStartTrigger,
  });
  checkPeerSession(); // this device now has its own timer showing; hide the peer banner immediately
}

function updateFocusDisplay() {
  const elapsed = currentElapsedMs();
  let displayMs = elapsed;
  let progress;
  let prefix = "";
  if (sessionMode === "countdown") {
    const remaining = sessionTargetMs - elapsed;
    if (remaining <= 0) {
      if (!sessionCompleted) {
        sessionCompleted = true;
        notifySessionEnd(timerSubject);
        persistSession();
      }
      // keep running past the target instead of auto-stopping: there's a real lag between
      // the countdown hitting zero and the user noticing the notification, and that gap was
      // silently getting dropped from the recorded time. Now it just counts up as overtime
      // (reusing the countup ring's lap animation) until the user taps stop themselves.
      const overtime = -remaining;
      displayMs = overtime;
      prefix = "+";
      progress = (overtime % RING_PERIOD_MS) / RING_PERIOD_MS;
    } else {
      displayMs = remaining;
      progress = remaining / sessionTargetMs;
    }
  } else {
    progress = (elapsed % RING_PERIOD_MS) / RING_PERIOD_MS;
  }
  const text = prefix + formatElapsed(displayMs);
  document.getElementById("focus-timer").textContent = text;
  document.getElementById("focus-ring-fill").style.strokeDashoffset = RING_CIRCUMFERENCE * (1 - progress);
  const miniTime = document.getElementById("mini-timer-time");
  if (miniTime) miniTime.textContent = text;
  renderDailyMinStrip();
}

function startTimerTick() {
  updateFocusDisplay();
  timerInterval = setInterval(updateFocusDisplay, 1000);
}

function stopTimerTick() {
  if (timerInterval) {
    clearInterval(timerInterval);
    timerInterval = null;
  }
}

function syncFocusOpenBodyClass() {
  document.body.classList.toggle("focus-open", !!timerSubject && !overlayMinimized);
}

function openFocusOverlay() {
  const color = colorFor(timerSubject);
  document.getElementById("focus-subject-name").textContent = timerSubject;
  document.getElementById("focus-timer").style.color = color;
  document.getElementById("focus-ring-fill").style.stroke = color;
  document.getElementById("focus-pause-label").textContent = "Pause";
  const modeBadge = document.getElementById("focus-mode-badge");
  if (modeBadge) {
    const isCd = sessionMode === "countdown";
    modeBadge.textContent = isCd && sessionTargetMs
      ? `Countdown · ${Math.round(sessionTargetMs / 60000)}m`
      : "Countdown";
    modeBadge.classList.toggle("hidden", !isCd);
  }
  document.getElementById("focus-clockonly-badge").classList.toggle("hidden", !sessionClockOnly);
  document.getElementById("focus-keepawake-badge").classList.toggle("hidden", !sessionKeepAwake);
  const overlay = document.getElementById("focus-overlay");
  overlay.classList.remove("hidden", "paused");
  overlay.classList.toggle("clock-only", sessionClockOnly);
  hideMiniBar();
  syncFocusOpenBodyClass();
  updateFocusDisplay();
}

function closeFocusOverlay() {
  document.getElementById("focus-overlay").classList.add("hidden");
  syncFocusOpenBodyClass();
}

function minimizeFocusOverlay() {
  if (!timerSubject) return;
  overlayMinimized = true;
  document.getElementById("focus-overlay").classList.add("hidden");
  syncFocusOpenBodyClass();
  showMiniBar();
  if (sessionClockOnly && !isPaused) {
    pauseSession();
  }
  persistSession();
}

function expandFocusOverlay() {
  if (!timerSubject) return;
  overlayMinimized = false;
  hideMiniBar();
  document.getElementById("focus-overlay").classList.remove("hidden");
  syncFocusOpenBodyClass();
  persistSession();
}

document.getElementById("focus-minimize-btn").addEventListener("click", minimizeFocusOverlay);

// 2026-10-04からミニタイマーは画面上のstatus-stripの中にある。表示中は帯ごと
// .liveにして科目色のタイマー表示に切り替える(勉強・スクリーンタイムは右に縮めて残す)
function showMiniBar() {
  const bar = document.getElementById("mini-timer-bar");
  bar.classList.remove("hidden");
  document.getElementById("mini-timer-subject").textContent =
    sessionMode === "countdown" ? `${timerSubject} · Countdown` : timerSubject;
  const strip = document.getElementById("status-strip");
  strip.classList.add("live");
  strip.style.setProperty("--subject-color", colorFor(timerSubject));
  updateMiniStatus();
  updateFocusDisplay();
  positionMiniBar();
}

// 下部タブバーはスマホ幅でだけ表示されるので、その高さは表示中にウィンドウ幅が変わると変わる。
// 以前は表示した瞬間の高さを固定していたため、狭いウィンドウで開始してから広げると、
// PC表示で消えたタブバーの分(約53px)だけバーの下に隙間が残っていた(2026-09-27)。
// 2026-10-02からは睡眠・サボりの帯をnow-dockへ積み、dockごと動かす(ミニタイマーは10-04に上の帯へ移動)。
// 高さはCSS変数にも入れ、本文の下余白・トースト・⚡メニューの位置がそれを参照する
function positionNowDock() {
  const tabbarH = document.getElementById("tabbar").getBoundingClientRect().height;
  const dock = document.getElementById("now-dock");
  dock.style.bottom = `${tabbarH}px`;
  const root = document.documentElement.style;
  root.setProperty("--tabbar-h", `${tabbarH}px`);
  root.setProperty("--dock-h", `${dock.getBoundingClientRect().height}px`);
}

function positionMiniBar() {
  positionNowDock();
}

window.addEventListener("resize", positionNowDock);

function hideMiniBar() {
  document.getElementById("mini-timer-bar").classList.add("hidden");
  document.getElementById("status-strip").classList.remove("live");
  positionNowDock();
}

function updateMiniStatus() {
  document.getElementById("mini-timer-status").textContent = isPaused ? "Paused" : "";
  document.getElementById("mini-pause-btn").innerHTML = isPaused ? ICONS.play : ICONS.pause;
  document.getElementById("status-strip").classList.toggle("paused", isPaused);
}

function pauseSession() {
  if (!timerSubject || isPaused) return;
  accumulatedMs += Date.now() - segmentStart;
  segmentStart = null;
  isPaused = true;
  stopTimerTick();
  releaseWakeLock();
  updatePauseUI();
  persistSession();
  // let other devices (peer banner / FocusGuard badge) know this session is paused, since
  // session_active itself intentionally stays "on" through a pause (see syncSessionActiveFlag).
  syncFocusSessionPause(true, accumulatedMs);
  // stop server-side tracking while paused, since the countdown isn't actually progressing;
  // resumeSession() re-arms it with the recomputed remaining time.
  if (sessionMode === "countdown" && !sessionCompleted) {
    syncFocusSessionServer(null, null);
  }
}

function resumeSession() {
  if (!timerSubject || !isPaused) return;
  // accumulatedMs is still the correct total elapsed time here (segmentStart is null while
  // paused, so nothing needs to be added) - tell other devices' displays to catch up before
  // flipping segmentStart back on below.
  syncFocusSessionPause(false, accumulatedMs);
  segmentStart = Date.now();
  isPaused = false;
  startTimerTick();
  updatePauseUI();
  persistSession();
  if (sessionClockOnly || sessionKeepAwake) {
    requestWakeLock();
  }
  if (sessionMode === "countdown" && !sessionCompleted) {
    const remainingSeconds = Math.max(0, Math.round((sessionTargetMs - currentElapsedMs()) / 1000));
    syncFocusSessionServer(remainingSeconds, timerSubject);
  }
}

function updatePauseUI() {
  const overlay = document.getElementById("focus-overlay");
  document.getElementById("focus-pause-label").textContent = isPaused ? "Resume" : "Pause";
  overlay.classList.toggle("paused", isPaused);
  updateMiniStatus();
  updateFocusDisplay();
}

document.getElementById("focus-pause-btn").addEventListener("click", () => {
  if (isPaused) resumeSession();
  else pauseSession();
});

document.getElementById("mini-pause-btn").addEventListener("click", () => {
  if (isPaused) resumeSession();
  else pauseSession();
});

document.getElementById("mini-timer-bar").addEventListener("click", (e) => {
  if (e.target.closest("button")) return;
  expandFocusOverlay();
});

// ---------- screen wake lock (clock-only mode / keep-awake option) ----------
// two independent reasons a session might want to hold a wake lock:
// - clock-only sessions are meant to pause when you actually leave (switch app, lock the
//   phone), but the phone's own screen-timeout blanks the display the same way and was
//   silently triggering that same pause. Holding a wake lock stops the OS from timing the
//   screen out on its own; a real app-switch or manual lock-button press still fires
//   visibilitychange and pauses as before.
// - "画面をスリープさせない" (start-keep-awake) is a plain opt-in for any mode: keep the
//   screen on for the duration of the session, no auto-pause behavior attached to it.
let wakeLock = null;

async function requestWakeLock() {
  if (!("wakeLock" in navigator)) return;
  try {
    wakeLock = await navigator.wakeLock.request("screen");
    wakeLock.addEventListener("release", () => {
      wakeLock = null;
    });
  } catch {
    wakeLock = null;
  }
}

function releaseWakeLock() {
  if (wakeLock) {
    wakeLock.release().catch(() => {});
    wakeLock = null;
  }
}

// visibility change (screen lock / switch to another app): only clock-only sessions auto-pause
// (keep-awake alone doesn't imply "must be looking at the screen"). The OS also force-releases
// any wake lock whenever the tab goes hidden, so re-acquire it once a still-running
// clock-only or keep-awake session becomes visible again.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    if (timerSubject && sessionClockOnly && !isPaused) {
      pauseSession();
    }
  } else {
    // coming back from the background (switching to another app, unlocking the phone, ...) is
    // the realistic "reopening the timer" case in practice — a genuine page reload (handled by
    // restoreSession() at boot) is much rarer, since the browser/PWA process usually just stays
    // alive while backgrounded.
    applyResetOnReopenIfNeeded();
    if (timerSubject && (sessionClockOnly || sessionKeepAwake) && !isPaused) {
      requestWakeLock();
    }
    // the peer-session-banner's own setInterval keeps running while this tab is hidden, but
    // background tabs get their timers throttled (sometimes to once a minute or more) or
    // fully frozen by the browser, so a peer session that ended while this tab was in the
    // background could sit stale on screen for a long time after switching back. Force an
    // immediate re-check here so returning to the tab never shows outdated "studying now" info.
    checkPeerSession();
    refreshIfDayChanged();
    flushPendingStudyLogs();
  }
});

// syncServer:false = ほかの端末で既に止められた後の片付け。サーバーの旗はその端末が下ろし済みで、
// ここで送ると(その間にほかの端末で始めた)新しいセッションの旗まで下ろしかねないため送らない
function resetSessionState({ syncServer = true } = {}) {
  stopTimerTick();
  releaseWakeLock();
  const wasCountdown = sessionMode === "countdown";
  const endedSessionId = sessionId;
  sessionId = null;
  timerSubject = null;
  activeTodoId = null;
  accumulatedMs = 0;
  segmentStart = null;
  isPaused = false;
  sessionMode = "countup";
  sessionTargetMs = null;
  sessionClockOnly = false;
  sessionKeepAwake = false;
  sessionCompleted = false;
  overlayMinimized = false;
  sessionStartTrigger = null;
  closeFocusOverlay();
  hideMiniBar();
  localStorage.removeItem(FOCUS_SESSION_KEY);
  if (!syncServer) return;
  if (wasCountdown) {
    syncFocusSessionServer(null, null);
  }
  syncSessionActiveFlag(false, null, { session_id: endedSessionId });
}

// ---------- 未送信の学習記録(finishSessionの保険) ----------
// 記録の送信は通常のfetchなので、Stop直後にPWAを閉じる/サーバーが一時的に応答しないと
// 失われうる(終了フラグの方はkeepaliveで届くため「セッションは終わったのに記録が無い」になる)。
// 送る前に端末へ控え、届いたら消す。届かなかった分は起動時・アプリに戻った時に再送する。
const PENDING_STUDY_LOGS_KEY = "pendingStudyLogs";

function readPendingStudyLogs() {
  try {
    return JSON.parse(localStorage.getItem(PENDING_STUDY_LOGS_KEY) || "[]");
  } catch {
    return [];
  }
}

function writePendingStudyLogs(list) {
  try {
    if (list.length) localStorage.setItem(PENDING_STUDY_LOGS_KEY, JSON.stringify(list));
    else localStorage.removeItem(PENDING_STUDY_LOGS_KEY);
  } catch {
    // 保存できない環境でも送信自体は続ける
  }
}

function addPendingStudyLog(log) {
  writePendingStudyLogs([...readPendingStudyLogs(), log]);
}

function removePendingStudyLog(log) {
  writePendingStudyLogs(
    readPendingStudyLogs().filter(
      (x) => !(x.subject === log.subject && x.minutes === log.minutes && x.logged_at === log.logged_at)
    )
  );
}

// dedupe:true = 「実は前回届いていたが応答だけ失われた」ケースで再送しても二重登録しない
// (同じ科目・分数・記録時刻の行が既にあればサーバー側で既存行を返す、main.py参照)
async function sendPendingStudyLog(log) {
  const result = await api("/api/study-logs", {
    method: "POST",
    body: JSON.stringify({ ...log, dedupe: true }),
    keepalive: true,
  });
  removePendingStudyLog(log);
  return result;
}

let flushingPendingStudyLogs = false;
async function flushPendingStudyLogs() {
  if (flushingPendingStudyLogs) return;
  const list = readPendingStudyLogs();
  if (!list.length) return;
  flushingPendingStudyLogs = true;
  let sent = 0;
  try {
    for (const log of list) {
      try {
        await sendPendingStudyLog(log);
        sent++;
      } catch {
        // 次の機会に再送
      }
    }
  } finally {
    flushingPendingStudyLogs = false;
  }
  if (sent) {
    showToast(`Synced ${sent} unsent study log(s)`);
    reloadStudyViews();
  }
}

// ---------- 学習記録の先行反映(2026-09-29) ----------
// Stop直後、サーバーの返事を待たずに「今日の時間」・グラフ・サマリー・一覧・ヒートマップへ終えた分を足す。
// 各表示は端末キャッシュ(apiCachedが使うもの)から描かれるので、キャッシュ側を書き換えてから描き直す。
// こうしておくと、この後のapiCachedが最初にキャッシュで描く時も足した後の数字が出る(古い数字に戻らない)。
// キャッシュが無い項目(一度も開いていない表示)は何もしない。
async function patchCachedAndRender(path, patch, render) {
  const data = await cacheGet(path);
  if (data === undefined) return undefined;
  let next;
  try {
    next = patch(data);
  } catch (err) {
    console.error(`local patch failed: ${path}`, err);
    return undefined;
  }
  await cacheSet(path, next);
  try {
    render(next);
  } catch (err) {
    console.error(`local render failed: ${path}`, err);
  }
  return next;
}

function addToSubjectRow(rows, keyName, keyValue, subject, minutes) {
  const copy = rows.map((r) => ({ ...r }));
  const row = copy.find((r) => r[keyName] === keyValue && r.subject === subject);
  if (row) row.total_minutes += minutes;
  else copy.push({ [keyName]: keyValue, subject, total_minutes: minutes });
  return copy;
}

// 全部の書き換えが終わってから返す(finishSessionはこれを待ってから再読み込みを始める。
// 先に再読み込みが走ると、サーバーの最新で描いた直後に古いキャッシュ+αで上書きしかねないため)
async function applyStudyLogLocally(log) {
  const { subject, minutes } = log;
  if (!minutes) return;
  const day = log.logged_at.slice(0, 10);
  const weekStart = formatLocalDate(mondayOfDate(new Date(`${day}T00:00:00`)));
  const heatmapPath = `/api/study-logs/heatmap?days=${HEATMAP_WEEKS * 7 + 7}`;

  const [progress, daily] = await Promise.all([
    patchCachedAndRender(
      "/api/study-logs/progress",
      (p) => ({
        ...p,
        today_minutes: p.today_minutes + minutes,
        week_minutes: p.week_minutes + minutes,
        month_minutes: p.month_minutes + minutes,
        total_minutes: p.total_minutes + minutes,
      }),
      renderGoalProgress,
    ),
    patchCachedAndRender(
      dailyChartPath(studyChartDays()),
      (rows) => addToSubjectRow(rows, "d", day, subject, minutes),
      (rows) => { if (chartGranularity === "day") renderDailyChart(rows, studyChartDays()); },
    ),
    patchCachedAndRender(
      "/api/study-logs/weekly",
      (rows) => addToSubjectRow(rows, "week_start", weekStart, subject, minutes),
      (rows) => { if (chartGranularity !== "day") renderWeeklyChart(rows); },
    ),
    patchCachedAndRender(
      "/api/study-logs/summary",
      (rows) => {
        const copy = rows.map((r) => ({ ...r }));
        const row = copy.find((r) => r.subject === subject);
        if (row) row.total_minutes += minutes;
        else copy.push({ subject, total_minutes: minutes });
        return copy;
      },
      renderStudySummary,
    ),
    patchCachedAndRender(
      "/api/study-logs",
      (logs) => [{
        id: null, subject, minutes, note: log.note, logged_at: log.logged_at,
        start_trigger: log.start_trigger, count: null, unit: null, page_start: null, page_end: null,
      }, ...logs],
      renderStudyLogList,
    ),
    patchCachedAndRender(
      heatmapPath,
      (rows) => {
        const copy = rows.map((r) => ({ ...r }));
        const row = copy.find((r) => r.date === day);
        if (row) row.compass_minutes += minutes;
        else copy.push({ date: day, vocab_minutes: 0, drill_count: 0, compass_minutes: minutes, stack_minutes: 0 });
        return copy;
      },
      (rows) => {
        const byDate = {};
        rows.forEach((row) => { byDate[row.date] = row; });
        renderActivityHeatmap(byDate);
      },
    ),
  ]);
  // ToDoタブ横の「今日の勉強時間」はdailyとprogressの両方から描く
  if (progress && daily) {
    try {
      renderTodayStudy(daily.filter((r) => r.d === day && r.total_minutes > 0), progress);
    } catch (err) {
      console.error("local render failed: today study", err);
    }
  }
}

function discardSession() {
  if (!timerSubject) return;
  if (!confirm("Discard this session without saving it?")) return;
  resetSessionState();
}

async function finishSession(elapsedMinutes) {
  const subject = timerSubject;
  const todoId = activeTodoId;
  const startTrigger = sessionStartTrigger;
  // ToDoから開始したセッションは、後で「タスク完了にする?」にNoと答えても
  // 何を勉強したか(ToDoのタイトル)がログに残るよう、resetSessionState()でactiveTodoIdが
  // 消える前にタイトルを控えておく
  const linkedTodo = todoId ? allTodos.find((x) => x.id === todoId) : null;
  // resetSessionState()はlocalStorageのセッション本体を消すので、その前に「未送信の記録」として
  // 端末に控えておく。Stop直後にPWAを閉じて送信が打ち切られても、次回起動時に再送される
  // (2026-09-28、英語セッションが終了フラグだけ届いて記録本体が消えた件への対策)
  const pending = {
    subject,
    minutes: elapsedMinutes,
    note: linkedTodo ? linkedTodo.title : null,
    logged_at: `${localDatetimeNow().replace("T", " ")}:00`,
    start_trigger: startTrigger,
    timed: true, // タイマーで計った記録(スクリーンタイム予算の勉強ボーナス対象)
    // ほかの端末で既に止めて記録済みなら、サーバーがこの記録を捨てる(二重記録の防止、2026-10-03)
    session_id: sessionId,
  };
  addPendingStudyLog(pending);
  resetSessionState();
  // タイマー画面はresetSessionState()で既に閉じている(体感即時)。ここから先の保存は裏で進める
  const logPromise = sendPendingStudyLog(pending)
    .then((result) => {
      if (result?.already_ended) {
        showToast(result.action === "discard" ? "This session was already discarded on another device" : "This session was already saved on another device");
      }
    })
    .catch(() =>
      showToast(`Couldn't send "${subject}" log. Saved locally to retry next time.`)
    );
  // サーバーの保存と再集計を待つと表示が変わるまで数秒〜十数秒かかるため、終えた分を手元の
  // 表示に先に足しておく。正しい数字はこの後の再読み込みで上書きされる(2026-09-29)
  const localApplyPromise = applyStudyLogLocally(pending).catch((err) => console.error("local apply failed", err));
  if (todoId && !linkedTodo?.done && confirm("Mark this task complete?")) {
    const t = allTodos.find((x) => x.id === todoId) || calTodosCache.find((x) => x.id === todoId);
    if (t) {
      if (!t.done) toggleTodoDone(t); // 既に完了済みのタスクを反転して未完了に戻さない
    } else {
      api(`/api/todos/${todoId}/toggle`, { method: "POST" }).then(() => { loadTodos(); afterTodoMutation({ refreshCalendar: true }); });
    }
  }
  await localApplyPromise;
  await logPromise;
  reloadStudyViews();
}

// 学習記録が増減した後に、それを使う全表示をまとめて読み直す(finishSession・他端末停止・削除・再送で共通)
function reloadStudyViews() {
  loadStudySummary();
  loadStudyLogList();
  loadStudyChart();
  loadActivityHeatmap();
  loadHourlyChart();
  loadGoalProgress();
  loadScreenBudget(); // 学習分がスマホ利用予算のボーナスに反映されるため
  loadTodayPanel();
  if (calMonthData.size) loadCalendar({ refreshTodayPanel: false });
  if (typeof loadOverview === "function" && document.querySelector('#tab-study .study-subpanel[data-sub="scores"]:not(.hidden)')) {
    loadOverview();
  }
}

// alert()/vibrate() only reach the user while this tab is focused; a background tab or locked
// screen suppresses both silently, which is why countdown completion went unnoticed. A real
// system notification (via the already-registered service worker) survives that case.
async function notifyLocal(title, body) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  if (!("serviceWorker" in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.ready;
    reg.showNotification(title, {
      body,
      icon: "/static/icon-192.png",
      badge: "/static/icon-192.png",
      // the OS-level notification vibration (Android) fires even while this page isn't
      // focused, unlike navigator.vibrate() below which only works in the foreground.
      vibrate: SESSION_END_VIBRATE_PATTERN,
    });
  } catch (e) {
    // notification best-effort; alert() below still covers the foreground case
  }
}

function notifySessionEnd(subject) {
  if (navigator.vibrate) navigator.vibrate(SESSION_END_VIBRATE_PATTERN);
  notifyLocal("Compass", `${subject}: time's up (still recording until you stop)`);
  alert(`${subject}: time's up\nStill recording until you stop`);
}

async function stopAndSaveSession() {
  if (!timerSubject) return;
  const totalMs = currentElapsedMs();
  const elapsedMinutes = Math.max(1, Math.round(totalMs / 60000));
  await finishSession(elapsedMinutes);
}

document.getElementById("focus-stop-btn").addEventListener("click", stopAndSaveSession);
document.getElementById("mini-stop-btn").addEventListener("click", stopAndSaveSession);

document.getElementById("focus-discard-btn").addEventListener("click", discardSession);

// ---------- daily / weekly chart ----------

const WEEKLY_CHART_WEEKS = 10;

let chartGranularity = localStorage.getItem("studyChartGranularity") === "day" ? "day" : "week";

// 広いPC幅(style.cssの.study-dashが2列になる1280px以上)では、Day表示を28日分にして
// グラフも横長すぎない縦横比で描く。右側の余白をなくした分、棒を増やせるため(2026-10-02)
const STUDY_WIDE_MQ = window.matchMedia("(min-width: 1280px)");
function studyChartDays() {
  return STUDY_WIDE_MQ.matches ? 28 : 14;
}

function last14Dates() {
  return lastNDates(14);
}

function lastNDates(n) {
  const dates = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    dates.push(formatLocalDate(d));
  }
  return dates;
}

function mondayOfDate(d) {
  const day = (d.getDay() + 6) % 7; // 0 = Monday
  const monday = new Date(d);
  monday.setDate(d.getDate() - day);
  return monday;
}

function lastNWeekStarts(n) {
  const currentMonday = mondayOfDate(new Date());
  const weeks = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(currentMonday);
    d.setDate(d.getDate() - i * 7);
    weeks.push(formatLocalDate(d));
  }
  return weeks;
}

function monthDayLabel(isoDate) {
  const [, mo, da] = isoDate.split("-");
  return `${parseInt(mo, 10)}/${parseInt(da, 10)}`;
}

const HEATMAP_WEEKS = 18; // 直近18週分(約4ヶ月)。GitHub contribution graph相当

async function loadActivityHeatmap() {
  await apiCached(`/api/study-logs/heatmap?days=${HEATMAP_WEEKS * 7 + 7}`, (raw) => {
    const byDate = {};
    raw.forEach((row) => { byDate[row.date] = row; });
    renderActivityHeatmap(byDate);
  });
}

// 3アプリ(Compass純正/vocab-app/drill-tracker)分の活動を1マス=1日のGitHub風グリッドで表示。
// 「今日やったこと」を1画面で明白にするのが狙いなので、内訳ではなく合計の強度だけで色分けする。
function renderActivityHeatmap(byDate) {
  const container = document.getElementById("activity-heatmap");
  const today = new Date();
  const startMonday = mondayOfDate(today);
  startMonday.setDate(startMonday.getDate() - (HEATMAP_WEEKS - 1) * 7);

  const weeks = [];
  for (let w = 0; w < HEATMAP_WEEKS; w++) {
    const days = [];
    for (let d = 0; d < 7; d++) {
      const date = new Date(startMonday);
      date.setDate(date.getDate() + w * 7 + d);
      days.push(date);
    }
    weeks.push(days);
  }

  const scoreOf = (row) => {
    if (!row) return 0;
    return row.compass_minutes + row.vocab_minutes + (row.stack_minutes ?? 0) + row.drill_count * 3; // drillは1問≒3分相当の重み付け目安
  };
  const maxScore = Math.max(1, ...Object.values(byDate).map(scoreOf));

  const levelOf = (score) => {
    if (score <= 0) return 0;
    const ratio = score / maxScore;
    if (ratio > 0.75) return 4;
    if (ratio > 0.5) return 3;
    if (ratio > 0.25) return 2;
    return 1;
  };

  const cols = weeks
    .map((days) => {
      const cells = days
        .map((date) => {
          if (date > today) return `<div class="heatmap-cell heatmap-cell-empty"></div>`;
          const iso = formatLocalDate(date);
          const row = byDate[iso];
          const level = levelOf(scoreOf(row));
          return `<div class="heatmap-cell" data-level="${level}" data-date="${iso}" title="${iso}"></div>`;
        })
        .join("");
      return `<div class="heatmap-col">${cells}</div>`;
    })
    .join("");

  container.innerHTML = `<div class="heatmap-grid">${cols}</div>`;

  container.querySelectorAll(".heatmap-cell[data-date]").forEach((cell) => {
    cell.addEventListener("click", () => {
      const iso = cell.dataset.date;
      const row = byDate[iso];
      const parts = [];
      if (row?.compass_minutes) parts.push(`Compass ${row.compass_minutes}min`);
      if (row?.vocab_minutes) parts.push(`Vocab ${row.vocab_minutes}min`);
      if (row?.stack_minutes) parts.push(`Cards ${row.stack_minutes}min`);
      if (row?.drill_count) parts.push(`Drill ${row.drill_count} problems`);
      document.getElementById("activity-heatmap-detail").textContent =
        parts.length ? `${iso}: ${parts.join(" / ")}` : `${iso}: no activity`;
    });
  });
}

async function loadStudyChart() {
  if (chartGranularity === "day") {
    await loadDailyChart();
  } else {
    await loadWeeklyChart();
  }
}

// 前回キャッシュの描画が遅れて届いた時に、既に切り替え済みの日/週グラフを上書きしないためのガード
// 14日分はほかの場所(「今日の勉強時間」パネル等)と同じURLのままにして、通信とキャッシュを共有する
function dailyChartPath(days) {
  return days === 14 ? "/api/study-logs/daily" : `/api/study-logs/daily?days=${days}`;
}

async function loadDailyChart() {
  const days = studyChartDays();
  await apiCached(dailyChartPath(days), (raw) => {
    if (chartGranularity === "day" && days === studyChartDays()) renderDailyChart(raw, days);
  });
}

function renderDailyChart(raw, days = studyChartDays()) {
  const dates = lastNDates(days);
  const subjectNames = allCategories.map((c) => c.name);
  raw.forEach((row) => {
    if (!subjectNames.includes(row.subject)) subjectNames.push(row.subject);
  });
  const byBucket = {};
  dates.forEach((d) => {
    byBucket[d] = {};
    subjectNames.forEach((s) => {
      byBucket[d][s] = 0;
    });
  });
  raw.forEach((row) => {
    if (byBucket[row.d]) byBucket[row.d][row.subject] = row.total_minutes;
  });
  renderStudyChart(dates, byBucket, subjectNames, {
    axisLabel: (d) => d.slice(8, 10),
    detailLabel: (d) => d,
  });
}

async function loadWeeklyChart() {
  await apiCached("/api/study-logs/weekly", (raw) => {
    if (chartGranularity !== "day") renderWeeklyChart(raw);
  });
}

function renderWeeklyChart(raw) {
  const weeks = lastNWeekStarts(WEEKLY_CHART_WEEKS);
  const subjectNames = allCategories.map((c) => c.name);
  raw.forEach((row) => {
    if (!subjectNames.includes(row.subject)) subjectNames.push(row.subject);
  });
  const byBucket = {};
  weeks.forEach((w) => {
    byBucket[w] = {};
    subjectNames.forEach((s) => {
      byBucket[w][s] = 0;
    });
  });
  raw.forEach((row) => {
    if (byBucket[row.week_start]) byBucket[row.week_start][row.subject] = row.total_minutes;
  });
  renderStudyChart(weeks, byBucket, subjectNames, {
    axisLabel: monthDayLabel,
    detailLabel: (w) => `Week of ${monthDayLabel(w)}`,
  });
}

function renderStudyChart(buckets, byBucket, subjectNames, labelFns) {
  const container = document.getElementById("study-chart");
  const totals = buckets.map((b) => subjectNames.reduce((sum, s) => sum + (byBucket[b][s] || 0), 0));
  const maxTotal = Math.max(60, ...totals);
  // 2列表示では左の列が広いので、スマホ用の横長な比率のままだと縦に低すぎる(右の列だけ長くなる)
  const wide = STUDY_WIDE_MQ.matches;
  const chartW = wide ? 480 : 320;
  const chartH = wide ? 308 : 130;
  const padLeft = 26;
  // 最大値の目盛りラベルがviewBoxの上端ぴったりに描かれて見切れていたため、上にも余白を確保する。
  const padTop = 9;
  const padBottom = 14;
  const plotW = chartW - padLeft - 2;
  const plotH = chartH - padTop - padBottom;
  const barGap = 3;
  const barW = plotW / buckets.length - barGap;

  const gridLines = [0, 0.5, 1]
    .map((frac) => {
      const y = padTop + plotH - plotH * frac;
      const label = Math.round(((maxTotal * frac) / 60) * 10) / 10;
      return `
        <line x1="${padLeft}" y1="${y}" x2="${chartW}" y2="${y}" stroke="var(--border)" stroke-width="1" />
        <text x="${padLeft - 4}" y="${y + 3}" font-size="8" fill="var(--text-muted)" text-anchor="end">${label}h</text>
      `;
    })
    .join("");

  const bars = buckets
    .map((b, i) => {
      const x = padLeft + i * (barW + barGap);
      let yCursor = padTop + plotH;
      const segments = subjectNames.map((s) => {
        const minutes = byBucket[b][s] || 0;
        if (minutes <= 0) return "";
        const h = (minutes / maxTotal) * plotH;
        const y = yCursor - h;
        yCursor -= h + 1;
        return `<rect x="${x}" y="${y}" width="${Math.max(barW, 0)}" height="${Math.max(h, 0)}" fill="${colorFor(s)}" rx="2" data-bucket="${b}" data-subject="${s}" data-minutes="${minutes}"></rect>`;
      }).join("");
      const axisLabel = labelFns.axisLabel(b);
      return `${segments}<text x="${x + barW / 2}" y="${chartH - 1}" font-size="8" fill="var(--text-muted)" text-anchor="middle">${axisLabel}</text>`;
    })
    .join("");

  const legend = subjectNames
    .filter((s) => buckets.some((b) => byBucket[b][s] > 0))
    .map((s) => `<span class="legend-item"><span class="legend-dot" style="background:${colorFor(s)}"></span>${s}</span>`)
    .join("");

  container.innerHTML = `
    <div class="chart-legend">${legend}</div>
    <svg viewBox="0 0 ${chartW} ${chartH}" class="study-svg-chart">${gridLines}${bars}</svg>
  `;

  container.querySelectorAll("rect[data-subject]").forEach((rect) => {
    rect.addEventListener("click", () => {
      const { bucket, subject, minutes } = rect.dataset;
      document.getElementById("study-chart-detail").textContent = `${labelFns.detailLabel(bucket)} ${subject}: ${minutes} min`;
    });
  });
}

function updateChartTitle() {
  document.getElementById("study-chart-title").textContent =
    chartGranularity === "day" ? `Last ${studyChartDays()} days` : `Last ${WEEKLY_CHART_WEEKS} weeks`;
}

// ウィンドウ幅が1280pxをまたいだら、日数と縦横比を合わせて描き直す
STUDY_WIDE_MQ.addEventListener("change", () => {
  updateChartTitle();
  loadStudyChart();
  loadHourlyChart();
});

// 以前は".period-btn"全部に付けていたため、Mood・Scores等の別の切り替えを押すと日/週グラフが週に戻り、
// ほかの切り替えの選択表示も消えていた(2026-09-30修正)。Week/Dayのボタンだけを対象にする
document.querySelectorAll(".period-btn[data-granularity]").forEach((btn) => {
  btn.classList.toggle("active", btn.dataset.granularity === chartGranularity);
  btn.addEventListener("click", () => {
    chartGranularity = btn.dataset.granularity;
    localStorage.setItem("studyChartGranularity", chartGranularity);
    document.querySelectorAll(".period-btn[data-granularity]").forEach((b) => b.classList.toggle("active", b === btn));
    updateChartTitle();
    loadStudyChart();
  });
});

updateChartTitle();

// ---------- time of day (2026-09-30、Ankiの「時間帯の分析」相当) ----------
// 「一番勉強できている時間帯」を見える化し、次の勉強をその時間に置くきっかけにする。
// 棒は3アプリ合計の勉強時間。一番多い連続2時間を濃い色にして上に一言で出す

let hourlyDays = [30, 90, 365].includes(Number(localStorage.getItem("hourlyChartDays")))
  ? Number(localStorage.getItem("hourlyChartDays"))
  : 30;

async function loadHourlyChart() {
  const days = hourlyDays;
  await apiCached(`/api/study-logs/hourly?days=${days}`, (raw) => {
    if (days === hourlyDays) renderHourlyChart(raw.minutes, days);
  });
}

function hourRangeLabel(start, length) {
  const pad = (h) => `${String(h % 24).padStart(2, "0")}:00`;
  return `${pad(start)}–${pad(start + length)}`;
}

function renderHourlyChart(minutes, days) {
  const container = document.getElementById("hourly-chart");
  const bestEl = document.getElementById("hourly-best");
  const total = minutes.reduce((s, m) => s + m, 0);
  const periodLabel = { 30: "last month", 90: "last 3 months", 365: "last year" }[days];

  // 日付をまたぐ23時〜0時も1つの枠として数える
  let bestStart = 0;
  let bestSum = -1;
  for (let h = 0; h < 24; h++) {
    const sum = minutes[h] + minutes[(h + 1) % 24];
    if (sum > bestSum) {
      bestSum = sum;
      bestStart = h;
    }
  }
  const inBest = (h) => total > 0 && (h === bestStart || h === (bestStart + 1) % 24);
  bestEl.textContent = total > 0
    ? `Most study: ${hourRangeLabel(bestStart, 2)} · ${Math.round((bestSum / total) * 100)}% of your study time in the ${periodLabel}`
    : `No study recorded in the ${periodLabel}`;

  const maxMin = Math.max(60, ...minutes);
  // 2列表示の左の列はスマホより広く、同じviewBoxのままだと文字ごと2倍以上に拡大されて縦にも間延びする
  const wide = STUDY_WIDE_MQ.matches;
  const chartW = wide ? 480 : 320;
  const chartH = wide ? 130 : 120;
  const padLeft = 26;
  const padTop = 9;
  const padBottom = 14;
  const plotW = chartW - padLeft - 2;
  const plotH = chartH - padTop - padBottom;
  const barGap = 2;
  const barW = plotW / 24 - barGap;

  const gridLines = [0, 0.5, 1]
    .map((frac) => {
      const y = padTop + plotH - plotH * frac;
      const label = Math.round(((maxMin * frac) / 60) * 10) / 10;
      return `
        <line x1="${padLeft}" y1="${y}" x2="${chartW}" y2="${y}" stroke="var(--border)" stroke-width="1" />
        <text x="${padLeft - 4}" y="${y + 3}" font-size="8" fill="var(--text-muted)" text-anchor="end">${label}h</text>
      `;
    })
    .join("");

  const bars = minutes
    .map((m, h) => {
      const x = padLeft + h * (barW + barGap);
      const barH = (m / maxMin) * plotH;
      const label = h % 3 === 0
        ? `<text x="${x + barW / 2}" y="${chartH - 1}" font-size="8" fill="var(--text-muted)" text-anchor="middle">${h}</text>`
        : "";
      // 0分の時間帯もタップできるよう、透明な当たり判定を棒の高さに関係なく全面に敷く
      return `
        <rect x="${x}" y="${padTop + plotH - barH}" width="${Math.max(barW, 0)}" height="${Math.max(barH, 0)}"
          fill="var(--accent)" opacity="${inBest(h) ? 1 : 0.4}" rx="2"></rect>
        <rect x="${x}" y="${padTop}" width="${barW + barGap}" height="${plotH}" fill="transparent" data-hour="${h}"></rect>
        ${label}
      `;
    })
    .join("");

  container.innerHTML = `<svg viewBox="0 0 ${chartW} ${chartH}" class="study-svg-chart">${gridLines}${bars}</svg>`;

  container.querySelectorAll("rect[data-hour]").forEach((rect) => {
    rect.addEventListener("click", () => {
      const h = Number(rect.dataset.hour);
      const m = minutes[h];
      const share = total > 0 ? ` (${Math.round((m / total) * 100)}%)` : "";
      document.getElementById("hourly-chart-detail").textContent =
        `${hourRangeLabel(h, 1)}: ${formatDuration(m)}${share} · avg ${Math.round(m / days)} min/day`;
    });
  });
}

document.querySelectorAll("#hourly-toggle .period-btn").forEach((btn) => {
  btn.classList.toggle("active", Number(btn.dataset.days) === hourlyDays);
  btn.addEventListener("click", () => {
    hourlyDays = Number(btn.dataset.days);
    localStorage.setItem("hourlyChartDays", String(hourlyDays));
    document.querySelectorAll("#hourly-toggle .period-btn").forEach((b) => b.classList.toggle("active", b === btn));
    document.getElementById("hourly-chart-detail").textContent = "Tap a bar to see that hour";
    loadHourlyChart();
  });
});

// ---------- weekly / monthly goal progress ----------

function formatDuration(minutes) {
  if (minutes < 60) return `${minutes} min`;
  return `${(minutes / 60).toFixed(1)} hr`;
}

// 上の帯(status-strip)の「Study」欄。計測中は今のセッションの分も足して毎秒更新し、
// 止めて保存する前から最低ラインまでの残りが減っていくのが見えるようにする(2026-10-04)。
// 保存後はloadGoalProgressの数字に計測分が入り、timerSubjectも空になるので二重には数えない
function renderDailyMinStrip() {
  const p = lastGoalProgress;
  const banner = document.getElementById("daily-min-banner");
  if (!p || !p.daily_minimum_minutes) {
    banner.classList.add("hidden");
    return;
  }
  const running = timerSubject ? Math.floor(currentElapsedMs() / 60000) : 0;
  const today = p.today_minutes + running;
  const goal = p.daily_minimum_minutes;
  const reached = today >= goal;
  document.getElementById("daily-min-banner-ratio").textContent = `${today}/${goal}`;
  document.getElementById("daily-min-banner-label").innerHTML = reached
    ? `${ICONS.check} Done<small> · ${formatDuration(today)}</small>`
    : `${goal - today}<small> min to go</small>`;
  document.getElementById("daily-min-banner-fill").style.width = `${Math.min(100, (today / goal) * 100)}%`;
  banner.classList.remove("hidden");
  banner.classList.toggle("reached", reached);
}

async function loadGoalProgress() {
  // Moodグラフは目標の数字とは無関係なので、progressの返事を待たずに同時に読み込む(2026-09-29)
  loadMoodPanel();
  await apiCached("/api/study-logs/progress", renderGoalProgress);
}

function renderGoalProgress(p) {
  lastGoalProgress = p;
  document.getElementById("stat-total").textContent = formatDuration(p.total_minutes);

  const dailyMinLabel = document.getElementById("daily-min-label");
  const dailyMinFill = document.getElementById("daily-min-fill");
  renderDailyMinStrip();
  if (p.daily_minimum_minutes) {
    const reached = p.today_minutes >= p.daily_minimum_minutes;
    const labelText = `${p.today_minutes} / ${p.daily_minimum_minutes} min${reached ? ` ${ICONS.check}` : ""}`;
    const fillPct = `${Math.min(100, (p.today_minutes / p.daily_minimum_minutes) * 100)}%`;
    dailyMinLabel.innerHTML = labelText;
    dailyMinFill.style.width = fillPct;
  } else {
    dailyMinLabel.textContent = "Not set";
    dailyMinFill.style.width = "0%";
  }
  document.getElementById("daily-goal-input").value = p.daily_minimum_minutes || "";

  const weekHours = (p.week_minutes / 60).toFixed(1);
  const monthHours = (p.month_minutes / 60).toFixed(1);
  const weekGoalHours = p.weekly_goal_minutes ? p.weekly_goal_minutes / 60 : null;
  const monthGoalHours = p.monthly_goal_minutes ? p.monthly_goal_minutes / 60 : null;

  document.getElementById("week-progress-label").textContent = weekGoalHours
    ? `${weekHours} / ${weekGoalHours} hr`
    : `${weekHours} hr (no goal set)`;
  document.getElementById("week-progress-fill").style.width = weekGoalHours
    ? `${Math.min(100, (p.week_minutes / p.weekly_goal_minutes) * 100)}%`
    : "0%";

  document.getElementById("month-progress-label").textContent = monthGoalHours
    ? `${monthHours} / ${monthGoalHours} hr`
    : `${monthHours} hr (no goal set)`;
  document.getElementById("month-progress-fill").style.width = monthGoalHours
    ? `${Math.min(100, (p.month_minutes / p.monthly_goal_minutes) * 100)}%`
    : "0%";

  document.getElementById("weekly-goal-input").value = weekGoalHours || "";
  document.getElementById("monthly-goal-input").value = monthGoalHours || "";

  const activityEcho = document.getElementById("today-activity-echo");
  const echoParts = [];
  if (p.today_drill_count) echoParts.push(`Drill ${p.today_drill_count}`);
  if (p.today_vocab_count) echoParts.push(`Vocab ${p.today_vocab_count}`);
  if (p.today_reading_pages) echoParts.push(`Reading ${p.today_reading_pages}p`);
  if (echoParts.length) {
    activityEcho.innerHTML = `${ICONS.link} Today's cross-app activity: ${escapeHtml(echoParts.join(" · "))}`;
    activityEcho.classList.remove("hidden");
  } else {
    activityEcho.classList.add("hidden");
  }
}

// ---------- screen budget (JpBlocker×FocusGuardのスマホ利用時間連動、B案) ----------
// 予算そのものの計算はサーバー側(/api/screen-budget/current、DEVICE_TOKEN不要の公開版。
// ロック判定に使う/api/screen-budget/statusはデバイス専用でトークン必須のため、Webフロントに
// トークンを埋め込まずに済むようこちらを新設した)。ここではその結果を上の
// daily-min-bannerと同じ最小限の一行+バーの見た目で表示するだけ。
// 更新間隔の限界: PC/タブレットの利用時間はFocusGuard側が60秒おきに集計して送信するため、
// この表示は最大で約1分遅れた値になる(リアルタイムではない)。
const SCREEN_BUDGET_DEVICE_LABEL = { phone: "phone", pc: "PC", tablet: "tablet" };

// 1回2秒ほどかかり、起動時はほかの十数本と同時に走るため、スマホでは帯に出るまで10秒前後
// 空いていた(2026-10-04)。勉強ログ等と同じapiCachedで、前回の値を先に出してから最新に差し替える
async function loadScreenBudget() {
  try {
    await apiCached(`/api/screen-budget/current?date=${screenBudgetDateStr()}`, renderScreenBudget);
  } catch (e) {
    // ネットワーク一時失敗時は前回の表示を維持する(daily-min-banner等と同じ方針)
  }
  loadEveningGate();
  // Study > Screen を今日で開いている間は、帯と同じ30秒ごとの更新に合わせて取り直す
  if (!scrDate && scrIsVisible()) loadScreenView().catch((err) => console.error("screen view refresh failed:", err));
}

// ---------- evening gate skip (2026-11-04) ----------
// 夜枠(初期19:45〜翌3:00)は、勉強セッションを始めないとYouTubeもInstagramも開けない
// (スマホのUtilityが判定)。夜枠に保存した勉強が合計20分(設定)に届くと、その夜は両方開く。
// 崩れた夜の逃げ道として、その夜だけセッションなしで両方開けるスキップが週2回まで。
let eveningGateState = null;
let eveningSkipConfirmTimer = null;
const EVENING_GATE_SHOW_FROM_MIN = 19 * 60 + 30;
const EVENING_GATE_SHOW_UNTIL_MIN = 3 * 60;
// 19:30をまたいだ時に出る・3:00で消えるよう、1分ごとに描き直す(確認中の「Tap again」は消さない)
setInterval(() => {
  if (!document.getElementById("screen-budget-banner-skip").classList.contains("confirm")) renderEveningGate();
}, 60 * 1000);

async function loadEveningGate() {
  try {
    eveningGateState = await api("/api/evening-gate");
  } catch {
    return; // 取れなければ前回の表示のまま
  }
  renderEveningGate();
}

function renderEveningGate() {
  const btn = document.getElementById("screen-budget-banner-skip");
  const gateEl = document.getElementById("screen-budget-banner-gate");
  const g = eveningGateState;
  // 幅を取るので、夜枠の少し前(19:30)から夜枠の終わりまでだけ出す。
  // スキップを使った夜・20分に届いた夜(解除済み)は出さない(2026-11-05)
  const minuteOfDay = new Date().getHours() * 60 + new Date().getMinutes();
  const inShowWindow = minuteOfDay >= EVENING_GATE_SHOW_FROM_MIN || minuteOfDay < EVENING_GATE_SHOW_UNTIL_MIN;
  if (!g || !g.enabled || !inShowWindow || g.skipped_today || g.unlocked) {
    btn.classList.add("hidden");
    gateEl.classList.add("hidden");
    return;
  }
  // 夜枠に保存した勉強が規定の分数に届くと、その夜はYouTube/Instagramが開く
  gateEl.classList.remove("hidden");
  gateEl.classList.toggle("unlocked", g.unlocked);
  gateEl.textContent = g.unlocked
    ? `Evening unlocked (${g.evening_study_minutes}/${g.unlock_minutes} min)`
    : `Evening study ${g.evening_study_minutes}/${g.unlock_minutes} min to unlock`;
  btn.classList.remove("hidden", "confirm");
  clearTimeout(eveningSkipConfirmTimer);
  if (g.skipped_today) {
    btn.textContent = `Evening gate skipped tonight (${g.week_left} left this week)`;
    btn.disabled = true;
  } else if (g.week_left <= 0) {
    btn.textContent = "Evening gate: no skips left this week";
    btn.disabled = true;
  } else {
    btn.textContent = `Skip tonight's YouTube gate (${g.week_left} left)`;
    btn.disabled = false;
  }
}

document.getElementById("screen-budget-banner-skip").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  if (!btn.classList.contains("confirm")) {
    btn.classList.add("confirm");
    btn.textContent = "Tap again to skip";
    eveningSkipConfirmTimer = setTimeout(renderEveningGate, 4000);
    return;
  }
  clearTimeout(eveningSkipConfirmTimer);
  btn.disabled = true;
  try {
    eveningGateState = await api("/api/evening-gate/skip", { method: "POST" }, 0);
    showToast("Skipped tonight's YouTube gate");
  } catch {
    showToast("Could not skip. No skips left this week?");
    await loadEveningGate();
    return;
  }
  renderEveningGate();
});

function renderScreenBudget(s) {
  const banner = document.getElementById("screen-budget-banner");
  const label = document.getElementById("screen-budget-banner-label");
  const fill = document.getElementById("screen-budget-banner-fill");
  if (!s || !s.budget_minutes) {
    banner.classList.add("hidden");
    return;
  }

  const deviceParts = Object.entries(s.consumed_by_device)
    .filter(([, minutes]) => minutes > 0)
    .map(([device, minutes]) => `${SCREEN_BUDGET_DEVICE_LABEL[device] || device} ${minutes}m`);
  const deviceText = deviceParts.length ? ` (${deviceParts.join(" · ")})` : "";
  const remaining = s.remaining_minutes;

  // 帯の中では幅が限られるので端末別の内訳はツールチップ(title)に回す
  label.innerHTML = remaining > 0 ? `${remaining}<small> min left</small>` : "Used up";
  // ワークアウトをしなかった翌日は予算が2割減る(2026-10-31)。理由を帯に出す
  const woPenalty = s.breakdown?.workout_penalty;
  if (woPenalty?.applied) label.innerHTML += `<small> · -20% no workout</small>`;
  document.getElementById("screen-budget-banner-ratio").textContent = `${s.consumed_minutes}/${s.budget_minutes}`;
  banner.title = `Screen time today${deviceText}`;
  if (woPenalty?.applied) banner.title += `\nBudget cut by ${woPenalty.minutes_removed} min: no workout yesterday and under ${woPenalty.week_target} days in the last 7`;
  fill.style.width = `${Math.min(100, Math.max(0, (s.consumed_minutes / s.budget_minutes) * 100))}%`;

  // 記録されずに終わったセッション(Discard・放置)を直近7日分だけ出す(2026-10-14)。
  // セッションを立ててゲームで遊び、最後にDiscardする抜け道を、少なくとも自分に見えるようにする
  const discardEl = document.getElementById("screen-budget-banner-discard");
  const week = s.discarded_sessions?.last_7_days;
  if (week?.count) {
    discardEl.textContent = `Unsaved 7d: ${week.count} · ${week.minutes} min`;
    const today = s.discarded_sessions.today;
    banner.title += `\nUnsaved sessions — today: ${today.count} (${formatLogDuration(today.minutes)}), last 7 days: ${week.count} (${formatLogDuration(week.minutes)})`;
  }
  discardEl.classList.toggle("hidden", !week?.count);

  banner.classList.remove("hidden");
  banner.classList.toggle("exhausted", remaining <= 0);
  banner.classList.toggle("low", remaining > 0 && remaining <= s.budget_minutes * 0.2);
}

// ---------- Screen view: Study > Screen (2026-11-06) ----------
// 端末(スマホ・PC・タブレット)の使用時間を、時間帯別・アプリ別・日ごとの推移でまとめる画面。
// データはサーバーの /api/screen-time/overview(合計・アプリ別・時間帯別・日ごとの合計と勉強分数)と、
// 予算の内訳は既存の /api/screen-budget/current?date=。どちらもapiCachedなので、開くと前回の内容が先に出て、
// 最新が届いたら差し替わる。今日を開いている間は、上の帯の30秒ごとの更新(loadScreenBudget)に合わせて取り直す。
// 予算の計算・端末側の積算ルール(勉強アプリ・セッション中のPCは数えない)はサーバーと端末が正で、ここは見せるだけ。
const SCR_DEVICES = ["pc", "phone", "tablet"];
const SCR_DEVICE_NAME = { pc: "PC", phone: "Phone", tablet: "Tablet" };
const SCR_DEVICE_COLOR = { pc: "var(--accent)", phone: "var(--accent-secondary)", tablet: "var(--neutral-flag)" };
// 予算日は3時始まり。横軸は3時〜翌2時の24時間で、22時〜2時(5本)を夜ふかしの帯として薄く塗る
const SCR_LATE_FROM_INDEX = 19; // (22 - 3)
const SCR_APP_NAMES = {
  // phone
  "com.google.android.youtube": "YouTube", "com.spotify.music": "Spotify", "com.instagram.android": "Instagram",
  "droom.sleepIfUCan": "Sleep If U Can", "com.android.chrome": "Chrome", "jp.naver.line.android": "LINE",
  "com.whatsapp": "WhatsApp", "com.brave.browser": "Brave", "com.nothing.camera": "Camera",
  "com.google.android.calculator": "Calculator", "com.google.android.apps.photos": "Photos",
  "com.google.android.gm": "Gmail", "com.burockgames.timeclocker": "StayFree", "com.nothing.weather": "Weather",
  "com.snapchat.android": "Snapchat", "com.android.settings": "Settings", "org.telegram.messenger": "Telegram",
  "jp.studyplus.android.app": "Studyplus", "com.ichi2.anki": "AnkiDroid", "us.nobarriers.elsa": "ELSA Speak",
  "com.openai.chatgpt": "ChatGPT", "com.anthropic.claude": "Claude", "com.totsu.jpblocker": "JpBlocker",
  "com.microsoft.appmanager": "Link to Windows", "com.google.android.googlequicksearchbox": "Google",
  "com.newchat.setlog": "SetLog", "com.android.intentresolver": "Share menu", "com.parallelcorp.piik": "Piik",
  "jp.co.japantimes.www": "Japan Times", "com.facebook.katana": "Facebook",
  // pc / tablet
  "brave.exe": "Brave", "code.exe": "VS Code", "explorer.exe": "File Explorer", "telegram.exe": "Telegram",
  "anki.exe": "Anki", "claude.exe": "Claude", "chatgpt.exe": "ChatGPT", "winword.exe": "Word",
  "obsidian.exe": "Obsidian", "shellhost.exe": "Windows shell", "fluentflyout.exe": "FluentFlyout",
};

function scrAppName(key) {
  if (key.startsWith("org.chromium.webapk.")) return "Web app (Chrome)";
  const known = SCR_APP_NAMES[key] || SCR_APP_NAMES[key.toLowerCase()];
  if (known) return known;
  // 知らないものは、見分けがつく程度に短くして出す(com.foo.bar → Bar、baz.exe → Baz)
  const base = key.replace(/\.exe$/i, "");
  const last = base.split(".").pop() || base;
  return last.charAt(0).toUpperCase() + last.slice(1);
}

let scrDate = null; // null = 今日(予算日)
let scrOverview = null;
let scrBudget = null;
let scrLoadFailed = false;

const scrToday = () => screenBudgetDateStr();
const scrCurrentDate = () => scrDate || scrToday();
const scrPanel = () => document.querySelector('.study-subpanel[data-sub="screen"]');
const scrIsVisible = () => activeTabId() === "tab-study" && !scrPanel().classList.contains("hidden");
const scrPad2 = (n) => String(n).padStart(2, "0");
const scrHourLabel = (h) => `${scrPad2(h % 24)}:00–${scrPad2((h + 1) % 24)}:00`;
const scrHourOfIndex = (i) => (SCREEN_BUDGET_DAY_START_HOUR + i) % 24;

function scrDateLabel(dateStr) {
  const d = new Date(`${dateStr}T00:00:00`);
  const text = d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
  return dateStr === scrToday() ? `${text} · Today` : text;
}

async function loadScreenView() {
  const date = scrCurrentDate();
  renderScreenNav(date);
  scrLoadFailed = false;
  // 別の日へ移った直後は、前の日の数字を残さない(今の日付と合わないデータは「Loading…」になる)。
  // 同じ日の取り直し(30秒ごと)は今の表示のまま。キャッシュがあればすぐ上書きされる
  renderScreenView();
  const stillCurrent = () => date === scrCurrentDate();
  const results = await Promise.allSettled([
    apiCached(`/api/screen-time/overview?date=${date}&days=7`, (o) => {
      if (!stillCurrent()) return;
      scrOverview = o;
      renderScreenView();
    }),
    apiCached(`/api/screen-budget/current?date=${date}`, (b) => {
      if (!stillCurrent()) return;
      scrBudget = b;
      renderScreenView();
    }),
  ]);
  // 前回分もなく取得にも失敗した時だけエラー表示にする(30秒ごとの更新でまた試す)
  if (stillCurrent() && results[0].status === "rejected" && scrOverview?.date !== date) {
    scrLoadFailed = true;
    renderScreenView();
  }
}

function renderScreenNav(date) {
  document.getElementById("scr-date-label").textContent = scrDateLabel(date);
  document.getElementById("scr-next").disabled = date >= scrToday();
  document.getElementById("scr-today-btn").disabled = date === scrToday();
}

let scrSelHour = null; // 時間帯グラフでタップした棒(30秒ごとの描き直しでも詳細を残す。日が変わったら外す)

function scrGo(delta) {
  const next = addDaysStr(scrCurrentDate(), delta);
  if (next > scrToday()) return;
  scrSelHour = null;
  scrDate = next === scrToday() ? null : next;
  loadScreenView().catch((err) => console.error("screen view load failed:", err));
}

function scrOpenDate(dateStr) {
  scrSelHour = null;
  scrDate = dateStr === scrToday() ? null : dateStr;
  loadScreenView().catch((err) => console.error("screen view load failed:", err));
}

function openScreenView() {
  switchTab("tab-study");
  switchStudySubtab("screen");
}

document.getElementById("scr-prev").addEventListener("click", () => scrGo(-1));
document.getElementById("scr-next").addEventListener("click", () => scrGo(1));
document.getElementById("scr-today-btn").addEventListener("click", () => scrOpenDate(scrToday()));
// 上の帯(Screen)を押すとこの画面へ。帯の中のボタン(夜のゲートのスキップ)は今までどおり
document.getElementById("screen-budget-banner").addEventListener("click", (e) => {
  if (e.target.closest("button")) return;
  openScreenView();
});

// Study > Screen を開いている時のキー。←/→で前の日・次の日、Tで今日(Calendarと同じ割り当て)
function handleScreenKey(e) {
  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !scrIsVisible()) return false;
  if (e.key === "ArrowLeft") scrGo(-1);
  else if (e.key === "ArrowRight") scrGo(1);
  else if (e.key.toLowerCase() === "t") scrOpenDate(scrToday());
  else return false;
  return true;
}

function scrLocalTime(utcSqlite) {
  // サーバーのupdated_atはSQLiteのdatetime('now')=UTC。端末のローカル時刻に直して HH:MM で出す
  const d = new Date(`${utcSqlite.replace(" ", "T")}Z`);
  return Number.isNaN(d.getTime()) ? "" : `${scrPad2(d.getHours())}:${scrPad2(d.getMinutes())}`;
}

function scrDeviceMinutes(o, device) {
  return o.today[device]?.total_minutes ?? 0;
}

// 時間帯ごと(予算日の3時から24本)の端末別の分。by_hourが無い端末は全部0で、hasHourlyもfalse
function scrHourlyByDevice(o) {
  const out = {};
  for (const dev of SCR_DEVICES) {
    const byHour = o.today[dev]?.by_hour;
    out[dev] = { has: !!byHour, minutes: Array.from({ length: 24 }, (_, i) => byHour?.[String(scrHourOfIndex(i))] || 0) };
  }
  return out;
}

function renderScreenView() {
  const date = scrCurrentDate();
  const o = scrOverview?.date === date ? scrOverview : null;
  const b = scrBudget?.date === date ? scrBudget : null;
  const summaryEl = document.getElementById("scr-summary");
  if (!o) {
    summaryEl.innerHTML = scrLoadFailed
      ? `<p class="meta">Couldn't load screen time. It will try again in a moment.</p>`
      : `<p class="meta">Loading…</p>`;
    for (const id of ["scr-hour-chart", "scr-facts", "scr-days-chart", "scr-apps"]) document.getElementById(id).innerHTML = "";
    return;
  }
  const hourly = scrHourlyByDevice(o);
  renderScreenSummary(o, b);
  renderScreenHourChart(o, hourly);
  renderScreenFacts(o, b, hourly);
  renderScreenDaysChart(o);
  renderScreenApps(o);
}

function renderScreenSummary(o, b) {
  const total = SCR_DEVICES.reduce((s, d) => s + scrDeviceMinutes(o, d), 0);
  const budget = b?.budget_minutes || 0;
  const scale = Math.max(budget, total, 1);
  const left = budget - total;
  const sub = !budget ? "" : left >= 0 ? ` · ${left} min left of ${budget}` : ` · over by ${-left} min (budget ${budget})`;
  const segs = SCR_DEVICES.map((d) => {
    const m = scrDeviceMinutes(o, d);
    return m > 0 ? `<i style="width:${(m / scale) * 100}%;background:${SCR_DEVICE_COLOR[d]}"></i>` : "";
  }).join("");
  const legend = SCR_DEVICES.map((d) => {
    const rec = o.today[d];
    const text = rec ? `${rec.total_minutes} min` : "no data";
    return `<li><span class="scr-swatch" style="background:${SCR_DEVICE_COLOR[d]}"></span>${SCR_DEVICE_NAME[d]} <b>${text}</b></li>`;
  }).join("");
  let note = "";
  if (b) {
    const br = b.breakdown;
    note = `Budget ${b.budget_minutes} = base ${br.baseline_minutes} + study bonus ${br.study_bonus_minutes} + task bonus ${br.todo_bonus_minutes}`
      + (br.capped ? ` (capped at ${br.daily_cap})` : "");
    if (br.workout_penalty?.applied) note += `, −20% for no workout`;
  }
  document.getElementById("scr-summary").innerHTML = `
    <div class="scr-big"><span class="scr-big-num">${total}</span><span class="scr-big-unit"> min used</span><span class="scr-big-sub">${sub}</span></div>
    <div class="scr-bar" role="img" aria-label="${total} of ${budget || "?"} minutes used">${segs}</div>
    <ul class="scr-legend">${legend}</ul>
    ${note ? `<p class="meta scr-note">${escapeHtml(note)}</p>` : ""}`;
}

function renderScreenHourChart(o, hourly) {
  const container = document.getElementById("scr-hour-chart");
  const noteEl = document.getElementById("scr-hour-note");
  const detailEl = document.getElementById("scr-hour-detail");
  detailEl.textContent = "Tap a bar to see that hour";
  const anyHourly = SCR_DEVICES.some((d) => hourly[d].has);
  // 端末ごとに「時間帯別がどこまで記録されているか」を下に書く(導入前の分・未更新の端末が分かるように)
  const notes = [];
  for (const d of SCR_DEVICES) {
    const rec = o.today[d];
    if (!rec || rec.total_minutes <= 0) continue;
    if (!hourly[d].has) {
      notes.push(`${SCR_DEVICE_NAME[d]}: no hourly record (the app isn't updated yet, or this day is before 6 Nov)`);
      continue;
    }
    const covered = hourly[d].minutes.reduce((s, m) => s + m, 0);
    if (covered < rec.total_minutes - 5) {
      notes.push(`${SCR_DEVICE_NAME[d]}: hourly record covers ${covered} of ${rec.total_minutes} min (the rest was recorded before hourly tracking started)`);
    }
  }
  noteEl.textContent = notes.join(" · ");
  noteEl.classList.toggle("hidden", !notes.length);
  if (!anyHourly) {
    container.innerHTML = `<p class="meta scr-empty">No hourly data for this day yet.</p>`;
    return;
  }

  const wide = window.matchMedia("(min-width: 1024px)").matches;
  const chartW = wide ? 480 : 320;
  const chartH = wide ? 150 : 140;
  const padLeft = 26, padTop = 8, padBottom = 14;
  const plotW = chartW - padLeft - 2;
  const plotH = chartH - padTop - padBottom;
  const step = plotW / 24;
  const barW = step - 2;
  const hourTotals = Array.from({ length: 24 }, (_, i) => SCR_DEVICES.reduce((s, d) => s + hourly[d].minutes[i], 0));
  const yMax = Math.max(60, ...hourTotals);
  const y = (m) => padTop + plotH - (m / yMax) * plotH;

  const grid = [0, 30, 60].filter((m) => m <= yMax).map((m) => `
    <line x1="${padLeft}" y1="${y(m)}" x2="${chartW}" y2="${y(m)}" stroke="var(--border)" stroke-width="1" />
    <text x="${padLeft - 4}" y="${y(m) + 3}" font-size="8" fill="var(--text-muted)" text-anchor="end">${m}</text>`).join("");
  const lateBand = `<rect x="${padLeft + SCR_LATE_FROM_INDEX * step}" y="${padTop}" width="${(24 - SCR_LATE_FROM_INDEX) * step}" height="${plotH}" fill="var(--neutral-flag-dim)" />`;
  const bars = hourTotals.map((_, i) => {
    const x = padLeft + i * step;
    let acc = 0;
    const segs = SCR_DEVICES.map((d) => {
      const m = hourly[d].minutes[i];
      if (!m) return "";
      const top = y(acc + m);
      const h = y(acc) - top;
      acc += m;
      return `<rect x="${x}" y="${top}" width="${barW}" height="${h}" fill="${SCR_DEVICE_COLOR[d]}" rx="1.5" />`;
    }).join("");
    const label = i % 3 === 0
      ? `<text x="${x + barW / 2}" y="${chartH - 2}" font-size="8" fill="var(--text-muted)" text-anchor="middle">${scrHourOfIndex(i)}</text>`
      : "";
    return `${segs}<rect x="${x}" y="${padTop}" width="${step}" height="${plotH}" fill="transparent" data-i="${i}" />${label}`;
  }).join("");
  // 今日を見ている時は、いまの時刻に点線を引く(これから来る時間帯が「使っていない」ように見えないように)
  let nowMark = "";
  if (o.date === scrToday()) {
    const nowIndex = (new Date().getHours() - SCREEN_BUDGET_DAY_START_HOUR + 24) % 24;
    const nx = padLeft + (nowIndex + 1) * step - 1;
    nowMark = `<line x1="${nx}" y1="${padTop}" x2="${nx}" y2="${padTop + plotH}" stroke="var(--text-muted)" stroke-width="1" stroke-dasharray="3 3" />`
      + `<text x="${nx - 3}" y="${padTop + 7}" font-size="8" fill="var(--text-muted)" text-anchor="end">now</text>`;
  }
  container.innerHTML = `<svg viewBox="0 0 ${chartW} ${chartH}" class="study-svg-chart" role="img" aria-label="Minutes of device use for each hour of the day">${lateBand}${grid}${bars}${nowMark}</svg>`;

  const showHour = (i) => {
    const parts = SCR_DEVICES.filter((d) => hourly[d].minutes[i] > 0).map((d) => `${SCR_DEVICE_NAME[d]} ${hourly[d].minutes[i]}`);
    detailEl.textContent = `${scrHourLabel(scrHourOfIndex(i))}: ${hourTotals[i] ? `${parts.join(" · ")} (${hourTotals[i]} min)` : "no use"}`;
  };
  container.querySelectorAll("rect[data-i]").forEach((rect) => {
    rect.addEventListener("click", () => {
      scrSelHour = Number(rect.dataset.i);
      showHour(scrSelHour);
    });
  });
  if (scrSelHour !== null) showHour(scrSelHour);
}

function renderScreenFacts(o, b, hourly) {
  const facts = [];
  const total = SCR_DEVICES.reduce((s, d) => s + scrDeviceMinutes(o, d), 0);
  const anyHourly = SCR_DEVICES.some((d) => hourly[d].has);

  if (anyHourly) {
    const hourTotals = Array.from({ length: 24 }, (_, i) => SCR_DEVICES.reduce((s, d) => s + hourly[d].minutes[i], 0));
    const peak = Math.max(...hourTotals);
    if (peak > 0) facts.push(["Busiest hour", `${scrHourLabel(scrHourOfIndex(hourTotals.indexOf(peak)))} · ${peak} min`]);
    const late = hourTotals.slice(SCR_LATE_FROM_INDEX).reduce((s, m) => s + m, 0);
    facts.push(["Late night (22:00–03:00)", late > 0 ? `${late} min` : "none"]);
  }

  let top = null;
  for (const d of SCR_DEVICES) {
    for (const [key, m] of Object.entries(o.today[d]?.by_app || {})) {
      if (!top || m > top.m) top = { d, key, m };
    }
  }
  if (top && top.m > 0) facts.push(["Top app", `${scrAppName(top.key)} · ${SCR_DEVICE_NAME[top.d]} · ${top.m} min`]);

  const earlier = o.daily.filter((x) => x.date < o.date && x.total_minutes > 0);
  if (earlier.length && total > 0) {
    const avg = Math.round(earlier.reduce((s, x) => s + x.total_minutes, 0) / earlier.length);
    const diff = total - avg;
    // 今日は途中の数字なので、差は出さず平均だけ見せる(朝や昼に「大きく減った」と見えてしまうため)
    facts.push(o.date === scrToday()
      ? [`Average of the ${earlier.length} days before`, `${avg} min`]
      : [`Vs the ${earlier.length} days before`, `${diff >= 0 ? "+" : "−"}${Math.abs(diff)} min (average ${avg})`]);
  }

  const day = o.daily.find((x) => x.date === o.date);
  if (day) facts.push(["Study (timed) vs screen", `${day.study_minutes} min study · ${total} min screen`]);

  if (o.date === scrToday()) {
    const syncs = SCR_DEVICES.filter((d) => o.today[d]?.updated_at).map((d) => `${SCR_DEVICE_NAME[d]} ${scrLocalTime(o.today[d].updated_at)}`);
    if (syncs.length) facts.push(["Last sync", syncs.join(" · ")]);
  }
  document.getElementById("scr-facts").innerHTML = facts.length
    ? facts.map(([label, value]) => `<li><span class="scr-fact-label">${escapeHtml(label)}</span><span class="scr-fact-value">${escapeHtml(value)}</span></li>`).join("")
    : `<li><span class="scr-fact-label">No data for this day</span></li>`;
}

function renderScreenDaysChart(o) {
  const container = document.getElementById("scr-days-chart");
  const detailEl = document.getElementById("scr-days-detail");
  const wide = window.matchMedia("(min-width: 1024px)").matches;
  const chartW = wide ? 400 : 320;
  const chartH = 130;
  const padLeft = 28, padTop = 8, padBottom = 24;
  const plotW = chartW - padLeft - 2;
  const plotH = chartH - padTop - padBottom;
  const n = o.daily.length;
  const step = plotW / n;
  const barW = Math.min(step - 8, 34);
  // 縦軸は60分単位に切り上げて、いちばん上の線(と真ん中の線)がグラフの中に収まるようにする
  const yMax = Math.ceil(Math.max(60, ...o.daily.map((x) => Math.max(x.total_minutes, x.study_minutes))) / 60) * 60;
  const y = (m) => padTop + plotH - (m / yMax) * plotH;
  const gridVals = [0, Math.round(yMax / 2 / 30) * 30, yMax].filter((m, i, a) => a.indexOf(m) === i);

  const grid = gridVals.map((m) => `
    <line x1="${padLeft}" y1="${y(m)}" x2="${chartW}" y2="${y(m)}" stroke="var(--border)" stroke-width="1" />
    <text x="${padLeft - 4}" y="${y(m) + 3}" font-size="8" fill="var(--text-muted)" text-anchor="end">${m}</text>`).join("");
  const bars = o.daily.map((x, i) => {
    const cx = padLeft + i * step + step / 2;
    const selected = x.date === o.date;
    let acc = 0;
    const segs = SCR_DEVICES.map((d) => {
      const m = x.devices[d] || 0;
      if (!m) return "";
      const top = y(acc + m);
      const h = y(acc) - top;
      acc += m;
      return `<rect x="${cx - barW / 2}" y="${top}" width="${barW}" height="${h}" fill="${SCR_DEVICE_COLOR[d]}" rx="2" opacity="${selected ? 1 : 0.55}" />`;
    }).join("");
    const study = x.study_minutes > 0
      ? `<circle cx="${cx}" cy="${y(x.study_minutes)}" r="3.2" fill="var(--nap)" stroke="var(--card)" stroke-width="1" />`
      : "";
    const wd = new Date(`${x.date}T00:00:00`).toLocaleDateString("en-GB", { weekday: "short" });
    const label = `<text x="${cx}" y="${chartH - 12}" font-size="8" fill="${selected ? "var(--text)" : "var(--text-muted)"}" text-anchor="middle" ${selected ? 'font-weight="700"' : ""}>${wd}</text>`
      + `<text x="${cx}" y="${chartH - 3}" font-size="7" fill="var(--text-muted)" text-anchor="middle">${Number(x.date.slice(8))}</text>`;
    return `${segs}${study}${label}<rect x="${cx - step / 2}" y="${padTop}" width="${step}" height="${plotH + padBottom}" fill="transparent" data-date="${x.date}" />`;
  }).join("");
  container.innerHTML = `<svg viewBox="0 0 ${chartW} ${chartH}" class="study-svg-chart" role="img" aria-label="Minutes of device use for each of the last ${n} days">${grid}${bars}</svg>`;
  container.querySelectorAll("rect[data-date]").forEach((rect) => {
    rect.addEventListener("click", () => scrOpenDate(rect.dataset.date));
  });

  const sel = o.daily.find((x) => x.date === o.date);
  if (sel) {
    const parts = SCR_DEVICES.filter((d) => sel.devices[d] > 0).map((d) => `${SCR_DEVICE_NAME[d]} ${sel.devices[d]}`);
    detailEl.textContent = `${scrDateLabel(sel.date)}: ${sel.total_minutes} min${parts.length ? ` (${parts.join(" · ")})` : ""} · study ${sel.study_minutes} min. Tap a day to open it`;
  }
}

function renderScreenApps(o) {
  const html = SCR_DEVICES.map((d) => {
    const rec = o.today[d];
    const head = `<h4 class="scr-app-head"><span class="scr-swatch" style="background:${SCR_DEVICE_COLOR[d]}"></span>${SCR_DEVICE_NAME[d]}${rec ? ` · ${rec.total_minutes} min` : ""}</h4>`;
    if (!rec) return `${head}<p class="meta scr-empty">No data</p>`;
    const apps = Object.entries(rec.by_app || {}).filter(([, m]) => m > 0).sort((a, b) => b[1] - a[1]);
    if (!apps.length) return `${head}<p class="meta scr-empty">No app used for a full minute</p>`;
    const max = apps[0][1];
    const shown = apps.slice(0, 6);
    const rest = apps.slice(6);
    const rows = shown.map(([key, m]) => `
      <div class="scr-app-row">
        <span class="scr-app-name">${escapeHtml(scrAppName(key))}</span>
        <span class="scr-app-track"><i style="width:${(m / max) * 100}%;background:${SCR_DEVICE_COLOR[d]}"></i></span>
        <span class="scr-app-min">${m}</span>
      </div>`).join("");
    const more = rest.length
      ? `<p class="meta scr-empty">+${rest.length} more · ${rest.reduce((s, [, m]) => s + m, 0)} min</p>`
      : "";
    return `${head}${rows}${more}`;
  }).join("");
  document.getElementById("scr-apps").innerHTML = html;
}

// ---------- Workout (2026-10-31) ----------
// ワークアウトアプリの記録を読むだけ(正本はあちら)。/api/workout/summaryがCompass側で
// 「今日やらないと明日の予算が下がるか」まで計算して返す。罰のルールはmain.pyの_workout_penaltyが正
const WORKOUT_EXERCISE_LABEL = {
  squat: "Squat",
  knee_pushup: "Knee push-up",
  glute_bridge: "Hip lift",
  plank: "Plank (sec)",
  pushup: "Push-up",
  lunge: "Lunge",
  calf_raise: "Calf raise",
};
const WORKOUT_CAL_DAYS = 28;

async function loadWorkout() {
  try {
    await apiCached(`/api/workout/summary?date=${screenBudgetDateStr()}`, renderWorkout);
  } catch (e) {
    // 一時的な通信失敗は前回の表示を維持する
  }
}

function addDaysStr(dateStr, delta) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

function workoutStatusText(w) {
  if (!w.configured) return { cls: "", html: "Workout isn't linked yet: the read key hasn't been set on the server." };
  if (!w.ok) return { cls: "", html: "Couldn't reach the Workout app. That is not the same as no workout; the budget isn't cut while it's unreachable." };
  const skip = w.penalty_if_skip_today;
  if (w.penalty_today?.reason === "paused" || skip?.reason === "paused") {
    return w.today_done
      ? { cls: "ok", html: "<b>Done today.</b> Screen budget penalty is paused." }
      : { cls: "", html: "<b>Screen budget penalty is paused.</b> Workout history is still tracked here." };
  }
  if (w.today_done) return { cls: "ok", html: "<b>Done today.</b> Tomorrow's Screen budget is not affected." };
  if (w.penalty_today?.reason === "not_started" && skip.reason === "not_started") {
    return { cls: "", html: "No workout recorded yet. The Screen budget penalty starts the day after your first workout (the 2-min mini counts)." };
  }
  if (skip.applied) {
    return { cls: "warn", html: `<b>Do a workout today</b> (the 2-min mini counts), otherwise tomorrow's Screen budget drops 20%.<br><span class="meta">It applies when you did 0 yesterday and fewer than ${skip.week_target} days in the last 7.</span>` };
  }
  return { cls: "ok", html: `<b>No workout yet today.</b> Tomorrow's budget is safe either way (${skip.week_days}/${skip.week_target} days in the last 7), but a workout keeps it that way.` };
}

function workoutTrendHtml(days) {
  // days: 新しい順。直近14回の運動日を古い→新しいで棒にする。種目ごとに最大値で高さをそろえる
  const recent = days.slice(0, 14).reverse();
  const ids = [];
  recent.forEach((d) => Object.keys(d.totals || {}).forEach((id) => { if (!ids.includes(id)) ids.push(id); }));
  if (!ids.length) return `<p class="meta">No reps recorded yet.</p>`;
  return ids
    .map((id) => {
      const vals = recent.map((d) => d.totals?.[id] || 0);
      const max = Math.max(...vals, 1);
      const latest = [...vals].reverse().find((v) => v > 0) ?? 0;
      const bars = vals.map((v) => `<i style="height:${Math.max(v ? 8 : 2, Math.round((v / max) * 36))}px" class="${v ? "" : "empty"}"></i>`).join("");
      return `<div class="wo-rep-row"><span class="wo-rep-name">${escapeHtml(WORKOUT_EXERCISE_LABEL[id] || id)}</span><span class="wo-rep-bars">${bars}</span><span class="wo-rep-latest">${latest}</span></div>`;
    })
    .join("");
}

function workoutBodyHtml(body) {
  if (!body?.length) return `<p class="meta">No body records yet. Add one in the Workout app (about once a month).</p>`;
  const asc = [...body].reverse();
  const line = (key, label, unit) => {
    const pts = asc.filter((b) => typeof b[key] === "number");
    if (!pts.length) return "";
    const first = pts[0][key];
    const last = pts.at(-1)[key];
    let svg = "";
    if (pts.length >= 2) {
      const min = Math.min(...pts.map((p) => p[key]));
      const max = Math.max(...pts.map((p) => p[key]));
      const span = max - min || 1;
      const points = pts.map((p, i) => `${(i / (pts.length - 1)) * 200 + 4},${34 - ((p[key] - min) / span) * 28}`).join(" ");
      svg = `<svg viewBox="0 0 208 40" class="wo-spark"><polyline fill="none" stroke="var(--accent)" stroke-width="2" points="${points}"/></svg>`;
    }
    const diff = pts.length >= 2 ? ` <span class="meta">(${last - first > 0 ? "+" : ""}${(last - first).toFixed(1)})</span>` : "";
    return `<div class="wo-body-row"><span class="wo-rep-name">${label}</span>${svg}<span class="wo-body-val">${last} ${unit}${diff}</span></div>`;
  };
  return line("weight", "Weight", "kg") + line("waist", "Waist", "cm") + `<p class="meta">Latest: ${escapeHtml(body[0].date)}</p>`;
}

function renderWorkout(w) {
  if (!w) return;
  const status = document.getElementById("wo-status");
  const st = workoutStatusText(w);
  status.className = `wo-status ${st.cls}`;
  status.innerHTML = st.html;
  const stats = ["wo-stat-total", "wo-stat-week", "wo-stat-last"].map((id) => document.getElementById(id));
  if (!w.ok) {
    stats.forEach((el) => (el.textContent = "–"));
    ["wo-cal", "wo-reps", "wo-body"].forEach((id) => (document.getElementById(id).innerHTML = ""));
    return;
  }
  const today = screenBudgetDateStr();
  const done = new Set(w.recent_dates);
  const byDate = Object.fromEntries((w.days || []).map((d) => [d.date, d]));
  let week = 0;
  for (let i = 0; i < 7; i++) if (done.has(addDaysStr(today, -i))) week++;
  stats[0].textContent = w.total_days;
  stats[1].textContent = `${week} / 4`;
  const gap = w.last_date ? Math.round((Date.parse(today) - Date.parse(w.last_date)) / 86400000) : null;
  stats[2].textContent = gap === null ? "–" : gap <= 0 ? "Today" : gap === 1 ? "Yesterday" : `${gap} days ago`;

  // 草: 28日を7列(週)×4行の小さな四角で
  let cal = "";
  for (let i = WORKOUT_CAL_DAYS - 1; i >= 0; i--) {
    const d = addDaysStr(today, -i);
    const rec = byDate[d];
    cal += `<i class="${rec ? (rec.mode === "full" ? "wo-full" : "wo-mini") : ""}" title="${d}${rec ? ` · ${rec.mode}` : ""}"></i>`;
  }
  document.getElementById("wo-cal").innerHTML = cal;
  document.getElementById("wo-reps").innerHTML = workoutTrendHtml(w.days || []);
  document.getElementById("wo-body").innerHTML = workoutBodyHtml(w.body);
}

// ---------- mood (2026-10-03 ボタン再設計) ----------
// 詳細: Obsidian「アプリ開発/Compass/2026-10-02_Compass気分記録の見直し(ボタン再設計).md」
// 以前は理由が「良い版/悪い版」のペアで1つしか選べず、65%が空欄だった(どれにも当てはまらない)。
// 今は「数字を押した瞬間に保存 → 実際の気持ちに近いボタン12個から複数選べる → 合わなければOther…」。
// 記録の入口(Moodタブ・⚡・寝る前・起床時・Back to work)は全部このcreateMoodPickerを使い、
// どこから付けた記録かはkind(wake / moment / day / slacking)で区別する。
const MOOD_TAGS = [
  { tag: "Tired", icon: ICONS.battery },
  { tag: "Stressed", icon: ICONS.zap },
  { tag: "Lonely", icon: ICONS.user },
  { tag: "Meh", icon: ICONS.meh },
  { tag: "Calm", icon: ICONS.heart },
  { tag: "Proud", icon: ICONS.award },
  { tag: "Moved", icon: ICONS.activity },
  { tag: "Too much", icon: ICONS.layers },
  { tag: "Study", icon: ICONS.bookOpen },
  { tag: "English", icon: ICONS.messageCircle },
  { tag: "Friends", icon: ICONS.users },
  { tag: "Family", icon: ICONS.home },
];
const MOOD_OTHER_TAG = "Other";
const MOOD_KIND_ICON = { wake: ICONS.sun, day: ICONS.moon, slacking: ICONS.compass };
const MOOD_LOW_SCORE = 4; // これ以下を付けたら「今日の最低ライン」と▶を出す(Phase 3)

// Otherから自動で増えたボタン・天気の場所。/api/mood/overviewの返事で更新する
let moodConfig = { custom_tags: [], location: "waiuku" };
let lastGoalProgress = null; // 最低ライン表示用(renderGoalProgressで更新)

function moodTagIcon(tag) {
  return MOOD_TAGS.find((t) => t.tag === tag)?.icon || "";
}

function moodTagLabel(tag) {
  return tag;
}

function moodTagHtml(tag) {
  const icon = moodTagIcon(tag);
  return `${icon ? `${icon} ` : ""}${escapeHtml(tag)}`;
}

// 対応するボタンがない古い理由(Felt motivated等)は、tagsが空のままreasonを表示する
function moodEntryLabels(e) {
  const labels = (e.tags || []).filter((t) => t !== MOOD_OTHER_TAG).map(moodTagLabel);
  if (!e.tags?.length && e.reason) labels.push(e.reason);
  if (e.note) labels.push(`“${e.note}”`);
  else if ((e.tags || []).includes(MOOD_OTHER_TAG)) labels.push("Other");
  return labels;
}

// 寝る前の振り返りを夜中(0〜5時)に付けた時は、前の日の記録にする
function moodDateFor(kind) {
  if (kind === "day" && new Date().getHours() < 5) return addDaysToDate(todayStr(), -1);
  return todayStr();
}

function minimumLineHtml(withButton) {
  const p = lastGoalProgress;
  if (!p || !p.daily_minimum_minutes) return "";
  const left = p.daily_minimum_minutes - p.today_minutes;
  const text =
    left > 0
      ? `Today's minimum: ${p.daily_minimum_minutes} min · ${left} min to go. Just start, even for a few minutes.`
      : `Today's minimum (${p.daily_minimum_minutes} min) is already done ${ICONS.check}`;
  const btn = withButton && left > 0 ? `<button type="button" class="mood-min-start">▶ Start timer</button>` : "";
  return `<p>${text}</p>${btn}`;
}

// 1回分の気分を付ける部品。opts:
//   kind: "wake" | "moment" | "day" | "slacking"
//   activationLogId: () => サボり記録のid(Back to workの時だけ)
//   minimumButton: 低い数字の時の最低ライン表示に▶ボタンを付けるか(Back to workは自前の▶があるのでfalse)
//   onChange: 保存・変更のたびに呼ぶ(Moodタブの描き直し等)
//   onStartTimer: 最低ラインの▶を押した時(開いているパネルを閉じてから⚡を開く)
//   onDone: 渡すと「Doneを押すまで保存しない」形になり、タグ欄に「Done」ボタン(Ctrl+Enter)を出す(⚡・Moodタブ)。
//           Doneの瞬間に呼ぶ(パネルを閉じる等)。保存はその後ろで行い、結果はトーストで知らせる。
//           押し間違えた数字・タグがそのまま残らないように(2026-10-06、とっつーの依頼)
function createMoodPicker(container, opts) {
  const { kind, minimumButton = true } = opts;
  const deferred = !!opts.onDone;
  let entry = null; // { saving: Promise<id>, id, score, tags, note, logged_at }
  // 保存中の通信の数と、最後の通信。「Saving…→Saved」の表示とDoneの待ち合わせに使う(2026-10-06。
  // 以前は通信中でも「Saved ✓」と出ていて、しかも小さく、本当に保存されたのか分からなかった)
  let pending = 0;
  let lastSave = Promise.resolve();

  function track(promise) {
    pending++;
    const done = promise.finally(() => {
      pending--;
      render();
    });
    lastSave = done.catch(() => {});
    return done;
  }

  container.classList.add("mood-picker-box");
  container.innerHTML = `
    <div class="mood-scale-buttons">${Array.from({ length: 10 }, (_, i) => `<button type="button" class="mood-scale-btn" data-score="${i + 1}">${i + 1}</button>`).join("")}</div>
    <div class="mood-scale-labels"><span>1: Rough</span><span>10: Great</span></div>
    <div class="mood-tags hidden">
      <div class="mood-tag-grid"></div>
      <div class="mood-tags-foot">
        <button type="button" class="link-btn mood-other-link">Other…</button>
        <span class="mood-saved-note"></span>
        ${opts.onDone ? `<button type="button" class="mood-done-btn">Done<kbd class="key-hint">Ctrl+Enter</kbd></button>` : ""}
      </div>
      <form class="mood-other-form hidden">
        <input type="text" maxlength="40" placeholder="In your own words (optional)">
        <button type="submit">Add</button>
      </form>
    </div>
    <div class="mood-min-line hidden"></div>`;

  const scaleBtns = [...container.querySelectorAll(".mood-scale-btn")];
  const tagsBox = container.querySelector(".mood-tags");
  const grid = container.querySelector(".mood-tag-grid");
  const otherLink = container.querySelector(".mood-other-link");
  const otherForm = container.querySelector(".mood-other-form");
  const otherInput = otherForm.querySelector("input");
  const savedNote = container.querySelector(".mood-saved-note");
  const minLine = container.querySelector(".mood-min-line");

  function renderGrid() {
    const tags = [...MOOD_TAGS.map((t) => t.tag), ...moodConfig.custom_tags];
    grid.innerHTML = tags
      .map((t) => {
        // 絵文字を上・名前を下に分けて、4列でも文字が途中で折れないようにする
        const icon = moodTagIcon(t);
        return `<button type="button" class="mood-tag-btn" data-tag="${escapeHtml(t)}">${icon ? `<span class="mood-tag-icon">${icon}</span>` : ""}<span class="mood-tag-name">${escapeHtml(t)}</span></button>`;
      })
      .join("");
  }

  function render() {
    scaleBtns.forEach((b) => b.classList.toggle("active", !!entry && parseInt(b.dataset.score, 10) === entry.score));
    tagsBox.classList.toggle("hidden", !entry);
    if (!entry) {
      otherForm.classList.add("hidden");
      minLine.classList.add("hidden");
      return;
    }
    if (grid.dataset.tags !== JSON.stringify(moodConfig.custom_tags)) {
      renderGrid();
      grid.dataset.tags = JSON.stringify(moodConfig.custom_tags);
    }
    grid.querySelectorAll(".mood-tag-btn").forEach((b) => b.classList.toggle("active", entry.tags.includes(b.dataset.tag)));
    const hasOther = entry.tags.includes(MOOD_OTHER_TAG);
    otherLink.classList.toggle("active", hasOther);
    otherForm.classList.toggle("hidden", !hasOther);
    if (deferred) {
      savedNote.textContent = "Not saved yet";
      savedNote.classList.remove("saved");
    } else {
      const saving = pending > 0 || !entry.id;
      savedNote.textContent = saving ? "Saving…" : `✓ Saved ${(entry.logged_at || "").slice(11, 16)}`;
      savedNote.classList.toggle("saved", !saving);
    }
    const showMin = entry.score <= MOOD_LOW_SCORE && kind !== "day";
    minLine.innerHTML = showMin ? minimumLineHtml(minimumButton) : "";
    minLine.classList.toggle("hidden", !showMin || !minLine.innerHTML);
  }

  async function entryId() {
    if (entry.id) return entry.id;
    entry.id = await entry.saving;
    return entry.id;
  }

  function changed() {
    opts.onChange?.(entry ? { ...entry } : null);
  }

  async function saveScore(score) {
    if (deferred) {
      if (entry) entry.score = score;
      else entry = { id: null, score, tags: [], note: null, logged_at: null, date: null, kind };
      render();
      return;
    }
    if (entry) {
      // 押し直しは同じ記録の数字だけ直す(1回の気分が2件に分かれないように)
      const prev = entry.score;
      entry.score = score;
      render();
      changed();
      try {
        await track(entryId().then((id) => api(`/api/mood-logs/${id}`, { method: "PUT", body: JSON.stringify({ score }) })));
      } catch (err) {
        entry.score = prev;
        render();
        showToast("Couldn't save mood. Try again.");
      }
      changed();
      return;
    }
    const body = {
      date: moodDateFor(kind),
      score,
      kind,
      tags: [],
      logged_at: nowLocalTimestamp(),
      activation_log_id: opts.activationLogId?.() ?? null,
    };
    const saving = track(api("/api/mood-logs", { method: "POST", body: JSON.stringify(body) }).then((r) => r.id));
    entry = { saving, id: null, score, tags: [], note: null, logged_at: body.logged_at, date: body.date, kind };
    render();
    changed();
    try {
      entry.id = await saving;
      render();
    } catch (err) {
      entry = null;
      render();
      showToast("Couldn't save mood. Try again.");
    }
    changed();
  }

  async function saveTags(tags, note) {
    const prev = { tags: entry.tags, note: entry.note };
    entry.tags = tags;
    if (note !== undefined) entry.note = note;
    render();
    if (deferred) return;
    changed();
    const body = { tags };
    if (note !== undefined) body.note = note ?? "";
    try {
      const res = await track(entryId().then((id) => api(`/api/mood-logs/${id}`, { method: "PUT", body: JSON.stringify(body) })));
      if (res.new_tag) {
        moodConfig.custom_tags = [...moodConfig.custom_tags, res.new_tag];
        showToast(`New button added: ${res.new_tag}`);
        render();
        renderMoodSettings();
      }
    } catch (err) {
      Object.assign(entry, prev);
      render();
      showToast("Couldn't save. Check your connection and try again.");
    }
    changed();
  }

  scaleBtns.forEach((b) => b.addEventListener("click", () => saveScore(parseInt(b.dataset.score, 10))));
  grid.addEventListener("click", (e) => {
    const btn = e.target.closest(".mood-tag-btn");
    if (!btn || !entry) return;
    const t = btn.dataset.tag;
    saveTags(entry.tags.includes(t) ? entry.tags.filter((x) => x !== t) : [...entry.tags, t]);
  });
  otherLink.addEventListener("click", () => {
    if (!entry) return;
    if (entry.tags.includes(MOOD_OTHER_TAG)) {
      saveTags(entry.tags.filter((x) => x !== MOOD_OTHER_TAG), null);
      otherInput.value = "";
    } else {
      saveTags([...entry.tags, MOOD_OTHER_TAG]);
      otherInput.value = entry.note || "";
      setTimeout(() => otherInput.focus(), 0);
    }
  });
  otherForm.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!entry) return;
    const note = otherInput.value.trim();
    saveTags(entry.tags.includes(MOOD_OTHER_TAG) ? entry.tags : [...entry.tags, MOOD_OTHER_TAG], note || null);
    otherInput.blur();
  });
  minLine.addEventListener("click", (e) => {
    if (e.target.closest(".mood-min-start")) opts.onStartTimer?.();
  });

  // Done: ここで初めて保存する。画面はすぐ閉じ(返事を待たない)、保存の結果はトーストで返す。
  // 以前は数字の時点で保存し、Doneは通信の終わりを待っていたため、本番で返事が遅いと押しても何も起きなかった
  function finish() {
    if (!entry || !deferred) return false;
    const hasOther = entry.tags.includes(MOOD_OTHER_TAG);
    const rec = { ...entry, tags: [...entry.tags], note: hasOther ? otherInput.value.trim() || null : null };
    if (!rec.id) {
      rec.logged_at = nowLocalTimestamp();
      rec.date = moodDateFor(kind);
    }
    entry = null;
    otherInput.value = "";
    render();
    opts.onDone();
    commit(rec);
    return true;
  }

  async function commit(rec) {
    showToast(`Saving mood ${rec.score}…`, null, 30000);
    const body = { score: rec.score, tags: rec.tags, note: rec.note ?? "" };
    try {
      let res;
      if (rec.id) {
        res = await api(`/api/mood-logs/${rec.id}`, { method: "PUT", body: JSON.stringify(body), timeoutMs: 20000 }, 0);
      } else {
        // 打ち切った後の再送で同じ記録が2件にならないよう、自動の再送はしない(失敗したらRetryで)
        res = await api(
          "/api/mood-logs",
          {
            method: "POST",
            body: JSON.stringify({ ...body, note: rec.note, date: rec.date, kind, logged_at: rec.logged_at, activation_log_id: opts.activationLogId?.() ?? null }),
            timeoutMs: 20000,
          },
          0,
        );
        rec.id = res.id;
      }
      if (res.new_tag) {
        moodConfig.custom_tags = [...moodConfig.custom_tags, res.new_tag];
        renderMoodSettings();
      }
      opts.onChange?.({ ...rec });
      const labels = moodEntryLabels(rec);
      showToast(`✓ Mood ${rec.score} saved${labels.length ? ` · ${labels.join(", ")}` : ""}${res.new_tag ? ` · New button: ${res.new_tag}` : ""}`);
    } catch (err) {
      showToast(`Couldn't save mood ${rec.score}`, { label: "Retry", onClick: () => commit(rec) }, 15000);
    }
  }

  container.querySelector(".mood-done-btn")?.addEventListener("click", finish);

  return {
    finish,
    reset() {
      entry = null;
      otherInput.value = "";
      render();
    },
    // 既にある記録(今日のチップ)を開いて直す
    edit(log) {
      entry = {
        saving: Promise.resolve(log.id),
        id: log.id,
        score: log.score,
        tags: [...(log.tags || [])],
        note: log.note,
        logged_at: log.logged_at,
        date: log.date,
        kind: log.kind,
      };
      otherInput.value = log.note || "";
      render();
    },
    refresh: render,
    get entry() {
      return entry;
    },
  };
}

// ---- Moodタブ ----

// 気分の記録を保存した瞬間にグラフ・一覧へ出すため、最後に描いた材料を控えておく(2026-09-29)
let lastMoodOverview = null;
let moodTabPicker = null;
let moodEditingId = null; // チップから開いて直している記録

// サーバーのdaily_mood_by_dateと同じ規則: 寝る前の振り返り(kind=day)があればそれ、なければその日の平均
function dailyMoodFromLogs(logs) {
  const all = {};
  const day = {};
  logs.forEach((e) => {
    (all[e.date] ||= []).push(e.score);
    if (e.kind === "day") (day[e.date] ||= []).push(e.score);
  });
  const result = {};
  Object.keys(all).forEach((d) => {
    const use = day[d] || all[d];
    result[d] = { value: Math.round((use.reduce((a, b) => a + b, 0) / use.length) * 10) / 10, review: !!day[d] };
  });
  return result;
}

function formatMoodEntryHtml(e) {
  const time = escapeHtml((e.logged_at || "").slice(11, 16));
  const kindIcon = MOOD_KIND_ICON[e.kind] ? `${MOOD_KIND_ICON[e.kind]} ` : "";
  const labels = moodEntryLabels(e).map(escapeHtml);
  return `${kindIcon}${time} · ${escapeHtml(String(e.score))}${labels.length ? ` · ${labels.join(", ")}` : ""}`;
}

function formatMoodEntryLine(e) {
  const time = (e.logged_at || "").slice(11, 16);
  const labels = moodEntryLabels(e);
  return `${time} · ${e.score}${labels.length ? ` · ${labels.join(", ")}` : ""}`;
}

function renderMoodChips(logs) {
  const today = todayStr();
  const todays = logs.filter((r) => r.date === today).slice().reverse();
  document.getElementById("mood-today-status").textContent = todays.length ? `${todays.length} today` : "Not recorded";
  const el = document.getElementById("mood-today-list");
  const editingLog = moodEditingId != null ? logs.find((e) => e.id === moodEditingId) : null;
  const editLabel = editingLog
    ? `${editingLog.date === today ? "" : `${editingLog.date.slice(5)} `}${(editingLog.logged_at || "").slice(11, 16)}`
    : "";
  const editing = moodEditingId != null ? `<div class="mood-edit-bar"><span class="meta">Editing ${escapeHtml(
    editLabel
  )}</span><button type="button" class="link-btn" data-act="delete">Delete</button><button type="button" class="link-btn" data-act="new">+ New</button></div>` : "";
  el.innerHTML =
    editing +
    todays
      .map(
        (e) =>
          `<button type="button" class="mood-chip${e.id === moodEditingId ? " active" : ""}" data-id="${e.id ?? ""}">${formatMoodEntryHtml(e)}</button>`
      )
      .join("");
}

document.getElementById("mood-today-list").addEventListener("click", (e) => {
  const act = e.target.closest("[data-act]")?.dataset.act;
  if (act === "new") {
    moodEditingId = null;
    moodTabPicker.reset();
    renderMoodChips(lastMoodOverview?.logs || []);
    return;
  }
  if (act === "delete") {
    const id = moodEditingId;
    const before = lastMoodOverview;
    moodEditingId = null;
    moodTabPicker.reset();
    undoableDelete("Deleted mood log", {
      apply: () => {
        if (before) renderMoodPanel({ ...before, logs: before.logs.filter((l) => l.id !== id) });
      },
      revert: () => loadMoodPanel(),
      commit: async () => {
        await api(`/api/mood-logs/${id}`, { method: "DELETE" });
        loadMoodPanel();
      },
    });
    return;
  }
  const chip = e.target.closest(".mood-chip");
  if (!chip || !chip.dataset.id) return;
  const log = lastMoodOverview?.logs.find((l) => String(l.id) === chip.dataset.id);
  if (!log) return;
  moodEditingId = log.id;
  moodTabPicker.edit(log);
  renderMoodChips(lastMoodOverview.logs);
});

// 保存の途中でも画面に出すため、手元の材料に今の記録を足して描き直す。サーバーの最新は少し待ってから取り直す
let moodReloadTimer = null;
function applyLocalMoodEntry(entry) {
  if (entry && lastMoodOverview) {
    const logs = lastMoodOverview.logs.filter((l) => !(entry.id && l.id === entry.id) && l._local !== entry.logged_at);
    logs.push({ id: entry.id, date: entry.date, score: entry.score, tags: entry.tags, note: entry.note, reason: null, kind: entry.kind, logged_at: entry.logged_at, _local: entry.id ? undefined : entry.logged_at });
    logs.sort((a, b) => (a.logged_at || "").localeCompare(b.logged_at || ""));
    renderMoodPanel({ ...lastMoodOverview, logs });
  }
  clearTimeout(moodReloadTimer);
  moodReloadTimer = setTimeout(() => loadMoodPanel(), 1500);
}

function renderMoodStats(o) {
  const weekEl = document.getElementById("mood-stat-week");
  if (o.week_avg == null) weekEl.textContent = "-";
  else if (o.prev_week_avg == null) weekEl.textContent = `${o.week_avg}`;
  else {
    const diff = Math.round((o.week_avg - o.prev_week_avg) * 10) / 10;
    const cls = diff > 0 ? "up" : diff < 0 ? "down" : "";
    const arrow = diff > 0 ? `↑${diff}` : diff < 0 ? `↓${Math.abs(diff)}` : "±0";
    weekEl.innerHTML = `${o.week_avg} <span class="mood-week-diff ${cls}" title="vs last week (${o.prev_week_avg})">${arrow}</span>`;
  }
  const s = o.low_mood;
  const lowEl = document.getElementById("mood-stat-low-mood-rate");
  if (s.status === "not_configured") lowEl.innerHTML = `<span class="stat-note">Set a daily minimum (Study)</span>`;
  else if (s.status === "insufficient_data") lowEl.innerHTML = `<span class="stat-note">No low days (30d)</span>`;
  else lowEl.textContent = `${s.achieved_days} / ${s.low_mood_days} days`;
  lowEl.title = "Days with mood 4 or lower (last 30 days) where you still studied your daily minimum";
}

function renderMoodTagStats(o) {
  const list = document.getElementById("mood-reason-stats");
  list.innerHTML = o.tag_stats.length
    ? o.tag_stats
        .map((r) => `<li>${r.tag === MOOD_OTHER_TAG ? "Other…" : moodTagHtml(r.tag)} · ${r.count}× · avg ${r.avg_score}</li>`)
        .join("")
    : "<li>No tags yet</li>";
  // Otherの割合 = ボタンが合っていない率。高ければボタンを見直す目安にする
  document.getElementById("mood-other-rate").textContent = o.tagged_logs
    ? `Other used in ${o.other_logs} of ${o.tagged_logs} tagged logs (${Math.round((o.other_logs / o.tagged_logs) * 100)}%)`
    : "";
}

function renderMoodPanel(o) {
  lastMoodOverview = o;
  renderMoodChips(o.logs);
  renderMoodLogList(o.logs);
  renderMoodStats(o);
  renderMoodTagStats(o);
  const dates = last14Dates();
  const daily = dailyMoodFromLogs(o.logs);
  const entriesByDate = {};
  o.logs.forEach((row) => (entriesByDate[row.date] ||= []).push(row));
  renderMoodChart(dates, dates.map((d) => daily[d] || null), entriesByDate);
}

// PC版のDaily log(mood-log-list)用。直近14日分の個別エントリを新しい順に並べ、過去分も編集・削除できる(2026-12-13)
function deleteMoodLogById(id) {
  const before = lastMoodOverview;
  if (moodEditingId === id) {
    moodEditingId = null;
    moodTabPicker.reset();
  }
  undoableDelete("Deleted mood log", {
    apply: () => {
      if (before) renderMoodPanel({ ...before, logs: before.logs.filter((l) => l.id !== id) });
    },
    revert: () => loadMoodPanel(),
    commit: async () => {
      await api(`/api/mood-logs/${id}`, { method: "DELETE" });
      loadMoodPanel();
    },
  });
}

function renderMoodLogList(rows) {
  const list = document.getElementById("mood-log-list");
  if (!list) return;
  if (rows.length === 0) {
    list.innerHTML = "<li>No records yet</li>";
    return;
  }
  list.innerHTML = rows
    .slice()
    .reverse()
    .map((e) => {
      const time = (e.logged_at || "").slice(11, 16);
      const kindIcon = MOOD_KIND_ICON[e.kind] ? `${MOOD_KIND_ICON[e.kind]} ` : "";
      const detail = moodEntryLabels(e).map(escapeHtml).join(", ") || "-";
      const activeCls = e.id != null && e.id === moodEditingId ? " active" : "";
      return `<li class="${e.id != null ? "clickable" : ""}${activeCls}" data-mood-id="${e.id ?? ""}">
        <span class="log-info">
          <span class="log-subject">${kindIcon}${e.date.slice(5)} ${time}</span>
          <span class="log-time">${detail}</span>
        </span>
        <span class="log-duration">${e.score}/10</span>
        ${e.id == null ? "" : `<button type="button" class="delete-btn" data-mood-del="${e.id}" title="Delete">×</button>`}
      </li>`;
    })
    .join("");
}

document.getElementById("mood-log-list")?.addEventListener("click", (ev) => {
  const delBtn = ev.target.closest("[data-mood-del]");
  if (delBtn) {
    ev.stopPropagation();
    deleteMoodLogById(Number(delBtn.dataset.moodDel));
    return;
  }
  const li = ev.target.closest("li[data-mood-id]");
  if (!li || !li.dataset.moodId) return;
  const log = lastMoodOverview?.logs.find((l) => String(l.id) === li.dataset.moodId);
  if (!log) return;
  moodEditingId = log.id;
  moodTabPicker.edit(log);
  renderMoodChips(lastMoodOverview.logs);
  renderMoodLogList(lastMoodOverview.logs);
  document.getElementById("mood-tab-picker")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
});

async function loadMoodPanel() {
  // 記録・平均・ボタン別・低調な日を1本で取る(2026-10-03、以前は4本に分かれていた)
  await apiCached("/api/mood/overview?days=14", (o) => {
    moodConfig = { custom_tags: o.custom_tags || [], location: o.location || "waiuku" };
    renderMoodSettings();
    // 保存途中(idなし)の手元の記録は、サーバーの返事に入っていなければ残しておく
    const pending = (lastMoodOverview?.logs || []).filter((l) => l._local && !o.logs.some((x) => x.logged_at === l._local));
    renderMoodPanel(pending.length ? { ...o, logs: [...o.logs, ...pending] } : o);
    moodTabPicker?.refresh();
  });
  if (document.getElementById("mood-fold-drivers").open) loadMoodDrivers();
  loadStudyTriggerStats();
  loadSleepPanel();
}

// 寝る前・起床時など、Moodタブ以外から付けた時の後始末
function loadMoodStats() {
  clearTimeout(moodReloadTimer);
  moodReloadTimer = setTimeout(() => loadMoodPanel(), 800);
}

// 開閉を端末ごとに覚える。What moves my moodは天気の取得もあるので開いた時に読み込む
document.querySelectorAll(".mood-fold").forEach((d) => {
  try {
    if (localStorage.getItem(`moodFold:${d.id}`) === "1") d.open = true;
  } catch {
    // 既定は閉じたまま
  }
  d.addEventListener("toggle", () => {
    try {
      localStorage.setItem(`moodFold:${d.id}`, d.open ? "1" : "0");
    } catch {
      // 覚えられなくても開閉自体は効く
    }
    if (d.id === "mood-fold-drivers" && d.open) loadMoodDrivers();
  });
});

function renderMoodSettings() {
  const select = document.getElementById("mood-location-select");
  if (select && document.activeElement !== select) select.value = moodConfig.location;
  const list = document.getElementById("mood-custom-tags");
  if (!list) return;
  list.innerHTML = moodConfig.custom_tags
    .map((t) => `<li>${escapeHtml(t)} <button type="button" class="link-btn" data-remove="${escapeHtml(t)}" aria-label="Remove ${escapeHtml(t)}">×</button></li>`)
    .join("");
}

document.getElementById("mood-location-select").addEventListener("change", async (e) => {
  try {
    const res = await api("/api/mood/config", { method: "PUT", body: JSON.stringify({ location: e.target.value }) });
    moodConfig = { ...moodConfig, ...res };
    showToast(`Weather location: ${e.target.selectedOptions[0].textContent}`);
  } catch (err) {
    e.target.value = moodConfig.location;
    showToast("Couldn't save. Check your connection and try again.");
  }
});

document.getElementById("mood-custom-tags").addEventListener("click", async (e) => {
  const tag = e.target.closest("[data-remove]")?.dataset.remove;
  if (!tag) return;
  try {
    const res = await api("/api/mood/config", { method: "PUT", body: JSON.stringify({ remove_custom_tag: tag }) });
    moodConfig = { ...moodConfig, ...res };
    renderMoodSettings();
    moodTabPicker?.refresh();
  } catch (err) {
    showToast("Couldn't delete. Check your connection and try again.");
  }
});

// 最低ラインの▶: 開いているパネルを閉じて、⚡メニューの科目から始める
function startTimerFromMood() {
  visiblePanels().forEach((p) => p.querySelector(".panel-close")?.click());
  if (!quickPanel.classList.contains("hidden")) closeQuickPanel();
  openQuickPanel();
}

moodTabPicker = createMoodPicker(document.getElementById("mood-tab-picker"), {
  kind: "moment",
  // Doneで保存が終わった時に呼ばれる(チップ・グラフへ反映)。Doneを押した時点で入力欄は次の1回分に戻している
  onChange: applyLocalMoodEntry,
  onStartTimer: startTimerFromMood,
  onDone: resetMoodTabPicker,
});

// Moodタブを開き直したら、新しい1回分から始める
function resetMoodTabPicker() {
  moodEditingId = null;
  moodTabPicker?.reset();
  if (lastMoodOverview) renderMoodChips(lastMoodOverview.logs);
}

// ---------- What moves my mood / study, Insights (2026-10-02) ----------
// 材料は/api/insights/daily(1日1行: mood・study・sleep・screen・slacking・diary)。
// カード2枚は、ある項目で日を半分に分け(多い半分/少ない半分)、気分や勉強時間の平均を比べる。
// 以前の/api/screen-time/mood-correlationと同じ考え方で、相関係数より直感的に読める。
// サボりだけは記録のない日が大半なので「サボった日/サボらなかった日」の2つに分ける。

const DRIVER_MIN_DAYS = 6;
const SLACKING_MIN_DAYS = 3;
const RAIN_DAY_MM = 1; // 1日の降水量がこれ以上なら「雨の日」(2026-10-03、天気はOpen-Meteoから自動取得)

function loadInsightsDaily() {
  return api("/api/insights/daily?days=30");
}

function compareHalves(rows, xKey, yKey) {
  const pairs = rows.filter((r) => r[xKey] != null && r[yKey] != null).map((r) => [r[xKey], r[yKey]]);
  const n = pairs.length;
  const avg = (xs, i) => xs.reduce((a, p) => a + p[i], 0) / xs.length;
  // サボり・雨は「あった日/なかった日」の2つに分ける(半分に割ると、少しだけ降った日が「雨の日」側に入るため)
  if (xKey === "slacking" || xKey === "rain") {
    const cut = xKey === "rain" ? RAIN_DAY_MM : 0;
    const hi = pairs.filter((p) => (xKey === "rain" ? p[0] >= cut : p[0] > 0));
    const lo = pairs.filter((p) => (xKey === "rain" ? p[0] < cut : p[0] === 0));
    if (hi.length < SLACKING_MIN_DAYS || lo.length < SLACKING_MIN_DAYS) return { n, enough: false, hiDays: hi.length };
    return { n, enough: true, hiX: hi.length, loX: lo.length, hiY: avg(hi, 1), loY: avg(lo, 1) };
  }
  if (n < DRIVER_MIN_DAYS || new Set(pairs.map((p) => p[0])).size < 2) return { n, enough: false };
  pairs.sort((a, b) => a[0] - b[0]);
  const k = Math.floor(n / 2);
  const lo = pairs.slice(0, k);
  const hi = pairs.slice(n - k);
  return { n, enough: true, hiX: avg(hi, 0), loX: avg(lo, 0), hiY: avg(hi, 1), loY: avg(lo, 1) };
}

const DRIVER_DEFS = {
  sleep: { icon: ICONS.moon, name: "Sleep", hi: "More sleep", lo: "Less sleep", fmt: (v) => formatShortDuration(v) },
  study: { icon: ICONS.book, name: "Study", hi: "More study", lo: "Less study", fmt: (v) => formatShortDuration(v) },
  screen: { icon: ICONS.smartphone, name: "Screen time", hi: "More screen", lo: "Less screen", fmt: (v) => formatShortDuration(v) },
  mood: { icon: ICONS.smile, name: "Mood", hi: "Better mood", lo: "Worse mood", fmt: (v) => v.toFixed(1) },
  slacking: { icon: ICONS.compass, name: "Slacking", hi: "Slacked", lo: "No slacking", fmt: (v) => `${v} days` },
  rain: { icon: ICONS.rain, name: "Rain", hi: "Rainy days", lo: "Dry days", fmt: (v) => `${v} days` },
  sun: { icon: ICONS.sun, name: "Sunshine", hi: "Sunnier", lo: "Less sun", fmt: (v) => `${v.toFixed(1)} h` },
  temp: { icon: ICONS.thermo, name: "Temperature (high)", hi: "Warmer", lo: "Cooler", fmt: (v) => `${v.toFixed(1)}°C` },
};

function renderDrivers(containerId, rows, target, keys) {
  const el = document.getElementById(containerId);
  if (!el) return;
  const fmtY = target === "mood" ? (v) => v.toFixed(1) : (v) => formatShortDuration(v);
  const results = keys.map((k) => [k, compareHalves(rows, k, target)]);
  const maxY = target === "mood" ? 10 : Math.max(60, ...results.filter(([, r]) => r.enough).flatMap(([, r]) => [r.hiY, r.loY]));
  el.innerHTML = results
    .map(([k, r]) => {
      const def = DRIVER_DEFS[k];
      const suffix = k === "sleep" && target === "study" ? " (night before)" : "";
      const title = `<span>${def.icon} ${def.name}${suffix}<span class="driver-n">${r.n} days</span></span>`;
      if (!r.enough) {
        const why =
          k === "slacking"
            ? `Not enough slacking logs (${r.hiDays ?? 0} days, need ${SLACKING_MIN_DAYS}+)`
            : k === "rain"
              ? `Need ${SLACKING_MIN_DAYS}+ rainy and dry days each with a mood log`
              : `Not enough data (need ${DRIVER_MIN_DAYS}+ days)`;
        return `<div class="driver"><div class="driver-head">${title}</div><p class="driver-na">${why}</p></div>`;
      }
      const diff = r.hiY - r.loY;
      const sign = diff >= 0 ? "+" : "−";
      const diffText = target === "mood" ? `${sign}${Math.abs(diff).toFixed(1)}` : `${sign}${formatShortDuration(Math.abs(diff))} study`;
      const bar = (v) => `<span class="driver-bar"><span style="width:${Math.max(2, (v / maxY) * 100)}%"></span></span>`;
      const xText = (v) => (k === "slacking" || k === "rain" ? def.fmt(v) : `avg ${def.fmt(v)}`);
      return `<div class="driver">
        <div class="driver-head">${title}<span class="driver-diff ${diff >= 0 ? "up" : "down"}">${diffText}</span></div>
        <div class="driver-row"><span class="driver-label">${def.hi} (${xText(r.hiX)})</span>${bar(r.hiY)}<span class="driver-val">${fmtY(r.hiY)}</span></div>
        <div class="driver-row"><span class="driver-label">${def.lo} (${xText(r.loX)})</span>${bar(r.loY)}<span class="driver-val">${fmtY(r.loY)}</span></div>
      </div>`;
    })
    .join("");
}

async function loadMoodDrivers() {
  const rows = await loadInsightsDaily();
  renderDrivers("mood-drivers", rows, "mood", ["sleep", "study", "screen", "rain", "sun", "temp"]);
}

async function loadStudyDrivers() {
  const rows = await loadInsightsDaily();
  renderDrivers("study-drivers", rows, "study", ["sleep", "mood", "screen", "slacking"]);
}

// Insights: 6項目の総当たり。偶然の数字を信じないよう、日数が少ないマスは灰色、
// 日数のわりに弱い関係は薄くして「chance?」を付ける(2026-10-02、とっつーとA+B(安全策つき)で決定)
const INSIGHT_KEYS = ["mood", "study", "sleep", "screen", "slacking", "diary"];
const INSIGHT_LABELS = { mood: "Mood", study: "Study", sleep: "Sleep", screen: "Screen", slacking: "Slack", diary: "Diary" };
const INSIGHT_MIN_DAYS = 10;

function pearson(xs, ys) {
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : null;
}

// 両側5%のt分布の境目(自由度df)の近似。df=8で2.30、df=20で2.09と表の値とほぼ一致する
function couldBeChance(r, n) {
  const df = n - 2;
  const t = Math.abs(r) * Math.sqrt(df / Math.max(1e-9, 1 - r * r));
  return t < 1.96 + 2.37 / df + 2.8 / (df * df);
}

function insightCell(rows, a, b) {
  const pairs = rows.filter((r) => r[a] != null && r[b] != null);
  const n = pairs.length;
  const slackDays = a === "slacking" || b === "slacking" ? pairs.filter((r) => r.slacking > 0).length : null;
  if (n < INSIGHT_MIN_DAYS || (slackDays != null && slackDays < SLACKING_MIN_DAYS)) return { n, slackDays, r: null };
  const r = pearson(pairs.map((p) => p[a]), pairs.map((p) => p[b]));
  return { n, slackDays, r };
}

async function loadInsightsMatrix() {
  const rows = await loadInsightsDaily();
  const el = document.getElementById("insights-matrix");
  const cols = INSIGHT_KEYS.slice(1);
  let html = `<table class="insights-table"><tr><th></th>${cols.map((k) => `<th>${INSIGHT_LABELS[k]}</th>`).join("")}</tr>`;
  INSIGHT_KEYS.slice(0, -1).forEach((a, i) => {
    html += `<tr><th class="insights-row-head">${INSIGHT_LABELS[a]}</th>`;
    cols.forEach((b, j) => {
      if (j < i) {
        html += "<td></td>";
        return;
      }
      const c = insightCell(rows, a, b);
      const data = `data-a="${a}" data-b="${b}" data-n="${c.n}" data-r="${c.r ?? ""}" data-slack="${c.slackDays ?? ""}"`;
      if (c.r == null) {
        html += `<td><button type="button" class="insight-cell none" ${data}><b>–</b><i>${c.n}d</i></button></td>`;
        return;
      }
      const abs = Math.abs(c.r);
      const word = abs >= 0.5 ? "Strong" : abs >= 0.3 ? "Some" : "Weak";
      const chance = couldBeChance(c.r, c.n);
      const cls = word === "Weak" ? "weak" : `${c.r >= 0 ? "pos" : "neg"}${chance ? " chance" : ""}`;
      const arrow = word === "Weak" ? "" : c.r >= 0 ? " ↑" : " ↓";
      const sub = chance && word !== "Weak" ? "chance?" : `${c.n}d`;
      html += `<td><button type="button" class="insight-cell ${cls}" style="--strength:${abs.toFixed(2)}" ${data}><b>${word}${arrow}</b><i>${sub}</i></button></td>`;
    });
    html += "</tr>";
  });
  el.innerHTML = `${html}</table>`;
  el.querySelectorAll(".insight-cell").forEach((cell) => {
    cell.addEventListener("click", () => {
      const { a, b, n, r, slack } = cell.dataset;
      const pair = `${INSIGHT_LABELS[a]} × ${INSIGHT_LABELS[b]}`;
      const detail = document.getElementById("insights-detail");
      if (r === "") {
        detail.textContent =
          slack !== "" && parseInt(n, 10) >= INSIGHT_MIN_DAYS
            ? `${pair}: only ${slack} slacking days logged (need ${SLACKING_MIN_DAYS}+)`
            : `${pair}: ${n} days to compare (need ${INSIGHT_MIN_DAYS}+)`;
        return;
      }
      const v = parseFloat(r);
      const verdict = couldBeChance(v, parseInt(n, 10)) ? "could be chance" : "unlikely to be chance alone";
      detail.textContent = `${pair}: r = ${v >= 0 ? "+" : ""}${v.toFixed(2)} over ${n} days (${verdict})`;
    });
  });
}

function renderMoodChart(dates, scores, entriesByDate) {
  const container = document.getElementById("mood-chart");
  // 以前は勉強時間の棒・スクリーンタイムの点線も重ねていたが、3つが重なって読めなかったので
  // 気分の線だけにした(2026-10-02)。関係は「What moves my mood」カードで2グループ比較する
  const chartW = 320;
  const chartH = 110;
  const padTop = 6;
  const padBottom = 13;
  const padLeft = 18;
  const padRight = 8;
  const plotH = chartH - padTop - padBottom;
  const plotW = chartW - padLeft - padRight;
  const stepX = dates.length > 1 ? plotW / (dates.length - 1) : 0;
  const xs = dates.map((_, i) => padLeft + i * stepX);
  const yOf = (score) => padTop + plotH - ((score - 1) / 9) * plotH;

  const grid = [1, 5, 10]
    .map(
      (v) =>
        `<line x1="${padLeft}" x2="${chartW - padRight}" y1="${yOf(v)}" y2="${yOf(v)}" stroke="var(--border)" stroke-width="0.6"></line>` +
        `<text x="${padLeft - 5}" y="${yOf(v) + 2.5}" font-size="7" fill="var(--text-muted)" text-anchor="end">${v}</text>`
    )
    .join("");

  const axisLabels = dates
    .map((d, i) => `<text x="${xs[i]}" y="${chartH - 2}" font-size="7" fill="var(--text-muted)" text-anchor="middle">${d.slice(8, 10)}</text>`)
    .join("");

  let pathD = "";
  let drawing = false;
  const dots = [];
  // scoresは日ごとの{value, review}。寝る前の振り返りがある日は塗りつぶし、平均の日は白抜きの点にする
  dates.forEach((d, i) => {
    const point = scores[i];
    if (point == null) {
      drawing = false;
      return;
    }
    const y = yOf(point.value);
    pathD += `${drawing ? "L" : "M"}${xs[i]},${y} `;
    drawing = true;
    const fill = point.review ? "var(--accent)" : "var(--card)";
    dots.push(`<circle cx="${xs[i]}" cy="${y}" r="4" fill="${fill}" stroke="var(--accent)" stroke-width="1.6" data-date="${d}" data-score="${point.value}" data-review="${point.review ? 1 : 0}"></circle>`);
  });

  const path = pathD
    ? `<path d="${pathD.trim()}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"></path>`
    : "";

  container.innerHTML = `<svg viewBox="0 0 ${chartW} ${chartH}" class="study-svg-chart">${grid}${path}${dots.join("")}${axisLabels}</svg>`;

  container.querySelectorAll("circle[data-date]").forEach((circle) => {
    circle.addEventListener("click", () => {
      const { date: d, score, review } = circle.dataset;
      const entries = (entriesByDate[d] || []).slice().reverse();
      const detail = document.getElementById("mood-chart-detail");
      const head = `${d} ${review === "1" ? "Day review" : "Avg"}: ${score}/10`;
      detail.textContent = entries.length ? `${head} / ${entries.map((e) => formatMoodEntryLine(e)).join(" / ")}` : head;
    });
  });
}

guardedSubmit(document.getElementById("goal-minutes-form"), async (e) => {
  const dailyMinutes = parseInt(document.getElementById("daily-goal-input").value, 10);
  const weeklyHours = parseFloat(document.getElementById("weekly-goal-input").value);
  const monthlyHours = parseFloat(document.getElementById("monthly-goal-input").value);
  const payload = {};
  if (!isNaN(dailyMinutes)) payload.daily_minimum_minutes = dailyMinutes;
  if (!isNaN(weeklyHours)) payload.weekly_goal_minutes = Math.round(weeklyHours * 60);
  if (!isNaN(monthlyHours)) payload.monthly_goal_minutes = Math.round(monthlyHours * 60);
  try {
    await api("/api/settings", { method: "PUT", body: JSON.stringify(payload) });
    loadGoalProgress();
    loadTodayPanel();
    setGoalEditing(false);
  } catch (err) {
    showToast("Couldn't save goals. Try again.");
  }
});

function setGoalEditing(editing) {
  document.getElementById("goal-minutes-form").classList.toggle("hidden", !editing);
  document.getElementById("goal-edit-btn").innerHTML = editing ? "Cancel" : `${ICONS.edit} Edit goals`;
  if (editing) document.getElementById("daily-goal-input").focus({ preventScroll: true });
}

document.getElementById("goal-edit-btn").addEventListener("click", () => {
  const editing = document.getElementById("goal-minutes-form").classList.contains("hidden");
  if (!editing) loadGoalProgress(); // キャンセル時は入力途中の値を保存済みの値に戻す
  setGoalEditing(editing);
});

// ---------- summary & log list ----------

async function loadStudySummary() {
  await apiCached("/api/study-logs/summary", renderStudySummary);
}

function renderStudySummary(rows) {
  // 0分の行(改名前の古いカテゴリー名「数学」など)は情報がないので出さない(2026-09-27)
  const summary = rows.filter((s) => s.total_minutes > 0);
  const list = document.getElementById("study-summary");
  list.innerHTML = "";
  if (summary.length === 0) {
    list.innerHTML = "<li>No records yet</li>";
    return;
  }
  summary.forEach((s) => {
    const li = document.createElement("li");
    li.innerHTML = `<span>${s.subject}</span><span class="meta">${s.total_minutes} min</span>`;
    list.appendChild(li);
  });
}

function formatLogDuration(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m} min`;
  if (m === 0) return `${h} hr`;
  return `${h} hr ${m} min`;
}

function formatLoggedAt(s) {
  const [datePart, timePart] = s.split(" ");
  const [, mo, da] = datePart.split("-");
  const [hh, mm] = timePart.split(":");
  return `${parseInt(mo, 10)}/${parseInt(da, 10)} ${hh}:${mm}`;
}

// vocab-app由来のログはstart_triggerが"vocab-app:review"のような形式で入っている
// (main.pyのcreate_vocab_study_log参照)。ここからreview/reading/newsのタブ名を取り出す。
function vocabAppModeLabel(startTrigger) {
  if (!startTrigger || !startTrigger.startsWith("vocab-app:")) return null;
  return startTrigger.slice("vocab-app:".length) || null;
}

// vocab-app連携ログのcount/unitを補足行として表示するためのテキストを作る。
// pagesはcount(差分)ではなくpage_start/page_endがあれば「p.120–148」の範囲表示を優先する
// (差分だけだと同じ28ページでもp.1–28なのかp.500–528なのか分からないため)。
function vocabAppDetailText(log) {
  if (log.unit === "pages" && log.page_start != null && log.page_end != null) {
    return `p.${log.page_start}–${log.page_end}`;
  }
  if (log.count == null || !log.unit) return null;
  return `${log.count} ${log.unit}`;
}

async function loadStudyLogList() {
  await apiCached("/api/study-logs", renderStudyLogList);
}

function renderStudyLogList(logs) {
  const list = document.getElementById("study-log-list");
  list.innerHTML = "";
  updateStudyLogHeader(logs.length);
  logs.slice(0, 20).forEach((l) => {
    const li = document.createElement("li");
    const modeLabel = vocabAppModeLabel(l.start_trigger);
    const detailText = l.note || vocabAppDetailText(l);
    li.innerHTML = `
      <span class="log-icon" style="background:${colorFor(l.subject)}"></span>
      <span class="log-info">
        <span class="log-subject">${escapeHtml(l.subject)}${modeLabel ? ` <span class="log-mode">· ${escapeHtml(modeLabel)}</span>` : ""}</span>
        <span class="log-time">${formatLoggedAt(l.logged_at)}${detailText ? ` · ${escapeHtml(detailText)}` : ""}</span>
      </span>
      <span class="log-duration">${formatLogDuration(l.minutes)}</span>
      ${l.id == null ? "" : `<button class="delete-btn" title="Delete">×</button>`}
    `;
    // id無し=Stop直後に手元で先に足した仮の行(applyStudyLogLocally)。サーバーのidが届くまで削除させない
    li.querySelector(".delete-btn")?.addEventListener("click", () => {
      const idx = logs.indexOf(l);
      undoableDelete(`Deleted ${l.subject} · ${formatLogDuration(l.minutes)}`, {
        apply: () => {
          li.remove();
          if (idx !== -1) logs.splice(idx, 1);
          updateStudyLogHeader(logs.length);
        },
        revert: () => loadStudyLogList(),
        commit: async () => {
          await api(`/api/study-logs/${l.id}`, { method: "DELETE" });
          reloadStudyViews();
        },
      });
    });
    list.appendChild(li);
  });
}

// ---------- scores (diary / hitotsubashi writing / stack) ----------

let diaryScoreView = "overall"; // "overall" | "language" | "errors" | "categories"
let lastDiaryScoreRows = [];
let hitotsubashiScoreView = "overall"; // "overall" | "categories"
let lastHitotsubashiScoreRows = [];

function formatMonthDay(dateStr) {
  const [, m, d] = dateStr.split("-");
  return `${Number(m)}/${Number(d)}`;
}

// 一橋ライティングは1日に複数回練習することがあるので、2回目以降は「9/26②」のように丸数字を付ける
function formatWritingSessionLabel(row) {
  const base = formatMonthDay(row.date);
  const n = row.session ?? 1;
  return n > 1 && n <= 20 ? base + String.fromCharCode(0x2460 + n - 1) : base;
}

async function loadScoresTab() {
  // 以前はPromise.allで4本まとめて待っていたため、1本でも失敗(例: サーバー再起動前で新APIが404)
  // するとタブ全体が空になっていた(2026-09-27)。カードごとに独立して読み込み、失敗したカードにだけ理由を出す。
  const cards = [
    // グラフは全期間(採点を遡って追加した7〜8月分も見えるように)、平均値は直近30日のまま
    ["/api/diary-scores?days=3650", "diary-score-chart", (rows) => {
      lastDiaryScoreRows = rows;
      renderDiaryScoreStats(rows);
      renderDiaryScoreChart(rows);
    }],
    ["/api/hitotsubashi-writing-scores?days=90", "hitotsubashi-score-chart", (rows) => {
      lastHitotsubashiScoreRows = rows;
      renderHitotsubashiScoreStats(rows);
      renderHitotsubashiScoreChart(rows);
    }],
    ["/api/stack-scores?days=90", "stack-score-chart", (rows) => {
      lastStackScoreRows = rows;
      renderStackScores(rows);
    }],
    // vocab-appの同期サーバーをCompassのサーバー経由で読みに行く(main.pyの/api/vocab-stats参照)
    ["/api/vocab-stats?days=90", "vocab-stats-chart", (data) => {
      lastVocabStats = data;
      renderVocabStats(data);
    }],
    // Canon(古文・漢文PWA)の進捗・正答率推移
    ["/api/canon-stats?days=14", "canon-stats-chart", (data) => {
      lastCanonStats = data;
      renderCanonStats(data);
    }],
  ];
  // 各カードのデータが届くたびにまとめ表も描き直す(まとめ表は時間以外のデータを各カードから借りる)
  const withOverview = (render) => (data) => { render(data); renderOverview(); };
  // 前回の内容を先に描いてからサーバーの最新で描き直す(apiCached)。前回分が出ていれば、
  // 更新に失敗してもエラー表示で消さずにそのまま残す。
  await Promise.all([loadOverview(), ...cards.map(async ([path, chartId, rawRender]) => {
    const render = withOverview(rawRender);
    try {
      await apiCached(path, render);
    } catch (err) {
      console.error(`scores load failed: ${path}`, err);
      document.getElementById(chartId).innerHTML =
        `<p class="meta">Couldn't load this card (${escapeHtml(String(err?.message || err))})</p>`;
    }
  })]);
}

// ---------- overview by subject (2026-10-01) ----------
// 「時間配分の偏り」「一橋の科目ごとの進み具合」「伸びているか」を1枚で見るための表。
// 時間だけ/api/study-logs/subject-totalsから取り、成果の数字は下の各カードが読み込んだデータを使い回す
// (外部アプリへの取得を増やさないため)。例外はmathの行で、カードが無いので/api/drill-statsを別に読む
// (2026-10-02、drill-sync廃止でCompassに解いた数が残らなくなったため)。▲▼は同じ長さの直前の期間との比較。

const DRILL_URL = "https://drill-tracker.vercel.app";
const CANON_URL = "https://canon-phi-five.vercel.app";
const CANON_TOTALS = { all: 659, wayaku: 46, kindai: 15, kanbun: 131 };
let lastVocabStats = null;
let lastDrillStats = null;
let lastCanonStats = null;
let overviewData = null;
let overviewDays = [7, 30].includes(Number(localStorage.getItem("overviewDays")))
  ? Number(localStorage.getItem("overviewDays"))
  : 7;

async function loadOverview() {
  const days = overviewDays;
  // Drillの集計はmathの行の成果欄だけに使う。失敗しても表全体は出す
  apiCached(`/api/drill-stats?days=${days}`, (data) => {
    if (days !== overviewDays) return;
    lastDrillStats = data;
    renderOverview();
  }).catch((err) => console.error("drill stats load failed", err));
  try {
    await apiCached(`/api/study-logs/subject-totals?days=${days}`, (data) => {
      if (days !== overviewDays) return;
      overviewData = data;
      renderOverview();
    });
  } catch (err) {
    console.error("overview load failed", err);
    document.getElementById("overview-table").innerHTML =
      `<p class="meta">Couldn't load this card (${escapeHtml(String(err?.message || err))})</p>`;
  }
}

// 「今日を含む直近days日」と「その直前のdays日」の開始日(YYYY-MM-DD)
function overviewPeriodStarts(days) {
  const d = new Date();
  d.setDate(d.getDate() - (days - 1));
  const current = formatLocalDate(d);
  d.setDate(d.getDate() - days);
  return { current, previous: formatLocalDate(d) };
}

function overviewDelta(cur, prev, unit = "", digits = 0) {
  if (cur == null || prev == null) return "";
  const diff = cur - prev;
  const shown = Math.abs(diff).toFixed(digits);
  if (Number(shown) === 0) return `<span class="overview-flat">± 0${unit}</span>`;
  return diff > 0
    ? `<span class="overview-up">▲ ${shown}${unit}</span>`
    : `<span class="overview-down">▼ ${shown}${unit}</span>`;
}

function formatOverviewMinutes(min) {
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return h ? `${h}h ${m}m` : `${m}m`;
}

// 時間差は分単位だと細かすぎるので、1時間以上は時間(小数1桁)で出す
function overviewMinutesDelta(cur, prev) {
  if (Math.abs(cur - prev) >= 60) return overviewDelta(cur / 60, prev / 60, "h", 1);
  return overviewDelta(cur, prev, "m");
}

// 科目ごとの成果の数字。{ main, sub, target } を返す(targetはタップ時の移動先のカードid、またはURL)
function overviewResult(subject, starts, days) {
  const inCur = (date) => date >= starts.current;
  const inPrev = (date) => date >= starts.previous && date < starts.current;
  const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

  // Drillは今の表示期間(days)と同じ長さで集計したものだけ使う(7日/30日の切り替え直後の取り違え防止)
  if (subject === "math" && lastDrillStats && lastDrillStats.days === days) {
    const d = lastDrillStats;
    const rating = d.avg_rating == null ? "" : ` · avg rating ${d.avg_rating.toFixed(1)}${overviewDelta(d.avg_rating, d.prev_avg_rating, "", 1)}`;
    return {
      main: `Drill solved <span class="overview-num">${d.solved}</span>${overviewDelta(d.solved, d.prev_solved)}${rating}`,
      sub: `Aochart progress ${d.progress_percent}% (${d.attempted_problems} / ${d.total_problems}) ↗`,
      target: DRILL_URL,
    };
  }

  if (subject === "English") {
    const writing = lastHitotsubashiScoreRows;
    const cur = avg(writing.filter((r) => inCur(r.date)).map((r) => r.overall));
    const prev = avg(writing.filter((r) => inPrev(r.date)).map((r) => r.overall));
    const main = cur == null
      ? `Hitotsubashi writing <span class="overview-num">--</span>`
      : `Hitotsubashi writing <span class="overview-num">${Math.round(cur)}</span>${overviewDelta(cur, prev)}`;
    let sub = "";
    if (lastVocabStats?.configured) {
      const ratings = lastVocabStats.ratings.filter((r) => inCur(r.date));
      const total = ratings.reduce((n, r) => n + r.total, 0);
      const good = ratings.reduce((n, r) => n + r.good + r.easy, 0);
      sub = `Vocab: mastered ${lastVocabStats.words.mastered}` + (total ? ` · Good/Easy ${Math.round((good / total) * 100)}%` : "");
    }
    return { main, sub, target: "scores-card-hitotsubashi" };
  }

  const stackRows = lastStackScoreRows.filter((r) => r.subject === subject);
  if (stackRows.length) {
    const acc = (rows) => {
      const reviews = rows.reduce((n, r) => n + r.reviews, 0);
      return reviews ? (rows.reduce((n, r) => n + r.correct, 0) / reviews) * 100 : null;
    };
    const cur = acc(stackRows.filter((r) => inCur(r.date)));
    const prev = acc(stackRows.filter((r) => inPrev(r.date)));
    const latest = stackRows[stackRows.length - 1];
    let sub = `Mastered ${latest.mastered} / ${latest.total}`;
    if (subject === "kobun" && lastCanonStats) {
      const cPct = Math.round(((lastCanonStats.cleared_total || 0) / CANON_TOTALS.all) * 100);
      sub += ` · Canon ${cPct}%`;
    }
    return {
      main: `Stack accuracy <span class="overview-num">${cur == null ? "--" : `${Math.round(cur)}%`}</span>${overviewDelta(cur, prev, "pt")}`,
      sub,
      target: "scores-card-stack",
    };
  }

  if (subject === "kobun" && lastCanonStats) {
    const r7 = lastCanonStats.recent7 || {};
    const cPct = Math.round(((lastCanonStats.cleared_total || 0) / CANON_TOTALS.all) * 100);
    return {
      main: `Canon 7d <span class="overview-num">${r7.accuracy == null ? "--" : `${Math.round(r7.accuracy)}%`}</span>${overviewDelta(r7.accuracy, r7.prev_accuracy, "pt")}`,
      sub: `Cleared ${lastCanonStats.cleared_total || 0} / ${CANON_TOTALS.all} (${cPct}%)`,
      target: "scores-card-canon",
    };
  }

  return null;
}

function renderOverview() {
  if (!overviewData) return;
  const barEl = document.getElementById("overview-share-bar");
  const tableEl = document.getElementById("overview-table");
  const { days, subjects } = overviewData;
  const starts = overviewPeriodStarts(days);
  const total = subjects.reduce((n, s) => n + s.minutes, 0);
  if (!subjects.length) {
    barEl.innerHTML = "";
    tableEl.innerHTML = `<p class="meta">No study logs in the last ${days} days</p>`;
    return;
  }
  const share = (s) => (total ? Math.round((s.minutes / total) * 100) : 0);

  barEl.innerHTML = total
    ? `<div class="overview-share-bar">` +
      subjects.filter((s) => s.minutes > 0).map((s) =>
        `<i style="width:${(s.minutes / total) * 100}%;background:${colorFor(s.subject)}" title="${escapeHtml(s.subject)} ${share(s)}%"></i>`).join("") +
      `</div><div class="chart-legend">` +
      subjects.filter((s) => s.minutes > 0).map((s) =>
        `<span class="legend-item"><span class="legend-dot" style="background:${colorFor(s.subject)};"></span>${escapeHtml(s.subject)} ${share(s)}%</span>`).join("") +
      `</div>`
    : "";

  const head = `<div class="overview-row overview-head">
      <span class="overview-subj">Subject</span><span class="overview-time">Time</span>
      <span class="overview-share">Share</span><span class="overview-result">Results</span></div>`;
  const rows = subjects.map((s) => {
    const result = overviewResult(s.subject, starts, days);
    // 今期0分で成果の数字も無い科目(「other」等)は並べても情報が無いので出さない。
    // 英語・Stack科目は成果の行があるので、0分になっても表に残る(サボりに気づけるように)
    if (!s.minutes && !result) return "";
    const perDay = (s.minutes / 60 / days).toFixed(1);
    return `<button type="button" class="overview-row"${result?.target ? ` data-target="${result.target}"` : ""}>
      <span class="overview-subj"><span class="legend-dot" style="background:${colorFor(s.subject)};"></span>${escapeHtml(s.subject)}</span>
      <span class="overview-time"><span class="overview-num">${formatOverviewMinutes(s.minutes)}</span>${overviewMinutesDelta(s.minutes, s.prev_minutes)}<span class="overview-sub">~${perDay}h / day</span></span>
      <span class="overview-share"><span class="overview-mini"><i style="width:${share(s)}%;background:${colorFor(s.subject)}"></i></span>${share(s)}%</span>
      <span class="overview-result">${result ? `${result.main}${result.sub ? `<span class="overview-sub">${result.sub}</span>` : ""}` : `<span class="overview-sub">—</span>`}</span>
    </button>`;
  }).join("");
  tableEl.innerHTML = head + rows;
}

document.getElementById("overview-table").addEventListener("click", (e) => {
  const target = e.target.closest(".overview-row[data-target]")?.dataset.target;
  if (!target) return;
  if (target.startsWith("http")) window.open(target, "_blank", "noopener");
  else document.getElementById(target)?.scrollIntoView({ behavior: "smooth", block: "start" });
});

document.querySelectorAll("#overview-toggle .period-btn").forEach((btn) => {
  btn.classList.toggle("active", Number(btn.dataset.days) === overviewDays);
  btn.addEventListener("click", () => {
    overviewDays = Number(btn.dataset.days);
    try { localStorage.setItem("overviewDays", String(overviewDays)); } catch {}
    document.querySelectorAll("#overview-toggle .period-btn").forEach((b) => b.classList.toggle("active", b === btn));
    loadOverview();
  });
});

function renderDiaryScoreStats(rows) {
  const avgEl = document.getElementById("scores-diary-avg");
  const latestEl = document.getElementById("scores-diary-latest");
  if (!rows.length) {
    avgEl.textContent = "--";
    latestEl.textContent = "--";
    return;
  }
  const cutoff = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const recent = rows.filter((r) => r.date >= cutoff);
  avgEl.textContent = recent.length
    ? Math.round(recent.reduce((sum, r) => sum + r.overall, 0) / recent.length)
    : "--";
  latestEl.textContent = Math.round(rows[rows.length - 1].overall);
}

// スコア系の折れ線グラフ(日記・Stack・Vocab・一橋)共通の座標系と縦軸(2026-10-02)。
// 以前は横長のviewBoxをpreserveAspectRatio="none"で引き伸ばしていて文字が潰れ、縦軸も無かったので、
// 勉強時間・気分グラフと同じく縦横比を保つ描き方にそろえ、左に目盛りを付けた
function scoreChartFrame(count, ticks, maxV, suffix = "") {
  const chartW = 320, chartH = 130, padLeft = 28, padRight = 8, padTop = 9, padBottom = 14;
  const plotW = chartW - padLeft - padRight;
  const plotH = chartH - padTop - padBottom;
  // 1点しかない時は線が引けないので、点を真ん中に置く
  const xOf = (i) => (count > 1 ? padLeft + (i * plotW) / (count - 1) : padLeft + plotW / 2);
  const yOf = (v) => padTop + plotH - (v / maxV) * plotH;
  const grid = ticks.map((v) =>
    `<line x1="${padLeft}" x2="${chartW - padRight}" y1="${yOf(v)}" y2="${yOf(v)}" stroke="var(--border)" stroke-width="0.6"></line>` +
    `<text x="${padLeft - 4}" y="${yOf(v) + 3}" font-size="8" fill="var(--text-muted)" text-anchor="end">${v}${suffix}</text>`).join("");
  // 横軸の日付は5個程度に間引き、最後の点には必ず付ける
  const labelEvery = Math.max(1, Math.ceil(count / 5));
  const xLabels = (labelOf) => Array.from({ length: count }, (_, i) =>
    (i % labelEvery !== 0 && i !== count - 1) ? "" :
      `<text x="${xOf(i).toFixed(1)}" y="${chartH - 2}" font-size="8" fill="var(--text-muted)" text-anchor="middle">${labelOf(i)}</text>`).join("");
  const svg = (inner) => `<svg viewBox="0 0 ${chartW} ${chartH}" class="study-svg-chart">${grid}${inner}</svg>`;
  return { xOf, yOf, xLabels, svg };
}

// 上限が決まっていない値(習得数など)用: 0〜maxをおよそ4分割するキリのいい目盛り
function niceTicks(max) {
  const raw = Math.max(1, max) / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  // 枚数・語数は整数なので、目盛りの間隔も1未満にはしない
  const step = Math.max(1, [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw));
  const top = Math.ceil(Math.max(1, max) / step) * step;
  const ticks = [];
  for (let v = 0; v <= top; v += step) ticks.push(v);
  return { ticks, top };
}

function renderDiaryScoreChart(allRows) {
  const container = document.getElementById("diary-score-chart");
  const view = diaryScoreView;
  // 誤り率は2026-10-11の採点基準改訂以降(と再採点した分)にしか無いので、値のある日だけで線を引く
  const rows = view === "errors" ? allRows.filter((r) => r.per100w != null) : allRows;
  if (!rows.length) {
    container.innerHTML = `<p class="meta">${view === "errors" ? "No error-rate data yet" : "No diary scores yet"}</p>`;
    return;
  }
  const scale = {
    overall: { ticks: [0, 25, 50, 75, 100], top: 100 },
    language: { ticks: [0, 10, 20, 30, 40, 50], top: 50 },
    errors: niceTicks(Math.max(...rows.map((r) => r.per100w))),
    categories: { ticks: [0, 5, 10, 15, 20, 25], top: 25 },
  }[view];
  const { xOf, yOf, xLabels, svg } = scoreChartFrame(rows.length, scale.ticks, scale.top);

  const seriesDefs = view === "overall" ? [{ key: "overall", color: "var(--accent)", width: 1.5, dots: true }]
    : view === "language" ? [{ key: "language", color: "#e0a030", width: 1.5, dots: true }]
    : view === "errors" ? [{ key: "per100w", color: "#e5555c", width: 1.5, dots: true }]
    : [
        { key: "task", color: "var(--accent)", width: 1.2 },
        { key: "coherence", color: "#4a9c72", width: 1.2 },
        { key: "lexical", color: "#e0a030", width: 1.2 },
        { key: "grammar", color: "#e5555c", width: 1.2 },
      ];

  const paths = seriesDefs.map((s) => {
    const d = rows.map((r, i) => `${i === 0 ? "M" : "L"}${xOf(i).toFixed(1)},${yOf(r[s.key]).toFixed(1)}`).join(" ");
    return `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.width}" stroke-linecap="round" stroke-linejoin="round"></path>`;
  }).join("");

  const dots = seriesDefs
    .filter((s) => s.dots)
    .map((s) => rows.map((r, i) =>
      `<circle cx="${xOf(i).toFixed(1)}" cy="${yOf(r[s.key]).toFixed(1)}" r="2" fill="${s.color}"></circle>`).join(""))
    .join("");

  container.innerHTML = svg(`${paths}${dots}${xLabels((i) => formatMonthDay(rows[i].date))}`);
}

// ---------- Stack(カードアプリ)の成績: 科目ごとの正答率(Good・Easyの割合)と習得数(間隔21日以上) ----------

let stackScoreView = "accuracy"; // "accuracy" | "mastered"
let lastStackScoreRows = [];
const STACK_SUBJECT_COLORS = ["#4f7cdb", "#e0a030", "#4a9c72", "#9b6bd6", "#e5555c"];

function stackEscape(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

function renderStackScores(rows) {
  const statsEl = document.getElementById("stack-score-stats");
  const container = document.getElementById("stack-score-chart");
  const legend = document.getElementById("stack-score-legend");
  if (!rows.length) {
    statsEl.innerHTML = "";
    container.innerHTML = `<p class="meta">No records yet (syncs automatically when you review in Stack)</p>`;
    legend.innerHTML = "";
    return;
  }
  const subjects = [...new Set(rows.map((r) => r.subject))];
  const color = (s) => STACK_SUBJECT_COLORS[subjects.indexOf(s) % STACK_SUBJECT_COLORS.length];
  const dates = [...new Set(rows.map((r) => r.date))].sort();

  // 科目ごとの最新の値(正答率は直近7日の合計から出す。1日だけだと枚数が少なくブレるため)
  const last = new Date(`${dates[dates.length - 1]}T00:00:00`);
  last.setDate(last.getDate() - 6);
  const weekAgo = formatLocalDate(last);
  statsEl.innerHTML = subjects.map((s) => {
    const own = rows.filter((r) => r.subject === s);
    const latest = own[own.length - 1];
    const recent = own.filter((r) => r.date >= weekAgo);
    const rev = recent.reduce((n, r) => n + r.reviews, 0);
    const cor = recent.reduce((n, r) => n + r.correct, 0);
    const acc = rev ? `${Math.round((cor / rev) * 100)}%` : "--";
    return `<div class="stat-cell"><span class="stat-label"><span class="legend-dot" style="background:${color(s)};"></span> ${stackEscape(s)} · 7d</span>` +
      `<span class="stat-value">${acc}</span><span class="stat-label">${latest.mastered}/${latest.total} mastered</span></div>`;
  }).join("");

  const accuracy = stackScoreView === "accuracy";
  const valueOf = (r) => (accuracy ? (r.reviews ? (r.correct / r.reviews) * 100 : null) : r.mastered);
  const scale = accuracy ? { ticks: [0, 25, 50, 75, 100], top: 100 } : niceTicks(Math.max(...rows.map((r) => r.mastered)));
  const { xOf: xAt, yOf, xLabels, svg } = scoreChartFrame(dates.length, scale.ticks, scale.top, accuracy ? "%" : "");
  const xOf = (d) => xAt(dates.indexOf(d));

  const paths = subjects.map((s) => {
    const pts = rows.filter((r) => r.subject === s).map((r) => [xOf(r.date), valueOf(r)]).filter(([, v]) => v !== null);
    const d = pts.map(([x, v], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)},${yOf(v).toFixed(1)}`).join(" ");
    const dots = pts.map(([x, v]) => `<circle cx="${x.toFixed(1)}" cy="${yOf(v).toFixed(1)}" r="2.5" fill="${color(s)}"></circle>`).join("");
    return `<path d="${d}" fill="none" stroke="${color(s)}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"></path>${dots}`;
  }).join("");
  container.innerHTML = svg(`${paths}${xLabels((i) => formatMonthDay(dates[i]))}`);
  legend.innerHTML = subjects.map((s) => `<span class="legend-item"><span class="legend-dot" style="background:${color(s)};"></span>${stackEscape(s)}</span>`).join("");
}

document.querySelectorAll("#stack-score-toggle .period-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    stackScoreView = btn.dataset.view;
    document.querySelectorAll("#stack-score-toggle .period-btn").forEach((b) => b.classList.toggle("active", b === btn));
    renderStackScores(lastStackScoreRows);
  });
});

// vocab-appの統計タブ(Mastery breakdown / Good・Easy)と同じ区分・同じ色
const VOCAB_MASTERY_SEGMENTS = [
  ["new", "New", "#9aa0a6"],
  ["learning", "Learning", "#38bdf8"],
  ["mastered", "Mastered", "#10b981"],
];

function renderVocabStats(data) {
  const cellsEl = document.getElementById("vocab-stats-cells");
  const barEl = document.getElementById("vocab-mastery-bar");
  const container = document.getElementById("vocab-stats-chart");
  if (!data.configured) {
    cellsEl.innerHTML = "";
    barEl.innerHTML = "";
    container.innerHTML = `<p class="meta">Not connected to vocab-app yet (set VOCAB_APP_SYNC_TOKEN on the server)</p>`;
    return;
  }
  const { words, ratings } = data;
  const pct = (n, d) => (d ? `${Math.round((n / d) * 100)}%` : "--");
  // 1日だけだと枚数が少なくブレるので、Stackカードと同じく直近7日の合計から出す
  const weekAgoDate = new Date();
  weekAgoDate.setDate(weekAgoDate.getDate() - 6);
  const weekAgo = formatLocalDate(weekAgoDate);
  const recent = ratings.filter((r) => r.date >= weekAgo);
  const recentTotal = recent.reduce((n, r) => n + r.total, 0);
  const recentGood = recent.reduce((n, r) => n + r.good + r.easy, 0);
  cellsEl.innerHTML = [
    ["Words", words.total, ""],
    ["Mastered", words.mastered, pct(words.mastered, words.total)],
    ["Good / Easy · 7d", pct(recentGood, recentTotal), recentTotal ? `${recentTotal} ratings` : ""],
  ].map(([label, value, sub]) =>
    `<div class="stat-cell"><span class="stat-label">${label}</span><span class="stat-value">${value}</span>` +
    (sub ? `<span class="stat-label">${sub}</span>` : "") + `</div>`).join("");

  const segs = VOCAB_MASTERY_SEGMENTS.map(([key, label, color]) => ({ label, color, count: words[key] }));
  barEl.innerHTML = words.total
    ? `<div style="display:flex;height:10px;border-radius:5px;overflow:hidden;margin:8px 0 4px;">` +
      segs.filter((s) => s.count).map((s) =>
        `<div title="${s.label} ${s.count}" style="flex:${s.count};background:${s.color};"></div>`).join("") +
      `</div><div class="chart-legend">` +
      segs.map((s) => `<span class="legend-item"><span class="legend-dot" style="background:${s.color};"></span>${s.label} ${s.count}</span>`).join("") +
      `</div>`
    : "";

  if (!ratings.length) {
    container.innerHTML = `<p class="meta">No rating logs yet (recorded as you review in vocab-app)</p>`;
    return;
  }
  const { xOf, yOf: yAt, xLabels, svg } = scoreChartFrame(ratings.length, [0, 25, 50, 75, 100], 100, "%");
  const yOf = (r) => yAt(((r.good + r.easy) / r.total) * 100);
  const color = "#10b981";
  const d = ratings.map((r, i) => `${i === 0 ? "M" : "L"}${xOf(i).toFixed(1)},${yOf(r).toFixed(1)}`).join(" ");
  const dots = ratings.map((r, i) =>
    `<circle cx="${xOf(i).toFixed(1)}" cy="${yOf(r).toFixed(1)}" r="2.5" fill="${color}"><title>${r.date}: ${pct(r.good + r.easy, r.total)} (${r.total})</title></circle>`).join("");
  container.innerHTML = svg(
    `<path d="${d}" fill="none" stroke="${color}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"></path>${dots}` +
    xLabels((i) => formatMonthDay(ratings[i].date)));
}

function renderHitotsubashiScoreStats(rows) {
  const el = document.getElementById("scores-hitotsubashi-latest");
  el.textContent = rows.length ? Math.round(rows[rows.length - 1].overall) : "--";
}

function renderCanonStats(data) {
  const cellsEl = document.getElementById("canon-stats-cells");
  const barsEl = document.getElementById("canon-progress-bars");
  const container = document.getElementById("canon-stats-chart");
  if (!cellsEl || !barsEl || !container) return;

  const cleared = Number(data?.cleared_total || 0);
  const buckets = data?.buckets || {};
  const r7 = data?.recent7 || {};
  const pct = (n, d) => (d ? `${Math.round((n / d) * 100)}%` : "0%");
  const diffTxt = r7.accuracy_diff == null
    ? (r7.total ? `${r7.total} Qs` : "")
    : `${r7.accuracy_diff >= 0 ? "+" : ""}${r7.accuracy_diff}pt · ${r7.total} Qs`;

  cellsEl.innerHTML = [
    ["Cleared", `${cleared} / ${CANON_TOTALS.all}`, pct(cleared, CANON_TOTALS.all)],
    ["Accuracy · 7d", r7.accuracy == null ? "--" : `${r7.accuracy}%`, diffTxt],
    ["Kindai (Hitotsubashi)", `${buckets.kobun_wajiko_kindai || 0} / ${CANON_TOTALS.kindai}`, pct(buckets.kobun_wajiko_kindai || 0, CANON_TOTALS.kindai)],
  ].map(([label, value, sub]) =>
    `<div class="stat-cell"><span class="stat-label">${label}</span><span class="stat-value">${value}</span>` +
    (sub ? `<span class="stat-label">${sub}</span>` : "") + `</div>`).join("");

  const bars = [
    ["Common Test Wayaku", buckets.kobun_wayaku || 0, CANON_TOTALS.wayaku, "var(--accent)"],
    ["Hitotsubashi Kindai", buckets.kobun_wajiko_kindai || 0, CANON_TOTALS.kindai, "var(--accent-secondary)"],
    ["Kanbun", buckets.kanbun_quiz || 0, CANON_TOTALS.kanbun, "var(--tag-c)"],
  ];
  barsEl.innerHTML = `<div style="display:grid;gap:6px;margin:8px 0 10px;">` + bars.map(([label, done, total, color]) => {
    const w = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
    return `<div><div style="display:flex;justify-content:space-between;font-size:12px;color:var(--text-muted);margin-bottom:3px;"><span>${label}</span><span>${done}/${total} (${w}%)</span></div>` +
      `<div style="height:6px;border-radius:999px;background:var(--border);overflow:hidden;"><div style="width:${w}%;height:100%;background:${color};"></div></div></div>`;
  }).join("") + `</div>`;

  const daily = (data?.daily || []).filter((d) => d.total > 0 && d.accuracy != null);
  if (!daily.length) {
    container.innerHTML = `<p class="meta">No attempts yet (syncs automatically when you practice in Canon)</p>`;
    return;
  }
  const { xOf, yOf, xLabels, svg } = scoreChartFrame(daily.length, [0, 25, 50, 75, 100], 100, "%");
  const color = "var(--accent-secondary)";
  const d = daily.map((r, i) => `${i === 0 ? "M" : "L"}${xOf(i).toFixed(1)},${yOf(r.accuracy).toFixed(1)}`).join(" ");
  const dots = daily.map((r, i) =>
    `<circle cx="${xOf(i).toFixed(1)}" cy="${yOf(r.accuracy).toFixed(1)}" r="2.5" fill="${color}"><title>${r.date}: ${r.accuracy}% (${r.correct}/${r.total})</title></circle>`).join("");
  container.innerHTML = svg(
    `<path d="${d}" fill="none" stroke="${color}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"></path>${dots}` +
    xLabels((i) => formatMonthDay(daily[i].date)));
}

// 一橋ライティングは各観点0-100点。Overallは総合点に出題形式ごとの色の点を重ね、形式別の得意・不得意を見分けられるようにする
const HITOTSUBASHI_FORMAT_COLORS = { picture: "#e0a030", message: "#4a9c72", choice: "#9b6bd6", opinion: "#e5555c" };

function renderHitotsubashiScoreChart(rows) {
  const container = document.getElementById("hitotsubashi-score-chart");
  const legend = document.getElementById("hitotsubashi-score-legend");
  const legendItem = (color, label) => `<span class="legend-item"><span class="legend-dot" style="background:${color};"></span>${label}</span>`;
  if (!rows.length) {
    container.innerHTML = `<p class="meta">No records yet</p>`;
    legend.innerHTML = "";
    return;
  }
  const { xOf, yOf, xLabels, svg } = scoreChartFrame(rows.length, [0, 25, 50, 75, 100], 100);

  const seriesDefs = hitotsubashiScoreView === "overall"
    ? [{ key: "overall", color: "var(--accent)", width: 1.5, label: "Overall" }]
    : [
        { key: "content", color: "var(--accent)", width: 1.2, label: "Content" },
        { key: "organization", color: "#4a9c72", width: 1.2, label: "Organization" },
        { key: "language", color: "#e5555c", width: 1.2, label: "Language" },
      ];

  const paths = seriesDefs.map((s) => {
    const d = rows.map((r, i) => `${i === 0 ? "M" : "L"}${xOf(i).toFixed(1)},${yOf(r[s.key]).toFixed(1)}`).join(" ");
    return `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.width}" stroke-linecap="round" stroke-linejoin="round"></path>`;
  }).join("");

  const dots = hitotsubashiScoreView === "overall"
    ? rows.map((r, i) => `<circle cx="${xOf(i).toFixed(1)}" cy="${yOf(r.overall).toFixed(1)}" r="3" fill="${HITOTSUBASHI_FORMAT_COLORS[r.format] ?? "#4f7cdb"}"></circle>`).join("")
    : "";

  container.innerHTML = svg(`${paths}${dots}${xLabels((i) => formatWritingSessionLabel(rows[i]))}`);
  legend.innerHTML = hitotsubashiScoreView === "overall"
    ? [["picture", "Picture"], ["message", "Message"], ["choice", "Choice"], ["opinion", "Opinion"]]
        .map(([f, label]) => legendItem(HITOTSUBASHI_FORMAT_COLORS[f], label)).join("")
    : seriesDefs.map((s) => legendItem(s.color, s.label)).join("");
}

document.querySelectorAll("#hitotsubashi-score-toggle .period-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    hitotsubashiScoreView = btn.dataset.view;
    document.querySelectorAll("#hitotsubashi-score-toggle .period-btn").forEach((b) => b.classList.toggle("active", b === btn));
    renderHitotsubashiScoreChart(lastHitotsubashiScoreRows);
  });
});

document.querySelectorAll("#diary-score-toggle .period-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    diaryScoreView = btn.dataset.view;
    document.querySelectorAll("#diary-score-toggle .period-btn").forEach((b) => b.classList.toggle("active", b === btn));
    renderDiaryScoreChart(lastDiaryScoreRows);
  });
});

// ---------- activation logs ----------

let activationActiveLog = null;
let activationTickInterval = null;

// サボり中はタブバーのすぐ上の帯に出し、「Back to work」を1タップで押せるようにする(2026-10-02)。
// 以前は画面最上部のバナーで、タップすると設定画面に飛び、そこで復帰ボタンを押す必要があった
function activationElapsedLabel() {
  const triggered = new Date(activationActiveLog.triggered_at.replace(" ", "T"));
  const elapsedMin = Math.max(0, Math.floor((Date.now() - triggered.getTime()) / 60000));
  return `Slacking since ${activationActiveLog.triggered_at.slice(11, 16)} · ${formatLogDuration(elapsedMin)}`;
}

function updateActivationBanner() {
  const strip = document.getElementById("slack-now");
  if (!activationActiveLog) {
    strip.classList.add("hidden");
  } else {
    document.getElementById("slack-now-label").innerHTML = `${ICONS.alert} ${activationElapsedLabel()}`;
    strip.classList.remove("hidden");
  }
  positionNowDock();
}

// activationActiveLogの現在値に合わせて画面を更新する部分だけを切り出したもの(2026-09-05)。
// サーバーから取得した後(loadActivationActive)だけでなく、楽観的更新(returnActivation)でも
// activationActiveLogを書き換えた直後にそのまま呼べるようにするため。
function renderActivationStatus() {
  const statusEl = document.getElementById("activation-current-status");
  if (activationActiveLog) {
    const noteText = activationActiveLog.note ? ` ${activationActiveLog.note}` : "";
    statusEl.textContent = `Active: ${formatLoggedAt(activationActiveLog.triggered_at)}〜${noteText}`;
    if (!activationTickInterval) {
      activationTickInterval = setInterval(updateActivationBanner, 30000);
    }
  } else {
    statusEl.textContent = "";
    if (activationTickInterval) {
      clearInterval(activationTickInterval);
      activationTickInterval = null;
    }
  }
  updateActivationBanner();
}

// 進行中のサボりは端末にもキャッシュし、スマホを閉じてアプリが作り直されても起動直後に
// 帯と「Back to work」を出す(2026-10-03)。以前はサーバーの返事(約10秒)まで帯が消えていた。
// 開始/終了を押したら、その前に出していた読み込みの返事は古いので画面にもキャッシュにも反映しない
const ACTIVATION_ACTIVE_PATH = "/api/activation-logs/active";
let activationLocalGen = 0;

// idが確定していない記録(POSTの返事待ち)はBack to workで送れないのでキャッシュしない
function cacheActivationActive() {
  const log = activationActiveLog;
  if (log && !log.id) return;
  cacheSet(ACTIVATION_ACTIVE_PATH, log && { id: log.id, triggered_at: log.triggered_at, note: log.note ?? null });
}

function setActivationActive(log) {
  activationLocalGen++;
  activationActiveLog = log;
  renderActivationStatus();
  cacheActivationActive();
}

async function loadActivationActive() {
  const gen = activationLocalGen;
  await apiCached(ACTIVATION_ACTIVE_PATH, (log) => {
    if (gen !== activationLocalGen) {
      cacheActivationActive(); // api()が古い返事で上書きしたキャッシュを今の状態に戻す
      return;
    }
    activationActiveLog = log;
    renderActivationStatus();
  });
}

// Slackingは押した瞬間に始める(2026-10-03)。ホーム画面ショートカット・⚡のどちらからも質問なし。
// 以前は「⚡ → 🧭 → 気分 → Log」の4タップで、2か月で8件しか記録されなかった
async function startSlacking() {
  if (activationActiveLog) {
    showToast("Already slacking. Tap Back to work when you return");
    return;
  }
  const payload = { triggered_at: nowLocalTimestamp() };
  const saving = api("/api/activation-logs", { method: "POST", body: JSON.stringify(payload) }).then((r) => r.id);
  const log = { id: null, ...payload, saving }; // idはPOST応答で入る
  setActivationActive(log);
  try {
    log.id = await saving;
    if (activationActiveLog === log) cacheActivationActive();
  } catch (err) {
    if (activationActiveLog === log) setActivationActive(null);
    showToast("Couldn't start logging. Try again.");
    return;
  }
  showToast(
    `Slacking from ${payload.triggered_at.slice(11, 16)}. Tap Back to work when you return`,
    {
      label: "Undo",
      onClick: async () => {
        if (activationActiveLog === log) setActivationActive(null);
        try {
          await api(`/api/activation-logs/${log.id}`, { method: "DELETE" });
        } finally {
          refreshActivation();
        }
      },
    },
    6000
  );
  refreshActivation();
}

async function returnActivation() {
  if (!activationActiveLog) return;
  const activeLog = activationActiveLog;
  setActivationActive(null); // 楽観的に即座に「未Active」表示へ切り替える
  const returnedAt = nowLocalTimestamp();
  // 気分はここで聞く(開始時に聞くと押す手間が増えるため)。保存を待たずに出す
  const idPromise = activeLog.id ? Promise.resolve(activeLog.id) : activeLog.saving;
  openReturnPanel(activeLog, returnedAt, idPromise);
  try {
    const id = await idPromise;
    await api(`/api/activation-logs/${id}/return`, {
      method: "PUT",
      body: JSON.stringify({ returned_at: returnedAt }),
    });
  } catch (err) {
    showToast("Couldn't log return. Try again.");
  } finally {
    refreshActivation(); // 成功・失敗いずれも正本で確定させる(失敗時はここでActiveに戻る)
  }
}

// ---- Back to work: 気分(1〜10+ボタン)→ そのまま▶で勉強に戻る ----
let returnLogId = null;
const returnPanel = document.getElementById("return-panel");
const returnBackdrop = document.getElementById("return-backdrop");
const returnPicker = createMoodPicker(document.getElementById("return-mood-picker"), {
  kind: "slacking",
  minimumButton: false, // 下に▶ Start timerを常に出しているので重ねない
  activationLogId: () => returnLogId,
  onChange: applyLocalMoodEntry,
});

function openReturnPanel(log, returnedAt, idPromise) {
  returnLogId = log.id;
  if (!returnLogId && idPromise) idPromise.then((id) => { returnLogId = id; }).catch(() => {});
  returnPicker.reset();
  const minutes = Math.max(0, Math.round((new Date(returnedAt.replace(" ", "T")) - new Date(log.triggered_at.replace(" ", "T"))) / 60000));
  document.getElementById("return-summary").textContent =
    `Slacked ${formatLogDuration(minutes)} (${log.triggered_at.slice(11, 16)}–${returnedAt.slice(11, 16)})`;
  returnPanel.classList.remove("hidden");
  returnBackdrop.classList.remove("hidden");
}

function closeReturnPanel() {
  returnPanel.classList.add("hidden");
  returnBackdrop.classList.add("hidden");
  loadActivationList();
  loadActivationMoodReasons();
}

document.getElementById("return-close").addEventListener("click", closeReturnPanel);
document.getElementById("return-done-btn").addEventListener("click", closeReturnPanel);
returnBackdrop.addEventListener("click", closeReturnPanel);
document.getElementById("return-start-btn").addEventListener("click", () => {
  closeReturnPanel();
  openQuickPanel();
});

async function loadActivationStats() {
  const s = await api("/api/activation-logs/stats");
  document.getElementById("activation-stat-week").textContent = `${s.week_count}`;
  document.getElementById("activation-stat-month").textContent = `${s.month_count}`;
  document.getElementById("activation-stat-total").textContent = `${s.total_count}`;
}

async function loadActivationPostReturnStats() {
  const s = await api("/api/activation-logs/post-return-stats?days=30");
  const el = document.getElementById("activation-post-return-stats");
  if (!el) return;
  el.textContent =
    s.count > 0
      ? `Study after return (last 30 days): avg ${s.avg_minutes} min (${s.count})`
      : "Study after return (last 30 days): no data";
}

// Back to workで付けた気分のボタン別回数(2026-10-03以前の開始時の理由も合算)
async function loadActivationMoodReasons() {
  const res = await api("/api/activation-logs/mood-reasons?days=30");
  const rows = res.reasons || [];
  const list = document.getElementById("activation-mood-reasons");
  const empty = rows.length === 0 && !res.logged;
  document.getElementById("activation-mood-reasons-heading").classList.toggle("hidden", empty);
  list.classList.toggle("hidden", empty);
  const avg = res.avg_score != null ? `<li>Avg mood ${res.avg_score} (${res.logged})</li>` : "";
  list.innerHTML = avg + rows.map((r) => `<li>${escapeHtml(moodTagLabel(r.mood_reason))} ${r.count}</li>`).join("");
}

// start_triggerには他アプリ連携の内部名("vocab-app:review"等)がそのまま入っているので、表示用に言い換える
const START_TRIGGER_LABEL = {
  "vocab-app:review": "Vocab review",
  "vocab-app:reading": "Vocab reading",
  "vocab-app:news": "Vocab news",
  "drill-tracker:solve": "Drill",
  "stack:review": "Cards (Stack)",
  "Continuing previous study": "Continuing study",
  "No particular reason": "No reason",
};

function startTriggerLabel(trigger) {
  if (START_TRIGGER_LABEL[trigger]) return START_TRIGGER_LABEL[trigger];
  if (trigger.startsWith("vocab-app:")) return `Vocab ${trigger.slice("vocab-app:".length)}`;
  return trigger;
}

async function loadStudyTriggerStats() {
  const rows = await api("/api/study-logs/trigger-stats?days=30");
  const list = document.getElementById("study-trigger-stats");
  list.innerHTML = "";
  document.getElementById("study-trigger-heading").classList.toggle("hidden", rows.length === 0);
  if (rows.length === 0) {
    list.classList.add("hidden");
    return;
  }
  list.classList.remove("hidden");
  rows.forEach((r) => {
    const li = document.createElement("li");
    li.textContent = `${startTriggerLabel(r.start_trigger)} ${r.count}`;
    list.appendChild(li);
  });
}

async function loadActivationList() {
  await apiCached("/api/activation-logs?limit=30", renderActivationList);
}

function renderActivationList(logs) {
  const list = document.getElementById("activation-list");
  list.innerHTML = "";
  updateActivationListHeader(logs.length);
  if (logs.length === 0) {
    list.innerHTML = "<li>No records</li>";
    return;
  }
  logs.forEach((l) => {
    const li = document.createElement("li");
    const returnedPart = l.returned_at ? `→ ${formatLoggedAt(l.returned_at)}` : "In progress";
    const noteMark = l.note ? `<span class="meta">${escapeHtml(l.note)}</span>` : "";
    let postReturnMark = "";
    if (l.returned_at) {
      const label =
        l.post_return_minutes > 0 ? `${l.post_return_minutes} min studied after return` : "No study logged";
      postReturnMark = `<span class="meta">${label}</span>`;
    }
    const m = l.return_mood;
    const moodLabels = m ? moodEntryLabels(m) : [];
    const moodMark = m
      ? `<span class="meta">Mood after: ${m.score}${moodLabels.length ? ` · ${escapeHtml(moodLabels.join(", "))}` : ""}</span>`
      : "";
    li.innerHTML = `
      <span class="log-info">
        <span>${formatLoggedAt(l.triggered_at)} ${returnedPart}</span>
        ${noteMark}
        ${postReturnMark}
        ${moodMark}
      </span>
      <button class="delete-btn" title="Delete">×</button>
    `;
    li.querySelector(".delete-btn").addEventListener("click", () => {
      undoableDelete("Deleted activation log", {
        apply: () => li.remove(),
        revert: () => loadActivationList(),
        commit: async () => {
          await api(`/api/activation-logs/${l.id}`, { method: "DELETE" });
          loadActivationActive();
          loadActivationStats();
          loadActivationPostReturnStats();
          loadActivationMoodReasons();
          loadCalendar();
        },
      });
    });
    list.appendChild(li);
  });
}

function refreshActivation() {
  loadActivationActive();
  loadActivationList();
  loadActivationStats();
  loadActivationPostReturnStats();
  loadActivationMoodReasons();
  loadCalendar();
}

guardedClick(document.getElementById("slack-now-return-btn"), returnActivation);

document.getElementById("activation-export-btn").addEventListener("click", async () => {
  const since = `${addDaysToDate(todayStr(), -6)} 00:00:00`;
  const { text, count } = await api(`/api/activation-logs/export?since=${encodeURIComponent(since)}`);
  const textarea = document.getElementById("activation-export-text");
  textarea.value = count ? text : "No records in the last 7 days";
  textarea.classList.remove("hidden");
  document.getElementById("activation-copy-btn").classList.toggle("hidden", count === 0);
});

document.getElementById("activation-copy-btn").addEventListener("click", async () => {
  const textarea = document.getElementById("activation-export-text");
  const copyBtn = document.getElementById("activation-copy-btn");
  try {
    await navigator.clipboard.writeText(textarea.value);
    copyBtn.textContent = "Copied";
  } catch {
    textarea.select();
    copyBtn.textContent = "Please copy manually";
  }
  setTimeout(() => { copyBtn.textContent = "Copy"; }, 1500);
});

// ---------- sleep logs ----------

let sleepActiveLog = null;
let sleepTickInterval = null;

// サボりモード(発動ログ)のバナー・アイコン点滅と同じ「今この状態だとひと目でわかる」表現を、
// 睡眠モードにも用意する。ただし睡眠は焦らせる状態ではないので、色はdangerではなくaccent、
// 点滅もゆっくりめ(呼吸のように)にして、サボりモードとトーンを分ける。
// 2026-10-02: 帯は画面最上部からタブバーのすぐ上へ移し、「I'm up」を帯の中で押せるようにした
// (以前は帯をタップすると設定画面に飛び、起床ボタンはその中にあった)
function sleepElapsedLabel() {
  const bedtime = new Date(sleepActiveLog.bedtime_at.replace(" ", "T"));
  const elapsedMin = Math.max(0, Math.floor((Date.now() - bedtime.getTime()) / 60000));
  return `Sleeping since ${sleepActiveLog.bedtime_at.slice(11, 16)} · ${formatLogDuration(elapsedMin)}`;
}

// スマホでは睡眠ロックが外れる時刻(サーバーが返すlock_until)まで、起床・記録の削除・解除時刻の
// 変更など、ロックを終わらせる操作を表示ごと消す(2026-10-03)。ロック自体はJpBlockerがかけるが、
// それが効かなかった時にCompassから自分で抜けられてしまう抜け道をふさぐ。PC・タブレットでは従来通り押せる
function sleepLockedOnThisDevice() {
  return THIS_DEVICE_KIND === "phone" && !!sleepActiveLog?.lock_until && nowLocalTimestamp() < sleepActiveLog.lock_until;
}

function updateSleepBanner() {
  const strip = document.getElementById("sleep-now");
  const locked = sleepLockedOnThisDevice();
  if (!sleepActiveLog) {
    strip.classList.add("hidden");
  } else {
    const until = locked ? ` · until ${sleepActiveLog.lock_until.slice(11, 16)}` : "";
    document.getElementById("sleep-now-label").innerHTML = `${ICONS.moon} ${sleepElapsedLabel()}${until}`;
    strip.classList.remove("hidden");
  }
  document.getElementById("sleep-now-wake-btn").classList.toggle("hidden", locked);
  document.getElementById("sleep-lock-form").classList.toggle("hidden", locked);
  updateWakeStrip();
}

// 朝の「起床を記録」帯(2026-11-06)。就寝を記録し忘れた朝は「I'm up」の帯が出ないので、
// パネル(起動処理の終わりまで待つ)の代わりに、端末に残した記録だけで判断して先に出す。
// 「今日はもう起床を記録した」は、記録した時・サーバーで確かめられた時にlocalStorageへ覚える
const WAKE_LOGGED_KEY = "wakeLoggedDate";
let sleepStateKnown = false; // 睡眠の状態を(キャッシュでも)一度でも受け取ったか。受け取る前に帯を出さない

function markWakeLoggedToday() {
  try {
    localStorage.setItem(WAKE_LOGGED_KEY, todayStr());
  } catch {
    // 保存できない環境では、朝の間は帯が出続けるだけ
  }
  updateWakeStrip();
}

function wakeLoggedToday() {
  try {
    return localStorage.getItem(WAKE_LOGGED_KEY) === todayStr();
  } catch {
    return false;
  }
}

// 「今日の起床は記録済みか」の正本はサーバー。端末のメモだけだと、メモを付ける前に記録した分や
// 別の端末で記録した分で、記録済みなのに帯が出てしまう。確かめられるまで帯は出さない
let wakeCheckDone = false;
async function refreshWakeLogged() {
  try {
    const [latest] = await api("/api/sleep-logs?limit=1");
    if (latest && latest.wake_at && latest.wake_at >= `${todayStr()} 00:00:00`) markWakeLoggedToday();
    wakeCheckDone = true;
  } catch {
    // 確かめられなかった時は帯を出さない(記録済みなのに出すより、出ない方がまし)
  }
  updateWakeStrip();
}

function updateWakeStrip() {
  const show = wakeCheckDone && sleepStateKnown && isMorningNow() && !sleepActiveLog && !wakeLoggedToday() && !timerSubject;
  document.getElementById("wake-now").classList.toggle("hidden", !show);
  positionNowDock();
}
setInterval(updateWakeStrip, 60000); // 朝の時間帯の始まり・終わりをまたいだ時に追従する

document.getElementById("wake-now-btn").addEventListener("click", () => {
  if (visiblePanels().length) return;
  openWakeMoodPanel(null, "backfill");
});

function toDatetimeLocalValue(s) {
  return s ? s.replace(" ", "T").slice(0, 16) : "";
}

function fromDatetimeLocalValue(v) {
  return v ? `${v.replace("T", " ")}:00` : null;
}

function sleepDurationMinutes(bedtimeAt, wakeAt) {
  if (!wakeAt) return null;
  const bed = new Date(bedtimeAt.replace(" ", "T"));
  const wake = new Date(wakeAt.replace(" ", "T"));
  return Math.round((wake.getTime() - bed.getTime()) / 60000);
}

// activation-logsのrenderActivationStatusと同じ理由(2026-09-05): サーバー取得後だけでなく
// 楽観的更新(wakeUp)からもsleepActiveLog書き換え直後にそのまま呼べるよう切り出した。
function renderSleepStatus() {
  if (sleepActiveLog) {
    if (!sleepTickInterval) {
      sleepTickInterval = setInterval(updateSleepBanner, 30000);
    }
  } else {
    if (sleepTickInterval) {
      clearInterval(sleepTickInterval);
      sleepTickInterval = null;
    }
  }
  updateSleepBanner();
}

// サボり(ACTIVATION_ACTIVE_PATH)と同じ仕組み(2026-10-03): 寝ている間にアプリが作り直されても、
// 起動直後にキャッシュから帯と「I'm up」を出す。押した後に届いた古い返事は反映しない
const SLEEP_ACTIVE_PATH = "/api/sleep-logs/active";
let sleepLocalGen = 0;

function cacheSleepActive() {
  const log = sleepActiveLog;
  if (log && !log.id) return; // 就寝のPOST返事待ち。idなしでは起床を送れない
  cacheSet(SLEEP_ACTIVE_PATH, log && { id: log.id, bedtime_at: log.bedtime_at, wake_at: null, lock_until: log.lock_until || null });
}

function setSleepActive(log) {
  sleepLocalGen++;
  sleepActiveLog = log;
  renderSleepStatus();
  cacheSleepActive();
}

// キャッシュでもサーバーでも、最初に睡眠の状態が描けた時に解ける(朝のパネルを他の読み込みより先に出すため、2026-11-06)
let resolveSleepFirstPaint;
const sleepFirstPaint = new Promise((resolve) => (resolveSleepFirstPaint = resolve));

async function loadSleepActive() {
  const gen = sleepLocalGen;
  // 起床・就寝をこの端末で記録した後の取り直しは、記録する前から飛んでいた通信と共有しない。
  // 共有すると、記録前の古い返事(まだ寝ている)を受け取って「I'm up」の帯が復活する(2026-11-06)
  if (gen > 0) inflightGets.delete(SLEEP_ACTIVE_PATH);
  await apiCached(SLEEP_ACTIVE_PATH, (log) => {
    if (gen !== sleepLocalGen) {
      cacheSleepActive();
      return;
    }
    sleepActiveLog = log;
    sleepStateKnown = true;
    // キャッシュで先に出した「寝ている」パネルが、本物の返事と食い違っていたら(別の端末で起きていた等)閉じる
    const panel = document.getElementById("wake-mood-panel");
    if (wakePanelMode === "pending" && !panel.classList.contains("hidden") && (!log || log.id !== wakePanelLog?.id)) {
      panel.classList.add("hidden");
      document.getElementById("wake-mood-backdrop").classList.add("hidden");
    }
    renderSleepStatus();
    resolveSleepFirstPaint();
  });
}

// 朝のパネルで直せるよう、今回記録した睡眠ログ(id・就寝・起床時刻)を覚えておく
let wakePanelLog = null;
// "recorded": I'm upで起床を記録した直後(時刻のずれを直すだけ)
// "pending":  寝ている状態のまま朝にアプリを開いた(Saveで起床を記録する、2026-10-02)
// "backfill": 昨夜の睡眠記録がない(就寝時刻も聞いて1件まるごと作る、2026-10-02)
let wakePanelMode = "recorded";

function wakePanelBedtime() {
  if (wakePanelMode === "backfill") {
    // 時刻だけの入力なので、昼(12:00)以降なら前日の夜、それより前なら今日の深夜とみなす
    const hm = document.getElementById("wake-bed-input").value;
    if (!hm) return null;
    const today = todayStr();
    return new Date(`${hm >= "12:00" ? addDaysToDate(today, -1) : today}T${hm}:00`);
  }
  return wakePanelLog ? new Date(wakePanelLog.bedtime_at.replace(" ", "T")) : null;
}

function wakeTimeFromInput() {
  // 入力は時刻だけなので、記録済みの起床時刻と同じ日付を基準にし、就寝より前になるなら翌日扱いにする
  const hm = document.getElementById("wake-time-input").value;
  if (!wakePanelLog || !hm) return null;
  const base = wakePanelLog.wake_at.slice(0, 10);
  let candidate = new Date(`${base}T${hm}:00`);
  const bed = wakePanelBedtime();
  if (bed && candidate <= bed) candidate = new Date(candidate.getTime() + 24 * 3600 * 1000);
  return candidate;
}

function updateWakeSleptLabel() {
  const el = document.getElementById("wake-slept-label");
  const wake = wakeTimeFromInput();
  const bed = wakePanelBedtime();
  if (!wake || !bed) {
    el.textContent = "";
    return;
  }
  el.textContent = `Slept ${formatLogDuration(Math.round((wake - bed) / 60000))}`;
}

document.getElementById("wake-time-input").addEventListener("input", updateWakeSleptLabel);
document.getElementById("wake-bed-input").addEventListener("input", (e) => {
  e.target.dataset.touched = "1"; // 手で直した値も、10日平均で上書きしない
  updateWakeSleptLabel();
});

// 直近10日の「本寝」(昼寝・異常値を除く)の平均就寝時刻を5分単位のHH:MMで返す。記録が無ければ23:00
const DEFAULT_BEDTIME = "23:00";
async function averageBedtimeLast10Days() {
  try {
    const logs = await api("/api/sleep-logs?limit=30");
    const since = `${addDaysToDate(todayStr(), -10)} 00:00:00`;
    const mins = logs
      .filter((l) => l.kind === "main" && l.bedtime_at >= since)
      .map((l) => {
        const m = Number(l.bedtime_at.slice(11, 13)) * 60 + Number(l.bedtime_at.slice(14, 16));
        return m < 12 * 60 ? m + 24 * 60 : m; // 深夜0〜11時台は「24時以降」として夜の側に寄せて平均する
      });
    if (!mins.length) return DEFAULT_BEDTIME;
    const avg = Math.round(mins.reduce((a, b) => a + b, 0) / mins.length / 5) * 5;
    const wrapped = avg % (24 * 60);
    return `${String(Math.floor(wrapped / 60)).padStart(2, "0")}:${String(wrapped % 60).padStart(2, "0")}`;
  } catch {
    return DEFAULT_BEDTIME;
  }
}

// 昨夜の最終使用時間帯(2026-11-07)。by_hourは「何時台に何分」までしか持たないので、
// 時刻そのものではなく候補(その時間帯の頭・半ば・終わり)を出し、確定は本人がチップか手入力で行う。
// 予算日は3時区切りで、0〜2時は前の予算日の夜に入る。並べる時は 0〜2時 を 24〜26時 として扱う。
const BED_HINT_MIN_MINUTES = 3; // 通知やアラームで画面がついただけの時間帯は「使った」に数えない
const BED_HINT_EVENING_FROM = 18; // 夕方までの使用は就寝の目安にならない
async function lastNightPhoneUseHint() {
  try {
    const ov = await api(`/api/screen-time/overview?date=${addDaysToDate(todayStr(), -1)}&days=1`);
    let best = null;
    for (const [dev, info] of Object.entries(ov.today || {})) {
      for (const [hourStr, minutes] of Object.entries(info.by_hour || {})) {
        const hour = Number(hourStr);
        if (minutes < BED_HINT_MIN_MINUTES) continue;
        if (hour >= 3 && hour < BED_HINT_EVENING_FROM) continue;
        const order = hour < 3 ? hour + 24 : hour;
        // 同じ時間帯に複数端末を使っていたら、使用分数の多いほうを代表にする
        if (!best || order > best.order || (order === best.order && minutes > best.minutes)) {
          best = { order, hour, minutes, dev };
        }
      }
    }
    return best;
  } catch {
    return null;
  }
}

function applyBedHint(hint) {
  const row = document.getElementById("wake-bed-hint");
  const chips = document.getElementById("wake-bed-hint-chips");
  chips.textContent = "";
  if (!hint || wakePanelMode !== "backfill") {
    row.classList.add("hidden");
    return;
  }
  const pad = (n) => String(n).padStart(2, "0");
  const devName = { phone: "Phone", pc: "PC", tablet: "Tablet" }[hint.dev] || hint.dev;
  document.getElementById("wake-bed-hint-label").textContent =
    `Last ${devName} use: ${pad(hint.hour)}:00-${pad((hint.hour + 1) % 24)}:00 (${hint.minutes} min). Tap to set:`;
  for (const [h, m] of [[hint.hour, 0], [hint.hour, 30], [(hint.hour + 1) % 24, 0]]) {
    const hm = `${pad(h)}:${pad(m)}`;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = hm;
    btn.addEventListener("click", () => {
      const bedInput = document.getElementById("wake-bed-input");
      bedInput.value = hm;
      bedInput.dataset.touched = "1"; // 後から届く10日平均で上書きされないように
      updateWakeSleptLabel();
    });
    chips.appendChild(btn);
  }
  row.classList.remove("hidden");
}

function openWakeMoodPanel(log = null, mode = "recorded") {
  const panel = document.getElementById("wake-mood-panel");
  const backdrop = document.getElementById("wake-mood-backdrop");
  wakePicker.reset();
  wakePanelMode = mode;
  wakePanelLog = mode === "backfill" ? { bedtime_at: null, wake_at: nowLocalTimestamp() } : log;
  const note = document.getElementById("wake-panel-note");
  note.classList.toggle("hidden", mode !== "backfill");
  note.textContent = mode === "backfill" ? "No sleep log for last night. When did you go to bed?" : "";
  document.getElementById("wake-bed-row").classList.toggle("hidden", mode !== "backfill");
  applyBedHint(null);
  if (mode === "backfill") {
    lastNightPhoneUseHint().then(applyBedHint);
    const bedInput = document.getElementById("wake-bed-input");
    bedInput.value = DEFAULT_BEDTIME; // 平均が取れるまでの仮値。取れたら差し替える
    delete bedInput.dataset.touched;
    averageBedtimeLast10Days().then((hm) => {
      if (wakePanelMode === "backfill" && bedInput.value === DEFAULT_BEDTIME && !bedInput.dataset.touched) {
        bedInput.value = hm;
        updateWakeSleptLabel();
      }
    });
  }
  document.getElementById("wake-time-row").classList.toggle("hidden", !wakePanelLog);
  if (wakePanelLog) {
    document.getElementById("wake-time-input").value = wakePanelLog.wake_at.slice(11, 16);
    updateWakeSleptLabel();
  }
  panel.classList.remove("hidden");
  backdrop.classList.remove("hidden");
}

function closeWakeMoodPanel() {
  document.getElementById("wake-mood-panel").classList.add("hidden");
  document.getElementById("wake-mood-backdrop").classList.add("hidden");
  // Good morningを閉じたら、続けて朝の概況を出す(その日まだ見ていなければ)
  maybeShowMorningOverview().catch((err) => console.error("morning overview failed:", err));
}

// ×や背景で閉じた時。「pending」は起床をまだ記録していないので、しばらくは自動で出し直さない
function dismissWakeMoodPanel() {
  if (wakePanelMode === "pending" && !morningGateActive) morningPromptSnoozeUntil = Date.now() + 20 * 60 * 1000;
  closeWakeMoodPanel();
  if (morningGateActive && wakePanelMode !== "recorded") {
    showToast("Other apps stay locked until you log last night's sleep");
  }
}

// ---------- morning auto prompt (2026-10-02) ----------
// 寝ている状態のまま朝アプリを開いたら、I'm upを押さなくてもGood morningパネルを出す。
// 寝る記録自体を忘れた夜は、朝1回だけ「昨夜は何時に寝た?」と聞いて穴を埋める
let morningPromptSnoozeUntil = 0;
const MORNING_START_HOUR = 5;
const MORNING_END_HOUR = 13;
const BACKFILL_ASKED_KEY = "sleepBackfillAskedDate";

function isMorningNow() {
  const h = new Date().getHours();
  return h >= MORNING_START_HOUR && h < MORNING_END_HOUR;
}

// 朝のゲート(2026-11-05): 入力するまでスマホのCompass以外が開けない間は、パネルを閉じても
// 次に開いた時に必ず出し直す(スヌーズ・1日1回の制限・「記録済み」判定を無視する)
let morningGateActive = false;

// prefetch: 起動時に先に投げておいた通信({gate, latest}のPromise)。省くと、ここで順番に取りに行く
async function maybeShowMorningPanel(prefetch = {}) {
  if (!isMorningNow()) return;
  try {
    morningGateActive = (await (prefetch.gate || api("/api/morning-gate"))).active;
  } catch {
    morningGateActive = false;
  }
  if (!morningGateActive && Date.now() < morningPromptSnoozeUntil) return;
  if (timerSubject || visiblePanels().length) return;
  if (sleepActiveLog) {
    if (!sleepActiveLog.id) return; // 就寝の保存中
    if (sleepLockedOnThisDevice()) return; // 解除時刻まではスマホから起床を記録させない
    const bed = new Date(sleepActiveLog.bedtime_at.replace(" ", "T"));
    if (Date.now() - bed.getTime() < 3 * 3600 * 1000) return; // 寝てすぐ・昼寝中は聞かない
    openWakeMoodPanel({ id: sleepActiveLog.id, bedtime_at: sleepActiveLog.bedtime_at, wake_at: nowLocalTimestamp() }, "pending");
    return;
  }
  const today = todayStr();
  if (!morningGateActive) {
    try {
      if (localStorage.getItem(BACKFILL_ASKED_KEY) === today) return;
    } catch {
      // 保存できない環境では毎回確認になるが、記録済みなら下の判定で出ない
    }
    const [latest] = await (prefetch.latest || api("/api/sleep-logs?limit=1"));
    const coveredSince = `${addDaysToDate(today, -1)} 18:00:00`;
    if (latest && (latest.bedtime_at >= coveredSince || (latest.wake_at && latest.wake_at >= `${today} 00:00:00`))) {
      if (latest.wake_at) markWakeLoggedToday(); // 記録済みと確かめられたので、朝の「起床を記録」帯は出さない
      return;
    }
  }
  if (timerSubject || visiblePanels().length) return;
  try {
    localStorage.setItem(BACKFILL_ASKED_KEY, today);
  } catch {
    // 同上
  }
  openWakeMoodPanel(null, "backfill");
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible" || !isMorningNow()) return;
  refreshWakeLogged();
  loadSleepActive()
    .then(maybeShowMorningPanel)
    .then(maybeShowMorningOverview)
    .catch(() => {});
});

// ---------- morning overview (2026-11-04) ----------
// 朝いちばんにアプリを開いたら、ToDoより先に「直近7日の勉強の推移・サボり・未達ToDo」を必ず見せる。
// 1日1回。閉じるボタンは3秒間押せず、背景タップでも閉じない(目に入れるのが目的)
const MORNING_OVERVIEW_SHOWN_KEY = "morningOverviewShownDate";
const MORNING_OVERVIEW_LOCK_SEC = 3;
let morningOverviewOpening = false;

function morningOverviewShownToday() {
  try {
    return localStorage.getItem(MORNING_OVERVIEW_SHOWN_KEY) === todayStr();
  } catch {
    return false;
  }
}

async function maybeShowMorningOverview() {
  if (morningOverviewOpening || !isMorningNow() || morningOverviewShownToday()) return;
  if (sleepActiveLog || timerSubject || visiblePanels().length) return;
  morningOverviewOpening = true;
  try {
    const html = await buildMorningOverviewHtml();
    if (timerSubject || visiblePanels().length) return; // 取得中に別のパネルが開いたら出さない
    document.getElementById("morning-overview-body").innerHTML = html;
    document.getElementById("morning-overview-panel").classList.remove("hidden");
    document.getElementById("morning-overview-backdrop").classList.remove("hidden");
    try {
      localStorage.setItem(MORNING_OVERVIEW_SHOWN_KEY, todayStr());
    } catch {
      // 保存できない環境では、開くたびに朝の間は出る
    }
    const ok = document.getElementById("morning-overview-ok");
    let left = MORNING_OVERVIEW_LOCK_SEC;
    ok.disabled = true;
    ok.textContent = `Got it (${left})`;
    const timer = setInterval(() => {
      left -= 1;
      if (left > 0) {
        ok.textContent = `Got it (${left})`;
        return;
      }
      clearInterval(timer);
      ok.textContent = "Got it";
      ok.disabled = false;
    }, 1000);
  } finally {
    morningOverviewOpening = false;
  }
}

async function buildMorningOverviewHtml() {
  const today = todayStr();
  const from = addDaysToDate(today, -7); // 昨日までの7日(今日は朝なのでほぼ0)
  const [daily, activations, todos, settings] = await Promise.all([
    api("/api/study-logs/daily?days=15"),
    api("/api/activation-logs?limit=100"),
    api("/api/todos?recent_days=14"),
    api("/api/settings").catch(() => ({})),
  ]);
  const minimum = settings.daily_minimum_minutes || 0;
  const perDay = {};
  daily.forEach((r) => {
    perDay[r.d] = (perDay[r.d] || 0) + r.total_minutes;
  });
  const days = [];
  for (let i = 7; i >= 1; i--) days.push(addDaysToDate(today, -i));
  const mins = days.map((d) => perDay[d] || 0);
  const prevTotal = [...Array(7).keys()].reduce((s, i) => s + (perDay[addDaysToDate(today, -8 - i)] || 0), 0);
  const total = mins.reduce((a, b) => a + b, 0);
  const max = Math.max(60, ...mins);
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const bars = days
    .map((d, i) => {
      const low = minimum && mins[i] < minimum;
      return `<div class="mo-bar"><div class="mo-bar-fill${low ? " low" : ""}" style="height:${Math.round((mins[i] / max) * 90)}px"></div><span>${weekday[new Date(`${d}T00:00:00`).getDay()]}</span></div>`;
    })
    .join("");
  const zeroDays = mins.filter((m) => m === 0).length;
  const lowDays = minimum ? mins.filter((m) => m < minimum).length : null;
  const diff = total - prevTotal;
  const slacks = activations.filter((a) => a.triggered_at.slice(0, 10) >= from && a.triggered_at.slice(0, 10) < today);
  const slackMinutes = slacks.reduce((s, a) => {
    if (!a.returned_at) return s;
    return s + Math.max(0, Math.round((new Date(a.returned_at.replace(" ", "T")) - new Date(a.triggered_at.replace(" ", "T"))) / 60000));
  }, 0);
  const pastTodos = todos.filter((t) => t.due_date && t.due_date >= from && t.due_date < today);
  const missed = pastTodos.filter((t) => !t.done && !t.skipped).length;
  const skipped = pastTodos.filter((t) => t.skipped).length;
  const fmt = (m) => (m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`);
  const rows = [
    ["Studied (7 days)", `${fmt(total)} (${diff >= 0 ? "+" : "-"}${fmt(Math.abs(diff))} vs the week before)`],
    ["Days under your minimum", lowDays === null ? "-" : `${lowDays} of 7${zeroDays ? ` (${zeroDays} with zero)` : ""}`],
    ["Slacking logs", `${slacks.length}${slackMinutes ? ` (${fmt(slackMinutes)} away)` : ""}`],
    ["ToDos missed / skipped", `${missed} / ${skipped}`],
  ];
  return (
    `<div class="mo-bars">${bars}</div>` +
    `<ul class="mo-stats">${rows.map(([k, v]) => `<li><span>${escapeHtml(k)}</span><strong>${escapeHtml(v)}</strong></li>`).join("")}</ul>`
  );
}

document.getElementById("morning-overview-ok").addEventListener("click", () => {
  document.getElementById("morning-overview-panel").classList.add("hidden");
  document.getElementById("morning-overview-backdrop").classList.add("hidden");
});

async function wakeUp() {
  if (!sleepActiveLog || sleepLockedOnThisDevice()) return;
  const activeLog = sleepActiveLog;
  setSleepActive(null); // 楽観的に即座に「起床済み」表示へ
  try {
    const wake_at = nowLocalTimestamp();
    await api(`/api/sleep-logs/${activeLog.id}`, {
      method: "PUT",
      body: JSON.stringify({ wake_at }),
    });
    markWakeLoggedToday();
    openWakeMoodPanel({ id: activeLog.id, bedtime_at: activeLog.bedtime_at, wake_at });
  } catch (err) {
    showToast("Couldn't log wake-up. Try again.");
  } finally {
    loadSleepActive(); // 成功・失敗いずれも正本で確定(失敗時はここでまだ就寝中に戻る)
    loadSleepPanel();
  }
}

async function loadSleepPanel() {
  // 30晩ぶんのグラフを描くため、昼寝などで1晩に2件ある分も見込んで多めに取る。
  // 数字(平均など)は昼寝・押し忘れを外す必要があり、記録の種類(kind)を見ながら手元で計算する
  const renderLogs = (logs) => {
    const nights = sleepNightsInRange(logs);
    renderSleepStats(logs, nights);
    renderSleepChart(nights);
    renderSleepLogList(logs.slice(0, 30));
  };
  await Promise.all([
    apiCached("/api/sleep-logs?limit=60", renderLogs),
    apiCached("/api/settings", (settings) => {
      if (settings?.sleep_lock_until) {
        document.getElementById("sleep-lock-until-input").value = settings.sleep_lock_until;
      }
    }),
  ]);
}

document.getElementById("sleep-add-toggle")?.addEventListener("click", () => {
  const form = document.getElementById("sleep-add-form");
  if (!form) return;
  const opening = form.classList.toggle("hidden") === false;
  if (opening) {
    const now = new Date();
    const bed = new Date(now.getTime() - 7.5 * 3600000);
    document.getElementById("sleep-add-bedtime").value = toDatetimeLocalValue(toLocalTimestamp(bed));
    document.getElementById("sleep-add-wake").value = toDatetimeLocalValue(toLocalTimestamp(now));
  }
});

guardedSubmit(document.getElementById("sleep-add-form"), async () => {
  const bedVal = document.getElementById("sleep-add-bedtime").value;
  const wakeVal = document.getElementById("sleep-add-wake").value;
  const bedtime_at = fromDatetimeLocalValue(bedVal);
  const wake_at = fromDatetimeLocalValue(wakeVal);
  if (!bedtime_at || !wake_at) return;
  if (wake_at <= bedtime_at) {
    showToast("Wake time must be after bedtime");
    return;
  }
  try {
    await api("/api/sleep-logs", { method: "POST", body: JSON.stringify({ bedtime_at, wake_at }) });
    document.getElementById("sleep-add-form").classList.add("hidden");
    showToast("Added sleep log");
    loadSleepActive();
    loadSleepPanel();
  } catch (err) {
    showToast("Couldn't save sleep log. Try again.");
  }
});

guardedSubmit(document.getElementById("sleep-lock-form"), async () => {
  const value = document.getElementById("sleep-lock-until-input").value;
  try {
    await api("/api/settings", { method: "PUT", body: JSON.stringify({ sleep_lock_until: value }) });
    showToast(`Phone lock ends at ${value}`);
  } catch (err) {
    showToast("Couldn't save unlock time. Try again.");
  }
});

// ---------- sleep chart (2026-10-02) ----------
// 1晩を1本の縦棒にし、寝た時刻〜起きた時刻を塗る(縦軸は21時〜翌12時)。
// 記録の種類はサーバーのsleep_kind()が決める: main(夜の睡眠) / nap(昼寝、3時間未満で9〜21時に寝た) /
// flag(14時間超、起きたの押し忘れ?)。napとflagは平均から外す。
// 時刻はタイムゾーンを持たない文字列なので、Dateに通さず日付と時刻の数字だけで計算する。

const SLEEP_AXIS_START_MIN = 21 * 60; // 縦軸の一番上 = 21:00
const SLEEP_AXIS_SPAN_MIN = 15 * 60; // 21:00〜翌12:00

function daysBetweenDates(a, b) {
  const [ay, am, ad] = a.split("-").map(Number);
  const [by, bm, bd] = b.split("-").map(Number);
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86400000);
}

// 寝た時刻が正午より前なら前日の夜として数える(02:56に寝た → 前日の夜)
function sleepNightOf(bedtimeAt) {
  const date = bedtimeAt.slice(0, 10);
  return parseInt(bedtimeAt.slice(11, 13), 10) < 12 ? addDaysToDate(date, -1) : date;
}

// その夜の21:00から何分後か(21:00より前なら負の数)
function minutesFromNightStart(ts, night) {
  const clock = parseInt(ts.slice(11, 13), 10) * 60 + parseInt(ts.slice(14, 16), 10);
  return daysBetweenDates(night, ts.slice(0, 10)) * 1440 + clock - SLEEP_AXIS_START_MIN;
}

function formatClockMinutes(m) {
  const v = ((Math.round(m) % 1440) + 1440) % 1440;
  return `${String(Math.floor(v / 60)).padStart(2, "0")}:${String(v % 60).padStart(2, "0")}`;
}

function formatShortDuration(minutes) {
  const m = Math.round(minutes);
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}`;
}

// 直近30晩(昨夜まで)について、夜ごとの記録をまとめる
function sleepNightsInRange(logs) {
  const today = todayStr();
  const nights = [];
  for (let i = 30; i >= 1; i--) nights.push({ night: addDaysToDate(today, -i), records: [] });
  const byNight = Object.fromEntries(nights.map((n) => [n.night, n]));
  logs.forEach((l) => {
    if (!l.wake_at || !l.kind) return;
    const night = sleepNightOf(l.bedtime_at);
    if (!byNight[night]) return;
    const start = minutesFromNightStart(l.bedtime_at, night);
    const end = minutesFromNightStart(l.wake_at, night);
    byNight[night].records.push({ ...l, start, end, minutes: end - start });
  });
  return nights;
}

function renderSleepStats(logs, nights) {
  const lastMain = logs.find((l) => l.kind === "main");
  document.getElementById("sleep-stat-last-night").textContent = lastMain
    ? formatShortDuration(sleepDurationMinutes(lastMain.bedtime_at, lastMain.wake_at))
    : "-";
  const mains = nights.flatMap((n) => n.records.filter((r) => r.kind === "main"));
  const avg = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  document.getElementById("sleep-stat-avg").textContent = mains.length ? formatShortDuration(avg(mains.map((r) => r.minutes))) : "-";
  document.getElementById("sleep-stat-bedtime").textContent = mains.length
    ? formatClockMinutes(avg(mains.map((r) => r.start)) + SLEEP_AXIS_START_MIN)
    : "-";
  // 押し忘れ(flag)も「寝る記録はつけた夜」なので記録率には数える
  const logged = nights.filter((n) => n.records.some((r) => r.kind !== "nap")).length;
  document.getElementById("sleep-stat-logged").textContent = `${logged}/${nights.length}`;
}

function renderSleepChart(nights) {
  const container = document.getElementById("sleep-chart");
  const W = 320;
  const H = 210;
  const L = 30;
  const R = 4;
  const T = 8;
  const B = 30;
  const plotH = H - T - B;
  const col = (W - L - R) / nights.length;
  const barW = col * 0.62;
  const yOf = (m) => T + (Math.max(0, Math.min(SLEEP_AXIS_SPAN_MIN, m)) / SLEEP_AXIS_SPAN_MIN) * plotH;

  let svg = "";
  [21, 0, 3, 6, 9, 12].forEach((h, i) => {
    const y = yOf(i * 180);
    svg += `<line x1="${L}" x2="${W - R}" y1="${y}" y2="${y}" stroke="var(--border)" stroke-width="0.6"></line>`;
    svg += `<text x="${L - 4}" y="${y + 2.5}" font-size="7.5" fill="var(--text-muted)" text-anchor="end">${String(h).padStart(2, "0")}:00</text>`;
  });

  nights.forEach((n, i) => {
    const cx = L + col * i + col / 2;
    const hasNight = n.records.some((r) => r.kind !== "nap");
    if (!hasNight) {
      svg += `<rect x="${cx - barW / 2}" y="${T}" width="${barW}" height="${plotH}" rx="2" fill="var(--sleep-none)"></rect>`;
    }
    n.records.forEach((r) => {
      if (r.kind === "nap") {
        svg += `<circle cx="${cx}" cy="${T + plotH + 8}" r="2.8" fill="var(--nap)"></circle>`;
        return;
      }
      const y1 = yOf(r.start);
      const y2 = yOf(r.end);
      const fill = r.kind === "flag" ? "var(--neutral-flag)" : "var(--accent)";
      svg += `<rect x="${cx - barW / 2}" y="${y1}" width="${barW}" height="${Math.max(2, y2 - y1)}" rx="2" fill="${fill}"></rect>`;
      // 21時より前に寝た分は上で切れているので▲で知らせる
      if (r.start < 0) svg += `<path d="M${cx - 2.5},${T + 4} L${cx},${T + 0.5} L${cx + 2.5},${T + 4}" fill="var(--text)"></path>`;
      if (r.kind === "flag") {
        svg += `<text x="${cx}" y="${Math.min(y2 + 9, T + plotH - 1)}" font-size="8" font-weight="700" fill="var(--text)" text-anchor="middle">?</text>`;
      }
    });
    if (i % 5 === 4) {
      const [, m, d] = n.night.split("-").map(Number);
      svg += `<text x="${cx}" y="${H - 3}" font-size="7.5" fill="var(--text-muted)" text-anchor="middle">${m}/${d}</text>`;
    }
  });

  const mains = nights.flatMap((n) => n.records.filter((r) => r.kind === "main"));
  if (mains.length) {
    const avg = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
    [avg(mains.map((r) => r.start)), avg(mains.map((r) => r.end))].forEach((m) => {
      svg += `<line x1="${L}" x2="${W - R}" y1="${yOf(m)}" y2="${yOf(m)}" stroke="var(--text)" stroke-opacity="0.5" stroke-width="0.8" stroke-dasharray="3,3"></line>`;
    });
  }
  svg += `<text x="${L - 4}" y="${T + plotH + 10.5}" font-size="7" fill="var(--nap)" text-anchor="end">nap</text>`;
  // タップ判定用の透明な列は最後に重ねる(点線などの下に隠れないように)
  nights.forEach((n, i) => {
    svg += `<rect class="sleep-hit" data-i="${i}" x="${L + col * i}" y="${T}" width="${col}" height="${plotH + 14}" fill="transparent"></rect>`;
  });

  container.innerHTML = `<svg viewBox="0 0 ${W} ${H}" class="study-svg-chart sleep-svg-chart">${svg}</svg>`;
  container.querySelectorAll(".sleep-hit").forEach((hit) => {
    hit.addEventListener("click", () => {
      const n = nights[parseInt(hit.dataset.i, 10)];
      const [, m, d] = n.night.split("-").map(Number);
      const detail = document.getElementById("sleep-chart-detail");
      if (n.records.length === 0) {
        detail.textContent = `Night of ${m}/${d}: no record`;
        return;
      }
      const label = { main: "", nap: " · nap", flag: " · forgot to tap?" };
      const parts = n.records.map(
        (r) => `${r.bedtime_at.slice(11, 16)} → ${r.wake_at.slice(11, 16)} (${formatShortDuration(r.minutes)})${label[r.kind]}`
      );
      detail.textContent = `Night of ${m}/${d}: ${parts.join(" / ")}`;
    });
  });
}

function renderSleepLogList(logs) {
  const list = document.getElementById("sleep-log-list");
  list.innerHTML = "";
  updateSleepLogHeader(logs.length);
  if (logs.length === 0) {
    list.innerHTML = "<li>No records</li>";
    return;
  }
  logs.forEach((l) => {
    const li = document.createElement("li");
    const minutes = sleepDurationMinutes(l.bedtime_at, l.wake_at);
    const durationLabel = minutes != null ? ` (${formatLogDuration(minutes)})` : " (sleeping)";
    li.innerHTML = `
      <span class="log-info">
        <span>${formatLoggedAt(l.bedtime_at)} → ${l.wake_at ? formatLoggedAt(l.wake_at) : "..."}${durationLabel}</span>
      </span>
      <button class="edit-btn icon-btn" title="Edit">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor"
             stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/>
        </svg>
      </button>
      <button class="delete-btn" title="Delete">×</button>
      <div class="sleep-edit-row hidden">
        <input type="datetime-local" class="sleep-edit-bedtime" value="${toDatetimeLocalValue(l.bedtime_at)}">
        <input type="datetime-local" class="sleep-edit-wake" value="${toDatetimeLocalValue(l.wake_at)}">
        <button type="button" class="quick-date-btn sleep-edit-save">Save</button>
      </div>
    `;
    // 寝ている最中の記録は、起床時刻を入れたり消したりするとロックが外れるのでスマホでは触らせない
    if (!l.wake_at && sleepLockedOnThisDevice()) {
      li.querySelector(".edit-btn").remove();
      li.querySelector(".delete-btn").remove();
      list.appendChild(li);
      return;
    }
    li.querySelector(".edit-btn").addEventListener("click", () => {
      li.querySelector(".sleep-edit-row").classList.toggle("hidden");
    });
    li.querySelector(".sleep-edit-save").addEventListener("click", async () => {
      const bedtimeVal = li.querySelector(".sleep-edit-bedtime").value;
      const wakeVal = li.querySelector(".sleep-edit-wake").value;
      li.querySelector(".sleep-edit-row").classList.add("hidden");
      try {
        await api(`/api/sleep-logs/${l.id}`, {
          method: "PUT",
          body: JSON.stringify({
            bedtime_at: fromDatetimeLocalValue(bedtimeVal),
            wake_at: fromDatetimeLocalValue(wakeVal),
          }),
        });
        loadSleepActive();
        loadSleepPanel();
      } catch (err) {
        li.querySelector(".sleep-edit-row").classList.remove("hidden");
        showToast("Couldn't save. Check your connection and try again.");
      }
    });
    li.querySelector(".delete-btn").addEventListener("click", () => {
      undoableDelete("Deleted sleep log", {
        apply: () => li.remove(),
        revert: () => loadSleepPanel(),
        commit: async () => {
          await api(`/api/sleep-logs/${l.id}`, { method: "DELETE" });
          loadSleepActive();
          loadSleepPanel();
        },
      });
    });
    list.appendChild(li);
  });
}

const bedtimePanel = document.getElementById("bedtime-panel");
const bedtimeBackdrop = document.getElementById("bedtime-backdrop");

function closeBedtimePanel() {
  bedtimePanel.classList.add("hidden");
  bedtimeBackdrop.classList.add("hidden");
}

document.getElementById("bedtime-close").addEventListener("click", closeBedtimePanel);
bedtimeBackdrop.addEventListener("click", closeBedtimePanel);

function toggleBedtimeCarryoverEmpty() {
  const list = document.getElementById("bedtime-carryover-list");
  document.getElementById("bedtime-carryover-empty").classList.toggle("hidden", list.children.length > 0);
}

async function renderBedtimeCarryoverList() {
  const todos = await api("/api/todos?recent_days=7");
  const today = todayStr();
  const carryover = todos.filter((t) => !t.done && !t.skipped && t.due_date === today);
  const list = document.getElementById("bedtime-carryover-list");
  list.innerHTML = "";
  carryover.forEach((t) => {
    const li = document.createElement("li");
    li.innerHTML = `
      <span class="log-info"><span>${escapeHtml(t.title)}</span></span>
      <div class="bedtime-actions">
        <button type="button" class="reschedule-btn" data-action="tomorrow">To tomorrow</button>
        <button type="button" class="reschedule-btn" data-action="keep">Keep as is</button>
        <button type="button" class="reschedule-btn danger-text" data-action="delete">Delete</button>
      </div>
    `;
    li.querySelector('[data-action="tomorrow"]').addEventListener("click", async () => {
      li.remove();
      toggleBedtimeCarryoverEmpty();
      const nextDue = addDaysToDate(t.due_date, 1);
      syncTodoInCaches(t.id, { due_date: nextDue });
      try {
        await api(`/api/todos/${t.id}/due`, {
          method: "PUT",
          body: JSON.stringify({ due_date: nextDue, due_time: t.due_time || null }),
        });
        afterTodoMutation({ refreshCalendar: true });
      } catch (err) {
        syncTodoInCaches(t.id, { due_date: t.due_date });
        list.appendChild(li);
        toggleBedtimeCarryoverEmpty();
        showToast(`Couldn't update "${t.title}". Try again.`);
      }
    });
    li.querySelector('[data-action="keep"]').addEventListener("click", () => {
      li.remove();
      toggleBedtimeCarryoverEmpty();
    });
    li.querySelector('[data-action="delete"]').addEventListener("click", () => {
      li.remove();
      toggleBedtimeCarryoverEmpty();
      deleteTodo(t);
    });
    list.appendChild(li);
  });
  toggleBedtimeCarryoverEmpty();
}

async function openBedtimePanel() {
  bedtimePanel.classList.remove("hidden");
  bedtimeBackdrop.classList.remove("hidden");
  document.getElementById("bedtime-step1").classList.remove("hidden");
  document.getElementById("bedtime-step-mood").classList.add("hidden");
  document.getElementById("bedtime-step-sabori").classList.add("hidden");
  document.getElementById("bedtime-sabori-note").value = "";
  document.getElementById("bedtime-sabori-list").innerHTML = "";
  bedtimePicker.reset();
  await renderBedtimeCarryoverList();
}

// 寝る前は「今日1日の振り返り」(kind=day)。グラフの点はこれが優先される(2026-10-03)
const bedtimePicker = createMoodPicker(document.getElementById("bedtime-mood-picker"), {
  kind: "day",
  onChange: applyLocalMoodEntry,
});

document.getElementById("bedtime-step1-next").addEventListener("click", () => {
  document.getElementById("bedtime-step1").classList.add("hidden");
  bedtimePicker.reset();
  document.getElementById("bedtime-step-mood").classList.remove("hidden");
});

// 数字・ボタンは押した瞬間に保存済みなので、Nextは進むだけ
document.getElementById("bedtime-mood-next").addEventListener("click", () => {
  document.getElementById("bedtime-step-mood").classList.add("hidden");
  document.getElementById("bedtime-step-sabori").classList.remove("hidden");
});

guardedSubmit(document.getElementById("bedtime-sabori-form"), async (e) => {
  const input = document.getElementById("bedtime-sabori-note");
  const note = input.value.trim();
  if (!note) return;
  input.value = "";
  const li = document.createElement("li");
  li.innerHTML = `<span class="log-info"><span>${escapeHtml(note)}</span></span>`;
  document.getElementById("bedtime-sabori-list").appendChild(li);
  try {
    const at = nowLocalTimestamp();
    // 「開始〜終了を同時指定」する専用APIは作らず、既存の発動ログAPIをその場で
    // trigger→returnと連続で叩くことで代用している(トークンとエンドポイントの節約)。
    const { id } = await api("/api/activation-logs", {
      method: "POST",
      body: JSON.stringify({ triggered_at: at, note }),
    });
    await api(`/api/activation-logs/${id}/return`, {
      method: "PUT",
      body: JSON.stringify({ returned_at: at }),
    });
    refreshActivation();
  } catch (err) {
    li.remove();
    showToast("Couldn't save record. Try again.");
  }
});

// サボりの振り返りが最後の段階(2026-10-03に「Tomorrow's tasks」を廃止)
document.getElementById("bedtime-sabori-next").addEventListener("click", closeBedtimePanel);

async function goToBed() {
  if (sleepActiveLog) return;
  const bedtime_at = nowLocalTimestamp();
  const log = { id: null, bedtime_at }; // idはPOST応答で入る
  setSleepActive(log);
  openBedtimePanel();
  try {
    const { id } = await api("/api/sleep-logs", { method: "POST", body: JSON.stringify({ bedtime_at }) });
    log.id = id;
    if (sleepActiveLog === log) cacheSleepActive(); // ここで閉じても次に開いた時に帯が出るよう、すぐ保存
    loadSleepActive().catch(() => {});
    loadSleepPanel();
  } catch (err) {
    if (sleepActiveLog === log) setSleepActive(null);
    showToast("Couldn't log bedtime. Try again.");
  }
}

guardedClick(document.getElementById("sleep-now-wake-btn"), wakeUp);

// 起床時の気分(kind=wake)。押した瞬間に保存し、Doneは睡眠時刻の直しだけを保存する
// (朝のパネルは閉じると起床の記録が保存されないことがあるので、最低ラインの▶はここでは出さない)
const wakePicker = createMoodPicker(document.getElementById("wake-mood-picker"), {
  kind: "wake",
  minimumButton: false,
  onChange: applyLocalMoodEntry,
});

document.getElementById("wake-mood-close").addEventListener("click", dismissWakeMoodPanel);
document.getElementById("wake-mood-backdrop").addEventListener("click", dismissWakeMoodPanel);

function toLocalTimestamp(d) {
  return `${formatLocalDate(d)} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:00`;
}

// 寝ている状態のまま開いた朝(pending)と、記録がない夜の穴埋め(backfill)の保存
async function saveMorningSleep(mode, log, correctedWake, bed) {
  const wake_at = correctedWake ? toLocalTimestamp(correctedWake) : nowLocalTimestamp();
  if (mode === "pending") {
    setSleepActive(null);
    try {
      await api(`/api/sleep-logs/${log.id}`, { method: "PUT", body: JSON.stringify({ wake_at }) });
      markWakeLoggedToday();
    } catch (err) {
      showToast("Couldn't log wake-up. Try again.");
    } finally {
      loadSleepActive();
      loadSleepPanel();
    }
  } else if (mode === "backfill" && bed) {
    try {
      // 就寝と起床を1回で送る。2回に分けると、2回目が失敗した時に起床なしのログが残り、
      // 「I'm up」の帯が消えなくなる(2026-11-09)
      await api("/api/sleep-logs", { method: "POST", body: JSON.stringify({ bedtime_at: toLocalTimestamp(bed), wake_at }) });
      markWakeLoggedToday();
    } catch (err) {
      showToast("Couldn't save sleep log. You can add it in Sleep › History.");
    } finally {
      loadSleepActive();
      loadSleepPanel();
    }
  }
}

document.getElementById("wake-mood-save").addEventListener("click", async () => {
  const log = wakePanelLog;
  const mode = wakePanelMode;
  const correctedWake = wakeTimeFromInput();
  const bed = wakePanelBedtime();
  closeWakeMoodPanel();
  if (mode !== "recorded") {
    await saveMorningSleep(mode, log, correctedWake, bed);
    morningGateActive = false;
    // 起床の保存で「寝ている」状態が解けたあとに、朝の概況を出す
    maybeShowMorningOverview().catch((err) => console.error("morning overview failed:", err));
  } else if (log && correctedWake) {
    const corrected = toLocalTimestamp(correctedWake);
    if (corrected.slice(0, 16) !== log.wake_at.slice(0, 16)) {
      try {
        await api(`/api/sleep-logs/${log.id}`, { method: "PUT", body: JSON.stringify({ wake_at: corrected }) });
        loadSleepPanel();
      } catch (err) {
        showToast("Couldn't update wake time. You can fix it in Sleep › History.");
      }
    }
  }
});

// ---------- calendar (events) ----------

function populateEventCategorySelect(cats) {
  ["event-category", "event-detail-category"].forEach((id) => {
    const select = document.getElementById(id);
    const previous = select.value;
    select.innerHTML =
      `<option value="">Category: None</option>` +
      cats.map((c) => `<option value="${escapeHtml(c.name)}">${escapeHtml(c.name)}</option>`).join("");
    if (cats.some((c) => c.name === previous)) select.value = previous;
    renderCategoryChips(id);
  });
}

// カテゴリを色の丸つきのチップで選ぶ(2026-11-05)。選ぶとカテゴリの色が自動で付くので、色の対応を覚えなくてよい。
// 元のselectは値の入れ物として残し、チップを押すとそのselectの値を変える
function renderCategoryChips(selectId) {
  const select = document.getElementById(selectId);
  const box = document.getElementById(`${selectId}-chips`);
  if (!select || !box) return;
  const items = [{ name: "", label: "None", color: "var(--border)" }, ...allCategories.map((c) => ({ name: c.name, label: c.name, color: colorFor(c.name) }))];
  box.innerHTML = items
    .map(
      (it) =>
        `<button type="button" class="cat-chip${select.value === it.name ? " active" : ""}" data-name="${escapeHtml(it.name)}"><i style="background:${it.color}"></i>${escapeHtml(it.label)}</button>`,
    )
    .join("");
  box.querySelectorAll(".cat-chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      select.value = btn.dataset.name;
      select.dispatchEvent(new Event("change"));
    });
  });
}

["event-category", "event-detail-category"].forEach((id) => {
  document.getElementById(id).addEventListener("change", () => {
    renderCategoryChips(id);
    refreshColorSwatches(id === "event-category" ? "event" : "detail");
  });
});

// この予定だけの色(上書き)。先頭の「Auto」はカテゴリの色に従う(上書きなし)
const eventColorOverride = { event: null, detail: null };

function refreshColorSwatches(which) {
  const box = document.getElementById(which === "event" ? "event-color-swatches" : "event-detail-color-swatches");
  const catSelect = document.getElementById(which === "event" ? "event-category" : "event-detail-category");
  if (!box) return;
  const current = eventColorOverride[which];
  const autoColor = colorFor(catSelect.value);
  box.innerHTML =
    `<button type="button" class="color-swatch-auto${current ? "" : " active"}" data-color="">Auto <i class="color-swatch" style="background:${autoColor};width:12px;height:12px;vertical-align:-1px"></i></button>` +
    CATEGORY_COLOR_PALETTE.map(
      (c) => `<button type="button" class="color-swatch${current === c ? " active" : ""}" data-color="${c}" style="background:${c}" aria-label="${c}"></button>`,
    ).join("");
  box.querySelectorAll("button").forEach((btn) => {
    btn.addEventListener("click", () => {
      eventColorOverride[which] = btn.dataset.color || null;
      refreshColorSwatches(which);
    });
  });
}

let calYear, calMonth; // calMonth is 1-based
let calViewMode = "month"; // "month" | "week"
let calWeekStart = null; // ISO date (Sunday、日曜始まり), used when calViewMode === "week"
// カレンダーを開いた瞬間に「今日の予定」が見えるよう、常に今日をデフォルト選択にしておく。
let selectedCalDate = todayStr();
let calEventsCache = [];
let lastKnownToday = todayStr();

// PWAはタブを閉じない限りバックグラウンドでもプロセスが生き続けるため、日付を跨いで前面に
// 戻ってきても「今日」に依存した表示(進捗バナー・カレンダーの今日ハイライト等)が古いまま
// 固定されてしまう(2026-09-21、日付跨ぎバグの一因として発覚)。定期的 + フォアグラウンド
// 復帰のたびにブラウザ側の日付が変わっていないか確認し、変わっていれば今日依存の表示だけ
// 再読み込みする。カレンダーが既に「今日」以外を表示中(ユーザーが手動でナビゲート済み)の
// 場合は選択日を勝手に動かさない。
async function refreshIfDayChanged() {
  const nowToday = todayStr();
  if (nowToday === lastKnownToday) return;
  const wasShowingToday = selectedCalDate === lastKnownToday;
  lastKnownToday = nowToday;
  if (wasShowingToday) {
    const now = new Date();
    selectedCalDate = nowToday;
    calYear = now.getFullYear();
    calMonth = now.getMonth() + 1;
    if (calViewMode === "week") calWeekStart = calWeekStartOf(nowToday);
  }
  loadGoalProgress();
  loadTodos();
  loadTodoStats();
  if (typeof loadCalendar === "function") loadCalendar();
}
setInterval(refreshIfDayChanged, 60000);
let calTodosCache = [];
// 日付 → { minutes, min_reached }。マス目の✓と日付パネルの「Studied N min」に使う
let calStudyTotalsCache = new Map();
// 月("YYYY-M")ごとの予定・記録マークの手持ちデータ。上のcalXxxCache(描画用)は、今表示している
// 期間に必要な月の分だけをここから組み立て直したもの(rebuildCalCaches)。以前は描画用キャッシュが
// 「最後に取った月」の分しか持たず、週表示が月をまたぐ(例: 9/28〜10/4)と取得完了まで画面が
// 切り替わらなかった(2026-09-28)。月単位で持つことで、手持ちの分は即描画→足りない分は後から埋める。
const calMonthData = new Map();
// 同じ月への取得が重なった時に、後から返ってきた古い方の結果で上書きしないための通し番号
const calMonthFetchSeq = new Map();
let calTodosFetchSeq = 0;
const CAL_HOUR_HEIGHT = 52; // px per hour in the week time grid

function timeToMinutes(t) {
  const [h, m] = t.split(":").map(Number);
  return h * 60 + m;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function isoDate(y, m, d) {
  return `${y}-${pad2(m)}-${pad2(d)}`;
}

function daysInMonth(y, m) {
  return new Date(y, m, 0).getDate(); // m (1-based) as monthIndex gives last day of month m
}

function addDaysToDate(dateStr, delta) {
  const d = new Date(dateStr + "T00:00:00");
  d.setDate(d.getDate() + delta);
  return formatLocalDate(d);
}

// カレンダーの週の頭(日曜始まり、2026-11-05に月曜始まりから変更。Study等の週集計は月曜始まりのまま)
function calWeekStartOf(dateStr) {
  const d = new Date(dateStr + "T00:00:00");
  return addDaysToDate(dateStr, -d.getDay());
}

const CAL_WEEKDAY_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const CAL_MONTH_EN = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

const CAL_MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatCalDetailTitle(dateStr) {
  const d = new Date(dateStr + "T00:00:00");
  const label = `${CAL_WEEKDAY_EN[d.getDay()]}, ${CAL_MONTH_SHORT[d.getMonth()]} ${d.getDate()}`;
  return dateStr === todayStr() ? `${label} · Today` : label;
}

// 2026-10-02に4本→2本にした(マス目の勉強・サボりの点をやめ、日ごとの勉強時間を1本で取る)
function calMonthPaths(key) {
  const [y, m] = key.split("-").map(Number);
  return [`/api/events?year=${y}&month=${m}`, `/api/study-logs/day-totals?year=${y}&month=${m}`];
}

// 端末のIndexedDBに前回分が残っていれば、まだ手持ちが無い月にだけ入れる(サーバーの結果は上書きしない)
async function hydrateCalMonthFromCache(key) {
  if (calMonthData.has(key)) return false;
  const [events, studyTotals] = await Promise.all(calMonthPaths(key).map(cacheGet));
  if (events === undefined || calMonthData.has(key)) return false;
  calMonthData.set(key, { events, studyTotals: studyTotals || [] });
  return true;
}

async function fetchCalMonth(key) {
  const seq = (calMonthFetchSeq.get(key) || 0) + 1;
  calMonthFetchSeq.set(key, seq);
  const [events, studyTotals] = await Promise.all(calMonthPaths(key).map((p) => api(p)));
  if (calMonthFetchSeq.get(key) !== seq) return;
  calMonthData.set(key, { events, studyTotals });
}

// 期限つきのToDoは完了・スキップ済みも含めて全部持つ(日付パネルにはその日のものを全部出す)。
// マス目に出すのは「Show on calendar」がONで、スキップしていないものだけ(calGridTodos)
async function fetchCalTodos() {
  const seq = ++calTodosFetchSeq;
  const todos = await api("/api/todos?recent_days=60");
  if (seq !== calTodosFetchSeq) return;
  calTodosCache = todos.filter((t) => t.due_date);
}

// ToDoを足した・完了した後に、カレンダーのToDoだけ取り直して描き直す(繰り返しの次の回もここで載る)
function refreshCalTodos() {
  fetchCalTodos()
    .then(() => renderCalendarView())
    .catch((err) => console.error("calendar todos refresh failed:", err));
}

function calGridTodos(dateStr) {
  return calTodosCache.filter((t) => t.due_date === dateStr && !t.skipped && showsOnCalendar(t));
}

// ×で消した直後〜削除が確定するまで(Undoの5秒+通信)の予定。この間に別の理由で再描画されても
// 手持ちのデータから予定が復活しないよう、描画用の一覧から外しておく(2026-09-28)
const pendingEventDeleteIds = new Set();

function rebuildCalCaches() {
  const parts = [...neededCalMonthKeys()].map((k) => calMonthData.get(k)).filter(Boolean);
  calEventsCache = parts.flatMap((p) => p.events).filter((e) => !pendingEventDeleteIds.has(e.id));
  calStudyTotalsCache = new Map(parts.flatMap((p) => p.studyTotals || []).map((r) => [r.d, r]));
}

// 予定タブは起動時にアクティブでないため後回しにされがちで、実際に開いたときに
// 空のグリッドがしばらく表示されてから埋まる、という遅さの原因になっていた。
// ToDoタブと同じく、前回取得したキャッシュから先に描画しておく(月・週どちらでも)。
async function hydrateCalendarFromCache() {
  const results = await Promise.all([...neededCalMonthKeys()].map(hydrateCalMonthFromCache));
  if (!calTodosCache.length) {
    const todos = await cacheGet("/api/todos?recent_days=60");
    if (todos && !calTodosCache.length) calTodosCache = todos.filter((t) => t.due_date);
  }
  if (!results.some(Boolean)) return false;
  try {
    updateCalMonthLabel();
    renderCalendarView();
    return true;
  } catch (err) {
    console.error("hydrate calendar failed:", err);
    return false;
  }
}

// calViewMode/calYear/calMonth/calWeekStartが指す期間を表示するために必要な月キー("YYYY-M")の集合。
// 週表示は月をまたぐと2つになる。
function neededCalMonthKeys() {
  if (calViewMode === "week") {
    const weekEnd = addDaysToDate(calWeekStart, 6);
    const startD = new Date(calWeekStart + "T00:00:00");
    const endD = new Date(weekEnd + "T00:00:00");
    return new Set([
      `${startD.getFullYear()}-${startD.getMonth() + 1}`,
      `${endD.getFullYear()}-${endD.getMonth() + 1}`,
    ]);
  }
  return new Set([`${calYear}-${calMonth}`]);
}

function updateCalMonthLabel() {
  if (calViewMode === "week") {
    const weekEnd = addDaysToDate(calWeekStart, 6);
    const startD = new Date(calWeekStart + "T00:00:00");
    const endD = new Date(weekEnd + "T00:00:00");
    // スマホ幅でもボタンを押し出さない長さにする(月は略称、今年なら年は省く)
    const year = endD.getFullYear() === new Date().getFullYear() ? "" : `, ${endD.getFullYear()}`;
    document.getElementById("cal-month-label").textContent =
      startD.getMonth() === endD.getMonth()
        ? `${CAL_MONTH_SHORT[startD.getMonth()]} ${startD.getDate()}–${endD.getDate()}${year}`
        : `${CAL_MONTH_SHORT[startD.getMonth()]} ${startD.getDate()} – ${CAL_MONTH_SHORT[endD.getMonth()]} ${endD.getDate()}${year}`;
  } else {
    document.getElementById("cal-month-label").textContent = `${CAL_MONTH_EN[calMonth - 1]} ${calYear}`;
  }
}

// グリッド/週タイムグリッドの描画+表示切り替えだけを行う(データ取得はしない)。
// 既にcalXxxCacheが必要な月をカバーしている場合はloadCalendar()を経由せずこれだけ呼べばいい。
function renderCalendarView() {
  rebuildCalCaches();
  const isWeek = calViewMode === "week";
  document.getElementById("cal-weekday-row").classList.toggle("hidden", isWeek);
  document.getElementById("cal-grid").classList.toggle("hidden", isWeek);
  document.getElementById("cal-week-view").classList.toggle("hidden", !isWeek);
  document.getElementById("cal-copy-week-btn").classList.toggle("hidden", !isWeek);

  if (isWeek) {
    renderWeekTimeGrid();
  } else {
    renderCalGrid();
  }
  renderCalDayDetail();
}

// 1. 手持ち(メモリ→無ければ端末キャッシュ)で即描画 2. サーバーから今の表示期間を取り直して再描画
// 3. 前後の期間を裏で先読み、の順。予定の追加・編集・削除の後もここを通るので、表示中の期間は毎回必ず取り直す。
// refreshTodayPanel=false は月/週の移動・切り替えなど、データを変えていない呼び出し用。
async function loadCalendar({ refreshTodayPanel = true } = {}) {
  if (refreshTodayPanel) loadTodayPanel(); // 予定の追加・編集・削除はすべてここを通るので、ToDoタブ横の「今日の予定」もここで追従させる
  updateCalMonthLabel();
  const monthKeys = [...neededCalMonthKeys()];
  if (monthKeys.some((k) => !calMonthData.has(k))) {
    await Promise.all(monthKeys.map(hydrateCalMonthFromCache));
  }
  renderCalendarView();

  await Promise.all([fetchCalTodos(), ...monthKeys.map(fetchCalMonth)]);
  renderCalendarView();
  scheduleCalPrefetch();
}

// 隣の月(週表示なら前後の週が含まれる月)を先に取っておき、←→やスワイプで移動した瞬間に描けるようにする。
// 起動直後の一斉読み込みと競合しないよう少し遅らせ、手持ちがある月は取り直さない
// (表示した時点でloadCalendarが取り直すので、ここで古くても実害はない)。
let calPrefetchTimer = null;
function scheduleCalPrefetch() {
  clearTimeout(calPrefetchTimer);
  calPrefetchTimer = setTimeout(() => {
    const keys = new Set();
    if (calViewMode === "week") {
      [addDaysToDate(calWeekStart, -7), addDaysToDate(calWeekStart, 13)].forEach((d) => {
        const dt = new Date(d + "T00:00:00");
        keys.add(`${dt.getFullYear()}-${dt.getMonth() + 1}`);
      });
    } else {
      [-1, 1].forEach((delta) => {
        const dt = new Date(calYear, calMonth - 1 + delta, 1);
        keys.add(`${dt.getFullYear()}-${dt.getMonth() + 1}`);
      });
    }
    keys.forEach((k) => {
      if (calMonthData.has(k)) return;
      fetchCalMonth(k)
        .then(() => {
          if (neededCalMonthKeys().has(k)) renderCalendarView();
        })
        .catch((err) => console.error(`calendar prefetch failed: ${k}`, err));
    });
  }, 1500);
}

// PC(md+)かどうか。styleのbreakpoint(768px)と合わせておく
const CAL_EVENT_MEDIA_QUERY = window.matchMedia("(min-width: 768px)");
// ウィンドウ幅がbreakpointをまたいだ場合に再描画(タブレット回転・ウィンドウリサイズ対応)
CAL_EVENT_MEDIA_QUERY.addEventListener("change", () => {
  if (!CAL_EVENT_MEDIA_QUERY.matches) return;
  closeCalSheet(); // PCでは日付パネルは右の列に常に出ている
});

// 1マスに並べる帯の大きさ(style.cssの.cal-band・.cal-day-headと合わせる)。スマホは文字だけ、PCは時刻つき
function calBandMetrics() {
  return CAL_EVENT_MEDIA_QUERY.matches ? { head: 30, band: 20 } : { head: 22, band: 15 };
}
const CAL_BAND_MAX = 6;

// 月グリッドを、上の操作行の下から画面の下端(スマホは下のタブバー・進行中の帯の上)までぴったり広げる。
// header/バナー等の高さは可変で固定値を引き算できないため、実際にグリッドが始まる位置を都度測る
// (CSS側はgrid-auto-rows:1frで行に均等分配)。2026-08-29はPCだけだったが、2026-10-02にスマホにも広げた。
// 要素の上端から画面下(タブバー・今やってるバーの上)までの高さ
function calAvailableHeight(el) {
  const top = el.getBoundingClientRect().top;
  if (top <= 0) return 0; // タブが非表示(display:none)でまだ測れない場合はスキップ
  const tabbarH = document.getElementById("tabbar").getBoundingClientRect().height;
  const dockH = document.getElementById("now-dock").getBoundingClientRect().height;
  return Math.floor(window.innerHeight - top - tabbarH - dockH);
}

function updateCalGridHeight() {
  const grid = document.getElementById("cal-grid");
  if (!grid) return 0;
  const available = calAvailableHeight(grid);
  if (!available) return 0;
  const height = Math.max(available, CAL_EVENT_MEDIA_QUERY.matches ? 420 : 320);
  grid.style.height = `${height}px`;
  return height;
}

// 週表示の時間グリッドも画面の下まで伸ばす(以前は高さ60%で固定だった)
function updateCalWeekHeight() {
  const box = document.getElementById("cal-week-scroll");
  if (!box) return;
  const available = calAvailableHeight(box);
  if (!available) return;
  box.style.height = `${Math.max(available, 320)}px`;
}

let calResizeTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(calResizeTimer);
  calResizeTimer = setTimeout(() => {
    if (!document.getElementById("tab-calendar").classList.contains("active")) return;
    if (calViewMode === "month") renderCalGrid();
    else updateCalWeekHeight();
  }, 100);
});

// マスに並べる中身(予定は開始時刻順→ToDo)。帯がマスに入りきらない分は「+N」にまとめる
function calCellBands(dateStr, capacity, withTime) {
  const items = [
    ...calEventsCache
      .filter((e) => e.occurrence_date === dateStr)
      // 複数日の予定を先頭に固定して、日をまたいでも同じ高さに並ぶようにする(開始日→id順)
      .sort((a, b) => {
        const am = a.end_date ? 0 : 1;
        const bm = b.end_date ? 0 : 1;
        if (am !== bm) return am - bm;
        if (am === 0) return a.date.localeCompare(b.date) || (a.id || 0) - (b.id || 0);
        return (a.start_time || "").localeCompare(b.start_time || "");
      })
      .map((e) => {
        const time = withTime && e.start_time ? `<b>${e.start_time}</b> ` : "";
        // 複数日の予定は、同じ週の前後の日とつながる側の枠を取り、つながった所では名前を繰り返さない。
        // 日曜(週の頭)・土曜(週の終わり)で一度切って、次の行でまた名前を出す
        const dow = new Date(`${dateStr}T00:00:00`).getDay();
        const joinLeft = !!e.end_date && dateStr > e.date && dow !== 0;
        const joinRight = !!e.end_date && dateStr < e.end_date && dow !== 6;
        const cls = `cal-band${joinLeft ? " join-left" : ""}${joinRight ? " join-right" : ""}`;
        const label = joinLeft ? "&nbsp;" : `${time}${escapeHtml(e.title)}`;
        return `<span class="${cls}" style="--c:${eventColor(e)}">${label}</span>`;
      }),
    ...calGridTodos(dateStr).map(
      (t) => `<span class="cal-band cal-band-todo${t.done ? " done" : ""}"><i class="cal-band-box"></i>${escapeHtml(t.title)}</span>`,
    ),
  ];
  if (items.length <= capacity) return items.join("");
  const shown = Math.max(capacity - 1, 0);
  return items.slice(0, shown).join("") + `<span class="cal-band-more">+${items.length - shown}</span>`;
}

function renderCalGrid() {
  const grid = document.getElementById("cal-grid");
  const firstOfMonth = new Date(calYear, calMonth - 1, 1);
  const firstWeekday = firstOfMonth.getDay(); // 0 = Sunday(日曜始まり)
  const totalDays = daysInMonth(calYear, calMonth);
  const prevMonthDays = daysInMonth(calMonth === 1 ? calYear - 1 : calYear, calMonth === 1 ? 12 : calMonth - 1);

  const cells = [];
  for (let i = firstWeekday - 1; i >= 0; i--) {
    cells.push({ day: prevMonthDays - i, otherMonth: true, date: null });
  }
  for (let d = 1; d <= totalDays; d++) {
    cells.push({ day: d, otherMonth: false, date: isoDate(calYear, calMonth, d) });
  }
  let nextDay = 1;
  while (cells.length % 7 !== 0) {
    cells.push({ day: nextDay++, otherMonth: true, date: null });
  }

  // マスの高さから、帯が何本入るかを決める(最大6本。2026-10-02、参考アプリに合わせて文字を小さくし本数を増やした)
  const gridHeight = updateCalGridHeight();
  const { head, band } = calBandMetrics();
  const cellHeight = gridHeight ? gridHeight / (cells.length / 7) : head + band * 3;
  const capacity = Math.min(CAL_BAND_MAX, Math.max(1, Math.floor((cellHeight - head) / band)));
  const withTime = CAL_EVENT_MEDIA_QUERY.matches;
  const today = todayStr();

  // マスの中身は色付きの帯(予定)と点線の帯(Show on calendarがONのToDo)。以前の赤・緑・灰の点は
  // 意味が画面のどこにも書かれていなかったのでやめ、最低ライン達成の✓だけ日付の横に残した(2026-10-02)
  grid.innerHTML = cells
    .map((c, i) => {
      if (c.otherMonth) {
        return `<div class="cal-day other-month"><div class="cal-day-head"><span class="cal-day-num">${c.day}</span></div></div>`;
      }
      const minReached = calStudyTotalsCache.get(c.date)?.min_reached;
      const minAchievedMark = minReached ? `<span class="cal-min-mark" title="Minimum reached">${ICONS.check}</span>` : "";
      const classes = ["cal-day"];
      const weekdayCol = i % 7;
      if (weekdayCol === 6) classes.push("sat");
      if (weekdayCol === 0) classes.push("sun");
      if (c.date === today) classes.push("today");
      if (c.date === selectedCalDate) classes.push("selected");
      return `
        <div class="${classes.join(" ")}" data-date="${c.date}">
          <div class="cal-day-head"><span class="cal-day-num">${c.day}</span>${minAchievedMark}</div>
          <div class="cal-bands">${calCellBands(c.date, capacity, withTime)}</div>
        </div>
      `;
    })
    .join("");

  grid.querySelectorAll(".cal-day[data-date]").forEach((el) => {
    el.addEventListener("click", () => selectCalDate(el.dataset.date));
  });
}

function onCalendarTabShown() {
  try {
    if (calViewMode === "month") renderCalGrid();
    else updateCalWeekHeight();
  } catch (err) {
    // 起動処理の途中(カレンダーの状態を作る前)に呼ばれた場合。後のloadCalendarで描かれる
  }
}

// 日付を選ぶ。スマホでは下から日付パネルを出す(PCは右の列に常に出ている)
function selectCalDate(dateStr) {
  selectedCalDate = dateStr;
  if (calViewMode === "week") renderWeekTimeGrid();
  else renderCalGrid();
  renderCalDayDetail();
  openCalSheet();
}

function openCalSheet() {
  if (CAL_EVENT_MEDIA_QUERY.matches) return;
  document.getElementById("cal-day-detail").classList.add("open");
  document.getElementById("cal-sheet-backdrop").classList.remove("hidden");
}

function closeCalSheet() {
  document.getElementById("cal-day-detail").classList.remove("open");
  document.getElementById("cal-sheet-backdrop").classList.add("hidden");
}

function isCalSheetOpen() {
  return document.getElementById("cal-day-detail").classList.contains("open");
}

document.getElementById("cal-sheet-backdrop").addEventListener("click", closeCalSheet);

// 下に引っぱって閉じる(つまみ・見出しのあたりから)
(() => {
  const sheet = document.getElementById("cal-day-detail");
  let startY = null;
  sheet.addEventListener("touchstart", (e) => {
    startY = sheet.scrollTop <= 0 && e.touches.length === 1 ? e.touches[0].clientY : null;
  }, { passive: true });
  sheet.addEventListener("touchend", (e) => {
    if (startY === null) return;
    if (e.changedTouches[0].clientY - startY > 60) closeCalSheet();
    startY = null;
  }, { passive: true });
})();

function layoutDayEvents(events) {
  const sorted = [...events].sort((a, b) => timeToMinutes(a.start_time) - timeToMinutes(b.start_time));
  const cols = []; // end time (minutes) of the last event placed in each column
  const placed = sorted.map((e) => {
    const start = timeToMinutes(e.start_time);
    const end = Math.max(timeToMinutes(e.end_time), start + 15);
    let col = cols.findIndex((endMin) => endMin <= start);
    if (col === -1) {
      col = cols.length;
      cols.push(end);
    } else {
      cols[col] = end;
    }
    return { ev: e, start, end, col };
  });
  const totalCols = cols.length || 1;
  return placed.map((p) => ({ ...p, totalCols }));
}

function renderWeekTimeGrid() {
  const header = document.getElementById("cal-week-header");
  const axis = document.getElementById("cal-time-axis");
  const columns = document.getElementById("cal-week-columns");
  const body = document.getElementById("cal-week-body");

  body.style.setProperty("--cal-hour-height", `${CAL_HOUR_HEIGHT}px`);
  const totalHeight = 24 * CAL_HOUR_HEIGHT;
  axis.style.height = `${totalHeight}px`;
  columns.style.height = `${totalHeight}px`;

  const today = todayStr();
  const weekdayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const days = Array.from({ length: 7 }, (_, i) => addDaysToDate(calWeekStart, i));

  header.innerHTML =
    `<div class="cal-week-header-spacer"></div>` +
    days
      .map((d, i) => {
        const classes = ["cal-week-daycol"];
        if (i === 6) classes.push("sat");
        if (i === 0) classes.push("sun");
        if (d === today) classes.push("today");
        if (d === selectedCalDate) classes.push("selected");
        const study = calStudyTotalsCache.get(d);
        const minMark = study?.min_reached ? `<span class="cal-min-mark" title="Daily minimum reached (${study.minutes} min)">${ICONS.check}</span>` : "";
        return `
          <div class="${classes.join(" ")}" data-date="${d}">
            <span class="cal-week-day-name">${weekdayNames[i]}</span>
            <span class="cal-week-day-num">${Number(d.slice(8, 10))}${minMark}</span>
          </div>
        `;
      })
      .join("");

  header.querySelectorAll(".cal-week-daycol").forEach((el) => {
    el.addEventListener("click", () => selectCalDate(el.dataset.date));
  });

  axis.innerHTML = Array.from({ length: 24 }, (_, h) => `<span class="cal-time-slot" style="top:${h * CAL_HOUR_HEIGHT}px">${pad2(h)}:00</span>`).join("");

  columns.innerHTML = days
    .map((d, i) => {
      const classes = ["cal-week-col"];
      if (d === today) classes.push("today");
      const dayEvents = calEventsCache.filter((e) => e.occurrence_date === d && e.start_time);
      const blocks = layoutDayEvents(dayEvents)
        .map(({ ev, start, end, col, totalCols }) => {
          const top = (start / 60) * CAL_HOUR_HEIGHT;
          const height = Math.max(((end - start) / 60) * CAL_HOUR_HEIGHT - 2, 16);
          const width = 100 / totalCols;
          const left = col * width;
          const color = eventColor(ev);
          return `
            <div class="cal-event-block" data-id="${ev.id}"
                 style="top:${top}px;height:${height}px;left:calc(${left}% + 2px);width:calc(${width}% - 4px);background:${color}3d;border-left-color:${color}">
              <span class="cal-event-block-title">${escapeHtml(ev.title)}</span>
              <span class="cal-event-block-time">${ev.start_time}〜${ev.end_time}</span>
            </div>
          `;
        })
        .join("");
      return `<div class="${classes.join(" ")}" data-date="${d}">${blocks}</div>`;
    })
    .join("");

  renderWeekAllDayLane(days);

  columns.querySelectorAll(".cal-event-block").forEach((el) => {
    el.addEventListener("click", () => {
      const ev = calEventsCache.find((e) => String(e.id) === el.dataset.id);
      if (ev) openEventDetail(ev);
    });
  });

  const existingNowLine = columns.querySelector(".cal-now-line");
  if (existingNowLine) existingNowLine.remove();
  if (days.includes(today)) {
    const now = new Date();
    const nowTop = ((now.getHours() * 60 + now.getMinutes()) / 60) * CAL_HOUR_HEIGHT;
    const nowLine = document.createElement("div");
    nowLine.className = "cal-now-line";
    nowLine.style.top = `${nowTop}px`;
    columns.appendChild(nowLine);
  }

  const scrollBox = document.getElementById("cal-week-scroll");
  updateCalWeekHeight();
  let scrollToMinutes;
  if (days.includes(today)) {
    scrollToMinutes = new Date().getHours() * 60;
  } else if (calEventsCache.some((e) => e.start_time)) {
    scrollToMinutes = Math.min(...calEventsCache.filter((e) => e.start_time).map((e) => timeToMinutes(e.start_time)));
  } else {
    scrollToMinutes = 8 * 60;
  }
  scrollBox.scrollTop = Math.max((scrollToMinutes / 60) * CAL_HOUR_HEIGHT - 80, 0);
}

// 終日の予定と「Show on calendar」ONのToDoは時刻の格子に置けないので、曜日ヘッダーのすぐ下に帯で並べる
function renderWeekAllDayLane(days) {
  const lane = document.getElementById("cal-week-allday");
  const byDay = days.map((d) => ({
    events: calEventsCache.filter((e) => e.occurrence_date === d && !e.start_time),
    todos: calGridTodos(d),
  }));
  if (!byDay.some((g) => g.events.length || g.todos.length)) {
    lane.classList.add("hidden");
    lane.innerHTML = "";
    return;
  }
  lane.classList.remove("hidden");
  lane.innerHTML =
    `<span class="cal-week-allday-label">All day</span>` +
    byDay
      .map(
        (g) =>
          `<div class="cal-week-allday-cell">${g.events
            .map(
              (ev) =>
                `<button type="button" class="cal-week-allday-item" data-kind="event" data-id="${ev.id}" style="--c:${eventColor(ev)}">${escapeHtml(ev.title)}</button>`,
            )
            .join("")}${g.todos
            .map(
              (t) =>
                `<button type="button" class="cal-week-allday-item cal-week-allday-todo${t.done ? " done" : ""}" data-kind="todo" data-id="${t.id}" style="--c:${colorFor(t.category)}">${escapeHtml(t.title)}</button>`,
            )
            .join("")}</div>`,
      )
      .join("");
  lane.querySelectorAll(".cal-week-allday-item").forEach((el) => {
    el.addEventListener("click", () => {
      if (el.dataset.kind === "todo") {
        const t = calTodosCache.find((x) => String(x.id) === el.dataset.id) || allTodos.find((x) => String(x.id) === el.dataset.id);
        if (t) openTodoDetail(t);
      } else {
        const ev = calEventsCache.find((e) => String(e.id) === el.dataset.id);
        if (ev) openEventDetail(ev);
      }
    });
  });
}

// カレンダーの日の一覧で↑↓選択中の行(setCalKbIndexの説明を参照)
let calKbIndex = -1;
let calKbDate = null;

function renderCalDayDetail() {
  const title = document.getElementById("cal-detail-title");
  const studyLine = document.getElementById("cal-detail-study");
  const eventList = document.getElementById("cal-event-list");
  const todoList = document.getElementById("cal-todo-list");
  if (!selectedCalDate) {
    title.textContent = "Select a date";
    studyLine.innerHTML = "";
    eventList.innerHTML = "";
    todoList.innerHTML = "";
    return;
  }
  title.textContent = formatCalDetailTitle(selectedCalDate);
  if (calKbDate !== selectedCalDate) {
    calKbDate = selectedCalDate;
    calKbIndex = -1;
  }

  // 勉強の達成状況(以前はマス目の緑の点・✓で、意味がどこにも書かれていなかった)
  const study = calStudyTotalsCache.get(selectedCalDate);
  if (study) {
    studyLine.innerHTML = `${study.min_reached ? `<span class="cal-detail-min">${ICONS.check} Minimum reached</span> · ` : ""}Studied ${study.minutes} min`;
  } else {
    studyLine.textContent = selectedCalDate <= todayStr() ? "No study logged" : "";
  }

  const dayEvents = calEventsCache
    .filter((e) => e.occurrence_date === selectedCalDate)
    .sort((a, b) => (a.start_time || "").localeCompare(b.start_time || ""));
  eventList.innerHTML = "";
  if (dayEvents.length === 0) {
    eventList.innerHTML = `<li class="cal-empty">No events</li>`;
  }
  // 削除の×はここから外し、予定を開いた中(Delete)に移した。タイトルのすぐ横にあって押し間違えやすかったため(2026-10-02)
  dayEvents.forEach((ev) => {
    const li = document.createElement("li");
    li.className = "cal-event-row clickable";
    const noteMark = ev.note ? ` ${ICONS.note}` : "";
    li.innerHTML = `
      ${ev.start_time ? `<span class="cal-event-row-time">${ev.start_time}</span>` : `<span class="cal-event-row-time allday">All day</span>`}
      <span class="cal-event-row-bar" style="background:${eventColor(ev)}"></span>
      <span class="cal-event-row-title">${escapeHtml(ev.title)}${ev.recurrence ? ` ${ICONS.repeat}` : ""}${noteMark}</span>
      <span class="cal-event-row-chevron" aria-hidden="true">›</span>
    `;
    li.addEventListener("click", () => openEventDetail(ev));
    li.calEvent = ev;
    eventList.appendChild(li);
  });

  // その日が期限のToDoは、Show on calendarの設定に関係なく全部出す
  const dayTodos = calTodosCache.filter((t) => t.due_date === selectedCalDate);
  todoList.innerHTML = "";
  if (dayTodos.length === 0) {
    todoList.innerHTML = `<li class="cal-empty">No tasks due</li>`;
  }
  dayTodos.forEach((t) => {
    const li = document.createElement("li");
    li.className = "cal-todo-row clickable";
    if (t.done) li.classList.add("done");
    if (t.skipped) li.classList.add("skipped");
    li.innerHTML = `
      <input type="checkbox" ${t.done ? "checked" : ""} ${t.id == null ? "disabled" : ""}>
      <span class="cal-todo-title">${escapeHtml(t.title)}</span>
      <span class="meta">${t.skipped ? "Skipped" : t.due_time || ""}</span>
    `;
    li.querySelector("input").addEventListener("click", (e) => {
      e.stopPropagation();
      if (isWorkoutTodo(t)) {
        e.preventDefault();
        if (t.done) showToast("Checked automatically from your Workout log");
        else openWorkoutApp();
        return;
      }
      toggleTodoDone(t);
    });
    li.addEventListener("click", () => {
      if (t.id != null) openTodoDetail(t);
    });
    li.calTodo = t;
    todoList.appendChild(li);
  });

  if (calKbIndex !== -1) setCalKbIndex(Math.min(calKbIndex, calDayRows().length - 1));
}

document.getElementById("cal-detail-add").addEventListener("click", () => {
  openEventAddPanel({ date: selectedCalDate || todayStr() });
});
document.getElementById("cal-fab").addEventListener("click", () => {
  openEventAddPanel({ date: selectedCalDate || todayStr() });
});
document.getElementById("cal-new-btn").addEventListener("click", () => {
  openEventAddPanel({ date: selectedCalDate || todayStr() });
});

// 月/週を移動した先に「今日」が含まれていればそれを選択、含まれなければ
// 表示範囲の先頭日を選択する(前後に移動しても詳細欄が空にならないように)。
function defaultCalSelection() {
  const today = todayStr();
  if (calViewMode === "week") {
    const weekEnd = addDaysToDate(calWeekStart, 6);
    return today >= calWeekStart && today <= weekEnd ? today : calWeekStart;
  }
  return today.startsWith(`${calYear}-${pad2(calMonth)}`) ? today : isoDate(calYear, calMonth, 1);
}

function calGoPrev() {
  if (calViewMode === "week") {
    calWeekStart = addDaysToDate(calWeekStart, -7);
  } else {
    calMonth -= 1;
    if (calMonth < 1) {
      calMonth = 12;
      calYear -= 1;
    }
  }
  selectedCalDate = defaultCalSelection();
  loadCalendar({ refreshTodayPanel: false });
}

function calGoNext() {
  if (calViewMode === "week") {
    calWeekStart = addDaysToDate(calWeekStart, 7);
  } else {
    calMonth += 1;
    if (calMonth > 12) {
      calMonth = 1;
      calYear += 1;
    }
  }
  selectedCalDate = defaultCalSelection();
  loadCalendar({ refreshTodayPanel: false });
}

document.getElementById("cal-prev").addEventListener("click", calGoPrev);
document.getElementById("cal-next").addEventListener("click", calGoNext);
document.getElementById("cal-today-btn").addEventListener("click", () => {
  const today = todayStr();
  const d = new Date(today + "T00:00:00");
  calYear = d.getFullYear();
  calMonth = d.getMonth() + 1;
  calWeekStart = calWeekStartOf(today);
  selectedCalDate = today;
  loadCalendar({ refreshTodayPanel: false });
});

// スワイプでの月/週送り
(() => {
  const board = document.querySelector(".cal-board");
  let touchStartX = 0;
  let touchStartY = 0;
  let swiping = false;

  board.addEventListener(
    "touchstart",
    (e) => {
      if (e.touches.length !== 1) return;
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
      swiping = true;
    },
    { passive: true }
  );

  board.addEventListener(
    "touchend",
    (e) => {
      if (!swiping) return;
      swiping = false;
      const touch = e.changedTouches[0];
      const dx = touch.clientX - touchStartX;
      const dy = touch.clientY - touchStartY;
      const SWIPE_THRESHOLD = 40;
      if (Math.abs(dx) < SWIPE_THRESHOLD || Math.abs(dx) < Math.abs(dy) * 1.5) return;
      if (dx < 0) {
        calGoNext();
      } else {
        calGoPrev();
      }
    },
    { passive: true }
  );
})();

document.querySelectorAll("#cal-view-toggle .cal-view-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const mode = btn.dataset.view;
    if (mode === calViewMode) return;
    calViewMode = mode;
    document.querySelectorAll("#cal-view-toggle .cal-view-btn").forEach((b) => b.classList.toggle("active", b === btn));
    if (calViewMode === "week") {
      calWeekStart = calWeekStartOf(selectedCalDate || todayStr());
    } else {
      const anchor = new Date(calWeekStart + "T00:00:00");
      calYear = anchor.getFullYear();
      calMonth = anchor.getMonth() + 1;
    }
    // 手持ちのデータで即座に描き替え、足りない月だけ後から埋める(loadCalendar参照)。
    // 以前は足りない月があると取得完了まで画面が切り替わらなかった(2026-09-28)。
    loadCalendar({ refreshTodayPanel: false });
  });
});

// ---------- event add form ----------

const eventAddPanel = document.getElementById("event-add-panel");
const eventAddBackdrop = document.getElementById("event-add-backdrop");

// 2026-10-02: 最初に見せるのは What / Day / Start の3つだけ。終了時刻は開始+1時間を自動で入れ、
// 手で変えたらそれ以降は追従させない。Taskに切り替えると同じ欄からToDo(Show on calendar=ON)を作る
let addKind = "event";
let eventEndTouched = false;
// 終日(2026-10-06): 開始・終了を空文字で保存する。サーバー側の列はそのままで、空=終日として扱う
let eventAllDay = false;

function setEventAllDay(on) {
  eventAllDay = on;
  const btn = document.getElementById("event-allday-btn");
  btn.classList.toggle("active", on);
  btn.setAttribute("aria-pressed", String(on));
  eventAddPanel.classList.toggle("is-allday", on);
  if (addKind !== "task") document.getElementById("event-start-label").textContent = on ? "Time" : "Start";
  updateEventTimeRequired();
  updateEventMoreSummary();
}

function updateEventTimeRequired() {
  const timed = addKind !== "task" && !eventAllDay;
  document.getElementById("event-start-time").required = timed;
  document.getElementById("event-end-time").required = timed;
}

function updateEventMoreSummary() {
  document.getElementById("event-more-summary").textContent =
    addKind === "task"
      ? "More options — category · priority · show on calendar · note"
      : eventAllDay
        ? "More options — category · repeat · note"
        : "More options — category · end time · notify · repeat · note";
}

document.getElementById("event-allday-btn").addEventListener("click", () => setEventAllDay(!eventAllDay));

function openEventAddPanel({ date = null, kind = "event" } = {}) {
  const form = document.getElementById("event-form");
  form.reset();
  setEventRecurrenceDays([]);
  document.getElementById("event-more-options").open = false;
  eventEndTouched = false;
  document.getElementById("event-date").value = date || selectedCalDate || todayStr();
  eventColorOverride.event = null;
  renderCategoryChips("event-category");
  refreshColorSwatches("event");
  setEventAllDay(false);
  setAddKind(kind);
  eventAddPanel.classList.remove("hidden");
  eventAddBackdrop.classList.remove("hidden");
  document.getElementById("event-title").focus();
}

function setAddKind(kind) {
  addKind = kind;
  const isTask = kind === "task";
  document.querySelectorAll("#add-kind-toggle .add-kind-btn").forEach((b) => b.classList.toggle("active", b.dataset.kind === kind));
  eventAddPanel.classList.toggle("is-task", isTask);
  document.getElementById("event-add-heading").textContent = isTask ? "New task" : "New event";
  document.getElementById("event-start-label").textContent = isTask ? "Time (optional)" : eventAllDay ? "Time" : "Start";
  updateEventMoreSummary();
  updateEventTimeRequired();
  const start = document.getElementById("event-start-time");
  if (isTask) {
    start.value = "";
    document.getElementById("quick-task-show-cal").checked = true; // カレンダーから作ったTaskは自動でON
  } else if (!start.value) {
    start.value = defaultEventStart();
  }
  syncEventEnd();
  renderDayChips();
}

document.querySelectorAll("#add-kind-toggle .add-kind-btn").forEach((btn) => {
  btn.addEventListener("click", () => setAddKind(btn.dataset.kind));
});

// 開始時刻の初期値: 今の次のちょうどの時刻(21:10なら22:00)。日付が先の日でも同じにする
function defaultEventStart() {
  const now = new Date();
  return `${pad2(Math.min(now.getHours() + 1, 23))}:00`;
}

function addMinutesToTime(hhmm, minutes) {
  const total = Math.min(timeToMinutes(hhmm) + minutes, 23 * 60 + 59);
  return `${pad2(Math.floor(total / 60))}:${pad2(total % 60)}`;
}

function syncEventEnd() {
  const start = document.getElementById("event-start-time").value;
  const end = document.getElementById("event-end-time");
  const hint = document.getElementById("event-end-hint");
  if (addKind === "task" || !start) {
    hint.textContent = "";
    return;
  }
  if (!eventEndTouched) end.value = addMinutesToTime(start, 60);
  hint.textContent = eventEndTouched ? `→ ends ${end.value}` : `→ ends ${end.value} (auto, +1h)`;
}

document.getElementById("event-start-time").addEventListener("input", syncEventEnd);
document.getElementById("event-end-time").addEventListener("input", () => {
  eventEndTouched = true;
  syncEventEnd();
});

function formatDayChip(dateStr, today) {
  const d = new Date(dateStr + "T00:00:00");
  const base = `${CAL_WEEKDAY_EN[d.getDay()]} ${d.getDate()}`;
  if (dateStr === today) return `${base} (Today)`;
  const near = dateStr > today && dateStr <= addDaysToDate(today, 2);
  return near ? base : `${CAL_WEEKDAY_EN[d.getDay()]}, ${CAL_MONTH_SHORT[d.getMonth()]} ${d.getDate()}`;
}

// 「今日・明日・明後日・Other…」。カレンダーで選んでいた日がその3日以外なら、先頭にその日を足して選んでおく
function renderDayChips() {
  const today = todayStr();
  const dateInput = document.getElementById("event-date");
  const current = dateInput.value || today;
  const near = [today, addDaysToDate(today, 1), addDaysToDate(today, 2)];
  const days = near.includes(current) ? near : [current, ...near];
  const box = document.getElementById("event-day-chips");
  box.innerHTML =
    days
      .map((d) => `<button type="button" class="day-chip${d === current ? " active" : ""}" data-date="${d}">${formatDayChip(d, today)}</button>`)
      .join("") + `<button type="button" class="day-chip day-chip-other">${ICONS.calendar || ""}Other…</button>`;
  box.querySelectorAll(".day-chip[data-date]").forEach((btn) => {
    btn.addEventListener("click", () => {
      dateInput.value = btn.dataset.date;
      renderDayChips();
    });
  });
  box.querySelector(".day-chip-other").addEventListener("click", () => {
    try {
      dateInput.showPicker();
    } catch (err) {
      dateInput.classList.add("visible"); // showPickerの無いブラウザでは日付欄をそのまま出す
      dateInput.focus();
    }
  });
}

document.getElementById("event-date").addEventListener("change", renderDayChips);

function closeEventAddPanel() {
  eventAddPanel.classList.add("hidden");
  eventAddBackdrop.classList.add("hidden");
  document.getElementById("event-date").classList.remove("visible");
}

document.getElementById("event-add-close").addEventListener("click", closeEventAddPanel);
eventAddBackdrop.addEventListener("click", closeEventAddPanel);

const selectedEventRecurrenceDays = new Set();

function setEventRecurrenceDays(days) {
  selectedEventRecurrenceDays.clear();
  days.forEach((d) => selectedEventRecurrenceDays.add(d));
  document.querySelectorAll("#event-recurrence-picker .weekday-btn").forEach((btn) => {
    btn.classList.toggle("active", selectedEventRecurrenceDays.has(btn.dataset.day));
  });
}

document.querySelectorAll("#event-recurrence-picker .weekday-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const day = btn.dataset.day;
    if (selectedEventRecurrenceDays.has(day)) {
      selectedEventRecurrenceDays.delete(day);
    } else {
      selectedEventRecurrenceDays.add(day);
    }
    btn.classList.toggle("active", selectedEventRecurrenceDays.has(day));
  });
});

document.querySelectorAll("#event-form [data-recur-preset]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const preset = btn.dataset.recurPreset;
    if (preset === "daily") setEventRecurrenceDays(WEEKDAY_ORDER);
    else if (preset === "weekdays") setEventRecurrenceDays(["mon", "tue", "wed", "thu", "fri"]);
    else setEventRecurrenceDays([]);
  });
});

const selectedEventDetailRecurrenceDays = new Set();

function setEventDetailRecurrenceDays(days) {
  selectedEventDetailRecurrenceDays.clear();
  days.forEach((d) => selectedEventDetailRecurrenceDays.add(d));
  document.querySelectorAll("#event-detail-recurrence-picker .weekday-btn").forEach((btn) => {
    btn.classList.toggle("active", selectedEventDetailRecurrenceDays.has(btn.dataset.day));
  });
}

document.querySelectorAll("#event-detail-recurrence-picker .weekday-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const day = btn.dataset.day;
    if (selectedEventDetailRecurrenceDays.has(day)) {
      selectedEventDetailRecurrenceDays.delete(day);
    } else {
      selectedEventDetailRecurrenceDays.add(day);
    }
    btn.classList.toggle("active", selectedEventDetailRecurrenceDays.has(day));
  });
});

document.querySelectorAll("#event-detail-form [data-recur-preset]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const preset = btn.dataset.recurPreset;
    if (preset === "daily") setEventDetailRecurrenceDays(WEEKDAY_ORDER);
    else if (preset === "weekdays") setEventDetailRecurrenceDays(["mon", "tue", "wed", "thu", "fri"]);
    else setEventDetailRecurrenceDays([]);
  });
});

// ---------- 予定の先行反映(2026-09-29) ----------
// 追加・編集の保存と、その後のカレンダーの取り直しを待たずに、手持ちの月データへ先に反映して描き直す。
// 繰り返し予定はサーバー(main.py list_events)と同じ規則で、その月の該当日に展開する。
// eventId=nullは追加(仮の予定。idが届くまで開けない・消せない)、数値は編集(同じidの全回を差し替え)。
// 戻り値のrestore()で反映前に戻せる(保存失敗時用)。
function expandEventForMonth(ev, key) {
  const [y, m] = key.split("-").map(Number);
  const monthStart = isoDate(y, m, 1);
  const monthEnd = isoDate(y, m, daysInMonth(y, m));
  if (!ev.recurrence) {
    // 複数日の予定(終日のみ)は、サーバー(main.py list_events)と同じくその月に入る日ごとに展開する
    const last = ev.end_date && ev.end_date > ev.date ? ev.end_date : ev.date;
    const out = [];
    for (let d = ev.date > monthStart ? ev.date : monthStart; d <= (last < monthEnd ? last : monthEnd); d = addDaysToDate(d, 1)) {
      out.push({ ...ev, occurrence_date: d });
    }
    return out;
  }
  const days = new Set(ev.recurrence.split(","));
  const rangeStart = ev.date > monthStart ? ev.date : monthStart;
  const rangeEnd = ev.recurrence_until && ev.recurrence_until < monthEnd ? ev.recurrence_until : monthEnd;
  const out = [];
  for (let d = rangeStart; d <= rangeEnd; d = addDaysToDate(d, 1)) {
    const dow = (new Date(d + "T00:00:00").getDay() + 6) % 7; // 0 = Monday
    if (days.has(WEEKDAY_ORDER[dow])) out.push({ ...ev, occurrence_date: d });
  }
  return out;
}

function applyEventLocally(eventId, ev) {
  const snapshot = new Map(calMonthData);
  const full = { ...ev, id: eventId };
  calMonthData.forEach((data, key) => {
    const kept = eventId == null ? data.events : data.events.filter((e) => e.id !== eventId);
    const events = [...kept, ...expandEventForMonth(full, key)];
    events.sort((a, b) => a.occurrence_date.localeCompare(b.occurrence_date) || (a.start_time || "").localeCompare(b.start_time || ""));
    calMonthData.set(key, { ...data, events });
    // この反映より前に始まった取得が後から返ってきて、反映前の内容で上書きしないようにする
    calMonthFetchSeq.set(key, (calMonthFetchSeq.get(key) || 0) + 1);
  });
  const redraw = () => {
    try {
      renderCalendarView();
      const today = todayStr();
      const [y, m] = today.split("-").map(Number);
      const todayMonth = calMonthData.get(`${y}-${m}`);
      if (todayMonth) renderTodaySchedule(todayMonth.events.filter((e) => e.occurrence_date === today));
    } catch (err) {
      console.error("local event render failed", err);
    }
  };
  redraw();
  return {
    restore: () => {
      calMonthData.clear();
      snapshot.forEach((v, k) => calMonthData.set(k, v));
      redraw();
    },
  };
}

// カレンダーの＋からTaskとして入れたもの。ToDoタブの追加と同じく、保存を待たずに先に画面へ出す
async function submitQuickTask() {
  const title = document.getElementById("event-title").value.trim();
  const due_date = document.getElementById("event-date").value || null;
  if (!title || !due_date) return;
  const due_time = document.getElementById("event-start-time").value || null;
  const notifyVal = document.getElementById("quick-task-notify")?.value ?? "";
  const notify_offset_minutes = due_time && notifyVal !== "" ? parseInt(notifyVal, 10) : null;
  const recurrence = selectedEventRecurrenceDays.size
    ? WEEKDAY_ORDER.filter((d) => selectedEventRecurrenceDays.has(d)).join(",")
    : null;
  const payload = {
    title,
    category: document.getElementById("event-category").value || null,
    priority: document.getElementById("quick-task-priority").value,
    due_date,
    due_time,
    recurrence,
    notify_offset_minutes,
    note: document.getElementById("event-note").value.trim() || null,
    show_on_calendar: document.getElementById("quick-task-show-cal").checked,
  };
  closeEventAddPanel();
  const tempTodo = { ...payload, id: null, done: 0, skipped: 0, created_at: null, completed_at: null };
  allTodos = [tempTodo, ...allTodos];
  calTodosCache = [...calTodosCache, tempTodo];
  renderTodos();
  renderCalendarView();
  try {
    const created = await api("/api/todos", { method: "POST", body: JSON.stringify(payload) });
    if (created?.id != null) {
      tempTodo.id = created.id;
      if (due_date && !calTodosCache.includes(tempTodo)) calTodosCache = [...calTodosCache, tempTodo];
      renderTodos();
      renderCalendarView();
    }
    afterTodoMutation({ recurrenceReload: true });
  } catch (err) {
    allTodos = allTodos.filter((t) => t !== tempTodo);
    calTodosCache = calTodosCache.filter((t) => t !== tempTodo);
    renderTodos();
    renderCalendarView();
    showToast(`Couldn't add "${title}". Try again.`);
  }
}

guardedSubmit(document.getElementById("event-form"), async (e) => {
  if (addKind === "task") {
    await submitQuickTask();
    return;
  }
  const title = document.getElementById("event-title").value.trim();
  const category = document.getElementById("event-category").value || null;
  const evDate = document.getElementById("event-date").value;
  const allDay = eventAllDay;
  const startTime = allDay ? "" : document.getElementById("event-start-time").value;
  const endTime = allDay ? "" : document.getElementById("event-end-time").value;
  const recurrenceUntilInput = document.getElementById("event-recurrence-until").value || null;
  const notifyVal = allDay ? "" : document.getElementById("event-notify").value;
  const notify_offset_minutes = notifyVal !== "" ? parseInt(notifyVal, 10) : null;
  const note = document.getElementById("event-note").value.trim() || null;
  if (!title || !evDate || (!allDay && (!startTime || !endTime))) return;
  const recurrence = selectedEventRecurrenceDays.size ? [...selectedEventRecurrenceDays].join(",") : null;
  // 複数日にできるのは「終日で繰り返しなし」だけ(サーバーも同じ条件で判定する)
  const endDateInput = document.getElementById("event-end-date").value;
  const end_date = allDay && !recurrence && endDateInput > evDate ? endDateInput : null;
  const payload = {
    title,
    category,
    date: evDate,
    start_time: startTime,
    end_time: endTime,
    recurrence,
    recurrence_until: recurrence ? recurrenceUntilInput : null,
    notify_offset_minutes,
    note,
    end_date,
    color: eventColorOverride.event,
  };
  e.target.reset();
  eventColorOverride.event = null;
  setEventRecurrenceDays([]);
  setEventAllDay(false);
  closeEventAddPanel();
  const local = applyEventLocally(null, { ...payload, created_at: null, last_notified_occurrence: null });
  try {
    await api("/api/events", { method: "POST", body: JSON.stringify(payload) });
    loadCalendar();
  } catch (err) {
    local.restore();
    showToast(`Couldn't add "${title}". Try again.`);
  }
});

// ---------- copy last week's schedule ----------
// 2026-09-02に設計を確定した「先週の予定を来週にコピー」機能。バックエンドは変更せず、
// 既存の/api/eventsだけを使って(1)直近にコピー対象イベントがある週を自動でさかのぼって探し、
// (2)日付を+7日ずらし世界史の動画番号を採番し直したプレビューを出し、(3)確認・編集後に
// 1件ずつPOSTする、という構成。コピー対象はこの5種類の固定ブロックだけ(ELSA/アウトプット/
// 週1回枠は対象外、構成が変わった週は自動検出せず手動でstudy-tracker-planを使う前提)。
const COPYWEEK_FIXED_TITLES = new Set([
  "英語シャドーイング",
  "世界史復習",
  "vocab-app review mode",
  "vocab-app reading mode",
  "日記",
]);
const COPYWEEK_WORLD_VIDEO_RE = /^世界史(\d+)$/;

function isCopyweekScopeEvent(ev) {
  return COPYWEEK_FIXED_TITLES.has(ev.title) || COPYWEEK_WORLD_VIDEO_RE.test(ev.title);
}

function diffDays(a, b) {
  return Math.round((new Date(a + "T00:00:00") - new Date(b + "T00:00:00")) / 86400000);
}

// 週またぎ検索のたびに同じ月を何度も叩かないための簡易キャッシュ(パネルを開くたびにクリア)。
let copyweekMonthCache = new Map();

async function copyweekFetchMonth(y, m) {
  const key = `${y}-${m}`;
  if (copyweekMonthCache.has(key)) return copyweekMonthCache.get(key);
  const promise = api(`/api/events?year=${y}&month=${m}`);
  copyweekMonthCache.set(key, promise);
  return promise;
}

async function copyweekFetchWeek(weekStart) {
  const weekEnd = addDaysToDate(weekStart, 6);
  const startD = new Date(weekStart + "T00:00:00");
  const endD = new Date(weekEnd + "T00:00:00");
  const keys = new Set([
    `${startD.getFullYear()}-${startD.getMonth() + 1}`,
    `${endD.getFullYear()}-${endD.getMonth() + 1}`,
  ]);
  const lists = await Promise.all(
    [...keys].map((k) => {
      const [y, m] = k.split("-").map(Number);
      return copyweekFetchMonth(y, m);
    })
  );
  return lists.flat().filter((e) => e.occurrence_date >= weekStart && e.occurrence_date <= weekEnd);
}

// targetWeekStartの前の週から最大12週さかのぼり、コピー対象イベントが1件でもある
// 直近の週を探す(「直近に予定が入っている週を自動選択」、2026-09-02決定)。
async function copyweekFindSourceWeek(targetWeekStart) {
  let cursor = addDaysToDate(targetWeekStart, -7);
  for (let i = 0; i < 12; i++) {
    const weekEvents = await copyweekFetchWeek(cursor);
    const scoped = weekEvents.filter(isCopyweekScopeEvent);
    if (scoped.length > 0) return { weekStart: cursor, events: scoped };
    cursor = addDaysToDate(cursor, -7);
  }
  return null;
}

// 世界史の動画番号は「検出できた最大値+1」から連番で振る(固定オフセットではなく、
// 2026-09-02決定)。直近3ヶ月分をスキャン対象にする。
async function copyweekMaxWorldNumber(aroundDate) {
  const anchor = new Date(aroundDate + "T00:00:00");
  const keys = [0, -1, -2].map((delta) => {
    const d = new Date(anchor.getFullYear(), anchor.getMonth() + delta, 1);
    return [d.getFullYear(), d.getMonth() + 1];
  });
  const lists = await Promise.all(keys.map(([y, m]) => copyweekFetchMonth(y, m)));
  let max = 0;
  lists.flat().forEach((ev) => {
    const m = COPYWEEK_WORLD_VIDEO_RE.exec(ev.title);
    if (m) max = Math.max(max, Number(m[1]));
  });
  return max;
}

let copyweekRows = []; // { title, category, date, start_time, end_time, note, conflict }

// 開始時刻は「先週の値をそのまま初期値にし、違う時だけ編集する」ハイブリッド方式
// (学習プラン.mdの「開始時刻は推測せず必ず確認する」ルールとの折衷、2026-09-02決定)。
// 日付は曜日オフセットで固定(構成変更の自動検出はしない=編集対象外)、
// 世界史の動画番号だけタイトルごと採番し直して編集可能にする。
function copyweekBuildRows(sourceWeekStart, targetWeekStart, sourceEvents, maxWorldNum) {
  let nextWorldNum = maxWorldNum + 1;
  return [...sourceEvents]
    .sort((a, b) => (a.occurrence_date + a.start_time).localeCompare(b.occurrence_date + b.start_time))
    .map((ev) => {
      const offset = diffDays(ev.occurrence_date, sourceWeekStart);
      let title = ev.title;
      if (COPYWEEK_WORLD_VIDEO_RE.test(ev.title)) {
        title = "世界史" + nextWorldNum;
        nextWorldNum += 1;
      }
      return {
        title,
        category: ev.category,
        date: addDaysToDate(targetWeekStart, offset),
        start_time: ev.start_time,
        end_time: ev.end_time,
        note: ev.note || null,
        conflict: null,
      };
    });
}

// コピー先の週に既存の予定と時間が重なるものがないかを調べ、行に警告を付ける
// (「警告して確認を求める」方式、2026-09-02決定。コミット時にconfirm()でも再確認する)。
async function copyweekAnnotateConflicts(rows, targetWeekStart) {
  const targetWeekEvents = await copyweekFetchWeek(targetWeekStart);
  rows.forEach((row) => {
    const hit = targetWeekEvents.find(
      (e) => e.occurrence_date === row.date && e.start_time < row.end_time && row.start_time < e.end_time
    );
    row.conflict = hit ? hit.title : null;
  });
}

function renderCopyweekList() {
  const list = document.getElementById("copyweek-list");
  const commitBtn = document.getElementById("copyweek-commit");
  const emptyMsg = document.getElementById("copyweek-empty");
  const conflictNote = document.getElementById("copyweek-conflict-note");

  emptyMsg.classList.toggle("hidden", copyweekRows.length > 0);
  commitBtn.classList.toggle("hidden", copyweekRows.length === 0);

  const conflictCount = copyweekRows.filter((r) => r.conflict).length;
  conflictNote.classList.toggle("hidden", conflictCount === 0);
  if (conflictCount > 0) {
    conflictNote.textContent = `${conflictCount} event(s) overlap with an existing schedule on that day. Adjust the time, or confirm to create them alongside the existing ones.`;
  }

  list.innerHTML = copyweekRows
    .map(
      (row, i) => `
      <li class="copyweek-row${row.conflict ? " conflict" : ""}">
        <span class="log-icon" style="background:${colorFor(row.category || "")}"></span>
        <div class="copyweek-row-fields">
          <input type="text" data-i="${i}" data-field="title" value="${escapeHtml(row.title)}">
          <span class="meta">${row.date}</span>
          <input type="time" data-i="${i}" data-field="start_time" value="${row.start_time}">
          <input type="time" data-i="${i}" data-field="end_time" value="${row.end_time}">
        </div>
      </li>
    `
    )
    .join("");

  list.querySelectorAll("input").forEach((input) => {
    input.addEventListener("input", () => {
      copyweekRows[Number(input.dataset.i)][input.dataset.field] = input.value;
    });
  });
}

async function openCopyweekPanel(targetWeekStart) {
  copyweekMonthCache = new Map();
  document.getElementById("copyweek-backdrop").classList.remove("hidden");
  document.getElementById("copyweek-panel").classList.remove("hidden");
  document.getElementById("copyweek-range").textContent = "Searching for the most recent week with a schedule…";
  document.getElementById("copyweek-list").innerHTML = "";
  document.getElementById("copyweek-empty").classList.add("hidden");
  document.getElementById("copyweek-conflict-note").classList.add("hidden");
  document.getElementById("copyweek-commit").classList.add("hidden");

  const targetWeekEnd = addDaysToDate(targetWeekStart, 6);
  const found = await copyweekFindSourceWeek(targetWeekStart);
  if (!found) {
    copyweekRows = [];
    document.getElementById("copyweek-range").textContent = `Target: ${targetWeekStart} 〜 ${targetWeekEnd}`;
    document.getElementById("copyweek-empty").classList.remove("hidden");
    return;
  }

  const maxWorldNum = await copyweekMaxWorldNumber(targetWeekStart);
  copyweekRows = copyweekBuildRows(found.weekStart, targetWeekStart, found.events, maxWorldNum);
  await copyweekAnnotateConflicts(copyweekRows, targetWeekStart);

  document.getElementById("copyweek-range").textContent =
    `Copying ${found.weekStart} 〜 ${addDaysToDate(found.weekStart, 6)} → ${targetWeekStart} 〜 ${targetWeekEnd}`;
  renderCopyweekList();
}

function closeCopyweekPanel() {
  document.getElementById("copyweek-backdrop").classList.add("hidden");
  document.getElementById("copyweek-panel").classList.add("hidden");
}

document.getElementById("copyweek-close").addEventListener("click", closeCopyweekPanel);
document.getElementById("copyweek-backdrop").addEventListener("click", closeCopyweekPanel);

guardedClick(document.getElementById("copyweek-commit"), async () => {
  if (copyweekRows.length === 0) return;
  const conflictCount = copyweekRows.filter((r) => r.conflict).length;
  if (conflictCount > 0 && !confirm(`${conflictCount} event(s) overlap with an existing schedule. Copy anyway?`)) {
    return;
  }
  const copiedCount = copyweekRows.length;
  closeCopyweekPanel();
  try {
    // 1件ずつ直列でawaitしていたため件数分の往復を待たされていた。まとめて並列送信に変更(2026-09-05)
    await Promise.all(
      copyweekRows.map((row) =>
        api("/api/events", {
          method: "POST",
          body: JSON.stringify({
            title: row.title,
            category: row.category,
            date: row.date,
            start_time: row.start_time,
            end_time: row.end_time,
            recurrence: null,
            recurrence_until: null,
            notify_offset_minutes: 0,
            note: row.note,
          }),
        })
      )
    );
    showToast(`Copied ${copiedCount} event(s).`);
  } catch (err) {
    showToast("Some events couldn't be copied. Check the calendar.");
  } finally {
    if (document.getElementById("tab-calendar").classList.contains("active")) loadCalendar();
  }
});

document.getElementById("cal-copy-week-btn").addEventListener("click", () => {
  openCopyweekPanel(calWeekStart);
});

// ---------- event detail panel ----------

let currentDetailEventId = null;
let currentDetailEventObj = null;

function openEventDetail(ev) {
  if (ev.id == null) return; // 追加直後の仮の予定(applyEventLocally)。サーバーのidが届くまで開かせない
  currentDetailEventId = ev.id;
  currentDetailEventObj = ev;
  document.getElementById("event-detail-title").value = ev.title;
  document.getElementById("event-detail-category").value = ev.category || "";
  document.getElementById("event-detail-date").value = ev.date;
  document.getElementById("event-detail-end-date").value = ev.end_date || "";
  eventColorOverride.detail = ev.color || null;
  renderCategoryChips("event-detail-category");
  refreshColorSwatches("detail");
  const allDay = !ev.start_time;
  document.getElementById("event-detail-allday").checked = allDay;
  setEventDetailAllDay(allDay);
  // 終日の予定を時刻ありに切り替えた時のために、仮の時刻を入れておく
  document.getElementById("event-detail-start-time").value = ev.start_time || "09:00";
  document.getElementById("event-detail-end-time").value = ev.end_time || "10:00";
  document.getElementById("event-detail-notify").value =
    ev.notify_offset_minutes === null || ev.notify_offset_minutes === undefined ? "" : String(ev.notify_offset_minutes);
  document.getElementById("event-detail-recurrence-until").value = ev.recurrence_until || "";
  setEventDetailRecurrenceDays(ev.recurrence ? ev.recurrence.split(",") : []);
  document.getElementById("event-detail-note").value = ev.note || "";
  document.getElementById("event-detail-status").textContent = "";
  document.getElementById("event-detail-panel").classList.remove("hidden");
  document.getElementById("event-detail-backdrop").classList.remove("hidden");
}

function setEventDetailAllDay(on) {
  document.getElementById("event-detail-panel").classList.toggle("is-allday", on);
  document.getElementById("event-detail-start-time").required = !on;
  document.getElementById("event-detail-end-time").required = !on;
}

document.getElementById("event-detail-allday").addEventListener("change", (e) => setEventDetailAllDay(e.target.checked));

function closeEventDetail() {
  document.getElementById("event-detail-panel").classList.add("hidden");
  document.getElementById("event-detail-backdrop").classList.add("hidden");
  currentDetailEventId = null;
  currentDetailEventObj = null;
}

document.getElementById("event-detail-close").addEventListener("click", closeEventDetail);
document.getElementById("event-detail-backdrop").addEventListener("click", closeEventDetail);

// 以前はカレンダーの一覧の×から消していた(2026-10-02にここへ移した)。Undoの仕組みはそのまま
document.getElementById("event-detail-delete").addEventListener("click", () => {
  const eventId = currentDetailEventId;
  const ev =
    [...calMonthData.values()].flatMap((d) => d.events).find((x) => x.id === eventId) ||
    lastTodayScheduleEvents.find((x) => x.id === eventId) ||
    currentDetailEventObj;
  if (!ev) return;
  if (ev.recurrence && !confirm("This is a recurring event. Delete the entire series?")) return;
  closeEventDetail();
  deleteEventWithUndo(ev, { confirmed: true });
});

// 詳細パネルのDeleteと、カレンダーの一覧で選んだ行のDeleteキー(2026-10-06)が共通で使う
function deleteEventWithUndo(ev, { confirmed = false } = {}) {
  if (ev.id == null) return;
  if (!confirmed && ev.recurrence && !confirm("This is a recurring event. Delete the entire series?")) return;
  const redrawTodaySchedule = () => {
    if (lastTodayScheduleEvents.length) {
      renderTodaySchedule(lastTodayScheduleEvents.filter((e) => !pendingEventDeleteIds.has(e.id)));
    }
  };
  undoableDelete(`Deleted "${ev.title}"`, {
    apply: () => {
      pendingEventDeleteIds.add(ev.id);
      renderCalendarView();
      redrawTodaySchedule();
    },
    revert: () => {
      pendingEventDeleteIds.delete(ev.id);
      loadCalendar();
      redrawTodaySchedule();
    },
    commit: async () => {
      await api(`/api/events/${ev.id}`, { method: "DELETE" });
      await loadCalendar().catch((err) => console.error("calendar reload failed:", err)); // 削除自体は成功しているので「失敗」扱いにしない
      pendingEventDeleteIds.delete(ev.id);
      renderCalendarView();
      loadTodayPanel();
    },
  });
}

guardedSubmit(document.getElementById("event-detail-form"), async (e) => {
  if (!currentDetailEventId) return;
  const title = document.getElementById("event-detail-title").value.trim();
  const category = document.getElementById("event-detail-category").value || null;
  const evDate = document.getElementById("event-detail-date").value;
  const allDay = document.getElementById("event-detail-allday").checked;
  const startTime = allDay ? "" : document.getElementById("event-detail-start-time").value;
  const endTime = allDay ? "" : document.getElementById("event-detail-end-time").value;
  const recurrenceUntilInput = document.getElementById("event-detail-recurrence-until").value || null;
  const notifyVal = allDay ? "" : document.getElementById("event-detail-notify").value;
  const notify_offset_minutes = notifyVal !== "" ? parseInt(notifyVal, 10) : null;
  const note = document.getElementById("event-detail-note").value.trim() || null;
  if (!title || !evDate || (!allDay && (!startTime || !endTime))) return;
  const recurrence = selectedEventDetailRecurrenceDays.size ? [...selectedEventDetailRecurrenceDays].join(",") : null;
  const endDateInput = document.getElementById("event-detail-end-date").value;
  const end_date = allDay && !recurrence && endDateInput > evDate ? endDateInput : null;
  const payload = {
    title,
    category,
    date: evDate,
    start_time: startTime,
    end_time: endTime,
    recurrence,
    recurrence_until: recurrence ? recurrenceUntilInput : null,
    notify_offset_minutes,
    note,
    end_date,
    color: eventColorOverride.detail,
  };
  const eventId = currentDetailEventId;
  document.getElementById("event-detail-status").textContent = "Saved";
  closeEventDetail();
  const prevEvent = [...calMonthData.values()].flatMap((d) => d.events).find((x) => x.id === eventId);
  const local = applyEventLocally(eventId, { ...(prevEvent || {}), ...payload });
  try {
    await api(`/api/events/${eventId}`, { method: "PUT", body: JSON.stringify(payload) });
    loadCalendar();
  } catch (err) {
    local.restore();
    showToast(`Couldn't save "${title}". Try again.`);
  }
});

// ---------- push notifications ----------

function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = atob(base64);
  return Uint8Array.from([...rawData].map((c) => c.charCodeAt(0)));
}

function pushSupported() {
  return "serviceWorker" in navigator && "PushManager" in window;
}

async function getPushSubscription() {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}

async function updatePushStatus() {
  const statusEl = document.getElementById("push-status");
  const btn = document.getElementById("push-toggle-btn");
  if (!pushSupported()) {
    statusEl.textContent = "This device/browser doesn't support notifications";
    btn.disabled = true;
    return;
  }
  const sub = await getPushSubscription();
  statusEl.textContent = sub ? "Notifications are on" : "Notifications are off";
  btn.textContent = sub ? "Turn off notifications" : "Turn on notifications";
  btn.disabled = false;
}

async function enablePush() {
  const permission = await Notification.requestPermission();
  if (permission !== "granted") {
    alert("Notification permission was not granted");
    return;
  }
  const { publicKey } = await api("/api/push/vapid-public-key");
  if (!publicKey) {
    alert("Server-side notification setup isn't complete");
    return;
  }
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(publicKey),
  });
  await api("/api/push/subscribe", { method: "POST", body: JSON.stringify(sub.toJSON()) });
}

async function disablePush() {
  const sub = await getPushSubscription();
  if (!sub) return;
  await api("/api/push/unsubscribe", {
    method: "POST",
    body: JSON.stringify({ endpoint: sub.endpoint, keys: {} }),
  });
  await sub.unsubscribe();
}

// serviceWorker.ready never settles if the worker failed to register, which used to leave the
// button looking dead; cap the wait so that case surfaces as an error too.
function withTimeout(promise, ms, message) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms)),
  ]);
}

document.getElementById("push-toggle-btn").addEventListener("click", async () => {
  const btn = document.getElementById("push-toggle-btn");
  btn.disabled = true;
  try {
    const sub = await withTimeout(getPushSubscription(), 10000, "Service worker isn't ready (timed out)");
    if (sub) {
      await disablePush();
    } else {
      await enablePush();
    }
  } catch (err) {
    // Brave ships with its push service off, so subscribe() fails with "push service error"
    const isBrave = navigator.brave && (await navigator.brave.isBrave().catch(() => false));
    let msg = `Couldn't change notifications:\n${err.name || "Error"}: ${err.message || err}`;
    if (isBrave) {
      msg += "\n\nBrave: open brave://settings/privacy, turn on \"Use Google services for push messaging\", then restart Brave.";
    }
    alert(msg);
  } finally {
    btn.disabled = false;
    updatePushStatus();
  }
});

updatePushStatus();

// ---------- data export ----------

document.getElementById("export-data-btn").addEventListener("click", () => {
  window.location.href = "/api/export";
});

// 起動直後に見えるToDoタブ(一覧・統計)だけ、前回取得したキャッシュを
// 即座に描画する。本物の読み込み(critical group)はこの後も従来通り必ず走るので、
// ここで描けなくても・描いた内容が古くても実害はない(すぐ上書きされる)。
async function hydrateFromCache() {
  const [todos, stats] = await Promise.all([
    cacheGet("/api/todos?recent_days=30"),
    cacheGet("/api/todos/stats"),
  ]);
  let hydrated = false;
  try {
    if (todos) { allTodos = todos; renderTodos(); hydrated = true; }
  } catch (err) { console.error("hydrate todos failed:", err); }
  try {
    if (stats) { renderTodoStats(stats); hydrated = true; }
  } catch (err) { console.error("hydrate todo stats failed:", err); }
  return hydrated;
}

// ---------- init ----------

(async function init() {
  const now = new Date();
  calYear = now.getFullYear();
  calMonth = now.getMonth() + 1;

  if (await hydrateFromCache()) {
    document.getElementById("boot-loading")?.classList.add("hidden");
  }
  hydrateCalendarFromCache(); // 予定タブを開いた瞬間に空グリッドが見えないよう先読み。critical groupは待たない

  // study-buttons and the chart's subject list depend on categories being loaded first.
  // 前回分が端末にあればそれで先に進む(最新の取得は裏で続く)。
  await loadCategories({ preferCache: true });
  restoreSession();
  flushPendingStudyLogs(); // 前回Stop直後に閉じて送れなかった記録があれば再送(awaitしない)
  startPeerSessionPolling(); // "studying on another device" banner; own timer (if any) already restored above
  // PC/タブレットの利用時間はこの端末を操作していなくても裏で増えていくため、
  // ユーザー操作をきっかけにした再読込(上のloadScreenBudget呼び出し)だけでは反映が遅れる。
  // peer-session-bannerと同じ30秒ポーリングで補う。
  setInterval(() => {
    if (!document.hidden) loadScreenBudget();
  }, 30000);
  setInterval(() => {
    if (!document.hidden) loadDeviceLockStatuses();
  }, 30000);

  // 以前は「ToDo→期限切れスキップ→残り15件」と段階ごとに前の完了を待っていたため、Scores・
  // 勉強ログ・カレンダーは最初の2段が終わるまで読み込みが始まりすらしなかった(2026-09-28)。
  // 今は全部同時に読み始め、起動画面だけは最初に見えるToDoタブの分が揃った時点で閉じる。
  const critical = Promise.allSettled([loadTodos({ paintCache: true }), loadTodoStats()]);
  // 朝のパネル(起床入力)は、他の約18本の読み込みの終わりを待たず、睡眠の状態が(キャッシュでも)描けた時点で出す。
  // 判定に使う通信は、ここで他と同時に投げておく(2026-11-06)
  const sleepLoad = loadSleepActive();
  const morningPrefetch = isMorningNow()
    ? { gate: api("/api/morning-gate"), latest: api("/api/sleep-logs?limit=1") }
    : {};
  Object.values(morningPrefetch).forEach((p) => p.catch(() => {})); // 使われなくても未処理エラーにしない
  if (isMorningNow()) refreshWakeLogged();
  Promise.race([sleepFirstPaint, sleepLoad.catch(() => {})])
    .then(() => maybeShowMorningPanel(morningPrefetch))
    .then(maybeShowMorningOverview)
    .catch((err) => console.error("morning prompt failed:", err));
  const background = Promise.allSettled([
    loadTodayPanel(),
    loadStudySummary(),
    loadStudyLogList(),
    loadStudyChart(),
    loadActivityHeatmap(),
    loadHourlyChart(),
    loadGoalProgress(),
    loadScreenBudget(),
    loadDeviceLockStatuses(),
    loadWorkout(),
    loadScoresTab(),
    loadStudyDrivers(),
    loadActivationActive(),
    loadActivationList(),
    loadActivationStats(),
    loadActivationPostReturnStats(),
    loadActivationMoodReasons(),
    sleepLoad,
    loadCalendar({ refreshTodayPanel: false }),
  ]);
  // 人生ツリーはDrillへの問い合わせを含むので、起動の待ち合わせ(background)には入れず裏で読むだけにする
  loadLifeTree().catch((err) => console.error("life tree load failed:", err));

  // ホーム画面ショートカット(manifest.jsonのshortcuts、2026-10-03)。/?action=slackingで開かれたら、
  // 進行中の記録を確かめてから(同じ通信を共有するので往復は増えない)その場でSlackingを始める
  const launchAction = new URLSearchParams(location.search).get("action");
  if (launchAction) {
    history.replaceState(history.state, "", location.pathname + location.hash);
    if (launchAction === "slacking") {
      loadActivationActive()
        .catch(() => {})
        .then(() => startSlacking());
    }
  }

  const criticalResults = await critical;
  criticalResults.filter((r) => r.status === "rejected").forEach((r) => console.error("init load failed:", r.reason));
  document.getElementById("boot-loading")?.classList.add("hidden");

  // スキップしたToDoは「今日の予定」やカレンダーにも出ているので、それらは同時読み込みの後で取り直す
  // 待たずに進める(2026-11-06): スキップの送信やワークアウトの確かめ直しで、朝のパネルなどを遅らせない
  autoSkipOverdueTodos()
    .then((n) => {
      if (n) background.then(() => loadCalendar());
      return syncWorkoutTodos(); // 今日のワークアウトToDo(期限切れの分は上で確かめ済み)
    })
    .catch((err) => console.error("auto-skip failed:", err));

  const backgroundResults = await background;
  backgroundResults.filter((r) => r.status === "rejected").forEach((r) => console.error("init load failed:", r.reason));
  // Screen画面の先読み(2026-11-06): ほかの読み込みが落ち着いてから、今日の分をキャッシュへ入れておく。
  // 初めて開いた時から前回の内容が即座に出る。画面には描かず(apiはキャッシュ書き込みだけする)通信も1本だけ
  api(`/api/screen-time/overview?date=${screenBudgetDateStr()}&days=7`).catch(() => {});

  // 就寝リマインダーpush(main.pyのbedtime-reminder)のタップから、アプリ未起動時は
  // /#bedtime付きの新規ウィンドウとして開かれる。既存ウィンドウ再利用時はSWからのpostMessageで拾う。
  if (location.hash === "#bedtime") {
    history.replaceState(history.state, "", location.pathname + location.search); // タブの履歴は残す
    openBedtimePanel();
  }
  // 日曜の「人生ツリー点検」ToDoの通知(main.pyのLIFE_TREE_REVIEW_TITLE)は/#treeで開かれる
  if (location.hash === "#tree") {
    history.replaceState(history.state, "", location.pathname + location.search);
    openLifeTree();
  }
  // 朝のパネルは、上の「睡眠の状態が描けた時点」で先に出している(2026-11-06)
})();

// ---------- mood tab sub-tabs (2026-09-27) ----------
// 最後に開いていたサブタブは端末ごとの使い勝手なのでlocalStorageで覚える

// PC: サイドバーの字下げサブ項目と、見出し横の「› Log」をサブタブの状態にそろえる(2026-10-04)
function syncSideSubs(parentTabId, sub, label) {
  document.querySelectorAll(`.side-subs[data-parent="${parentTabId}"] .side-sub-btn`).forEach((b) => b.classList.toggle("active", b.dataset.sub === sub));
  const h2Sub = document.getElementById({ "tab-study": "study-h2-sub", "tab-mood": "mood-h2-sub", "tab-todo": "todo-h2-sub" }[parentTabId]);
  if (h2Sub && label) h2Sub.textContent = `› ${label}`;
}

function switchMoodSubtab(sub) {
  document.querySelectorAll("#mood-subtabs .period-btn").forEach((b) => b.classList.toggle("active", b.dataset.sub === sub));
  syncSideSubs("tab-mood", sub, document.querySelector(`#mood-subtabs .period-btn[data-sub="${sub}"]`)?.textContent);
  document.querySelectorAll(".mood-subpanel").forEach((p) => p.classList.toggle("hidden", p.dataset.sub !== sub));
  if (sub === "workout") loadWorkout();
  try {
    localStorage.setItem("moodSubtab", sub);
  } catch {
    // 保存できなくても切り替え自体は効く
  }
}

document.querySelectorAll("#mood-subtabs .period-btn").forEach((b) => {
  b.addEventListener("click", () => switchMoodSubtab(b.dataset.sub));
});

// 週次フィードバック(2026-10-30): 日曜にPCのGeminiが書いて送ってくる。最新週を大きく、過去分は折りたたみ
function wfHtml(text) {
  return escapeHtml(text.replaceAll("\r\n", "\n"))
    .split(/\n{2,}/)
    .map((p) => `<p>${p.replaceAll("\n", "<br>")}</p>`)
    .join("");
}

async function loadWeeklyFeedback() {
  const body = document.getElementById("wf-body");
  let rows;
  try {
    rows = await api("/api/weekly-feedback?limit=8");
  } catch (err) {
    body.innerHTML = `<p class="meta">Couldn't load this card.</p>`;
    throw err;
  }
  if (!rows.length) {
    document.getElementById("wf-week").textContent = "";
    body.innerHTML = '<p class="meta">Nothing yet. The first one arrives on Sunday.</p>';
    document.getElementById("wf-older").classList.add("hidden");
    return;
  }
  const [latest, ...older] = rows;
  document.getElementById("wf-week").textContent = `· week of ${latest.week_of}`;
  body.innerHTML = (latest.summary ? `<p><b>${escapeHtml(latest.summary)}</b></p>` : "") + wfHtml(latest.body);
  document.getElementById("wf-older").classList.toggle("hidden", !older.length);
  document.getElementById("wf-older-list").innerHTML = older
    .map((r) => `<details class="wf-item"><summary>${escapeHtml(r.week_of)}${r.summary ? " · " + escapeHtml(r.summary) : ""}</summary>${wfHtml(r.body)}</details>`)
    .join("");
}

// Study: Log / Scores(2026-10-02、Scoresタブを統合)。Scoresはたまに見るだけなので覚えずに毎回Logから
function switchStudySubtab(sub) {
  // Screenは他のサブタブから来た時は今日から見せる(日をさかのぼっていても開き直せば今日に戻る)
  const wasScreen = !scrPanel().classList.contains("hidden");
  if (sub === "screen" && !wasScreen) scrDate = null;
  document.querySelectorAll("#study-subtabs .period-btn").forEach((b) => b.classList.toggle("active", b.dataset.sub === sub));
  syncSideSubs("tab-study", sub, document.querySelector(`#study-subtabs .period-btn[data-sub="${sub}"]`)?.textContent);
  document.querySelectorAll(".study-subpanel").forEach((p) => p.classList.toggle("hidden", p.dataset.sub !== sub));
  // Insightsはたまに見るだけなので、開いた時に読み込む(起動時の通信を増やさない)
  if (sub === "insights") loadInsightsMatrix().catch((err) => console.error("insights load failed:", err));
  if (sub === "insights") loadWeeklyFeedback().catch((err) => console.error("weekly feedback load failed:", err));
  // 開いた時に取り直す。前回分(日ごとにキャッシュ)は即座に出る
  if (sub === "screen") loadScreenView().catch((err) => console.error("screen view load failed:", err));
}

document.querySelectorAll("#study-subtabs .period-btn").forEach((b) => {
  b.addEventListener("click", () => switchStudySubtab(b.dataset.sub));
});

// ToDo: List / Tree(人生ツリー、2026-10-30)。Treeは週1回見るだけなので覚えずに毎回Listから
function switchTodoSubtab(sub) {
  document.querySelectorAll("#todo-subtabs .period-btn").forEach((b) => b.classList.toggle("active", b.dataset.sub === sub));
  syncSideSubs("tab-todo", sub, sub === "tree" ? "Tree" : "List"); // ボタンの文字には数字も入るので名前は直接渡す
  document.querySelectorAll(".todo-subpanel").forEach((p) => p.classList.toggle("hidden", p.dataset.sub !== sub));
  document.getElementById("todo-fab")?.classList.toggle("hidden", sub !== "list");
  // 開いた時に数字(ToDoの件数・自動の現在値)を取り直す。前回分は即座に出る
  if (sub === "tree") loadLifeTree().catch((err) => console.error("life tree load failed:", err));
}

document.querySelectorAll("#todo-subtabs .period-btn").forEach((b) => {
  b.addEventListener("click", () => switchTodoSubtab(b.dataset.sub));
});

function openLifeTree() {
  switchTab("tab-todo");
  switchTodoSubtab("tree");
}

// ---------- life tree (人生ツリー、2026-10-30) ----------
// 目標の階層。毎日目に入るのは「Tree」横の数字(手当てが必要な数)とToDoの行の「A 一橋」ラベルだけで、
// Tree画面は週1回の点検で開く。目標の追加・組み替え・保留はチャットでAIがAPI(/api/life-goals)から行い、
// この画面でできるのは、自動の数字を持たない達成型の子の目標を「達成」にする(行をタップ)ことだけ。
// 計画が崩れると一気にやる気をなくしやすい本人向けに、警告は赤ではなく琥珀色で、事実だけを書く
// (Geminiのレビュー、2026-10-30)。固定の文言は英語、目標の中身(本人・AIが書いたもの)は日本語のまま。

const LT_KIND_ICON = { achieve: ICONS.target, maintain: ICONS.repeat, explore: ICONS.search, avoid: ICONS.xCircle };
let lifeTreeChipKey = "";

function lifeTreeIndex() {
  if (!lifeTree) return null;
  if (lifeTree._index) return lifeTree._index;
  const byId = new Map(lifeTree.goals.map((g) => [g.id, g]));
  const active = lifeTree.goals.filter((g) => g.status === "active");
  const rules = active.map((g) => [g.id, (g.todo_match || "").split(",").map((part) => {
    const i = part.indexOf(":");
    return i < 0 ? null : [part.slice(0, i).trim(), part.slice(i + 1).trim()];
  }).filter((r) => r && (r[0] === "title" || r[0] === "category") && r[1])]);
  lifeTree._index = { byId, activeIds: new Set(active.map((g) => g.id)), rules };
  return lifeTree._index;
}

// main.pyのmatch_todo_goal()と同じ規則: 明示のlife_goal_id → タイトルの一部一致 → カテゴリー一致
function matchTodoGoal(t, idx) {
  if (t.life_goal_id != null && idx.activeIds.has(t.life_goal_id)) return t.life_goal_id;
  for (const kind of ["title", "category"]) {
    for (const [goalId, rules] of idx.rules) {
      for (const [k, v] of rules) {
        if (k !== kind) continue;
        if (kind === "title" && (t.title || "").includes(v)) return goalId;
        if (kind === "category" && t.category === v) return goalId;
      }
    }
  }
  return null;
}

function lifeTreeBranchOf(goalId, idx) {
  let node = idx.byId.get(goalId);
  const seen = new Set();
  while (node && node.parent_id != null && idx.byId.has(node.parent_id) && !seen.has(node.id)) {
    seen.add(node.id);
    node = idx.byId.get(node.parent_id);
  }
  return node;
}

function lifeGoalChip(t) {
  const idx = lifeTreeIndex();
  if (!idx) return "";
  const goalId = matchTodoGoal(t, idx);
  const branch = goalId == null ? null : lifeTreeBranchOf(goalId, idx);
  if (!branch || !branch.code) return "";
  const text = branch.label ? `${branch.code} ${branch.label}` : branch.code;
  return `<span class="goal-chip" data-code="${escapeHtml(branch.code)}" title="${escapeHtml(branch.title)}">${escapeHtml(text)}</span>`;
}

async function loadLifeTree() {
  await apiCached("/api/life-tree", (data) => {
    lifeTree = data;
    updateTreeBadges();
    renderLifeTree();
    // ToDoの行のラベルが変わる時だけ一覧を描き直す(起動時に何度も全件を描き直さない)
    const chipKey = JSON.stringify(data.goals.map((g) => [g.id, g.parent_id, g.code, g.label, g.todo_match, g.status]));
    if (chipKey !== lifeTreeChipKey) {
      lifeTreeChipKey = chipKey;
      renderTodos();
    }
  });
}

function updateTreeBadges() {
  const n = lifeTree?.attention_count || 0;
  document.querySelectorAll(".tree-badge").forEach((b) => {
    b.textContent = n;
    b.classList.toggle("hidden", n === 0);
  });
}

function ltNumber(v) {
  return Number.isInteger(v) ? String(v) : String(Math.round(v * 10) / 10);
}

function ltParseDate(s) {
  const m = (s || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}

function ltDaysLeft(s) {
  const d = ltParseDate(s);
  if (!d) return null;
  const today = ltParseDate(todayStr());
  return Math.round((d - today) / 86400000);
}

// "2028-02" → "2028/2"、"2026-11-30" → "11/30 · 31d left"
function ltDeadline(s) {
  const m = (s || "").match(/^(\d{4})-(\d{2})(?:-(\d{2}))?$/);
  if (!m) return s || "";
  if (!m[3]) return `${m[1]}/${Number(m[2])}`;
  const left = ltDaysLeft(s);
  return `${Number(m[2])}/${Number(m[3])}${left === 0 ? " · Due today" : left != null && left > 0 ? ` · ${left}d left` : ""}`;
}

function ltShortDate(s) {
  const d = ltParseDate(s);
  return d ? `${d.getMonth() + 1}/${d.getDate()}` : "";
}

function ltReviewLabel() {
  const parts = [];
  if (lifeTree.last_review) parts.push(`Last review ${ltShortDate(lifeTree.last_review)}`);
  const r = lifeTree.next_review;
  if (r) {
    const day = ltParseDate(r.date).toLocaleDateString("en-US", { weekday: "short" });
    parts.push(`Next: ${day} ${ltShortDate(r.date)}${r.time ? " " + r.time : ""}`);
  } else {
    parts.push("No weekly review set up yet");
  }
  return parts.join(" · ");
}

// 保留中の表示。snooze_untilの当日から警告が戻るので「resumes」と書く。親の保留で止まっている時は自分の日付を出さない
function ltPausedLabel(g) {
  return g.snooze_until && g.snooze_until > todayStr() ? `Paused (resumes ${ltShortDate(g.snooze_until)})` : "Paused";
}

// 期限までに必要なペース(数を積み上げる目標だけ。平均点のような目標には出さない)
function ltPace(g) {
  const countable = !g.auto_source || g.auto_source === "world_episode" || g.auto_source.startsWith("drill_books:");
  const left = ltDaysLeft(g.deadline);
  if (!countable || g.kind !== "achieve" || g.value == null || !g.target_value || left == null || left <= 0) return "";
  const remaining = g.target_value - g.value;
  if (remaining <= 0) return "Reached";
  // 先に10倍してから割る(0.7*10=7.000000000000001で0.8に切り上がるのを防ぐ)
  return `${ltNumber(remaining)} to go · ~${ltNumber(Math.ceil((remaining * 10) / left - 1e-9) / 10)}/day`;
}

function ltRowHtml(g, children, depth) {
  const unit = escapeHtml(g.unit || "");
  let val = "";
  if (g.value != null && g.target_value != null) val = `${ltNumber(g.value)} / ${ltNumber(g.target_value)}${unit}`;
  else if (g.value != null) val = `${ltNumber(g.value)}${unit}`;
  else if (g.target_value != null) val = `— / ${ltNumber(g.target_value)}${unit}`;
  const warn = g.attention.length > 0;
  const pct = g.kind === "achieve" && g.value != null && g.target_value ? Math.max(0, Math.min(100, (g.value / g.target_value) * 100)) : null;
  const sub = [
    g.deadline ? escapeHtml(ltDeadline(g.deadline)) : "",
    escapeHtml(ltPace(g)),
    g.note ? escapeHtml(g.note) : "",
    g.auto_source && g.value == null ? "No data from the source right now" : "",
  ].filter(Boolean).join(" · ");
  // 自動の数字を持つ行は、達成/未達成を手で切り替えると数字と食い違うので押せない
  const clickable = g.kind === "achieve" && !g.auto_source && g.status !== "dropped";
  const autoTag = g.auto_source ? '<span class="lt-auto">auto</span>' : "";
  const kids = (children.get(g.id) || []).map((c) => ltRowHtml(c, children, depth + 1)).join("");
  return `
    <li class="lt-row${g.status !== "active" ? " done" : ""}${clickable ? " clickable" : ""}" data-goal-id="${g.id}"${depth ? ` style="padding-left:${depth * 14}px"` : ""}>
      <div class="lt-line"><span>${LT_KIND_ICON[g.kind] || ""} ${escapeHtml(g.title)}${sub ? "" : autoTag}</span>${val ? `<span class="lt-val">${val}</span>` : ""}</div>
      ${pct != null ? `<div class="lt-bar"><i style="width:${pct.toFixed(1)}%"></i></div>` : ""}
      ${sub ? `<div class="lt-sub">${sub}${autoTag}</div>` : ""}
      ${g.paused ? `<div class="lt-sub">${ltPausedLabel(g)}</div>` : ""}
      ${warn ? `<div class="lt-sub warn">${g.attention.map(escapeHtml).join(" · ")}</div>` : ""}
    </li>${kids}`;
}

function ltBranchHtml(g, children) {
  const kids = children.get(g.id) || [];
  // 数字もメモも子もない維持型の子(睡眠・体など)は、行にせず丸い札で並べる
  const isPlain = (c) => c.value == null && c.target_value == null && !c.note && !c.deadline && c.attention.length === 0 && !children.has(c.id);
  const rows = kids.filter((c) => !isPlain(c));
  const plain = kids.filter(isPlain);
  const closed = g.status !== "active";
  const pill = closed ? (g.status === "done" ? "Done" : "Dropped")
    : g.paused ? ltPausedLabel(g)
    : g.is_main ? `Focus${g.deadline ? " · " + ltDeadline(g.deadline) : ""}`
    : g.kind === "maintain" ? "Maintain"
    : g.kind === "explore" ? "Explore"
    : ltDeadline(g.deadline);
  const pillClass = closed || g.paused ? "" : g.is_main ? " main" : g.kind === "explore" ? " explore" : "";
  const warn = g.attention.length > 0;
  const foot = [];
  if (warn) foot.push(`<div class="lt-foot-line warn">${g.attention.map(escapeHtml).join(" · ")}</div>`);
  if (g.note) foot.push(`<div class="lt-foot-line">${escapeHtml(g.note)}</div>`);
  if (g.open_todos > 0) foot.push(`<div class="lt-foot-line">${g.open_todos} open todo${g.open_todos === 1 ? "" : "s"}</div>`);
  // PCの2列分け(splitBranches)に使う、だいたいの高さ(見出し1行=1.5)
  const rowWeight = (c) => 1 + (c.kind === "achieve" && c.value != null && c.target_value ? 0.5 : 0)
    + (c.deadline || c.note ? 0.6 : 0) + (c.attention.length ? 0.6 : 0)
    + (children.get(c.id) || []).reduce((sum, k) => sum + rowWeight(k), 0);
  const weight = 1.5 + rows.reduce((sum, c) => sum + rowWeight(c), 0) + (plain.length ? 1.2 : 0) + foot.length * 0.8;
  return { weight, html: `
    <div class="lt-branch${warn ? " warn" : ""}${closed ? " closed" : ""}" data-goal-id="${g.id}">
      <div class="lt-head">${g.code ? `<span class="lt-tag" data-code="${escapeHtml(g.code)}">${escapeHtml(g.code)}</span>` : ""}${LT_KIND_ICON[g.kind] || ""} ${escapeHtml(g.title)}${pill ? `<span class="lt-pill${pillClass}">${escapeHtml(pill)}</span>` : ""}</div>
      ${rows.length ? `<ul class="lt-rows">${rows.map((c) => ltRowHtml(c, children, 0)).join("")}</ul>` : ""}
      ${plain.length ? `<div class="lt-keeps">${plain.map((c) => `<span>${escapeHtml(c.title)}</span>`).join("")}</div>` : ""}
      ${foot.join("")}
    </div>` };
}

// PCの2列は、枝の並び順を保ったまま「前半/後半」で左右の高さが一番近くなる所で分ける
// (スマホでは左列→右列の順に縦に並ぶので、順番が入れ替わらない)
function splitBranches(cards) {
  const total = cards.reduce((sum, c) => sum + c.weight, 0);
  let best = cards.length, bestDiff = Infinity, acc = 0;
  for (let k = 1; k < cards.length; k++) {
    acc += cards[k - 1].weight;
    const diff = Math.abs(total - 2 * acc);
    if (diff < bestDiff) { bestDiff = diff; best = k; }
  }
  return [cards.slice(0, best), cards.slice(best)];
}

function renderLifeTree() {
  const el = document.getElementById("life-tree");
  if (!el || !lifeTree) return;
  if (lifeTree.goals.length === 0) {
    el.innerHTML = '<p class="meta">No goals yet. Ask the AI in chat to set up the tree.</p>';
    return;
  }
  const idx = lifeTreeIndex();
  const children = new Map();
  lifeTree.goals.forEach((g) => {
    const parent = g.parent_id != null && idx.byId.has(g.parent_id) ? g.parent_id : null;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(g);
  });
  // 達成・中止した枝は後ろへ(並びは/api/life-treeのsort_order順のまま)
  const tops = (children.get(null) || []).slice().sort((a, b) => (a.status === "active" ? 0 : 1) - (b.status === "active" ? 0 : 1));
  const cards = tops.filter((g) => g.kind !== "avoid").map((g) => ltBranchHtml(g, children));
  const avoids = tops.filter((g) => g.kind === "avoid" && g.status === "active");
  if (avoids.length) {
    cards.push({
      weight: 2.7,
      html: `<div class="lt-branch closed"><div class="lt-head">${ICONS.xCircle} Not doing</div>
        <div class="lt-keeps">${avoids.map((g) => `<span>${escapeHtml(g.title)}</span>`).join("")}</div></div>`,
    });
  }
  const [left, right] = splitBranches(cards);
  // 「手当てが必要」は数だけでなく中身を並べ、タップでその目標へ移動できるようにする(点検を数十秒で終えられるように)
  const items = lifeTree.goals.flatMap((g) => g.attention.map((reason) => ({ id: g.id, title: g.title, reason })));
  const star = lifeTree.north_star || {};
  el.innerHTML = `
    <div class="lt-alert${items.length ? " warn" : ""}">
      <div class="lt-alert-head"><b>${items.length ? `Needs attention (${items.length})` : "Nothing needs attention"}</b><span>${escapeHtml(ltReviewLabel())}</span></div>
      ${items.map((it) => `<button type="button" class="lt-alert-item" data-goal-id="${it.id}"><span>${escapeHtml(it.title)}</span><span>${escapeHtml(it.reason)}</span></button>`).join("")}
    </div>
    <div class="lt-star">
      <div class="lt-star-lab">${ICONS.star} North star</div>
      <div class="lt-star-text">${star.text ? escapeHtml(star.text) : "Not written yet"}</div>
      ${star.note ? `<div class="lt-star-note">${escapeHtml(star.note)}</div>` : ""}
    </div>
    <div class="lt-cols">
      <div class="lt-col">${left.map((c) => c.html).join("")}</div>
      ${right.length ? `<div class="lt-col">${right.map((c) => c.html).join("")}</div>` : ""}
    </div>
    <div class="lt-foot">To add or reorganize goals, ask the AI in chat · Numbers update from your records</div>`;
}

document.getElementById("life-tree").addEventListener("click", async (e) => {
  // 「手当てが必要」の一覧 → その目標の行(枝なら枝のカード)へ移動して一瞬光らせる
  const item = e.target.closest(".lt-alert-item");
  if (item) {
    const target = document.querySelector(`#life-tree .lt-row[data-goal-id="${item.dataset.goalId}"], #life-tree .lt-branch[data-goal-id="${item.dataset.goalId}"]`);
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "center" });
      target.classList.remove("lt-flash");
      void target.offsetWidth; // 同じ行を続けて押しても光り直すように
      target.classList.add("lt-flash");
    }
    return;
  }
  // 自動の数字を持たない達成型の子の目標をタップ → 達成/未達成を切り替える(この画面でできる唯一の変更)
  const row = e.target.closest(".lt-row.clickable");
  if (!row || !lifeTree) return;
  const goal = lifeTree.goals.find((g) => g.id === Number(row.dataset.goalId));
  if (!goal) return;
  const toDone = goal.status === "active";
  if (!confirm(toDone ? `Mark "${goal.title}" as achieved?` : `Mark "${goal.title}" as not achieved?`)) return;
  try {
    await api(`/api/life-goals/${goal.id}`, { method: "PUT", body: JSON.stringify({ status: toDone ? "done" : "active" }) });
  } catch (err) {
    console.error("life goal update failed:", err);
    alert("Couldn't save. Check your connection and try again.");
    return;
  }
  await loadLifeTree();
});

document.querySelectorAll(".side-subs .side-sub-btn").forEach((b) => {
  b.addEventListener("click", () => {
    const parentTabId = b.closest(".side-subs").dataset.parent;
    switchTab(parentTabId);
    if (parentTabId === "tab-study") switchStudySubtab(b.dataset.sub);
    else if (parentTabId === "tab-todo") switchTodoSubtab(b.dataset.sub);
    else switchMoodSubtab(b.dataset.sub);
  });
});

try {
  const savedSub = localStorage.getItem("moodSubtab");
  if (savedSub && document.querySelector(`.mood-subpanel[data-sub="${savedSub}"]`)) switchMoodSubtab(savedSub);
} catch {
  // 既定のMoodのまま
}

// ---------- ⚡ record menu (2026-10-02) ----------
// 勉強・気分・睡眠・サボり・ToDo・予定の「記録の入口」をここ1か所にまとめた。
// 以前は右上の🛏/🧭・各タブ右下の▶/＋・Moodタブ内のボタンに散らばっていて、
// 睡眠は2か月で約半分の夜、気分は65%が理由なし、という取りこぼしが出ていた。
// 進行中のもの(タイマー・睡眠・サボり)があれば一番上の「Now」から1タップで終われる。

const quickPanel = document.getElementById("quick-panel");
const quickBackdrop = document.getElementById("quick-backdrop");
let quickNowTick = null;

function openQuickPanel() {
  if (!quickPanel.classList.contains("hidden")) return;
  quickMoodPicker.reset();
  renderQuickPanel();
  quickPanel.classList.remove("hidden");
  quickBackdrop.classList.remove("hidden");
  document.body.classList.add("quick-open");
  document.querySelectorAll(".quick-btn").forEach((b) => b.classList.add("open"));
  quickNowTick = setInterval(renderQuickNow, 1000);
}

function closeQuickPanel() {
  quickPanel.classList.add("hidden");
  quickBackdrop.classList.add("hidden");
  document.body.classList.remove("quick-open");
  document.querySelectorAll(".quick-btn").forEach((b) => b.classList.remove("open"));
  clearInterval(quickNowTick);
  quickNowTick = null;
  endSubjectPick();
  endMoodPick();
}

document.querySelectorAll(".quick-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    if (quickPanel.classList.contains("hidden")) openQuickPanel();
    else closeQuickPanel();
  });
});
quickBackdrop.addEventListener("click", closeQuickPanel);

function renderQuickPanel() {
  renderQuickNow();
  const running = !!timerSubject;
  document.getElementById("quick-subjects").classList.toggle("disabled", running);
  document.querySelectorAll("#quick-subjects .subject-btn").forEach((b) => { b.disabled = running; });
  document.getElementById("quick-study-note").classList.toggle("hidden", !running);
  document.getElementById("quick-bed-btn").classList.toggle("hidden", !!sleepActiveLog);
  document.getElementById("quick-slack-btn").classList.toggle("hidden", !!activationActiveLog);
  document.getElementById("quick-life-section").classList.remove("hidden");
  renderQuickMood();
}

// Now: 1秒ごとに描き直す(タイマーの数字が進むため)。ボタンはdata-actで1か所の委譲ハンドラが拾う
function renderQuickNow() {
  const items = [];
  if (timerSubject) {
    const mode = sessionMode === "countdown" ? "Countdown" : "Timer";
    items.push(`
      <div class="quick-now-card" style="--subject-color:${colorFor(timerSubject)}">
        <div class="quick-now-text">
          <span class="meta">${escapeHtml(timerSubject)} · ${mode}${isPaused ? " · Paused" : ""}</span>
          <span class="quick-now-time">${escapeHtml(document.getElementById("mini-timer-time").textContent)}</span>
        </div>
        <button type="button" class="secondary quick-now-btn" data-act="pause" aria-label="Pause/Resume">${isPaused ? ICONS.play : ICONS.pause}</button>
        <button type="button" class="quick-now-btn" data-act="stop">${ICONS.stop} Stop</button>
      </div>`);
  }
  if (sleepActiveLog) {
    items.push(`
      <div class="quick-now-card sleep">
        <div class="quick-now-text"><span>${ICONS.moon} ${sleepElapsedLabel()}</span></div>
        ${sleepLockedOnThisDevice() ? "" : `<button type="button" class="quick-now-btn" data-act="wake">${ICONS.sun} I'm up<kbd class="key-hint">B</kbd></button>`}
      </div>`);
  }
  if (activationActiveLog) {
    items.push(`
      <div class="quick-now-card slack">
        <div class="quick-now-text"><span>${ICONS.alert} ${activationElapsedLabel()}</span></div>
        <button type="button" class="quick-now-btn" data-act="return">Back to work<kbd class="key-hint">L</kbd></button>
      </div>`);
  }
  if (phoneLockUntilMs && Date.now() < phoneLockUntilMs) {
    items.push(`
      <div class="quick-now-card slack">
        <div class="quick-now-text"><span>${ICONS.lock} ${escapeHtml(phoneLockLabel())}</span></div>
        <span class="meta">Unlock via Mio</span>
      </div>`);
  }
  if (pcLockUntilMs && Date.now() < pcLockUntilMs) {
    items.push(`
      <div class="quick-now-card slack">
        <div class="quick-now-text"><span>${ICONS.lock} ${escapeHtml(pcLockLabel())}</span></div>
        <span class="meta">Unlock via Mio</span>
      </div>`);
  }
  const list = document.getElementById("quick-now-list");
  const html = items.join("");
  // 押している最中に描き直すとタップが失われるため、中身が変わった時だけ差し替える
  if (list.dataset.html !== html) {
    list.innerHTML = html;
    list.dataset.html = html;
  }
  document.getElementById("quick-now-section").classList.toggle("hidden", items.length === 0);
}

document.getElementById("quick-now-list").addEventListener("click", async (e) => {
  const act = e.target.closest("[data-act]")?.dataset.act;
  if (!act) return;
  if (act === "pause") {
    if (isPaused) resumeSession();
    else pauseSession();
    renderQuickPanel();
    return;
  }
  closeQuickPanel();
  if (act === "stop") await stopAndSaveSession();
  else if (act === "wake") await wakeUp();
  else if (act === "return") await returnActivation();
});

// ---- Mood: 数字→ボタン(複数可)→Doneで保存(2026-10-06までは数字を押した瞬間に保存していた) ----
// メニューを開くたびに新しい1回分として始める。Doneを押すまで保存しない(閉じたら捨てる)
const quickMoodPicker = createMoodPicker(document.getElementById("quick-mood-picker"), {
  kind: "moment",
  onChange: (entry) => {
    applyLocalMoodEntry(entry);
    renderQuickMoodStatus();
  },
  onStartTimer: startTimerFromMood,
  onDone: closeQuickPanel,
});

function renderQuickMoodStatus() {
  const status = document.getElementById("quick-mood-status");
  const todays = (lastMoodOverview?.logs || []).filter((r) => r.date === todayStr());
  const last = todays[todays.length - 1];
  status.textContent = quickMoodPicker.entry ? "" : last ? `Last: ${last.score} at ${(last.logged_at || "").slice(11, 16)}` : "Not logged today";
}

function renderQuickMood() {
  quickMoodPicker.refresh();
  renderQuickMoodStatus();
}

// ---- Life / Add / Settings ----

document.getElementById("quick-bed-btn").addEventListener("click", () => {
  closeQuickPanel();
  goToBed();
});
document.getElementById("quick-slack-btn").addEventListener("click", () => {
  closeQuickPanel();
  startSlacking();
});
document.getElementById("quick-phone-lock-btn").addEventListener("click", () => {
  closeQuickPanel();
  openPhoneLockPanel();
});

// ---------- device lock: phone & pc (2026-11-19 / 2026-12-13) ----------

let phoneLockUntilMs = 0;
let phoneLockMode = "strict";
let phoneLockUnlockTimeNz = "";
let phoneLockId = "";
let phoneLockTriggeredAtMs = 0;
let phoneLockTickInterval = null;

let pcLockUntilMs = 0;
let pcLockMode = "strict";
let pcLockUnlockTimeNz = "";
let pcLockId = "";
let pcLockTickInterval = null;

const DEVICE_LOCK_TARGET_KEY = "compass:deviceLockTarget";
let deviceLockPanelTarget = (() => {
  try {
    const saved = localStorage.getItem(DEVICE_LOCK_TARGET_KEY);
    return (saved === "phone" || saved === "pc" || saved === "both") ? saved : "phone";
  } catch {
    return "phone";
  }
})();
let phoneLockPanelMode = "strict";
let phoneLockPanelKind = "duration";

function phoneLockLabel() {
  const remMin = Math.max(1, Math.ceil((phoneLockUntilMs - Date.now()) / 60000));
  const modeText = phoneLockMode === "strict" ? "Strict" : "Study apps ok";
  const untilText = phoneLockUnlockTimeNz ? ` · until ${phoneLockUnlockTimeNz}` : "";
  return `Phone locked · ${remMin} min left${untilText} · ${modeText}`;
}

function pcLockLabel() {
  const remMin = Math.max(1, Math.ceil((pcLockUntilMs - Date.now()) / 60000));
  const modeText = pcLockMode === "strict" ? "Strict" : "Study apps ok";
  const untilText = pcLockUnlockTimeNz ? ` · until ${pcLockUnlockTimeNz}` : "";
  return `PC locked · ${remMin} min left${untilText} · ${modeText}`;
}

function phoneLockAccessibilityMarker() {
  if (!phoneLockId || !phoneLockTriggeredAtMs || phoneLockUntilMs <= Date.now()) return "";
  return `[[JPBLOCKER_LOCK:${phoneLockId}|${phoneLockMode}|${Math.round(phoneLockUntilMs)}|${phoneLockTriggeredAtMs}|${phoneLockUnlockTimeNz || ""}]]`;
}

function updatePhoneLockBanner() {
  const strip = document.getElementById("phone-lock-now");
  const active = phoneLockUntilMs > Date.now();
  strip.classList.toggle("hidden", !active);
  if (active) {
    const marker = phoneLockAccessibilityMarker();
    if (marker) strip.setAttribute("aria-label", `${phoneLockLabel()} ${marker}`);
    else strip.removeAttribute("aria-label");
    document.getElementById("phone-lock-now-label").innerHTML =
      `${ICONS.lock} ${escapeHtml(phoneLockLabel())}` +
      (marker ? ` <span class="lock-a11y-token">${escapeHtml(marker)}</span>` : "");
  } else {
    strip.removeAttribute("aria-label");
  }
  positionNowDock();
}

function updatePcLockBanner() {
  const strip = document.getElementById("pc-lock-now");
  if (!strip) return;
  const active = pcLockUntilMs > Date.now();
  strip.classList.toggle("hidden", !active);
  if (active) {
    document.getElementById("pc-lock-now-label").innerHTML =
      `${ICONS.lock} ${escapeHtml(pcLockLabel())}`;
  }
  positionNowDock();
}

function applyPhoneLockStatus(status) {
  if (status && status.active && status.remaining_sec > 0) {
    phoneLockUntilMs = Date.now() + status.remaining_sec * 1000;
    phoneLockMode = status.mode === "study" ? "study" : "strict";
    phoneLockUnlockTimeNz = status.unlock_time_nz || "";
    if (status.lock_id) phoneLockId = status.lock_id;
    if (!phoneLockTickInterval) {
      phoneLockTickInterval = setInterval(() => {
        if (Date.now() >= phoneLockUntilMs) {
          phoneLockUntilMs = 0;
          clearInterval(phoneLockTickInterval);
          phoneLockTickInterval = null;
        }
        updatePhoneLockBanner();
      }, 15000);
    }
  } else {
    phoneLockUntilMs = 0;
    phoneLockUnlockTimeNz = "";
    phoneLockId = "";
    phoneLockTriggeredAtMs = 0;
    if (phoneLockTickInterval) {
      clearInterval(phoneLockTickInterval);
      phoneLockTickInterval = null;
    }
  }
  updatePhoneLockBanner();
  renderQuickNow();
}

function applyPcLockStatus(status) {
  if (status && status.active && status.remaining_sec > 0) {
    pcLockUntilMs = Date.now() + status.remaining_sec * 1000;
    pcLockMode = status.mode === "study" ? "study" : "strict";
    pcLockUnlockTimeNz = status.unlock_time_nz || "";
    if (status.lock_id) pcLockId = status.lock_id;
    if (!pcLockTickInterval) {
      pcLockTickInterval = setInterval(() => {
        if (Date.now() >= pcLockUntilMs) {
          pcLockUntilMs = 0;
          clearInterval(pcLockTickInterval);
          pcLockTickInterval = null;
        }
        updatePcLockBanner();
      }, 15000);
    }
  } else {
    pcLockUntilMs = 0;
    pcLockUnlockTimeNz = "";
    pcLockId = "";
    if (pcLockTickInterval) {
      clearInterval(pcLockTickInterval);
      pcLockTickInterval = null;
    }
  }
  updatePcLockBanner();
  renderQuickNow();
}

async function loadPhoneLockStatus() {
  try {
    const status = await api("/api/phone-lock");
    applyPhoneLockStatus(status);
  } catch {
    // 読み込み失敗時は直近状態を保つ
  }
}

async function loadPcLockStatus() {
  try {
    const status = await api("/api/pc-lock");
    applyPcLockStatus(status);
  } catch {
    // 読み込み失敗時は直近状態を保つ
  }
}

async function loadDeviceLockStatuses() {
  await Promise.allSettled([loadPhoneLockStatus(), loadPcLockStatus()]);
}

function generateLockId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `lock-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

async function startPhoneLock(minutes, mode, untilTime = null, { silentToast = false } = {}) {
  const lockId = generateLockId();
  const normalizedMode = mode === "study" ? "study" : "strict";
  const estMinutes = untilTime ? (untilTimeMinutesDiff(untilTime) || 45) : (minutes || 45);
  const estUnlockTime = untilTime || (() => {
    const d = new Date(Date.now() + estMinutes * 60000);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  })();

  // 1) サーバー応答を待たずに画面バナー(+AccessibilityService用マーカー)を即座に出す。
  //    Utilityのユーザー補助サービスがこのマーカーを0.1秒で画面から直接読み取って即ロックする。
  phoneLockId = lockId;
  phoneLockTriggeredAtMs = Date.now();
  const optimisticRemainingSec = Math.max(
    phoneLockUntilMs > Date.now() ? Math.ceil((phoneLockUntilMs - Date.now()) / 1000) : 0,
    estMinutes * 60,
  );
  const optimisticMode = (phoneLockUntilMs > Date.now() && phoneLockMode === "strict") ? "strict" : normalizedMode;
  applyPhoneLockStatus({
    active: true,
    remaining_sec: optimisticRemainingSec,
    mode: optimisticMode,
    unlock_time_nz: estUnlockTime,
    lock_id: lockId,
  });
  const marker = phoneLockAccessibilityMarker();
  if (marker) {
    document.title = `Compass ${marker}`;
    setTimeout(() => {
      if (document.title.includes(lockId)) document.title = "Compass";
    }, 15000);
  }
  if (!silentToast) {
    showToast(untilTime ? `Phone locked until ${untilTime}` : `Phone locked for ${estMinutes} min`);
  }

  // 2) バックグラウンドでサーバーへ同期(keepaliveで画面ロック直後でも通信が途切れにくいようにする)
  const payload = untilTime
    ? { until_time: untilTime, mode: normalizedMode, lock_id: lockId, source: "compass" }
    : { minutes, mode: normalizedMode, lock_id: lockId, source: "compass" };
  try {
    const res = await api("/api/phone-lock", {
      method: "POST",
      keepalive: true,
      body: JSON.stringify(payload),
    });
    applyPhoneLockStatus(res);
  } catch (err) {
    // Android側(Utility)のsyncPendingToServerでも再送されるため、ここでは状態を消さない
  }
}

async function startPcLock(minutes, mode, untilTime = null, { silentToast = false } = {}) {
  const lockId = generateLockId();
  const normalizedMode = mode === "study" ? "study" : "strict";
  const estMinutes = untilTime ? (untilTimeMinutesDiff(untilTime) || 45) : (minutes || 45);
  const estUnlockTime = untilTime || (() => {
    const d = new Date(Date.now() + estMinutes * 60000);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  })();

  pcLockId = lockId;
  const optimisticRemainingSec = Math.max(
    pcLockUntilMs > Date.now() ? Math.ceil((pcLockUntilMs - Date.now()) / 1000) : 0,
    estMinutes * 60,
  );
  const optimisticMode = (pcLockUntilMs > Date.now() && pcLockMode === "strict") ? "strict" : normalizedMode;
  applyPcLockStatus({
    active: true,
    remaining_sec: optimisticRemainingSec,
    mode: optimisticMode,
    unlock_time_nz: estUnlockTime,
    lock_id: lockId,
  });
  if (!silentToast) {
    showToast(untilTime ? `PC locked until ${untilTime}` : `PC locked for ${estMinutes} min`);
  }

  const payload = untilTime
    ? { until_time: untilTime, mode: normalizedMode, lock_id: lockId, source: "compass" }
    : { minutes, mode: normalizedMode, lock_id: lockId, source: "compass" };

  try {
    const res = await api("/api/pc-lock", {
      method: "POST",
      keepalive: true,
      body: JSON.stringify(payload),
    });
    applyPcLockStatus(res);
  } catch (err) {
    // 通信失敗時もローカルFocusGuardの同期を待つ
  }
}

function defaultUntilTimeValue() {
  const d = new Date(Date.now() + 60 * 60000);
  const hh = String(d.getHours()).padStart(2, "0");
  return `${hh}:00`;
}

function untilTimeMinutesDiff(hhmm) {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm || "");
  if (!m) return null;
  const now = new Date();
  const target = new Date(now);
  target.setHours(Number(m[1]), Number(m[2]), 0, 0);
  if (target <= now) target.setDate(target.getDate() + 1);
  return Math.max(1, Math.round((target - now) / 60000));
}

function deviceLockTargetLabel() {
  if (deviceLockPanelTarget === "pc") return "PC";
  if (deviceLockPanelTarget === "both") return "phone & PC";
  return "phone";
}

function syncPhoneLockSubmitLabel() {
  const btn = document.getElementById("phone-lock-submit");
  const targetWord = deviceLockTargetLabel();
  const strictBtn = document.getElementById("phone-lock-strict-btn");
  if (strictBtn) {
    strictBtn.textContent = deviceLockPanelTarget === "pc" ? "Strict (lock screen)" : (deviceLockPanelTarget === "both" ? "Strict (full lock)" : "Strict (calls only)");
  }
  const noteEl = document.getElementById("phone-lock-note");
  if (noteEl) {
    if (deviceLockPanelTarget === "pc") {
      noteEl.textContent = "Syncs to FocusGuard within 15 seconds. Once started, early unlock requires Mio's PIN on the approval page.";
    } else if (deviceLockPanelTarget === "both") {
      noteEl.textContent = "Locks both your phone and PC (syncs to FocusGuard within 15s). Early unlock requires Mio's PIN on the approval page.";
    } else {
      noteEl.textContent = "Turns on Do Not Disturb automatically. Once started, early unlock requires Mio's PIN on the approval page.";
    }
  }
  if (phoneLockPanelKind === "until") {
    const val = document.getElementById("phone-lock-until-input").value;
    const diff = untilTimeMinutesDiff(val);
    const preview = document.getElementById("phone-lock-until-preview");
    if (!diff) {
      preview.textContent = "Pick a time";
      btn.textContent = `Lock ${targetWord}`;
    } else if (diff > 720) {
      preview.textContent = "Max 12 hr";
      btn.textContent = `Lock ${targetWord}`;
    } else {
      preview.textContent = `${formatLogDuration(diff)} · until ${val}`;
      btn.textContent = `Lock ${targetWord} until ${val}`;
    }
    return;
  }
  const mins = parseInt(document.getElementById("phone-lock-minutes").value, 10) || 0;
  btn.textContent = mins > 0 ? `Lock ${targetWord} for ${mins} min` : `Lock ${targetWord}`;
  document.querySelectorAll("#phone-lock-presets [data-minutes]").forEach((b) => {
    b.classList.toggle("active", Number(b.dataset.minutes) === mins);
  });
}

function setDeviceLockPanelTarget(target) {
  deviceLockPanelTarget = (target === "pc" || target === "both") ? target : "phone";
  try {
    localStorage.setItem(DEVICE_LOCK_TARGET_KEY, deviceLockPanelTarget);
  } catch {}
  document.querySelectorAll("#device-lock-target-toggle .period-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.target === deviceLockPanelTarget);
  });
  syncPhoneLockSubmitLabel();
}

function setPhoneLockPanelKind(kind) {
  phoneLockPanelKind = kind === "until" ? "until" : "duration";
  document.querySelectorAll("#phone-lock-kind-toggle .period-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.kind === phoneLockPanelKind);
  });
  document.getElementById("phone-lock-presets").classList.toggle("hidden", phoneLockPanelKind !== "duration");
  document.getElementById("phone-lock-until-row").classList.toggle("hidden", phoneLockPanelKind !== "until");
  syncPhoneLockSubmitLabel();
}

function setPhoneLockPanelMode(mode) {
  phoneLockPanelMode = mode === "study" ? "study" : "strict";
  document.querySelectorAll("#phone-lock-mode-toggle .period-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.mode === phoneLockPanelMode);
  });
}

function openPhoneLockPanel() {
  const untilInput = document.getElementById("phone-lock-until-input");
  if (!untilInput.value) untilInput.value = defaultUntilTimeValue();
  setDeviceLockPanelTarget(deviceLockPanelTarget);
  setPhoneLockPanelKind(phoneLockPanelKind);
  setPhoneLockPanelMode(phoneLockPanelMode);
  document.getElementById("phone-lock-backdrop").classList.remove("hidden");
  document.getElementById("phone-lock-panel").classList.remove("hidden");
  document.getElementById("phone-lock-submit").focus({ preventScroll: true });
}

function closePhoneLockPanel() {
  document.getElementById("phone-lock-backdrop").classList.add("hidden");
  document.getElementById("phone-lock-panel").classList.add("hidden");
}

document.getElementById("phone-lock-close").addEventListener("click", closePhoneLockPanel);
document.getElementById("phone-lock-backdrop").addEventListener("click", closePhoneLockPanel);
document.querySelectorAll("#device-lock-target-toggle .period-btn").forEach((btn) => {
  btn.addEventListener("click", () => setDeviceLockPanelTarget(btn.dataset.target));
});
document.querySelectorAll("#phone-lock-kind-toggle .period-btn").forEach((btn) => {
  btn.addEventListener("click", () => setPhoneLockPanelKind(btn.dataset.kind));
});
document.querySelectorAll("#phone-lock-presets [data-minutes]").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.getElementById("phone-lock-minutes").value = btn.dataset.minutes;
    syncPhoneLockSubmitLabel();
  });
});
document.getElementById("phone-lock-minutes").addEventListener("input", syncPhoneLockSubmitLabel);
document.getElementById("phone-lock-until-input").addEventListener("input", syncPhoneLockSubmitLabel);
document.querySelectorAll("#phone-lock-mode-toggle .period-btn").forEach((btn) => {
  btn.addEventListener("click", () => setPhoneLockPanelMode(btn.dataset.mode));
});
document.getElementById("phone-lock-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  let minutes = null;
  let untilTime = null;
  if (phoneLockPanelKind === "until") {
    const val = document.getElementById("phone-lock-until-input").value;
    const diff = untilTimeMinutesDiff(val);
    if (!diff || diff > 720) {
      showToast("Choose a time within the next 12 hours");
      return;
    }
    untilTime = val;
  } else {
    minutes = parseInt(document.getElementById("phone-lock-minutes").value, 10);
    if (!minutes || minutes < 1 || minutes > 720) {
      showToast("Enter a duration between 1 and 720 min");
      return;
    }
  }
  const target = deviceLockPanelTarget;
  const mode = phoneLockPanelMode;
  closePhoneLockPanel();
  if (target === "both") {
    await Promise.all([
      startPhoneLock(minutes, mode, untilTime, { silentToast: true }),
      startPcLock(minutes, mode, untilTime, { silentToast: true }),
    ]);
    showToast(untilTime ? `Phone & PC locked until ${untilTime}` : `Phone & PC locked for ${minutes} min`);
  } else if (target === "pc") {
    await startPcLock(minutes, mode, untilTime);
  } else {
    await startPhoneLock(minutes, mode, untilTime);
  }
});
document.getElementById("todo-fab")?.addEventListener("click", () => {
  openTodoAddPanel();
});
document.getElementById("quick-settings-btn").addEventListener("click", () => {
  closeQuickPanel();
  openSettingsPanel();
});

// ---------- appearance (Dark / Light / Auto, 2026-11-20) ----------
const THEME_STORAGE_KEY = "compass:theme";

function resolveEffectiveTheme(pref) {
  if (pref === "light" || pref === "dark") return pref;
  return window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

function applyThemePref(pref, { persist = true } = {}) {
  const normalized = pref === "light" || pref === "dark" ? pref : "auto";
  const eff = resolveEffectiveTheme(normalized);
  document.documentElement.dataset.theme = eff;
  document.documentElement.dataset.themePref = normalized;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = eff === "light" ? "#f4f6fa" : "#0f131a";
  document.querySelectorAll("#theme-toggle [data-theme-pref]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.themePref === normalized);
  });
  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, normalized);
    } catch {}
  }
}

document.querySelectorAll("#theme-toggle [data-theme-pref]").forEach((btn) => {
  btn.addEventListener("click", () => applyThemePref(btn.dataset.themePref));
});
try {
  applyThemePref(localStorage.getItem(THEME_STORAGE_KEY) || "auto", { persist: false });
  window.matchMedia?.("(prefers-color-scheme: light)")?.addEventListener("change", () => {
    if ((document.documentElement.dataset.themePref || "auto") === "auto") {
      applyThemePref("auto", { persist: false });
    }
  });
} catch {}

// 帯の文字部分をタップしたら⚡メニューを開く(ボタン部分はそれぞれの操作)
["sleep-now", "slack-now"].forEach((id) => {
  document.getElementById(id).addEventListener("click", (e) => {
    if (!e.target.closest("button")) openQuickPanel();
  });
});

// ---------- keyboard shortcuts (2026-09-27) ----------
// PCで開いている時用。1文字キーは入力欄に文字を打っている間は無効(Escだけは入力中でも効く)。
// Ctrl+数字のタブ切替・開始パネルのEnterは上の方で個別に定義済み。

const shortcutPanel = document.getElementById("shortcut-panel");
const shortcutBackdrop = document.getElementById("shortcut-backdrop");

function openShortcutPanel() {
  shortcutPanel.classList.remove("hidden");
  shortcutBackdrop.classList.remove("hidden");
}

function closeShortcutPanel() {
  shortcutPanel.classList.add("hidden");
  shortcutBackdrop.classList.add("hidden");
}

document.getElementById("shortcut-close").addEventListener("click", closeShortcutPanel);
shortcutBackdrop.addEventListener("click", closeShortcutPanel);
document.getElementById("shortcut-open-btn").addEventListener("click", () => {
  document.getElementById("settings-close").click();
  openShortcutPanel();
});

function isTypingTarget(el) {
  return !!el && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));
}

function visiblePanels() {
  return [...document.querySelectorAll(".add-panel")].filter((p) => !p.classList.contains("hidden"));
}

function activeTabId() {
  return document.querySelector(".tab-panel.active")?.id;
}

// S → 数字: 科目ミニメニューを開いて各ボタンに番号を振り、次に押された数字で開始パネルを開く
let subjectPickTimer = null;

// 2026-10-02からはSで⚡メニューを開き、その中の科目に番号を振る(タイマー中は番号なしで開く)
function startSubjectPick() {
  openQuickPanel();
  if (timerSubject) return;
  document.getElementById("quick-subjects").classList.add("numbered");
  clearTimeout(subjectPickTimer);
  subjectPickTimer = setTimeout(endSubjectPick, 5000);
}

function endSubjectPick() {
  clearTimeout(subjectPickTimer);
  subjectPickTimer = null;
  document.getElementById("quick-subjects").classList.remove("numbered");
}

// ⚡メニューのM→数字で気分を記録(2026-10-06)。数字キーは科目選択と共用なので、Mで切り替えてから待つ
let moodPickTimer = null;

function startMoodPick() {
  endSubjectPick();
  document.getElementById("quick-mood-picker").classList.add("keying");
  clearTimeout(moodPickTimer);
  moodPickTimer = setTimeout(endMoodPick, 5000);
}

function endMoodPick() {
  clearTimeout(moodPickTimer);
  moodPickTimer = null;
  document.getElementById("quick-mood-picker").classList.remove("keying");
}

// 数字キーで気分を選び、続けてキーボードでタグを選べるよう最初のタグへフォーカスを移す(0 = 10)
function pickMoodByKey(container, digitKey) {
  const score = digitKey === "0" ? 10 : Number(digitKey);
  container.querySelector(`.mood-scale-btn[data-score="${score}"]`)?.click();
  container.querySelector(".mood-tags:not(.hidden) .mood-tag-btn")?.focus();
}

// タグの並び(列数は画面幅で変わる)の中で、矢印の方向の隣のタグへフォーカスを動かす
function moveMoodTagFocus(btn, key) {
  const btns = [...btn.closest(".mood-tag-grid").querySelectorAll(".mood-tag-btn")];
  const cols = btns.filter((b) => b.offsetTop === btns[0].offsetTop).length || 1;
  const delta = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -cols, ArrowDown: cols }[key] || 0;
  btns[btns.indexOf(btn) + delta]?.focus();
}

// 数字キーで気分を選べる場所: いちばん上のパネルの中の気分欄(⚡メニューは数字が科目選択なのでMで切り替える)、
// またはパネルが無い時のMoodタブ(Moodのサブタブ)
function moodPickerForDigitKeys() {
  const panels = visiblePanels();
  if (panels.length) {
    const top = panels.at(-1);
    return top === quickPanel ? null : top.querySelector(".mood-picker-box");
  }
  const moodSub = document.querySelector('.mood-subpanel[data-sub="mood"]');
  if (activeTabId() === "tab-mood" && moodSub && !moodSub.classList.contains("hidden")) {
    return document.getElementById("mood-tab-picker");
  }
  return null;
}

// [ / ] でToDo・Study・Moodの中のタブを前後に切り替える(端まで行ったら反対側へ回る)
function cycleSubtab(delta) {
  const tab = activeTabId();
  const box = { "tab-study": "study-subtabs", "tab-mood": "mood-subtabs", "tab-todo": "todo-subtabs" }[tab];
  if (!box) return false;
  const btns = [...document.querySelectorAll(`#${box} .period-btn`)];
  const i = Math.max(0, btns.findIndex((b) => b.classList.contains("active")));
  const next = btns[(i + delta + btns.length) % btns.length];
  if (tab === "tab-study") switchStudySubtab(next.dataset.sub);
  else if (tab === "tab-todo") switchTodoSubtab(next.dataset.sub);
  else switchMoodSubtab(next.dataset.sub);
  return true;
}

function isFocusOverlayShown() {
  return !!timerSubject && !overlayMinimized && !document.getElementById("focus-overlay").classList.contains("hidden");
}

function closeTopmostLayer() {
  if (!shortcutPanel.classList.contains("hidden")) {
    closeShortcutPanel();
    return true;
  }
  if (!quickPanel.classList.contains("hidden")) {
    closeQuickPanel();
    return true;
  }
  const panels = visiblePanels();
  if (panels.length) {
    panels[panels.length - 1].querySelector(".panel-close")?.click();
    return true;
  }
  if (isCalSheetOpen()) {
    closeCalSheet();
    return true;
  }
  if (timerSubject && !overlayMinimized && !document.getElementById("focus-overlay").classList.contains("hidden")) {
    minimizeFocusOverlay();
    return true;
  }
  return false;
}

// ToDoタブ: ↑↓(J/K)でカードを選び、Xで完了、Enterで編集(Stackの一覧と同じ割り当て、2026-10-03)。
// Pで選択中カードの▶(タイマー開始パネル)を開く→パネル内はEnterでStart(2026-10-05)。
// 描き直しでカードのDOMが入れ替わるため、選択はtodoのidで覚えておく(変数kbSelectedTodoIdはallTodosの隣)

function visibleTodoCards() {
  return [...document.querySelectorAll("#todo-groups li[data-todo-id]")].filter((li) => li.offsetParent !== null);
}

function setKbSelectedTodo(li) {
  document.querySelectorAll("#todo-groups li.kb-selected").forEach((el) => el.classList.remove("kb-selected"));
  kbSelectedTodoId = li ? Number(li.dataset.todoId) : null;
  if (li) {
    li.classList.add("kb-selected");
    li.scrollIntoView({ block: "nearest" });
  }
}

// 完了・スキップ・削除は一覧をその場で描き直すので、操作前に覚えたカードの要素はもう画面に無い。
// idで描き直し後のカードを探して選び直す(2026-10-06。以前はXの後に枠が消えていた)
function selectTodoCardAfterRender(prevLi) {
  const id = prevLi?.dataset.todoId;
  setKbSelectedTodo(id ? document.querySelector(`#todo-groups li[data-todo-id="${id}"]`) : null);
}

function handleTodoKey(e) {
  const key = e.key.toLowerCase();
  const cards = visibleTodoCards();
  const idx = cards.findIndex((li) => Number(li.dataset.todoId) === kbSelectedTodoId);
  if (e.key === "ArrowDown" || key === "j" || e.key === "ArrowUp" || key === "k") {
    if (!cards.length) return false;
    const step = e.key === "ArrowDown" || key === "j" ? 1 : -1;
    const next = idx === -1 ? (step === 1 ? 0 : cards.length - 1) : Math.min(cards.length - 1, Math.max(0, idx + step));
    setKbSelectedTodo(cards[next]);
    return true;
  }
  if (idx === -1) return false;
  const li = cards[idx];
  if (key === "x") {
    // 完了したカードは下の「Done」に移って見えなくなるので、選択は次のカードへ送る
    const after = cards[idx + 1] || cards[idx - 1] || null;
    li.querySelector("input[type=checkbox]").click();
    selectTodoCardAfterRender(after);
    return true;
  }
  if (e.key === "Delete" || (key === "s" && e.shiftKey)) {
    // 削除(Undoあり)・スキップしたカードは一覧から外れるので、選択は次のカードへ送る(2026-10-06)
    const t = allTodos.find((x) => x.id === kbSelectedTodoId);
    if (!t || t.id == null) return false;
    const after = cards[idx + 1] || cards[idx - 1] || null;
    if (e.key === "Delete") deleteTodo(t);
    else toggleTodoSkip(t);
    selectTodoCardAfterRender(after);
    return true;
  }
  if (key === "p") {
    // ▶が無いカード(完了・スキップ済み、カテゴリ無し)では何もしない
    const playBtn = li.querySelector(".play-btn");
    if (playBtn) playBtn.click();
    return !!playBtn;
  }
  if (e.key === "Enter" && !e.target.closest?.("button, a")) {
    const t = allTodos.find((x) => x.id === kbSelectedTodoId);
    if (t) openTodoDetail(t);
    return !!t;
  }
  return false;
}

// Calendarタブ専用のキー(2026-10-03)。J/KはGoogleカレンダーと同じ割り当て。
// 処理したらtrueを返す(呼ぶ側でpreventDefaultする)。
function handleCalendarKey(e) {
  const key = e.key.toLowerCase();
  if (e.shiftKey) {
    const delta = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
    if (delta) {
      moveCalSelection(delta);
      return true;
    }
    if (key === "n") {
      openEventAddPanel({ kind: "task" });
      return true;
    }
    if (key === "s" && calKbIndex !== -1) {
      const todo = calDayRows()[calKbIndex]?.calTodo;
      if (todo) {
        toggleTodoSkip(todo);
        return true;
      }
    }
    return false;
  }
  if (e.key === "ArrowUp" || e.key === "ArrowDown") {
    const rows = calDayRows();
    if (!rows.length) return false;
    const next = calKbIndex === -1 ? (e.key === "ArrowDown" ? 0 : rows.length - 1) : calKbIndex + (e.key === "ArrowDown" ? 1 : -1);
    setCalKbIndex(Math.max(0, Math.min(rows.length - 1, next)));
    return true;
  }
  if (e.key === "Enter" && calKbIndex !== -1 && !e.target.closest?.("button, a")) {
    calDayRows()[calKbIndex]?.click();
    return true;
  }
  if (e.key === "Delete" && calKbIndex !== -1) {
    const row = calDayRows()[calKbIndex];
    if (row?.calEvent) {
      deleteEventWithUndo(row.calEvent);
      return true;
    }
    if (row?.calTodo) {
      deleteTodo(row.calTodo);
      return true;
    }
    return false;
  }
  if (calKbIndex !== -1 && (key === "x" || key === "p")) {
    const todo = calDayRows()[calKbIndex]?.calTodo;
    if (todo) {
      if (key === "x") toggleTodoDone(todo);
      else if (key === "p" && !isWorkoutTodo(todo)) openStartPanel(todo.category || todo.title, todo.id);
      return true;
    }
  }
  if (e.key === "ArrowLeft" || key === "k") calGoPrev();
  else if (e.key === "ArrowRight" || key === "j") calGoNext();
  else if (key === "t") document.getElementById("cal-today-btn").click();
  else if (key === "m" || key === "w") {
    document.querySelector(`#cal-view-toggle .cal-view-btn[data-view="${key === "m" ? "month" : "week"}"]`).click();
  } else return false;
  return true;
}

// 選んだ日の一覧(予定→ToDo)を↑↓で選ぶ(2026-10-06)。描き直しでDOMが入れ替わるので番号で覚え、
// 日付が変わったら選択を外す(renderCalDayDetailの最後で付け直す)

function calDayRows() {
  return [...document.querySelectorAll("#cal-event-list li.clickable, #cal-todo-list li.clickable")];
}

function setCalKbIndex(i) {
  const rows = calDayRows();
  rows.forEach((r) => r.classList.remove("kb-selected"));
  calKbIndex = i >= 0 && i < rows.length ? i : -1;
  if (calKbIndex !== -1) {
    rows[calKbIndex].classList.add("kb-selected");
    rows[calKbIndex].scrollIntoView({ block: "nearest" });
  }
}

// 選択日をdelta日ずらす。表示中の月/週からはみ出したら表示もそこへ移す
function moveCalSelection(delta) {
  const next = addDaysToDate(selectedCalDate || todayStr(), delta);
  const d = new Date(next + "T00:00:00");
  const outOfView = calViewMode === "week"
    ? calWeekStartOf(next) !== calWeekStart
    : d.getFullYear() !== calYear || d.getMonth() + 1 !== calMonth;
  if (!outOfView) {
    selectCalDate(next);
    return;
  }
  calYear = d.getFullYear();
  calMonth = d.getMonth() + 1;
  calWeekStart = calWeekStartOf(next);
  selectedCalDate = next;
  loadCalendar({ refreshTodayPanel: false });
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (closeTopmostLayer()) e.preventDefault();
    return;
  }
  // Ctrl+Enter: 開いているパネルのフォームを保存(メモ欄など、Enterが改行になる欄からでも)。
  // vocab-app・Stackと同じキー(2026-10-03)
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !e.isComposing) {
    // 気分を付けている途中なら、そのDone(⚡メニュー・Moodタブ、2026-10-06)。
    // 以前は⚡メニューで押すと隠れた「Other」の欄が送られ、Otherタグが勝手に付いていた
    const moodPicker = !quickPanel.classList.contains("hidden")
      ? quickMoodPicker
      : !visiblePanels().length && activeTabId() === "tab-mood"
        ? moodTabPicker
        : null;
    if (moodPicker?.entry) {
      e.preventDefault();
      moodPicker.finish();
      return;
    }
    const topPanel = visiblePanels().at(-1);
    const closestForm = e.target.closest?.(".add-panel form");
    const form =
      (closestForm && !closestForm.closest(".hidden") ? closestForm : null) ||
      (topPanel && [...topPanel.querySelectorAll("form:not(.mood-other-form)")].find((f) => !f.closest(".hidden")));
    if (form) {
      e.preventDefault();
      form.requestSubmit();
    } else if (topPanel) {
      const primaryActionByPanel = {
        "start-panel": "start-begin-btn",
        "wake-mood-panel": "wake-mood-save",
        "return-panel": "return-done-btn",
        "copyweek-panel": "copyweek-commit",
      };
      const btnId = primaryActionByPanel[topPanel.id];
      const btn = btnId ? document.getElementById(btnId) : null;
      if (btn && !btn.classList.contains("hidden") && !btn.disabled) {
        e.preventDefault();
        btn.click();
      }
    } else if (isFocusOverlayShown()) {
      // タイマー画面のSave and stop(2026-10-06)。最小化中は誤って止めないよう効かせない
      e.preventDefault();
      stopAndSaveSession();
    }
    return;
  }
  // パネルを閉じた後も隠れた入力欄にフォーカスが残り、次のSやNが効かなくなっていた(2026-10-06)。
  // 見えない欄にいる時は外してから、普通のキーとして扱う
  if (e.target !== document.body && e.target.closest?.(".hidden")) e.target.blur();
  else if (isTypingTarget(e.target)) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;

  if (moodPickTimer && /^[0-9]$/.test(e.key) && !quickPanel.classList.contains("hidden")) {
    endMoodPick();
    e.preventDefault();
    pickMoodByKey(document.getElementById("quick-mood-picker"), e.key);
    return;
  }

  if (subjectPickTimer && /^[1-9]$/.test(e.key) && !quickPanel.classList.contains("hidden")) {
    const btn = document.querySelectorAll("#quick-subjects .subject-btn")[Number(e.key) - 1];
    endSubjectPick();
    if (btn) {
      e.preventDefault();
      btn.click();
    }
    return;
  }

  if (e.key === " " && timerSubject) {
    e.preventDefault();
    if (isPaused) resumeSession();
    else pauseSession();
    return;
  }

  // ⚡メニューの中: B=Go to bed、L=Slacking(2026-10-03)、T/E=ToDo/Event追加・,=設定・M=気分(2026-10-06)
  if (!quickPanel.classList.contains("hidden")) {
    const key = e.key.toLowerCase();
    if (key === "m") {
      e.preventDefault();
      startMoodPick();
      return;
    }
    // 寝ている間のB・サボり中のLは、Nowの「I'm up」「Back to work」を押す(始めるボタンはその間隠れている)
    const nowAct = { b: sleepActiveLog && "wake", l: activationActiveLog && "return" }[key];
    if (nowAct) {
      const nowBtn = document.querySelector(`#quick-now-list [data-act="${nowAct}"]`);
      if (nowBtn) {
        e.preventDefault();
        endSubjectPick();
        endMoodPick();
        nowBtn.click();
      }
      return;
    }
    const quickAction = {
      b: () => document.getElementById("quick-bed-btn")?.click(),
      l: () => document.getElementById("quick-slack-btn")?.click(),
      p: () => document.getElementById("quick-phone-lock-btn")?.click(),
      t: () => { closeQuickPanel(); openTodoAddPanel(); },
      e: () => { closeQuickPanel(); openEventAddPanel(); },
      ",": () => document.getElementById("quick-settings-btn")?.click(),
    }[key];
    if (quickAction) {
      e.preventDefault(); // 開いたパネルのタイトル欄に文字が入らないように
      endSubjectPick();
      endMoodPick();
      quickAction();
      return;
    }
  }

  // 気分のタグ: 矢印でフォーカスを動かし、Enter/Spaceで選ぶ(ボタン本来の動作)
  if (e.target.classList?.contains("mood-tag-btn") && e.key.startsWith("Arrow")) {
    e.preventDefault();
    moveMoodTagFocus(e.target, e.key);
    return;
  }

  // 気分を聞くパネル(Back to work等)とMoodタブでは、数字キーでそのまま気分を選ぶ(2026-10-06)
  if (/^[0-9]$/.test(e.key)) {
    const picker = moodPickerForDigitKeys();
    if (picker) {
      e.preventDefault();
      pickMoodByKey(picker, e.key);
      return;
    }
  }

  // パネルが開いている間はEsc以外の1文字キーで別のパネルを重ねない
  if (visiblePanels().length) return;

  // Space: 自分のタイマーが無く、ほかの端末でCompassのタイマーが動いている時は、止めるパネルを開く
  // (自分のタイマーがある時の一時停止/再開は上で処理済み。開くだけで止まりはしない、2026-10-03)
  if (e.key === " " && peerSessionStatus?.source === "compass") {
    e.preventDefault();
    openPeerStopPanel();
    return;
  }

  // / で検索、, で設定(4アプリ共通の割り当て、2026-10-03)
  if (e.key === "/") {
    e.preventDefault();
    if (activeTabId() !== "tab-todo") switchTab("tab-todo");
    if (typeof switchTodoSubtab === "function") switchTodoSubtab("list");
    document.getElementById("todo-search").focus();
    return;
  }
  if (e.key === ",") {
    e.preventDefault();
    openSettingsPanel();
    return;
  }

  if ((e.key === "[" || e.key === "]") && cycleSubtab(e.key === "]" ? 1 : -1)) {
    e.preventDefault();
    return;
  }

  if (activeTabId() === "tab-todo" && handleTodoKey(e)) {
    e.preventDefault();
    return;
  }

  if (activeTabId() === "tab-calendar" && handleCalendarKey(e)) {
    e.preventDefault();
    return;
  }

  if (handleScreenKey(e)) {
    e.preventDefault();
    return;
  }

  const key = e.key.toLowerCase();
  if (e.key === "?") {
    e.preventDefault();
    openShortcutPanel();
  } else if (key === "n") {
    const tab = activeTabId();
    if (tab === "tab-todo") openTodoAddPanel();
    else if (tab === "tab-calendar") openEventAddPanel();
    else return;
    e.preventDefault(); // 開いたパネルのタイトル欄に「n」が入らないように
  } else if (key === "s") {
    e.preventDefault();
    startSubjectPick();
  }
});

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/service-worker.js").catch(() => {});
  navigator.serviceWorker.addEventListener("message", (event) => {
    if (event.data && event.data.type === "navigate" && event.data.url && event.data.url.includes("#bedtime")) {
      openBedtimePanel();
    }
    if (event.data && event.data.type === "navigate" && event.data.url && event.data.url.includes("#tree")) {
      openLifeTree();
    }
  });
}
