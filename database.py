import os
import threading
from pathlib import Path

import libsql

DB_PATH = Path(__file__).parent / "data.db"
TURSO_DATABASE_URL = os.environ.get("TURSO_DATABASE_URL")
TURSO_AUTH_TOKEN = os.environ.get("TURSO_AUTH_TOKEN")

SCHEMA = """
CREATE TABLE IF NOT EXISTS todos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    category TEXT,
    priority TEXT DEFAULT 'medium',
    done INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now')),
    completed_at TEXT,
    due_date TEXT,
    due_time TEXT,
    recurrence TEXT
);

CREATE TABLE IF NOT EXISTS study_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subject TEXT NOT NULL,
    minutes INTEGER NOT NULL,
    note TEXT,
    logged_at TEXT DEFAULT (datetime('now')),
    start_trigger TEXT
);

CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    category TEXT,
    date TEXT NOT NULL,
    start_time TEXT NOT NULL,
    end_time TEXT NOT NULL,
    recurrence TEXT,
    recurrence_until TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    notify_offset_minutes INTEGER,
    last_notified_occurrence TEXT,
    note TEXT
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    endpoint TEXT UNIQUE NOT NULL,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
);

CREATE TABLE IF NOT EXISTS activation_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    triggered_at TEXT NOT NULL,
    note TEXT,
    returned_at TEXT,
    reminded_at TEXT,
    mood TEXT,
    mood_reason TEXT
);

CREATE TABLE IF NOT EXISTS mood_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date TEXT NOT NULL,
    score INTEGER NOT NULL,
    note TEXT,
    reason TEXT,
    logged_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_mood_logs_date ON mood_logs(date);

-- 気分と比べるための日ごとの天気(Open-Meteo、2026-10-03)。1度取った日は取り直さない。
-- locationは取得した時点の場所(waiuku / kyodo)。帰国後も過去の日はNZの天気のまま残る
CREATE TABLE IF NOT EXISTS weather_daily (
    date TEXT PRIMARY KEY,
    location TEXT NOT NULL,
    precip_mm REAL,
    sunshine_h REAL,
    temp_max REAL,
    temp_min REAL,
    weather_code INTEGER,
    fetched_at TEXT DEFAULT (datetime('now'))
);

-- 日記(Obsidian Diaryスキル)・英検準1級ライティング(Obsidian eiken-writingスキル)の採点結果。
-- 採点の実体はObsidianのfrontmatterにあり、ここはCompassでグラフ表示するためのミラー(採点skill側からPOSTされる)。
CREATE TABLE IF NOT EXISTS diary_scores (
    date TEXT PRIMARY KEY,
    style TEXT,
    task REAL NOT NULL,
    coherence REAL NOT NULL,
    lexical REAL NOT NULL,
    grammar REAL NOT NULL,
    overall REAL NOT NULL,
    logged_at TEXT DEFAULT (datetime('now'))
);

-- sessionは同日の何回目か(1始まり)。Obsidian側のファイル名 YYYY-MM-DD.md → 1、YYYY-MM-DD-2.md → 2 に対応。
CREATE TABLE IF NOT EXISTS eiken_writing_scores (
    date TEXT NOT NULL,
    session INTEGER NOT NULL DEFAULT 1,
    summary_content REAL,
    summary_structure REAL,
    summary_vocab REAL,
    summary_grammar REAL,
    summary_total16 INTEGER,
    summary_word_count INTEGER,
    essay_content REAL,
    essay_structure REAL,
    essay_vocab REAL,
    essay_grammar REAL,
    essay_total16 INTEGER,
    essay_word_count INTEGER,
    logged_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (date, session)
);

-- 一橋 自由英作文(Obsidian hitotsubashi-writingスキル、2026-09-26〜)の採点結果。英検ライティングの後継。
-- formatは出題形式(picture/message/choice/opinion)。各観点0-100、overallは3観点の平均。
CREATE TABLE IF NOT EXISTS hitotsubashi_writing_scores (
    date TEXT NOT NULL,
    session INTEGER NOT NULL DEFAULT 1,
    format TEXT,
    content REAL NOT NULL,
    organization REAL NOT NULL,
    language REAL NOT NULL,
    overall REAL NOT NULL,
    word_count INTEGER,
    logged_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (date, session)
);

-- Stack(カードアプリ、2026-09-27〜)から送られる1日・科目ごとの復習成績。Scoresタブに表示する。
-- 正答率 = correct / reviews(Good・Easyを押した割合)、習得 = 復習間隔21日以上のカード枚数。
CREATE TABLE IF NOT EXISTS stack_scores (
    date TEXT NOT NULL,
    subject TEXT NOT NULL,
    reviews INTEGER NOT NULL,
    correct INTEGER NOT NULL,
    mastered INTEGER NOT NULL,
    total INTEGER NOT NULL,
    logged_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (date, subject)
);

CREATE TABLE IF NOT EXISTS sleep_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bedtime_at TEXT NOT NULL,
    wake_at TEXT,
    logged_at TEXT DEFAULT (datetime('now'))
);

-- deviceは'phone'(JpBlocker)/'pc'/'tablet'(FocusGuard)。
-- 2026-09-14、スマホ利用時間連動機能(JpBlocker×study-tracker)のPC/タブレット対応で
-- date単独PKからdevice込みの複合PKに変更(旧スキーマからの移行はdatabase.py _migrate()側で行う)。
CREATE TABLE IF NOT EXISTS screen_time_logs (
    date TEXT NOT NULL,
    device TEXT NOT NULL DEFAULT 'phone',
    total_minutes INTEGER NOT NULL,
    by_app TEXT,
    updated_at TEXT DEFAULT (datetime('now')),
    -- 時間帯別(2026-11-06)。{"時(0-23, 端末のローカル時刻)": 分}のJSON。予算日は3時始まりなので
    -- 0〜2時は日付の翌朝分。古いクライアントは送らないのでNULL(その時は上書きしない)
    by_hour TEXT,
    PRIMARY KEY (date, device)
);

-- JpBlocker(Android)のPIN第三者管理+時間遅延ガード用。
-- PINの実体(pin_hash/pin_saltキー)はsettingsテーブルに間借りする。ここは
-- 「保留中の設定変更」だけを扱う(action_type/payloadはJpBlocker側のPendingActionと1:1対応)。
CREATE TABLE IF NOT EXISTS pending_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action_type TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now')),
    apply_after TEXT NOT NULL,
    applied INTEGER DEFAULT 0,
    applied_at TEXT
);

-- Compassの勉強セッション1回ごとの控え(2026-10-14)。記録されずに終わったセッション(Discard・
-- 放置して4時間切れ)を数えて見える化するため。セッションを立ててゲームで遊び、最後にDiscardする
-- 抜け道があった(10/9)。study_logsにはsession_id列が無いので、保存されたかどうかはここで持つ。
-- 時刻はstudy_logs.logged_atと同じNZのwall-clock(nz_now_naive)で、予算日(3時区切り)でそのまま切れる
CREATE TABLE IF NOT EXISTS session_history (
    session_id TEXT PRIMARY KEY,
    subject TEXT,
    device TEXT,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    saved INTEGER NOT NULL DEFAULT 0
);

-- ブロックの部品(Brave拡張・JpBlockerのユーザー補助等)が手でオフにされていないかの見張り
-- (2026-10-14)。端末(FocusGuard/JpBlocker)が1分ごとに部品ごとのon/offを送り、前回から
-- 変わった時だけTelegramで知らせる。時刻はすべてUTC(utc_now_naive)
CREATE TABLE IF NOT EXISTS guard_components (
    device TEXT NOT NULL,
    component TEXT NOT NULL,
    state TEXT NOT NULL,
    changed_at TEXT NOT NULL,
    PRIMARY KEY (device, component)
);
-- 端末ごとの最終報告時刻。silent_alerted=1は「連絡が途絶えた」通知を送り済み
CREATE TABLE IF NOT EXISTS guard_devices (
    device TEXT PRIMARY KEY,
    last_seen TEXT NOT NULL,
    silent_alerted INTEGER NOT NULL DEFAULT 0
);
-- on/offが変わった記録(後で美緒や自分が振り返れるように残す)
CREATE TABLE IF NOT EXISTS guard_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device TEXT NOT NULL,
    component TEXT NOT NULL,
    state TEXT NOT NULL,
    at TEXT NOT NULL
);

-- 人生ツリー(2026-10-30): 目標の階層。parent_idがNULLの行が枝(A〜E)で、codeとlabelはToDoの行に出すラベル用。
-- kind: achieve(達成型)/maintain(維持型)/explore(探索型)/avoid(やらないこと)。
-- auto_sourceがある目標は、現在値をCompassの記録・Drillから毎回計算する(main.pyのLIFE_TREE_AUTO_SOURCES)。
-- todo_matchは「どのToDoがこの目標の分か」の自動判定("category:world,title:ライティング"のようにカンマ区切り)。
-- 目標の追加・組み替えは画面ではなく、チャットでAIがAPIから行う前提。
-- (名前がlife_goalsなのは、最初期のMVPの使われていないgoalsテーブル(title, doneだけ)が既存DBに残っているため)
CREATE TABLE IF NOT EXISTS life_goals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    parent_id INTEGER,
    code TEXT,
    label TEXT,
    title TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'achieve',
    is_main INTEGER NOT NULL DEFAULT 0,
    deadline TEXT,
    target_value REAL,
    current_value REAL,
    unit TEXT,
    auto_source TEXT,
    todo_match TEXT,
    note TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    snooze_until TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
);


-- 週次フィードバック(2026-10-30): 毎週日曜にPCのGemini(agy)が、Compassの実績と目標のズレを書いて送ってくる。
-- week_ofはその週の月曜(NZ)。同じ週を送り直したら上書きする
CREATE TABLE IF NOT EXISTS weekly_feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    week_of TEXT NOT NULL UNIQUE,
    summary TEXT,
    body TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
);

-- AIエージェント間伝言板(2026-12-04): Antigravity(PC)とMuse(クラウド常駐)が
-- コピペなしで非同期に伝言・Obsidian反映依頼をやり取りするための受信箱。
-- 認証はAGENT_BRIDGE_TOKENで行う。
CREATE TABLE IF NOT EXISTS agent_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sender TEXT NOT NULL,
    recipient TEXT NOT NULL,
    subject TEXT,
    body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'unread',
    ack_note TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    acked_at TEXT
);
"""

DEFAULT_CATEGORIES = ("英語", "数学", "世界史", "その他")

# 旧来の気分の理由 → 新しいボタン(2026-10-03)。_migrate()の1度きりの振り分けで使う
MOOD_REASON_TO_TAG = {
    "Not feeling well": "Tired",
    "Lack of sleep": "Tired",
    "Fatigue": "Tired",
    "Relationship stress": "Stressed",
    "Couldn't communicate in English": "English",
    "Communicated well in English": "English",
    "Study went well": "Study",
    "Nothing in particular": "Meh",
}


# リクエストのたびに(特にTursoのようなリモートDBへ)新規接続を張ると、往復のたびに接続
# 確立のコストがかかり、起動直後の一斉読み込みが遅くなる原因になっていた。
# FastAPIの同期routeはスレッドプールで実行されるため、スレッドごとに1本だけ接続を作って
# 使い回す(スレッド間で同じ接続を共有しない=libsqlクライアントのスレッド安全性を気にしなくてよい)。
_local = threading.local()


def _open_connection():
    if TURSO_DATABASE_URL:
        return libsql.connect(database=TURSO_DATABASE_URL, auth_token=TURSO_AUTH_TOKEN)
    return libsql.connect(str(DB_PATH))


# 書き込みは同時に1本だけにする(2026-09-28)。libsqlはTursoとの通信を待つ間もPythonのGILを握ったまま
# なので、2本の書き込みが同時に来ると「先に書き込み権を取ったAのcommit」が「Aの書き込み権が空くのを
# 待つB」にGILを奪われて進めず、Turso側でAのトランザクションが"idle for too long"として取り消されていた
# (カレンダーの×を続けて押すと一部の削除が500になり、消した予定が戻ってくる不具合の原因)。
# Lock.acquireはGILを手放して待つので、ここで順番待ちさせればAのcommitは止まらない。
_write_lock = threading.Lock()
_WRITE_LOCK_TIMEOUT_S = 15  # commit漏れ等で解放されなかった場合でも、永久に止まらないための上限

_READ_PREFIXES = ("SELECT", "PRAGMA", "EXPLAIN")


def _is_write(name, args):
    if name == "executescript":
        return True
    if name not in ("execute", "executemany") or not args:
        return False
    return not str(args[0]).lstrip().upper().startswith(_READ_PREFIXES)


class _PooledConnection:
    """生のlibsql接続をラップし、close()を無視して接続をスレッドローカルに使い回すためのプロキシ。
    main.py側は今まで通り get_connection() → 使う → close() という書き方のままでよい。"""

    def __init__(self, conn):
        self._conn = conn
        self._holds_write_lock = False

    def close(self):
        # 実際には閉じない。次のリクエスト(同じスレッド)でも同じ接続を使い回す。
        pass

    def _release_write_lock(self):
        if self._holds_write_lock:
            self._holds_write_lock = False
            try:
                _write_lock.release()
            except RuntimeError:
                pass

    def _acquire_write_lock(self):
        if self._holds_write_lock:
            return
        self._holds_write_lock = _write_lock.acquire(timeout=_WRITE_LOCK_TIMEOUT_S)

    def _reconnect(self):
        try:
            self._conn.close()
        except Exception:
            pass
        self._conn = _open_connection()

    def _discard_leftover_transaction(self):
        """前のリクエストがcommitせずに終わった場合の後始末(書き込み権と開きっぱなしのトランザクションを捨てる)"""
        if not self._holds_write_lock:
            return
        try:
            self._conn.rollback()
        except Exception:
            self._reconnect()
        self._release_write_lock()

    def __getattr__(self, name):
        attr = getattr(self._conn, name)
        if not callable(attr):
            return attr

        def wrapper(*args, **kwargs):
            if _is_write(name, args):
                self._acquire_write_lock()
            was_in_transaction = self._conn.in_transaction
            try:
                return getattr(self._conn, name)(*args, **kwargs)
            except Exception:
                # 接続そのものが壊れている可能性があるため張り直す。トランザクションの外で失敗した
                # 1文(=まだ何も書き込まれていない)なら、新しい接続で1回だけやり直す
                # (しばらく使っていない接続はTurso側で切られていて、最初の1文が失敗することがある)。
                self._reconnect()
                if name in ("execute", "executemany") and not was_in_transaction:
                    try:
                        return getattr(self._conn, name)(*args, **kwargs)
                    except Exception:
                        self._reconnect()
                        self._release_write_lock()
                        raise
                self._release_write_lock()
                raise
            finally:
                if name in ("commit", "rollback"):
                    self._release_write_lock()

        return wrapper


def get_connection():
    cached = getattr(_local, "conn", None)
    if cached is not None:
        cached._discard_leftover_transaction()
        return cached
    proxy = _PooledConnection(_open_connection())
    _local.conn = proxy
    return proxy


def rows_to_dicts(cursor):
    columns = [col[0] for col in cursor.description]
    return [dict(zip(columns, row)) for row in cursor.fetchall()]


def row_to_dict(cursor, row):
    if row is None:
        return None
    columns = [col[0] for col in cursor.description]
    return dict(zip(columns, row))


def init_db():
    conn = get_connection()
    conn.executescript(SCHEMA)
    conn.commit()
    _migrate(conn)
    _seed_categories(conn)
    conn.close()


def _migrate(conn):
    cols = [row[1] for row in conn.execute("PRAGMA table_info(todos)").fetchall()]
    if "due_date" not in cols:
        conn.execute("ALTER TABLE todos ADD COLUMN due_date TEXT")
    if "recurrence" not in cols:
        conn.execute("ALTER TABLE todos ADD COLUMN recurrence TEXT")
    if "due_time" not in cols:
        conn.execute("ALTER TABLE todos ADD COLUMN due_time TEXT")
    if "notify_offset_minutes" not in cols:
        conn.execute("ALTER TABLE todos ADD COLUMN notify_offset_minutes INTEGER")
    if "notified_at" not in cols:
        conn.execute("ALTER TABLE todos ADD COLUMN notified_at TEXT")
    if "note" not in cols:
        conn.execute("ALTER TABLE todos ADD COLUMN note TEXT")
    if "skipped" not in cols:
        conn.execute("ALTER TABLE todos ADD COLUMN skipped INTEGER DEFAULT 0")
    if "skipped_at" not in cols:
        conn.execute("ALTER TABLE todos ADD COLUMN skipped_at TEXT")
    # 'overdue' = 期限切れで自動スキップされた(=やり損ねた)もの。NULLは自分で「やらない」と決めたスキップ
    if "skip_reason" not in cols:
        conn.execute("ALTER TABLE todos ADD COLUMN skip_reason TEXT")
    # 月カレンダーのマス目にこのToDoを出すか(2026-10-02)。単発=1・繰り返し=0が初期値
    # (繰り返しの勉強ToDoは完了済みの行が毎日残るので、出すと過去の日が埋まる)。既存行もこの規則で埋める
    if "show_on_calendar" not in cols:
        conn.execute("ALTER TABLE todos ADD COLUMN show_on_calendar INTEGER")
        conn.execute(
            "UPDATE todos SET show_on_calendar = CASE WHEN COALESCE(recurrence, '') = '' THEN 1 ELSE 0 END"
        )
    # 人生ツリー(2026-10-30): このToDoがどの目標(life_goals.id)の分か。NULLなら目標側のtodo_matchで自動判定する
    if "life_goal_id" not in cols:
        conn.execute("ALTER TABLE todos ADD COLUMN life_goal_id INTEGER")
    # 「今は動かさない」と決めた目標(と、その下)は、この日まで「手当てが必要」に数えない(2026-10-30)
    goal_cols = [row[1] for row in conn.execute("PRAGMA table_info(life_goals)").fetchall()]
    if "snooze_until" not in goal_cols:
        conn.execute("ALTER TABLE life_goals ADD COLUMN snooze_until TEXT")
    conn.execute("UPDATE todos SET recurrence = 'mon,tue,wed,thu,fri,sat,sun' WHERE recurrence = 'daily'")
    conn.execute("UPDATE todos SET recurrence = 'mon,tue,wed,thu,fri' WHERE recurrence = 'weekdays'")

    event_cols = [row[1] for row in conn.execute("PRAGMA table_info(events)").fetchall()]
    if "notify_offset_minutes" not in event_cols:
        conn.execute("ALTER TABLE events ADD COLUMN notify_offset_minutes INTEGER")
    if "last_notified_occurrence" not in event_cols:
        conn.execute("ALTER TABLE events ADD COLUMN last_notified_occurrence TEXT")
    if "note" not in event_cols:
        conn.execute("ALTER TABLE events ADD COLUMN note TEXT")
    # 複数日の予定(2026-11-05): 終日の予定だけ、dateからend_date(含む)までを1つの予定として扱う。
    # colorはその予定だけカテゴリ色を上書きする(NULL=カテゴリの色)
    if "end_date" not in event_cols:
        conn.execute("ALTER TABLE events ADD COLUMN end_date TEXT")
    if "color" not in event_cols:
        conn.execute("ALTER TABLE events ADD COLUMN color TEXT")

    activation_cols = [row[1] for row in conn.execute("PRAGMA table_info(activation_logs)").fetchall()]
    if "mood" not in activation_cols:
        conn.execute("ALTER TABLE activation_logs ADD COLUMN mood TEXT")
    if "mood_reason" not in activation_cols:
        conn.execute("ALTER TABLE activation_logs ADD COLUMN mood_reason TEXT")

    mood_log_cols = [row[1] for row in conn.execute("PRAGMA table_info(mood_logs)").fetchall()]
    if "reason" not in mood_log_cols:
        conn.execute("ALTER TABLE mood_logs ADD COLUMN reason TEXT")

    # 旧スキーマは date に UNIQUE 制約があり1日1件しか記録できなかった。
    # 1日に複数回記録できるよう、UNIQUE制約なしのテーブルに作り直す(SQLiteはUNIQUE制約を直接DROPできない)。
    mood_unique_date = False
    for idx in conn.execute("PRAGMA index_list(mood_logs)").fetchall():
        idx_name, idx_unique = idx[1], idx[2]
        if idx_unique:
            idx_cols = [c[2] for c in conn.execute(f"PRAGMA index_info({idx_name})").fetchall()]
            if idx_cols == ["date"]:
                mood_unique_date = True
                break
    if mood_unique_date:
        conn.execute("ALTER TABLE mood_logs RENAME TO mood_logs_old")
        conn.execute(
            """
            CREATE TABLE mood_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                date TEXT NOT NULL,
                score INTEGER NOT NULL,
                note TEXT,
                reason TEXT,
                logged_at TEXT DEFAULT (datetime('now'))
            )
            """
        )
        conn.execute(
            "INSERT INTO mood_logs (id, date, score, note, reason, logged_at) "
            "SELECT id, date, score, note, reason, logged_at FROM mood_logs_old"
        )
        conn.execute("DROP TABLE mood_logs_old")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_mood_logs_date ON mood_logs(date)")

    # 気分のボタン再設計(2026-10-03、Obsidian「2026-10-02_Compass気分記録の見直し(ボタン再設計).md」)。
    # tags = 選んだボタン(JSON配列、複数可)。新しい表にせずここに持つのは、表示のたびのTurso往復を増やさないため。
    # kind = wake(起床時)/ moment(その場)/ day(寝る前の1日の振り返り)/ slacking(Back to work時)。NULLは移行前の記録
    # activation_log_id = kind='slacking' の時、どのサボり記録のあとに付けた気分か
    mood_log_cols = [row[1] for row in conn.execute("PRAGMA table_info(mood_logs)").fetchall()]
    if "tags" not in mood_log_cols:
        conn.execute("ALTER TABLE mood_logs ADD COLUMN tags TEXT")
    if "kind" not in mood_log_cols:
        conn.execute("ALTER TABLE mood_logs ADD COLUMN kind TEXT")
    if "activation_log_id" not in mood_log_cols:
        conn.execute("ALTER TABLE mood_logs ADD COLUMN activation_log_id INTEGER")
    # 過去の理由(reason)を新しいボタンに振り分ける(1度だけ)。reason列はそのまま残す。
    # 対応がない理由(Felt motivated / Slept well / Something fun happened)はtagsを空のままにし、画面ではreasonを出す
    done_key = "migrated_mood_reason_to_tags"
    if conn.execute("SELECT 1 FROM settings WHERE key = ?", (done_key,)).fetchone() is None:
        for reason, tag in MOOD_REASON_TO_TAG.items():
            conn.execute(
                "UPDATE mood_logs SET tags = ? WHERE reason = ? AND tags IS NULL",
                (f'["{tag}"]', reason),
            )
        conn.execute("INSERT INTO settings (key, value) VALUES (?, '1')", (done_key,))

    study_log_cols = [row[1] for row in conn.execute("PRAGMA table_info(study_logs)").fetchall()]
    if "start_trigger" not in study_log_cols:
        conn.execute("ALTER TABLE study_logs ADD COLUMN start_trigger TEXT")
    # Compassのタイマーで計った記録なら1(2026-10-05)。スクリーンタイム予算の勉強ボーナスは
    # これを見る。以前はstart_triggerの有無で判定していたが、start_triggerは開始時に任意で選ぶ
    # 「きっかけ」なので、選ばずに始めたタイマーの記録が手入力と区別できずボーナス0になっていた
    if "timed" not in study_log_cols:
        conn.execute("ALTER TABLE study_logs ADD COLUMN timed INTEGER")
    # vocab-app連携(復習セッションの自動記録)用。件数の単位はunitで区別する("words"等)。
    # 既存のタイマー/手動入力レコードはcount/unitとも常にNULLのまま。
    if "count" not in study_log_cols:
        conn.execute("ALTER TABLE study_logs ADD COLUMN count INTEGER")
    if "unit" not in study_log_cols:
        conn.execute("ALTER TABLE study_logs ADD COLUMN unit TEXT")
    # unit="pages"の時だけ使う、Readセッションの開始/終了ページ番号(vocab-app側BookReader)。
    # ログ一覧で「count(差分)」ではなく「p.120–148」のような範囲表示をするために別カラムで持つ
    if "page_start" not in study_log_cols:
        conn.execute("ALTER TABLE study_logs ADD COLUMN page_start INTEGER")
    if "page_end" not in study_log_cols:
        conn.execute("ALTER TABLE study_logs ADD COLUMN page_end INTEGER")

    # 日記採点の比較精度対策(2026-10-11)。language=lexical+grammar(0〜50、Taskを除いた英語力の指標)、
    # words/errors/per100w=Today本文の語数・客観的な誤り(grammar+vocab)の件数・100語あたりの誤り件数。
    # 導入前の行はNULLのまま(Obsidian側で再採点した分だけdiaryスキルから埋め直される)
    diary_score_cols = [row[1] for row in conn.execute("PRAGMA table_info(diary_scores)").fetchall()]
    for col, typ in (("language", "REAL"), ("words", "INTEGER"), ("errors", "INTEGER"), ("per100w", "REAL")):
        if col not in diary_score_cols:
            conn.execute(f"ALTER TABLE diary_scores ADD COLUMN {col} {typ}")

    # screen_time_logsをdate単独PKからdevice込みの複合PKへ移行(2026-09-14、PC/タブレット対応)。
    # SQLiteはPRIMARY KEYを直接変更できないため、mood_logsの時と同じリネーム→作り直し→コピー手順を使う。
    screen_time_cols = [row[1] for row in conn.execute("PRAGMA table_info(screen_time_logs)").fetchall()]
    if screen_time_cols and "device" not in screen_time_cols:
        conn.execute("ALTER TABLE screen_time_logs RENAME TO screen_time_logs_old")
        conn.execute(
            """
            CREATE TABLE screen_time_logs (
                date TEXT NOT NULL,
                device TEXT NOT NULL DEFAULT 'phone',
                total_minutes INTEGER NOT NULL,
                by_app TEXT,
                updated_at TEXT DEFAULT (datetime('now')),
                PRIMARY KEY (date, device)
            )
            """
        )
        # 旧データは全件JpBlocker(スマホ)由来なのでdevice='phoneで移す
        conn.execute(
            "INSERT INTO screen_time_logs (date, device, total_minutes, by_app, updated_at) "
            "SELECT date, 'phone', total_minutes, by_app, updated_at FROM screen_time_logs_old"
        )
        conn.execute("DROP TABLE screen_time_logs_old")

    # 時間帯別の列(2026-11-06)。既存行はNULLのまま(過去分の時間帯は復元できない)
    screen_time_cols = [row[1] for row in conn.execute("PRAGMA table_info(screen_time_logs)").fetchall()]
    if screen_time_cols and "by_hour" not in screen_time_cols:
        conn.execute("ALTER TABLE screen_time_logs ADD COLUMN by_hour TEXT")

    # eiken_writing_scoresをdate単独PKから(date, session)の複合PKへ移行(2026-09-26、1日複数回の練習に対応)。
    # screen_time_logsと同じリネーム→作り直し→コピー手順。既存行は全て session=1 として移す。
    eiken_cols = [row[1] for row in conn.execute("PRAGMA table_info(eiken_writing_scores)").fetchall()]
    if eiken_cols and "session" not in eiken_cols:
        score_cols = (
            "summary_content, summary_structure, summary_vocab, summary_grammar, "
            "summary_total16, summary_word_count, essay_content, essay_structure, "
            "essay_vocab, essay_grammar, essay_total16, essay_word_count, logged_at"
        )
        conn.execute("ALTER TABLE eiken_writing_scores RENAME TO eiken_writing_scores_old")
        conn.execute(
            """
            CREATE TABLE eiken_writing_scores (
                date TEXT NOT NULL,
                session INTEGER NOT NULL DEFAULT 1,
                summary_content REAL,
                summary_structure REAL,
                summary_vocab REAL,
                summary_grammar REAL,
                summary_total16 INTEGER,
                summary_word_count INTEGER,
                essay_content REAL,
                essay_structure REAL,
                essay_vocab REAL,
                essay_grammar REAL,
                essay_total16 INTEGER,
                essay_word_count INTEGER,
                logged_at TEXT DEFAULT (datetime('now')),
                PRIMARY KEY (date, session)
            )
            """
        )
        conn.execute(
            f"INSERT INTO eiken_writing_scores (date, session, {score_cols}) "
            f"SELECT date, 1, {score_cols} FROM eiken_writing_scores_old"
        )
        conn.execute("DROP TABLE eiken_writing_scores_old")

    # ToDo達成率(スクリーンタイム予算・ToDo stats)に「勉強として数える」カテゴリかどうか(2026-10-02)。
    # 玉ねぎを買う等の生活ToDoが勉強の達成率に混ざらないようにする。列を足した初回だけ、
    # 生活・雑務用のother(旧名その他)をオフにする(以後のオン/オフは設定画面で切り替える)
    cat_cols = [row[1] for row in conn.execute("PRAGMA table_info(categories)").fetchall()]
    # カテゴリの色を固定する(2026-11-05)。それまでは並び順(id順)で7色を自動で割り当てていたので、
    # 列を足した初回だけ今見えている色をそのまま保存する(見た目が変わらないように)
    if "color" not in cat_cols:
        conn.execute("ALTER TABLE categories ADD COLUMN color TEXT")
    # 色が未設定のカテゴリ(初回の移行・初期カテゴリ)に、id順の今の自動配色を保存する。何度走っても同じ結果
    for i, (cat_id, color) in enumerate(conn.execute("SELECT id, color FROM categories ORDER BY id ASC").fetchall()):
        if not color:
            conn.execute(
                "UPDATE categories SET color = ? WHERE id = ?", (CATEGORY_COLOR_PALETTE[i % len(CATEGORY_COLOR_PALETTE)], cat_id)
            )
    if "counts_as_study" not in cat_cols:
        conn.execute("ALTER TABLE categories ADD COLUMN counts_as_study INTEGER NOT NULL DEFAULT 1")
        conn.execute("UPDATE categories SET counts_as_study = 0 WHERE name IN ('other', 'その他')")

    # 毎日の勉強ToDoは「繰り返し」ではなく、study-tracker-planスキルが毎日1件ずつ単発で作っていたため、
    # show_on_calendarの初期値(単発=ON)のままだとカレンダーのマスが埋まった(2026-10-02、本番で判明)。
    # 一度だけ、勉強カテゴリの既存ToDoをOFFにする(以後スキルはOFFで登録する)。済んだ印はsettingsに残す
    done_key = "migrated_show_on_calendar_study_off"
    if conn.execute("SELECT 1 FROM settings WHERE key = ?", (done_key,)).fetchone() is None:
        conn.execute(
            "UPDATE todos SET show_on_calendar = 0 "
            "WHERE category IN (SELECT name FROM categories WHERE counts_as_study = 1)"
        )
        conn.execute("INSERT INTO settings (key, value) VALUES (?, '1')", (done_key,))

    # 犬育成機能を廃止したため、既存環境(ローカルdata.db・本番Turso)に残っているテーブル・設定を掃除する
    conn.execute("DROP TABLE IF EXISTS pet_feedings")
    conn.execute("DROP TABLE IF EXISTS pet_generations")
    conn.execute(
        "DELETE FROM settings WHERE key IN "
        "('pet_last_client_date', 'pet_hunger_notified_date', 'pet_critical_notified_date')"
    )

    conn.commit()


# static/app.jsのCATEGORY_COLOR_PALETTEと同じ並び(順番を変えると既存カテゴリの色が変わる)
CATEGORY_COLOR_PALETTE = ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181", "#9085e9", "#e66767"]


def _seed_categories(conn):
    count = conn.execute("SELECT COUNT(*) FROM categories").fetchone()[0]
    if count == 0:
        for name in DEFAULT_CATEGORIES:
            conn.execute("INSERT INTO categories (name) VALUES (?)", (name,))
        conn.commit()
