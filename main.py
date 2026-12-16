import calendar
import csv
import hashlib
import html
import http.client
import io
import json
import os
import re
import secrets
import threading
import time
import urllib.error
import urllib.request
import zipfile
from datetime import date, datetime, timedelta, timezone
from urllib.parse import quote
from zoneinfo import ZoneInfo

from fastapi import FastAPI, Header, HTTPException
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, StreamingResponse
from pydantic import BaseModel
from pywebpush import WebPushException, webpush

from database import CATEGORY_COLOR_PALETTE, get_connection, init_db, row_to_dict, rows_to_dicts

app = FastAPI(title="Compass")
app.add_middleware(GZipMiddleware, minimum_size=500)

# サーバー(Render)はUTCで動くが、とっつーの居住地タイムゾーン(帰国前はPacific/Auckland、
# 2026-11-30帰国・2026-12-04切替以降はAsia/Tokyo、UTC+9)基準で動く単一ユーザー向けアプリ。
# study_logs.logged_at/activation_logs.triggered_at/todos.due_date等はいずれも
# 「クライアントローカル時刻」(タイムゾーン情報なしのwall-clock文字列)としてクライアント側から
# 送られてくる設計(各Pydanticモデルのコメント参照)。一方でPythonのdatetime.now()/date.today()や
# SQLiteのdatetime('now')/date('now')はサーバーの時計(UTC)を返すため、これらの値と
# 「今日」「今週」等の境界をそのまま比較すると、ローカル時刻とUTCのズレの分だけ
# 判定がずれる(2026-09-21、日付跨ぎ判定バグの根本原因)。この境界判定には必ず
# nz_now()/nz_today()/nz_day_bound()/nz_month_bound()(UTC変換はしない、ローカルの
# wall-clockのまま)を使い、SQL側にはバインドパラメータとして渡す(SQL関数の
# 'now'には頼らない)。判定対象が「ローカル時刻としての意味を持たない絶対時刻の経過」
# (例: pending_changesの猶予時間、フォーカスセッションの残り時間)である箇所は
# 対象外(サーバー時計同士の比較で正しく動くため変更不要)。
# 既存の定数名NZ_TZ・関数名nz_now等・JSONキーunlock_time_nz等はクライアント互換のため維持。
APP_TZ = ZoneInfo(os.environ.get("APP_TIMEZONE", "Asia/Tokyo"))
NZ_TZ = APP_TZ


def nz_now() -> datetime:
    """timezone-awareなNZの現在時刻。"""
    return datetime.now(NZ_TZ)


def nz_today() -> date:
    return nz_now().date()


def nz_now_naive() -> datetime:
    """study_logs.logged_at等、クライアントローカル(タイムゾーン情報なし)形式の
    列と直接比較できる、tzinfoなしのNZ現在時刻。"""
    return nz_now().replace(tzinfo=None)


def utc_now_naive() -> datetime:
    """tzinfoなしのUTC現在時刻。サーバー時計基準の絶対時刻(セッション開始時刻・承認の期限・
    pending_changesの猶予・集中タイマーの終了予定)の書き込みと比較は、必ずこれを使う。
    素のdatetime.now()はサーバー機のタイムゾーンで変わるため、Render(UTC)とローカル運用のPC(NZ)が
    同じTursoを読み書きすると13時間ずれ、ローカル側がRenderの書いたセッションを「4時間超の古い
    もの」と誤判定して消した(2026-10-01)。Render上では従来のdatetime.now()と同じ値。
    受け手(FocusGuardのindicator・Webの相手端末バナー)も素のstarted_atをUTCとして読む前提。"""
    return datetime.now(timezone.utc).replace(tzinfo=None)


def nz_day_bound(offset_days: int = 0) -> str:
    """「NZの今日+offset_days」の0時を、logged_at等(クライアントローカル文字列)
    と比較できる文字列("YYYY-MM-DD HH:MM:SS")として返す。"""
    local_midnight = nz_now_naive().replace(hour=0, minute=0, second=0, microsecond=0) + timedelta(days=offset_days)
    return local_midnight.strftime("%Y-%m-%d %H:%M:%S")


def nz_month_bound() -> str:
    """「NZの今月1日」の0時を同様の文字列として返す。"""
    local_start = nz_now_naive().replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    return local_start.strftime("%Y-%m-%d %H:%M:%S")


def nz_week_bound() -> str:
    """「NZの今週月曜日」の0時を同様の文字列として返す(暦週、月曜始まり)。
    study_log_weekly()のweek_start算出(d.weekday()基準)と同じ「月曜始まりの週」の定義に揃えている。"""
    monday = nz_now_naive().replace(hour=0, minute=0, second=0, microsecond=0) - timedelta(days=nz_today().weekday())
    return monday.strftime("%Y-%m-%d %H:%M:%S")


init_db()

def _env_token(name: str) -> str | None:
    # Renderの環境変数入力欄は複数行テキストエリアで、コピペ時に先頭/末尾へ改行や空白が
    # 紛れ込んでも見た目では気づきにくい。トークン比較はここで一度だけstripしておき、
    # 「画面上は正しく見えるのに一致しない」事故を防ぐ。
    value = os.environ.get(name)
    if value is None:
        return None
    stripped = value.strip()
    return stripped or None


VAPID_PUBLIC_KEY = os.environ.get("VAPID_PUBLIC_KEY")
VAPID_PRIVATE_KEY = os.environ.get("VAPID_PRIVATE_KEY")
VAPID_CLAIMS_EMAIL = os.environ.get("VAPID_CLAIMS_EMAIL", "example@example.com")
CRON_SECRET = _env_token("CRON_SECRET")
# JpBlocker(Androidネイティブの連携アプリ)からの通信を認証するための共有トークン。
# CRON_SECRETとは用途が別(外部cronサービス vs 自分のAndroid端末)なので分けている。
DEVICE_TOKEN = _env_token("DEVICE_TOKEN")
# vocab-app(Vercel、別オリジン)からの復習セッション自動記録を認証する共有トークン。
# DEVICE_TOKEN/CRON_SECRETとも用途が別(ブラウザから直接叩かれる、かつ発行元がAnthropicキー
# と同じくクライアントバンドルに埋め込まれる=「見えても仕方ない」前提)なので分けている。
VOCAB_APP_TOKEN = _env_token("VOCAB_APP_TOKEN")
# CORSはこのエンドポイント1本にだけ手動でヘッダーを付与する方式にしている(CORSMiddlewareで
# 全体に許可すると、todos/events/pending-changes等トークンなしの既存エンドポイントまで
# 一括でvocab-appの生JSから読み書き可能になってしまうため、意図的にグローバル許可はしない)。
VOCAB_APP_ORIGIN = os.environ.get("VOCAB_APP_ORIGIN", "https://vocab-app-blue-xi.vercel.app")
# 逆向き(Compass→vocab-app)の読み取り用。ScoresタブのVocabカードが、vocab-appの同期サーバー
# (/api/sync, /api/sync-activity)から単語の習得状況と評価ボタンの記録を取ってくる(2026-09-28)。
# vocab-app側のSYNC_TOKEN(=VITE_SYNC_TOKEN)と同じ値。未設定ならカードに「未設定」と出すだけ
VOCAB_APP_SYNC_TOKEN = _env_token("VOCAB_APP_SYNC_TOKEN")
# drill-tracker(Render、別オリジン)からのattempt自動記録を認証する共有トークン。
# 用途・信頼境界はVOCAB_APP_TOKENと同じ(サーバー側だがdrill-tracker側でconfig.js経由で
# クライアントバンドルに渡すため「見えても仕方ない」前提)。
DRILL_TRACKER_TOKEN = _env_token("DRILL_TRACKER_TOKEN")
DRILL_TRACKER_ORIGIN = os.environ.get("DRILL_TRACKER_ORIGIN", "https://drill-tracker.onrender.com")
# Stack(カードアプリ、Vercel、別オリジン)からの復習セッション・成績の自動記録を認証する共有トークン。
# 信頼境界はVOCAB_APP_TOKENと同じ(クライアントバンドルに埋め込まれる=「見えても仕方ない」前提)。
STACK_APP_TOKEN = _env_token("STACK_APP_TOKEN")
STACK_APP_ORIGIN = os.environ.get("STACK_APP_ORIGIN", "https://stack-cards.vercel.app")
# 美緒専用の承認ページ(/approve)のトークン。DEVICE_TOKENと分けているのは信頼境界が
# 違うため(こちらは美緒だけが使う想定で、とっつーのAndroid端末は使わない)。
# 環境変数名は移行前の PIN_CUSTODY_TOKEN のまま据え置いている(Render側の値を
# 再設定する手間・事故を避けるため。中身の意味は「PIN管理者」から「承認者」に変わった)。
# 注意: このトークンはとっつー自身もRenderの環境変数として見える/設定できる。
# 「承認操作そのものを本人にさせない」ことがこの仕組みの目的であり、
# 「本人が絶対に上書きできない」ことは目的にしていない(教訓: 自分がインフラの所有者である
# 以上、本気で上書きしようとすれば技術的には可能。ここは意図的な操作への抑止力ではなく、
# 衝動的な自己解除への摩擦として設計している)。
APPROVAL_TOKEN = _env_token("PIN_CUSTODY_TOKEN")
# Antigravity(PC)とMuse(クラウド常駐エージェント)間の伝言板API(/api/agent-messages)用の共有トークン。
# 未設定時は503を返して認証なしで公開されないようにする(2026-12-04)。
AGENT_BRIDGE_TOKEN = _env_token("AGENT_BRIDGE_TOKEN")
# 設定変更が承認ウィンドウ内に申請されても即反映されない猶予時間。ここはスキップしない
# (「エスケープなし」方針を承認ガード全体にも適用する)。
PENDING_CHANGE_DELAY_HOURS = 24


def _load_last_updated() -> str:
    build_info_path = os.path.join(os.path.dirname(__file__), "build_info.txt")
    try:
        with open(build_info_path) as f:
            return f.read().strip()
    except FileNotFoundError:
        return datetime.now().astimezone().isoformat()


LAST_UPDATED = _load_last_updated()


# ---------- schemas ----------

class TodoCreate(BaseModel):
    title: str
    category: str | None = None
    priority: str = "medium"
    due_date: str | None = None
    due_time: str | None = None  # "HH:MM", optional
    recurrence: str | None = None  # None, or comma-separated weekday codes e.g. "mon,wed,fri"
    notify_offset_minutes: int | None = None  # None = no notification, 0 = at due time, N = N minutes before
    note: str | None = None
    show_on_calendar: bool | None = None  # None = 自動(単発ならTrue・繰り返しならFalse)
    life_goal_id: int | None = None  # 人生ツリーの目標(life_goals.id)。None = 目標側のtodo_matchで自動判定


def default_show_on_calendar(recurrence: str | None) -> int:
    return 0 if recurrence else 1


class TodoNoteUpdate(BaseModel):
    note: str | None = None


class TodoDueUpdate(BaseModel):
    due_date: str | None = None
    due_time: str | None = None


class TodoUpdate(BaseModel):
    title: str
    category: str | None = None
    priority: str = "medium"
    due_date: str | None = None
    due_time: str | None = None
    recurrence: str | None = None
    notify_offset_minutes: int | None = None
    note: str | None = None
    show_on_calendar: bool | None = None  # None = 今の値のまま(この項目を知らない古い呼び出し元向け)
    # 人生ツリーの紐付け(life_goal_id)はここでは変えない。PUT /api/todos/{id}/life-goal で変える


class CategoryCreate(BaseModel):
    name: str
    counts_as_study: bool = True
    color: str | None = None  # "#rrggbb"。省略すると、まだ使われていない色から順に割り当てる


class CategoryUpdate(BaseModel):
    # どちらも省略可(名前変更と「勉強として数える」の切り替えは設定画面で別々に送られるため)
    name: str | None = None
    counts_as_study: bool | None = None
    color: str | None = None


class SettingsUpdate(BaseModel):
    weekly_goal_minutes: int | None = None
    monthly_goal_minutes: int | None = None
    daily_minimum_minutes: int | None = None
    sleep_lock_until: str | None = None  # "HH:MM"。睡眠ロック(JpBlocker)が自動で外れる時刻


class FocusSessionSync(BaseModel):
    remaining_seconds: int | None = None  # None = no active countdown (paused/stopped)
    subject: str | None = None


class SessionActiveSync(BaseModel):
    active: bool  # true = session running (started, not yet finished/discarded)
    subject: str | None = None
    # 開始した端末の種別("pc" | "phone" | "tablet")。他端末のバナーに「どこで計測中か」を出すため(2026-10-03)
    device: str | None = None
    # ほかの端末から止める機能(2026-10-03)用。session_idは開始端末が作るランダムな文字列で、
    # 二重記録の防止と「どのセッションを止めるか」の照合に使う。todo_id/note/start_triggerは、
    # ほかの端末が代わりに記録する時に開始端末と同じ内容の学習記録を作るため。
    # active:falseの時のsession_idは「自分のセッションの時だけ旗を下ろす」照合に使う
    session_id: str | None = None
    todo_id: int | None = None
    note: str | None = None
    start_trigger: str | None = None


class SessionPauseSync(BaseModel):
    paused: bool
    elapsed_ms: int  # currentElapsedMs() at the moment of the pause/resume click
    # 古いタブのリトライが別セッションを上書きしないよう、照合用に任意で受け取る(2026-12-16)
    session_id: str | None = None


class SessionRemoteEnd(BaseModel):
    session_id: str
    action: str  # "save" | "discard"
    device: str | None = None  # 止めた側の端末種別。開始端末のトースト「Stopped on PC」に使う


class StudyLogCreate(BaseModel):
    subject: str
    minutes: int
    note: str | None = None
    logged_at: str | None = None  # "YYYY-MM-DD HH:MM:SS", optional; defaults to now
    start_trigger: str | None = None
    # Compassタイマーの記録は端末側で未送信キューに控えて再送するため、同じ行が既にあれば
    # 二重登録せず既存行を返す(app.jsのsendPendingStudyLog参照)
    dedupe: bool = False
    # Compassタイマーの記録なら、そのセッション番号。ほかの端末で既に記録済みなら記録しない
    session_id: str | None = None
    # Compassタイマーで計った記録か(スクリーンタイム予算の勉強ボーナス対象)。session_id付きの
    # 記録もタイマー由来とみなす(古いapp.jsがキャッシュに残っていてtimedを送らない場合の保険)
    timed: bool = False


class VocabAppStudyLogCreate(BaseModel):
    mode: str  # "review" | "reading" | "news" などvocab-app側のタブ名。start_triggerにvocab-app:{mode}として記録
    subject: str = "English"  # study-tracker側の既存カテゴリ名に合わせる(2026-08-31: "英語"から変更)
    minutes: int
    count: int | None = None  # 例: 復習した単語数
    unit: str | None = None  # "words" | "pages" | "articles"
    logged_at: str | None = None  # "YYYY-MM-DD HH:MM:SS", client(vocab-app)local time
    # unit="pages"の時だけ使う。ログ一覧で「count(差分ページ数)」ではなく「p.120–148」の
    # ような開始〜終了ページ範囲を表示するため(2026-08-31)
    page_start: int | None = None
    page_end: int | None = None


class StackStudyLogCreate(BaseModel):
    # Stackの復習1回分(科目ごと)。start_triggerは "stack:review" として記録する
    subject: str
    minutes: int
    count: int | None = None  # 復習したカード枚数
    unit: str | None = "cards"
    logged_at: str | None = None  # "YYYY-MM-DD HH:MM:SS", client(Stack)local time


class StackSessionActiveSync(BaseModel):
    # FocusGuard(PC)向けの「今Stackで復習中か」フラグ(2026-10-02)。VocabSessionActiveSyncと同じ理由で
    # Compass本体のsession_activeとは別管理にし、_focus_session_status()でOR条件として合成する
    active: bool
    subject: str | None = None  # Compassのカテゴリ名("kobun"等)。FocusGuardのチャンネル例外・バッジ表示用


class StackScoreUpsert(BaseModel):
    date: str  # "YYYY-MM-DD"(Stack側の端末ローカル日付)
    subject: str
    reviews: int
    correct: int
    mastered: int
    total: int


class DrillTrackerSyncCreate(BaseModel):
    # drill-trackerのattempt保存直後にfire-and-forgetで送られる。1回の呼び出し=1問(rating入力)。
    # 所要時間は計測していないのでminutesは常に0固定、ヒートマップ側はcountで見る。
    subject: str = "数学"
    count: int = 1
    logged_at: str | None = None  # "YYYY-MM-DD HH:MM:SS", client(drill-tracker)local time


class VocabSessionActiveSync(BaseModel):
    # FocusGuard(PC)向けの「今vocab-appのreview/reading/newsが進行中か」フラグ。
    # Compass本体のsession_active(SessionActiveSync)とは意図的に別管理——同じフラグを
    # 使い回すと、Compassで実際に走っている別科目のセッションをvocab-app側の開始/終了で
    # 上書き・巻き添え終了させてしまう(単一グローバル状態のため)。_focus_session_status()
    # 側でOR条件として合成する。
    active: bool
    mode: str | None = None  # "review" | "reading" | "news"。バッジ表示用、記録には使わない


class DiaryScoreCreate(BaseModel):
    date: str  # "YYYY-MM-DD"
    style: str | None = None
    task: float
    coherence: float
    lexical: float
    grammar: float
    overall: float
    # 2026-10-11追加。languageは省略時lexical+grammarで補う。words/errors/per100wは導入前の日記では送られない
    language: float | None = None
    words: int | None = None
    errors: int | None = None
    per100w: float | None = None


class EikenWritingScoreCreate(BaseModel):
    date: str  # "YYYY-MM-DD"
    session: int = 1  # 同日の何回目か(Obsidianのファイル名 YYYY-MM-DD-2.md → 2)
    summary_content: float | None = None
    summary_structure: float | None = None
    summary_vocab: float | None = None
    summary_grammar: float | None = None
    summary_total16: int | None = None
    summary_word_count: int | None = None
    essay_content: float | None = None
    essay_structure: float | None = None
    essay_vocab: float | None = None
    essay_grammar: float | None = None
    essay_total16: int | None = None
    essay_word_count: int | None = None


class HitotsubashiWritingScoreCreate(BaseModel):
    date: str  # "YYYY-MM-DD"
    session: int = 1  # 同日の何回目か(Obsidianのファイル名 YYYY-MM-DD-2.md → 2)
    format: str | None = None  # picture / message / choice / opinion
    content: float
    organization: float
    language: float
    overall: float
    word_count: int | None = None


class EventCreate(BaseModel):
    title: str
    category: str | None = None
    date: str  # "YYYY-MM-DD"; anchor date, or first occurrence when recurring
    start_time: str  # "HH:MM"
    end_time: str  # "HH:MM"
    recurrence: str | None = None  # None, or comma-separated weekday codes e.g. "mon,wed,fri"
    recurrence_until: str | None = None  # "YYYY-MM-DD", only meaningful when recurrence is set
    notify_offset_minutes: int | None = None  # None = no notification, 0 = at start time, N = N minutes before
    note: str | None = None
    end_date: str | None = None  # "YYYY-MM-DD"。終日で繰り返しなしの複数日予定だけ(dateからend_dateまで含む)
    color: str | None = None  # "#rrggbb"。この予定だけカテゴリ色を上書き


class EventUpdate(BaseModel):
    title: str
    category: str | None = None
    date: str
    start_time: str
    end_time: str
    recurrence: str | None = None
    recurrence_until: str | None = None
    notify_offset_minutes: int | None = None
    note: str | None = None
    end_date: str | None = None
    color: str | None = None


class PushSubscribeIn(BaseModel):
    endpoint: str
    keys: dict


class ActivationLogCreate(BaseModel):
    triggered_at: str  # "YYYY-MM-DD HH:MM:SS", client local time
    note: str | None = None
    # 開始時の気分(Great/Normal/Heavy)は2026-10-03で聞くのをやめた(Back to work時にmood_logsへ1〜10で記録)。
    # 古いクライアントや過去の記録のために列と受け口は残している
    mood: str | None = None  # "good" | "normal" | "heavy"
    mood_reason: str | None = None  # only meaningful when mood == "heavy"


class ActivationLogReturn(BaseModel):
    returned_at: str  # "YYYY-MM-DD HH:MM:SS", client local time


class MoodLogCreate(BaseModel):
    date: str  # "YYYY-MM-DD", client local date
    score: int  # 1-10
    note: str | None = None
    reason: str | None = None  # 旧来の理由(1つだけ)。2026-10-03以降の画面はtagsを使う
    logged_at: str | None = None  # "YYYY-MM-DD HH:MM:SS", client local time
    tags: list[str] | None = None  # 選んだボタン(複数可)。"Other"の時はnoteに本人の言葉
    kind: str | None = None  # wake / moment / day / slacking
    activation_log_id: int | None = None  # kind='slacking'の時のサボり記録


class MoodLogUpdate(BaseModel):
    score: int | None = None
    reason: str | None = None
    note: str | None = None
    tags: list[str] | None = None  # []で全部外す


class MoodConfigUpdate(BaseModel):
    location: str | None = None  # WEATHER_LOCATIONSのキー。切り替えた日から新しい場所の天気を取る
    remove_custom_tag: str | None = None


class SleepLogCreate(BaseModel):
    bedtime_at: str  # "YYYY-MM-DD HH:MM:SS", client local time
    # 起床まで分かっている穴埋め記録は1回で作る(2026-11-09)。「作成→起床を追記」の2段階だと、
    # 2段目が失敗した時に起床なしの孤児ログが残り、いつまでも「寝ている」扱いになる
    wake_at: str | None = None


class SleepLogUpdate(BaseModel):
    bedtime_at: str | None = None  # "YYYY-MM-DD HH:MM:SS"; omitted fields are left unchanged
    wake_at: str | None = None


class ScreenTimeUpsert(BaseModel):
    date: str  # "YYYY-MM-DD", client local date
    total_minutes: int
    by_app: str | None = None  # optional JSON文字列(アプリ別内訳、パッケージ名→分)
    device: str = "phone"  # 'phone'(JpBlocker) / 'pc' / 'tablet'(FocusGuard)。省略時は後方互換でphone扱い
    by_hour: str | None = None  # optional JSON文字列(時間帯別、"時(0-23)"→分)。古いクライアントは送らない
    # screen_budget_paramsのpayload形状はJSON文字列(他のaction_typeと同じくサーバーはパースせず素通し、
    # _write_screen_budget_paramsが受け取るキーはbaseline_minutes/study_ratio/todo_bonus_max/
    # daily_cap/study_packages。詳細はSCREEN_BUDGET_DEFAULTS周辺のコメント参照。


class ApproveIn(BaseModel):
    token: str
    pin: str


class PinSetIn(BaseModel):
    token: str
    pin: str
    current_pin: str | None = None


class PendingChangeCreate(BaseModel):
    action_type: str
    payload: str  # JSON文字列。中身はJpBlocker側のPendingActionと1:1対応、サーバーはパースしない


class PhoneLockStartIn(BaseModel):
    minutes: int | None = None
    until_time: str | None = None  # "HH:MM" in local time
    mode: str = "strict"  # "strict" | "study"
    lock_id: str | None = None
    source: str = "compass"  # "compass" | "utility"


class PcLockStartIn(BaseModel):
    minutes: int | None = None
    until_time: str | None = None  # "HH:MM" in local time
    mode: str = "strict"  # "strict" | "study"
    lock_id: str | None = None
    source: str = "compass"  # "compass" | "focusguard"


class PhoneLockUnlockIn(BaseModel):
    token: str
    pin: str


WEEKDAY_CODES = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]  # index matches date.weekday()


def next_occurrence(base: date, recurrence: str) -> date | None:
    days = set(recurrence.split(",")) if recurrence else set()
    if not days:
        return None
    for offset in range(1, 8):
        candidate = base + timedelta(days=offset)
        if WEEKDAY_CODES[candidate.weekday()] in days:
            return candidate
    return None


def next_due_after_close(due_date: str | None, recurrence: str) -> date | None:
    """完了/スキップした繰り返しtodoの次回分の期限日。
    期限が今日以降なら「期限の翌日以降」の最初の該当曜日。期限が過去(期限切れの自動スキップ等)
    なら「今日を含む」最初の該当曜日。以前はmax(期限, 今日)の翌日から探していたため、
    日付が変わった直後に前日分を自動スキップすると今日の分が飛ばされ明日の分が作られていた(2026-09-28)。"""
    today = nz_today()
    base = date.fromisoformat(due_date) if due_date else today
    if base < today:
        return next_occurrence(today - timedelta(days=1), recurrence)
    return next_occurrence(base, recurrence)


# ---------- todos ----------

# ToDo達成率(スクリーンタイム予算・ToDo stats)の対象を「勉強として数える」カテゴリのToDoに絞る条件。
# カテゴリ未選択(NULL/空)やcounts_as_study=0のカテゴリ(other等)の生活ToDoは数えない(2026-10-02)
STUDY_TODO_FILTER = "category IN (SELECT name FROM categories WHERE counts_as_study = 1)"

@app.get("/api/todos")
def list_todos(recent_days: int | None = None):
    conn = get_connection()
    if recent_days is not None and recent_days > 0:
        cutoff_date = (nz_today() - timedelta(days=recent_days)).isoformat()
        cutoff_utc = (
            datetime.now(timezone.utc) - timedelta(days=recent_days)
        ).strftime("%Y-%m-%d %H:%M:%S")
        cur = conn.execute(
            """
            SELECT * FROM todos
            WHERE (done = 0 AND skipped = 0)
               OR due_date >= ?
               OR completed_at >= ?
               OR created_at >= ?
            ORDER BY done ASC, (due_date IS NULL) ASC, due_date ASC,
                     CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 ELSE 1 END ASC,
                     created_at DESC
            """,
            (cutoff_date, cutoff_utc, cutoff_utc),
        )
    else:
        cur = conn.execute(
            """
            SELECT * FROM todos
            ORDER BY done ASC, (due_date IS NULL) ASC, due_date ASC,
                     CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 ELSE 1 END ASC,
                     created_at DESC
            """
        )
    result = rows_to_dicts(cur)
    conn.close()
    return result


@app.get("/api/todos/stats")
def todo_stats():
    conn = get_connection()
    # 自分でスキップしたもの(skip_reason IS NULL)は「やらないと決めた」ものなので達成率の分母から除外する。
    # 含めてしまうと消化率が下がり続け、スキップ機能を作った意味(all-or-nothing対策)が薄れる。
    # 一方、期限切れで自動スキップされたもの(skip_reason='overdue')は「やり損ねた」なので分母に残す
    # (2026-09-27。それ以前の自動スキップは区別できないため、従来通り除外扱いのまま)
    # 生活ToDoはスクリーンタイム予算と同じく数えない(STUDY_TODO_FILTER参照)
    total = conn.execute(
        f"SELECT COUNT(*) FROM todos WHERE (skipped = 0 OR skip_reason = 'overdue') AND {STUDY_TODO_FILTER}"
    ).fetchone()[0]
    done_count = conn.execute(
        f"SELECT COUNT(*) FROM todos WHERE done = 1 AND skipped = 0 AND {STUDY_TODO_FILTER}"
    ).fetchone()[0]
    skipped_count = conn.execute(
        f"SELECT COUNT(*) FROM todos WHERE skipped = 1 AND COALESCE(skip_reason, '') != 'overdue' AND {STUDY_TODO_FILTER}"
    ).fetchone()[0]
    missed_count = conn.execute(
        f"SELECT COUNT(*) FROM todos WHERE skipped = 1 AND skip_reason = 'overdue' AND {STUDY_TODO_FILTER}"
    ).fetchone()[0]
    # completed_atはSQLiteのdatetime('now')で入る「UTC」の時刻なので、そのままdate()で区切ると
    # NZの午前中(UTCではまだ前日)に完了したToDoが前日の棒に入る。NZの暦日で7日分(今日+過去6日)を
    # UTCに直して取り出し、日付の振り分けはPython側でNZ時刻に変換してから行う
    since_utc = (
        datetime.strptime(nz_day_bound(-6), "%Y-%m-%d %H:%M:%S")
        .replace(tzinfo=NZ_TZ)
        .astimezone(timezone.utc)
        .strftime("%Y-%m-%d %H:%M:%S")
    )
    rows = conn.execute(
        f"SELECT completed_at FROM todos WHERE done = 1 AND completed_at >= ? AND {STUDY_TODO_FILTER}", (since_utc,)
    ).fetchall()
    conn.close()
    counts: dict[str, int] = {}
    for (completed_at,) in rows:
        nz_date = (
            datetime.strptime(completed_at[:19], "%Y-%m-%d %H:%M:%S")
            .replace(tzinfo=timezone.utc)
            .astimezone(NZ_TZ)
            .date()
            .isoformat()
        )
        counts[nz_date] = counts.get(nz_date, 0) + 1
    daily = [{"d": d, "c": c} for d, c in sorted(counts.items())]
    rate = round(done_count / total * 100) if total else 0
    return {
        "total": total,
        "done": done_count,
        "skipped": skipped_count,
        "missed": missed_count,
        "rate": rate,
        "daily": daily,
    }


@app.post("/api/todos")
def create_todo(todo: TodoCreate):
    conn = get_connection()
    cur = conn.execute(
        "INSERT INTO todos (title, category, priority, due_date, due_time, recurrence, notify_offset_minutes, note, "
        "show_on_calendar, life_goal_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (todo.title, todo.category, todo.priority, todo.due_date, todo.due_time, todo.recurrence,
         todo.notify_offset_minutes if todo.due_time else None, todo.note,
         default_show_on_calendar(todo.recurrence) if todo.show_on_calendar is None else int(todo.show_on_calendar),
         todo.life_goal_id),
    )
    conn.commit()
    new_id = cur.lastrowid
    conn.close()
    return {"id": new_id}


@app.put("/api/todos/{todo_id}/note")
def update_todo_note(todo_id: int, payload: TodoNoteUpdate):
    conn = get_connection()
    row = conn.execute("SELECT id FROM todos WHERE id = ?", (todo_id,)).fetchone()
    if row is None:
        conn.close()
        raise HTTPException(status_code=404, detail="todo not found")
    conn.execute("UPDATE todos SET note = ? WHERE id = ?", (payload.note, todo_id))
    conn.commit()
    conn.close()
    return {"ok": True}


@app.put("/api/todos/{todo_id}/due")
def update_todo_due(todo_id: int, payload: TodoDueUpdate):
    conn = get_connection()
    row = conn.execute("SELECT id FROM todos WHERE id = ?", (todo_id,)).fetchone()
    if row is None:
        conn.close()
        raise HTTPException(status_code=404, detail="todo not found")
    conn.execute(
        "UPDATE todos SET due_date = ?, due_time = ?, notified_at = NULL WHERE id = ?",
        (payload.due_date, payload.due_time, todo_id),
    )
    conn.commit()
    conn.close()
    return {"ok": True}


@app.put("/api/todos/{todo_id}")
def update_todo(todo_id: int, todo: TodoUpdate):
    conn = get_connection()
    row = conn.execute("SELECT id FROM todos WHERE id = ?", (todo_id,)).fetchone()
    if row is None:
        conn.close()
        raise HTTPException(status_code=404, detail="todo not found")
    conn.execute(
        "UPDATE todos SET title = ?, category = ?, priority = ?, due_date = ?, due_time = ?, "
        "recurrence = ?, notify_offset_minutes = ?, note = ?, notified_at = NULL, "
        "show_on_calendar = COALESCE(?, show_on_calendar) WHERE id = ?",
        (todo.title, todo.category, todo.priority, todo.due_date, todo.due_time, todo.recurrence,
         todo.notify_offset_minutes if todo.due_time else None, todo.note,
         None if todo.show_on_calendar is None else int(todo.show_on_calendar), todo_id),
    )
    conn.commit()
    conn.close()
    return {"ok": True}


@app.post("/api/todos/{todo_id}/toggle")
def toggle_todo(todo_id: int):
    conn = get_connection()
    row = conn.execute(
        "SELECT done, title, category, priority, due_date, due_time, recurrence, notify_offset_minutes, note, "
        "show_on_calendar, life_goal_id FROM todos WHERE id = ?",
        (todo_id,),
    ).fetchone()
    if row is None:
        conn.close()
        raise HTTPException(status_code=404, detail="todo not found")
    done, title, category, priority, due_date, due_time, recurrence, notify_offset_minutes, note, show_on_calendar, goal_id = row
    new_done = 0 if done else 1
    completed_at = "datetime('now')" if new_done else "NULL"
    # done/skippedは同時に立たない状態にする(完了させたら「スキップ扱い」は解除する)
    skipped_clause = ", skipped = 0, skipped_at = NULL, skip_reason = NULL" if new_done else ""
    conn.execute(
        f"UPDATE todos SET done = ?, completed_at = {completed_at}{skipped_clause} WHERE id = ?",
        (new_done, todo_id),
    )
    if new_done:
        _insert_next_occurrence(conn, row[1:])
    conn.commit()
    conn.close()
    return {"id": todo_id, "done": bool(new_done)}


# toggle_todo/skip_todo/workout_syncのSELECTと同じ並び(done/skippedの次から)
_NEXT_OCCURRENCE_COLUMNS = (
    "title, category, priority, due_date, due_time, recurrence, notify_offset_minutes, note, show_on_calendar, life_goal_id"
)


def _insert_next_occurrence(conn, fields) -> None:
    """繰り返しToDoを閉じた(完了/スキップ)時に、次回分の1件を作る。繰り返しでなければ何もしない"""
    title, category, priority, due_date, due_time, recurrence, notify_offset_minutes, note, show_on_calendar, goal_id = fields
    if not recurrence:
        return
    next_due = next_due_after_close(due_date, recurrence)
    if next_due is None:
        return
    conn.execute(
        "INSERT INTO todos (title, category, priority, due_date, due_time, recurrence, notify_offset_minutes, note, "
        "show_on_calendar, life_goal_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (title, category, priority, next_due.isoformat(), due_time, recurrence, notify_offset_minutes, note,
         default_show_on_calendar(recurrence) if show_on_calendar is None else show_on_calendar, goal_id),
    )


@app.post("/api/todos/{todo_id}/skip")
def skip_todo(todo_id: int, reason: str | None = None):
    if reason not in (None, "overdue"):
        raise HTTPException(status_code=422, detail="reason must be 'overdue' or omitted")
    conn = get_connection()
    row = conn.execute(
        "SELECT skipped, title, category, priority, due_date, due_time, recurrence, notify_offset_minutes, note, "
        "show_on_calendar, life_goal_id FROM todos WHERE id = ?",
        (todo_id,),
    ).fetchone()
    if row is None:
        conn.close()
        raise HTTPException(status_code=404, detail="todo not found")
    skipped = row[0]
    if reason == "overdue":
        # 期限切れの自動スキップは「まだ手つかずなら閉じる」だけにする(切り替えにしない)。切り替えのままだと、
        # 2台で同時に開いた時に2回目がスキップを解除し、次に開いた時にまた閉じて翌日分が2件になる。
        # ワークアウトの記録で済みになった直後のToDoを、済み→スキップに書き換えることも防ぐ(2026-10-30)
        cur = conn.execute(
            "UPDATE todos SET skipped = 1, skipped_at = datetime('now'), skip_reason = 'overdue' "
            "WHERE id = ? AND done = 0 AND skipped = 0",
            (todo_id,),
        )
        new_skipped = 1 if cur.rowcount != 0 else skipped
        if cur.rowcount != 0:
            _insert_next_occurrence(conn, row[1:])
        conn.commit()
        conn.close()
        return {"id": todo_id, "skipped": bool(new_skipped)}
    new_skipped = 0 if skipped else 1
    skipped_at = "datetime('now')" if new_skipped else "NULL"
    # done/skippedは同時に立たない状態にする(スキップしたら「完了扱い」は解除する)
    done_clause = ", done = 0, completed_at = NULL" if new_skipped else ""
    conn.execute(
        f"UPDATE todos SET skipped = ?, skipped_at = {skipped_at}, skip_reason = NULL{done_clause} WHERE id = ?",
        (new_skipped, todo_id),
    )
    # 完了(toggle_todo)と同じ扱い: スキップも「この回は終わり」を意味するので、
    # 繰り返し予定なら次回分を生成する(このtodoを消さずに繰り越さない、というのが要件のため)
    if new_skipped:
        _insert_next_occurrence(conn, row[1:])
    conn.commit()
    conn.close()
    return {"id": todo_id, "skipped": bool(new_skipped)}


@app.delete("/api/todos/{todo_id}")
def delete_todo(todo_id: int):
    conn = get_connection()
    conn.execute("DELETE FROM todos WHERE id = ?", (todo_id,))
    conn.commit()
    conn.close()
    return {"ok": True}


# ---------- ワークアウト連携(2026-10-30) ----------
# 毎日の繰り返しToDo「ワークアウト(2分〜)」を、ワークアウトアプリ(Vercel)の記録で自動で済みにする。
# 記録の正本はワークアウト側なので、画面からは手で済みにさせない(app.jsのisWorkoutTodo)。
# 計画: Vault アプリ開発/Compass/2026-10-30_CompassのToDoにワークアウトを出す計画.md
WORKOUT_TODO_TITLE = "ワークアウト(2分〜)"  # app.jsのWORKOUT_TODO_TITLEと同じ
WORKOUT_API_ORIGIN = os.environ.get("WORKOUT_API_ORIGIN", "https://workout-three-delta.vercel.app")
WORKOUT_READ_TOKEN = os.environ.get("WORKOUT_READ_TOKEN")  # ワークアウトのREAD_TOKENSの「tom:」より後ろ
WORKOUT_CACHE_SECONDS = 60
WORKOUT_TIMEOUT_S = 4  # 起動直後に呼ぶので、Drill(15秒)より短くして画面を待たせない
WORKOUT_FAIL_RETRY_SECONDS = 30  # 読めなかった直後は再試行を待たせる(端末の予算確認が毎回4秒待たされないように)
_workout_cache: dict = {"at": 0.0, "summary": None, "failed_at": 0.0}

# 運動しなかった翌日のスマホ予算ペナルティ(2026-10-31、2026-12-13一時停止)。
# 「昨日の運動が0日、かつ直近7日の運動日数が4日未満」のときだけ、翌日の予算合計を2割減らす。
# 週4日できていれば休んでも罰なし(ワークアウトの成功基準は週3〜4日)。今日やれば明日は元に戻る。
# 最小版(2分)も運動日に数える。ワークアウトを読めない間・最初の運動記録がまだ無い間は減らさない。
# 勉強タスクに集中するため既定で停止(環境変数 WORKOUT_PENALTY_ENABLED=1 で再開可能)。
WORKOUT_PENALTY_ENABLED = os.environ.get("WORKOUT_PENALTY_ENABLED", "0").strip().lower() in (
    "1", "true", "yes", "on",
)
WORKOUT_PENALTY_FACTOR = 0.8
WORKOUT_PENALTY_WEEK_TARGET = 4


def _workout_summary(fresh: bool) -> dict | None:
    """ワークアウトの/api/summary(累計・運動日・回数・体の記録)。読めなかった時はNone。
    Noneは「わからない」であって「やらなかった」ではない(教訓251)。呼ぶ側はスキップも済みも罰もしない"""
    if not WORKOUT_READ_TOKEN:
        return None
    now = time.time()
    if not fresh and _workout_cache["summary"] is not None and now - _workout_cache["at"] <= WORKOUT_CACHE_SECONDS:
        return _workout_cache["summary"]
    if not fresh and now - _workout_cache["failed_at"] <= WORKOUT_FAIL_RETRY_SECONDS:
        return None
    req = urllib.request.Request(
        f"{WORKOUT_API_ORIGIN}/api/summary", headers={"Authorization": f"Bearer {WORKOUT_READ_TOKEN}"}
    )
    try:
        with urllib.request.urlopen(req, timeout=WORKOUT_TIMEOUT_S) as res:
            value = json.loads(res.read().decode("utf-8"))
        recent = [d for d in value["recent_dates"] if isinstance(d, str)]
        summary = {
            "total_days": int(value["total_days"]),
            "last_date": value.get("last_date"),
            "recent_dates": recent,
            "days": [d for d in value.get("days", []) if isinstance(d, dict)],
            "body": [b for b in value.get("body", []) if isinstance(b, dict)],
        }
    except (urllib.error.URLError, TimeoutError, ValueError, KeyError, TypeError, http.client.HTTPException) as e:
        print(f"[workout] summary unreachable: {e}")
        _workout_cache["failed_at"] = now
        return None
    _workout_cache.update(at=now, summary=summary, failed_at=0.0)
    return summary


def _workout_dates(fresh: bool) -> set[str] | None:
    """ワークアウトで運動した日(新しい方から最大60日)。読めなかった時はNone"""
    summary = _workout_summary(fresh)
    return None if summary is None else set(summary["recent_dates"])


def _workout_first_date(summary: dict) -> str | None:
    """最初に運動した日。直近60日より前に始めていた場合は、十分古い日付を返す(罰は有効)"""
    if summary["total_days"] > len(summary["recent_dates"]):
        return "0000-00-00"
    return min(summary["recent_dates"]) if summary["recent_dates"] else None


def _workout_penalty(summary: dict | None, date_str: str, assume_skipped: str | None = None) -> dict:
    """予算日date_strの予算にワークアウトの罰がかかるか。applied=Trueなら予算が2割減る(reasonは理由)。
    assume_skipped: その日は運動しなかったものとして数える(「今日やらないと明日どうなるか」の予告用)"""
    if not WORKOUT_PENALTY_ENABLED:
        week_days = 0
        if summary is not None:
            dates = set(summary["recent_dates"])
            if assume_skipped:
                dates.discard(assume_skipped)
            day = date.fromisoformat(date_str)
            week_days = sum(1 for i in range(1, 8) if (day - timedelta(days=i)).isoformat() in dates)
        return {
            "week_days": week_days,
            "week_target": WORKOUT_PENALTY_WEEK_TARGET,
            "factor": WORKOUT_PENALTY_FACTOR,
            "applied": False,
            "reason": "paused",
        }
    if summary is None:
        return {"applied": False, "reason": "unknown"}
    first = _workout_first_date(summary)
    dates = set(summary["recent_dates"])
    if assume_skipped:
        dates.discard(assume_skipped)
    day = date.fromisoformat(date_str)
    yesterday = (day - timedelta(days=1)).isoformat()
    week_days = sum(1 for i in range(1, 8) if (day - timedelta(days=i)).isoformat() in dates)
    base = {"week_days": week_days, "week_target": WORKOUT_PENALTY_WEEK_TARGET, "factor": WORKOUT_PENALTY_FACTOR}
    if first is None or first > yesterday:
        return {**base, "applied": False, "reason": "not_started"}
    if yesterday in dates:
        return {**base, "applied": False, "reason": "worked_out"}
    if week_days >= WORKOUT_PENALTY_WEEK_TARGET:
        return {**base, "applied": False, "reason": "weekly_ok"}
    return {**base, "applied": True, "reason": "missed"}


@app.post("/api/workout/sync")
def workout_sync(fresh: bool = False):
    """未完了のワークアウトToDoのうち、期限日にワークアウトの記録がある分を済みにする(今日に限らない。
    前日分が翌朝に同期された場合も拾う)。
    configured=False: 鍵が未設定で連携していない。ok=False: ワークアウトに確かめられなかった。
    画面はok=Falseの間、ワークアウトToDoの期限切れ自動スキップを保留する"""
    if not WORKOUT_READ_TOKEN:
        return {"configured": False, "ok": False, "done_ids": []}
    dates = _workout_dates(fresh)
    if dates is None:
        return {"configured": True, "ok": False, "done_ids": []}
    conn = get_connection()
    rows = conn.execute(
        f"SELECT id, {_NEXT_OCCURRENCE_COLUMNS} FROM todos "
        "WHERE title = ? AND done = 0 AND skipped = 0 AND due_date IS NOT NULL",
        (WORKOUT_TODO_TITLE,),
    ).fetchall()
    done_ids = []
    for row in rows:
        todo_id, due_date = row[0], row[4]
        if due_date not in dates:
            continue
        # 「まだ未完了なら」の条件付き。2台から同時に呼ばれても、済みにして次回分を作るのは片方だけ
        cur = conn.execute(
            "UPDATE todos SET done = 1, completed_at = datetime('now') WHERE id = ? AND done = 0 AND skipped = 0",
            (todo_id,),
        )
        if cur.rowcount == 0:
            continue
        _insert_next_occurrence(conn, row[1:])
        done_ids.append(todo_id)
    conn.commit()
    conn.close()
    return {"configured": True, "ok": True, "done_ids": done_ids}


@app.get("/api/workout/summary")
def workout_summary(date: str, fresh: bool = False):
    """Compassの「Workout」カード用。dateは予算日(3時区切り、screen-budgetと同じ)。
    penalty_today: 今日の予算にかかっている罰。penalty_if_skip_today: 今日運動しなかった場合の明日の罰。
    ok=False: ワークアウトに確かめられなかった(未設定ならconfigured=False)"""
    if not WORKOUT_READ_TOKEN:
        return {"configured": False, "ok": False}
    summary = _workout_summary(fresh)
    if summary is None:
        return {"configured": True, "ok": False}
    try:
        today = datetime.strptime(date, "%Y-%m-%d").date()
    except ValueError:
        raise HTTPException(status_code=400, detail="date must be YYYY-MM-DD")
    tomorrow = (today + timedelta(days=1)).isoformat()
    return {
        "configured": True,
        "ok": True,
        **summary,
        "today_done": date in summary["recent_dates"],
        "penalty_today": _workout_penalty(summary, date),
        "penalty_if_skip_today": _workout_penalty(summary, tomorrow, assume_skipped=date),
    }


class TodoGoalUpdate(BaseModel):
    life_goal_id: int | None = None  # None = 明示の紐付けを外す(目標側のtodo_matchで自動判定に戻る)


@app.put("/api/todos/{todo_id}/life-goal")
def update_todo_goal(todo_id: int, payload: TodoGoalUpdate):
    conn = get_connection()
    if conn.execute("SELECT id FROM todos WHERE id = ?", (todo_id,)).fetchone() is None:
        conn.close()
        raise HTTPException(status_code=404, detail="todo not found")
    if payload.life_goal_id is not None and conn.execute("SELECT id FROM life_goals WHERE id = ?", (payload.life_goal_id,)).fetchone() is None:
        conn.close()
        raise HTTPException(status_code=404, detail="goal not found")
    conn.execute("UPDATE todos SET life_goal_id = ? WHERE id = ?", (payload.life_goal_id, todo_id))
    conn.commit()
    conn.close()
    return {"ok": True}


# ---------- life tree (人生ツリー, 2026-10-30) ----------
# 目標の階層(life_goalsテーブル)。とっつーは週1回ToDoタブの「Tree」で見るだけで、目標の追加・組み替えは
# チャットでAIがこのAPIから行う。現在値は自動で取れるものをCompassの記録・Drillから毎回計算し、
# 手当てが必要なもの(枝の下にToDoが無い・記録が止まっている・急に減った・期限切れ)を数えて
# 「Tree」の横に赤い数字で出す(あまり開かない画面なので、用がある時だけ目に入るようにする)。

GOAL_KINDS = ("achieve", "maintain", "explore", "avoid")
GOAL_STATUSES = ("active", "done", "dropped")
LIFE_TREE_STALE_DAYS = 14  # 自動の数字がこの日数より長く動いていなければ「止まっている」
LIFE_TREE_DROP_RATIO = 0.7  # 直近28日の時間が、その前の28日のこの割合を下回ったら「減っている」
LIFE_TREE_REVIEW_TITLE = "人生ツリー点検"  # このタイトルで始まるToDoの通知は、タップでTreeを開く
# auto_sourceに書ける値。minutes_28dは科目名(world/math/English/kobun等)、drill_booksはDrillの本の
# タイトルの一部をカンマ区切りで続ける(例: "drill_books:数学Ⅱ,数学B,数学C")
LIFE_TREE_AUTO_SOURCES = {
    "world_episode": "完了した「世界史<番号>」ToDoの最大の番号",
    "writing_avg5": "一橋ライティングの直近5回のoverall平均",
    "minutes_28d:": "その科目の直近28日の勉強時間(h)。前の28日と比べる",
    "drill_books:": "Drillで1回以上解いた問題数(本ごとの合計。EXERCISE・統計を含む概算)",
}
DRILL_OVERVIEW_CACHE_SECONDS = 600
DRILL_OVERVIEW_FAILURE_SECONDS = 60
_drill_overview_cache: dict[str, tuple[float, dict | None]] = {}
GOAL_DEADLINE_RE = re.compile(r"^\d{4}-\d{2}(-\d{2})?$")
GOAL_CODE_RE = re.compile(r"^[A-Z0-9]{1,3}$")
GOAL_NOT_NULL_FIELDS = ("title", "kind", "status", "sort_order", "is_main")


def _validate_auto_source(value: str | None) -> None:
    if not value:
        return
    for key in LIFE_TREE_AUTO_SOURCES:
        if value == key and not key.endswith(":"):
            return
        if key.endswith(":") and value.startswith(key) and value[len(key):].strip():  # ":"の後ろが空はだめ
            return
    raise HTTPException(status_code=422, detail=f"auto_source must be one of {list(LIFE_TREE_AUTO_SOURCES)}")


class GoalCreate(BaseModel):
    title: str
    parent_id: int | None = None
    code: str | None = None  # 枝の記号(A〜E)。ToDoの行のラベルに使う
    label: str | None = None  # ラベルの短い名前(例: "一橋")
    kind: str = "achieve"
    is_main: bool = False
    deadline: str | None = None  # "2028-02"や"2026-11-30"。YYYY-MM-DDの時だけ期限切れを判定する
    target_value: float | None = None
    current_value: float | None = None  # 手で入れる現在値(auto_sourceがある時はそちらが優先)
    unit: str | None = None
    auto_source: str | None = None
    todo_match: str | None = None
    note: str | None = None
    status: str = "active"
    snooze_until: str | None = None  # "YYYY-MM-DD"。この日まで(と、下の目標も)「手当てが必要」に数えない
    sort_order: int = 0


class GoalUpdate(BaseModel):
    # 送った項目だけ変える(AIが「現在値だけ直す」「親だけ付け替える」をしやすいように)
    title: str | None = None
    parent_id: int | None = None
    code: str | None = None
    label: str | None = None
    kind: str | None = None
    is_main: bool | None = None
    deadline: str | None = None
    target_value: float | None = None
    current_value: float | None = None
    unit: str | None = None
    auto_source: str | None = None
    todo_match: str | None = None
    note: str | None = None
    status: str | None = None
    snooze_until: str | None = None
    sort_order: int | None = None


class NorthStarUpdate(BaseModel):
    text: str | None = None
    note: str | None = None


def _todo_match_rules(text: str | None) -> list[tuple[str, str]]:
    rules = []
    for part in (text or "").split(","):
        key, _, value = part.partition(":")
        if key.strip() in ("category", "title") and value.strip():
            rules.append((key.strip(), value.strip()))
    return rules


def match_todo_goal(todo: dict, goal_rules: list[tuple[int, list[tuple[str, str]]]], goal_ids: set[int]) -> int | None:
    """ToDoがどの目標の分か。明示のlife_goal_idが最優先、次にタイトルの一部一致、最後にカテゴリー一致。
    app.jsのmatchTodoGoal()と同じ規則(ToDoの行のラベルはそちらで出す)。"""
    if todo.get("life_goal_id") in goal_ids:
        return todo["life_goal_id"]
    for kind in ("title", "category"):
        for goal_id, rules in goal_rules:
            for rule_kind, value in rules:
                if rule_kind != kind:
                    continue
                if kind == "title" and value in (todo.get("title") or ""):
                    return goal_id
                if kind == "category" and todo.get("category") == value:
                    return goal_id
    return None


def _drill_overview() -> dict | None:
    today = nz_today().isoformat()
    now = time.time()
    cached = _drill_overview_cache.get(today)
    if cached and now - cached[0] <= (DRILL_OVERVIEW_CACHE_SECONDS if cached[1] is not None else DRILL_OVERVIEW_FAILURE_SECONDS):
        return cached[1]
    try:
        with urllib.request.urlopen(f"{DRILL_API_ORIGIN}/api/stats/overview?date={today}", timeout=8) as res:
            value = json.loads(res.read().decode("utf-8"))
        if not isinstance(value, dict):
            value = None
    except (OSError, ValueError, http.client.HTTPException):  # URLError・タイムアウト・接続リセットはOSErrorの仲間
        value = None  # Drillが落ちていても人生ツリー全体は出す(数学の数字だけ空になる)
    _drill_overview_cache.clear()
    _drill_overview_cache[today] = (now, value)
    return value


def _utc_text_to_nz_date(text: str | None) -> str | None:
    """completed_at等(SQLiteのdatetime('now')=UTC)を、NZの日付"YYYY-MM-DD"にする。"""
    if not text:
        return None
    try:
        return datetime.fromisoformat(text).replace(tzinfo=timezone.utc).astimezone(NZ_TZ).date().isoformat()
    except ValueError:
        return text[:10]


def _life_tree_auto_values(conn, sources: set[str], done_rows: list[tuple]) -> dict[str, dict]:
    """auto_sourceごとの現在値。使われている種類の分だけ問い合わせる(NZ→東京Tursoは1往復約0.3秒のため)。
    done_rowsは完了した「世界史…」「人生ツリー点検…」ToDoの(title, completed_at)。"""
    out: dict[str, dict] = {}
    if "world_episode" in sources:
        best = None
        for title, completed_at in done_rows:
            m = re.fullmatch(r"世界史\s*(\d+)", (title or "").strip())
            if m and (best is None or int(m.group(1)) > best[0]):
                best = (int(m.group(1)), completed_at)
        if best:
            out["world_episode"] = {"value": best[0], "last_activity": _utc_text_to_nz_date(best[1])}
    if "writing_avg5" in sources:
        rows = conn.execute(
            "SELECT date, overall FROM hitotsubashi_writing_scores ORDER BY date DESC, session DESC LIMIT 5"
        ).fetchall()
        if rows:
            out["writing_avg5"] = {"value": round(sum(r[1] for r in rows) / len(rows), 1), "last_activity": rows[0][0]}
    minute_sources = [s for s in sources if s.startswith("minutes_28d:")]
    if minute_sources:
        current_start = nz_day_bound(offset_days=-27)
        rows = conn.execute(
            "SELECT subject, SUM(CASE WHEN logged_at >= ? THEN minutes ELSE 0 END), "
            "SUM(CASE WHEN logged_at < ? THEN minutes ELSE 0 END) "
            "FROM study_logs WHERE logged_at >= ? GROUP BY subject",
            (current_start, current_start, nz_day_bound(offset_days=-55)),
        ).fetchall()
        totals: dict[str, list[int]] = {}
        for subject, cur_min, prev_min in rows:
            t = totals.setdefault(SUBJECT_ALIASES.get(subject, subject), [0, 0])
            t[0] += cur_min or 0
            t[1] += prev_min or 0
        for source in minute_sources:
            cur_min, prev_min = totals.get(source.split(":", 1)[1].strip(), [0, 0])
            out[source] = {"value": round(cur_min / 60, 1), "prev_value": round(prev_min / 60, 1)}
    drill_sources = [s for s in sources if s.startswith("drill_books:")]
    if drill_sources:
        overview = _drill_overview()
        for source in drill_sources:
            if overview is None:
                continue
            names = [n.strip() for n in source.split(":", 1)[1].split(",") if n.strip()]
            out[source] = {"value": sum(
                b.get("attempted_problems") or 0 for b in overview.get("books", [])
                if any(n in (b.get("title") or "") for n in names)
            )}
    return out


def _life_tree_attention(goal: dict, is_branch: bool, today: date) -> list[str]:
    # 「手当てが必要」の理由。本人を責める言い方にならないよう、事実(最後の記録日・前の期間の数字)だけを書く
    if goal["status"] != "active" or goal["kind"] == "avoid" or goal["paused"]:
        return []
    reasons = []
    if is_branch and goal["kind"] in ("achieve", "explore") and goal["open_todos"] == 0:
        reasons.append("No open todos")
    if goal.get("last_activity"):
        try:
            last = date.fromisoformat(goal["last_activity"])
            idle = (today - last).days
        except ValueError:
            idle = 0
        if idle > LIFE_TREE_STALE_DAYS:
            reasons.append(f"Last entry {last.month}/{last.day} ({idle} days ago)")
    prev, value = goal.get("prev_value"), goal.get("value")
    if prev and value is not None and prev >= 1 and value < prev * LIFE_TREE_DROP_RATIO:
        reasons.append(f"Last 28 days: {value:g}h (prev {prev:g}h)")
    if goal.get("deadline") and len(goal["deadline"]) == 10:
        try:
            deadline = date.fromisoformat(goal["deadline"])
            if deadline < today:
                reasons.append(f"Past deadline ({deadline.month}/{deadline.day})")
        except ValueError:
            pass
    return reasons


class WeeklyFeedbackIn(BaseModel):
    week_of: str
    summary: str | None = None
    body: str


@app.get("/api/weekly-feedback")
def list_weekly_feedback(limit: int = 8):
    conn = get_connection()
    rows = rows_to_dicts(conn.execute(
        "SELECT id, week_of, summary, body, created_at FROM weekly_feedback ORDER BY week_of DESC LIMIT ?",
        (max(1, min(limit, 52)),),
    ))
    conn.close()
    return rows


@app.post("/api/weekly-feedback")
def save_weekly_feedback(fb: WeeklyFeedbackIn):
    try:
        date.fromisoformat(fb.week_of)
    except ValueError:
        raise HTTPException(status_code=422, detail="week_of must be YYYY-MM-DD")
    if not fb.body.strip():
        raise HTTPException(status_code=422, detail="body is empty")
    conn = get_connection()
    conn.execute(
        "INSERT INTO weekly_feedback (week_of, summary, body) VALUES (?, ?, ?) "
        "ON CONFLICT(week_of) DO UPDATE SET summary = excluded.summary, body = excluded.body, created_at = datetime('now')",
        (fb.week_of, fb.summary, fb.body.strip()),
    )
    conn.commit()
    conn.close()
    return {"ok": True}


@app.get("/api/life-tree")
def get_life_tree():
    today = nz_today()
    conn = get_connection()
    goals = rows_to_dicts(conn.execute("SELECT * FROM life_goals ORDER BY sort_order, id"))
    north = dict(conn.execute(
        "SELECT key, value FROM settings WHERE key IN ('life_tree_north_star', 'life_tree_north_star_note')"
    ).fetchall())
    open_todos = rows_to_dicts(conn.execute(
        "SELECT id, title, category, life_goal_id, due_date, due_time FROM todos "
        "WHERE done = 0 AND COALESCE(skipped, 0) = 0 AND (due_date IS NULL OR due_date >= ?)",
        (today.isoformat(),),
    ))
    done_rows = conn.execute(
        "SELECT title, completed_at FROM todos WHERE done = 1 AND (title LIKE '世界史%' OR title LIKE ?)",
        (LIFE_TREE_REVIEW_TITLE + "%",),
    ).fetchall()
    auto = _life_tree_auto_values(conn, {g["auto_source"] for g in goals if g["auto_source"]}, done_rows)
    conn.close()
    last_review = max(
        (_utc_text_to_nz_date(c) for t, c in done_rows if (t or "").startswith(LIFE_TREE_REVIEW_TITLE) and c),
        default=None,
    )

    by_id = {g["id"]: g for g in goals}
    active_ids = {g["id"] for g in goals if g["status"] == "active"}
    goal_rules = [(g["id"], _todo_match_rules(g["todo_match"])) for g in goals if g["id"] in active_ids]
    direct_counts: dict[int, int] = {}
    for todo in open_todos:
        goal_id = match_todo_goal(todo, goal_rules, active_ids)
        if goal_id is not None:
            direct_counts[goal_id] = direct_counts.get(goal_id, 0) + 1
    for g in goals:
        g["open_todos"] = 0
    for goal_id, count in direct_counts.items():
        seen = set()
        node = by_id.get(goal_id)
        while node is not None and node["id"] not in seen:  # 親をたどって枝まで足す(循環していても止まる)
            seen.add(node["id"])
            node["open_todos"] += count
            node = by_id.get(node["parent_id"])

    def snoozed(goal: dict) -> bool:
        return bool(goal["snooze_until"]) and goal["snooze_until"] > today.isoformat()

    attention_count = 0
    for g in goals:
        node, seen, g["paused"] = g, set(), False
        while node is not None and node["id"] not in seen:
            seen.add(node["id"])
            if snoozed(node):
                g["paused"] = True
                break
            node = by_id.get(node["parent_id"])
        computed = auto.get(g["auto_source"]) if g["auto_source"] else None
        g["value"] = computed["value"] if computed else g["current_value"]
        g["prev_value"] = computed.get("prev_value") if computed else None
        g["last_activity"] = computed.get("last_activity") if computed else None
        g["attention"] = _life_tree_attention(g, g["parent_id"] not in by_id, today)
        attention_count += len(g["attention"])

    review = sorted(
        (t for t in open_todos if (t["title"] or "").startswith(LIFE_TREE_REVIEW_TITLE) and t["due_date"]),
        key=lambda t: (t["due_date"], t["due_time"] or ""),
    )
    return {
        "north_star": {"text": north.get("life_tree_north_star"), "note": north.get("life_tree_north_star_note")},
        "next_review": {"date": review[0]["due_date"], "time": review[0]["due_time"]} if review else None,
        "last_review": last_review,
        "attention_count": attention_count,
        "goals": goals,
    }


def _check_goal_fields(conn, fields: dict, goal_id: int | None = None) -> None:
    if "kind" in fields and fields["kind"] not in GOAL_KINDS:
        raise HTTPException(status_code=422, detail=f"kind must be one of {GOAL_KINDS}")
    if "status" in fields and fields["status"] not in GOAL_STATUSES:
        raise HTTPException(status_code=422, detail=f"status must be one of {GOAL_STATUSES}")
    if "auto_source" in fields:
        _validate_auto_source(fields["auto_source"])
    if fields.get("deadline") and not GOAL_DEADLINE_RE.match(fields["deadline"]):
        raise HTTPException(status_code=422, detail="deadline must be YYYY-MM or YYYY-MM-DD")
    if fields.get("snooze_until") and not re.match(r"^\d{4}-\d{2}-\d{2}$", fields["snooze_until"]):
        raise HTTPException(status_code=422, detail="snooze_until must be YYYY-MM-DD")
    if fields.get("code") and not GOAL_CODE_RE.match(fields["code"]):
        raise HTTPException(status_code=422, detail="code must be 1-3 uppercase letters/digits (e.g. A)")
    for part in (fields.get("todo_match") or "").split(","):
        if not part.strip():
            continue
        key, sep, value = part.partition(":")
        if not sep or key.strip() not in ("category", "title") or not value.strip():
            raise HTTPException(status_code=422, detail=f"todo_match part '{part.strip()}' must be category:<name> or title:<text>")
    parent_id = fields.get("parent_id")
    if parent_id is None:
        return
    parents = dict(conn.execute("SELECT id, parent_id FROM life_goals").fetchall())
    if parent_id not in parents:
        raise HTTPException(status_code=404, detail="parent goal not found")
    node = parent_id
    while node is not None:  # 自分の子孫の下へは移せない(循環を防ぐ)
        if node == goal_id:
            raise HTTPException(status_code=422, detail="parent_id would create a cycle")
        node = parents.get(node)


@app.post("/api/life-goals")
def create_goal(goal: GoalCreate):
    fields = goal.model_dump()
    conn = get_connection()
    try:
        _check_goal_fields(conn, fields)
    except HTTPException:
        conn.close()
        raise
    fields["is_main"] = int(fields["is_main"])
    cols = list(fields)
    cur = conn.execute(
        f"INSERT INTO life_goals ({', '.join(cols)}) VALUES ({', '.join('?' for _ in cols)})",
        tuple(fields[c] for c in cols),
    )
    conn.commit()
    new_id = cur.lastrowid
    conn.close()
    return {"id": new_id}


@app.put("/api/life-goals/{goal_id}")
def update_goal(goal_id: int, goal: GoalUpdate):
    fields = goal.model_dump(exclude_unset=True)
    if not fields:
        raise HTTPException(status_code=422, detail="nothing to update")
    nulls = [c for c in GOAL_NOT_NULL_FIELDS if c in fields and fields[c] is None]
    if nulls:
        raise HTTPException(status_code=422, detail=f"{', '.join(nulls)} cannot be null")
    conn = get_connection()
    if conn.execute("SELECT id FROM life_goals WHERE id = ?", (goal_id,)).fetchone() is None:
        conn.close()
        raise HTTPException(status_code=404, detail="goal not found")
    try:
        _check_goal_fields(conn, fields, goal_id)
    except HTTPException:
        conn.close()
        raise
    if "is_main" in fields:
        fields["is_main"] = int(bool(fields["is_main"]))
    conn.execute(
        f"UPDATE life_goals SET {', '.join(f'{c} = ?' for c in fields)}, updated_at = datetime('now') WHERE id = ?",
        (*fields.values(), goal_id),
    )
    conn.commit()
    conn.close()
    return {"ok": True}


@app.delete("/api/life-goals/{goal_id}")
def delete_goal(goal_id: int):
    conn = get_connection()
    row = conn.execute("SELECT parent_id FROM life_goals WHERE id = ?", (goal_id,)).fetchone()
    if row is None:
        conn.close()
        raise HTTPException(status_code=404, detail="goal not found")
    # 子の目標は1つ上へ繰り上げ、明示で紐付いていたToDoは自動判定に戻す(どちらも消さない)
    conn.execute("UPDATE life_goals SET parent_id = ? WHERE parent_id = ?", (row[0], goal_id))
    conn.execute("UPDATE todos SET life_goal_id = NULL WHERE life_goal_id = ?", (goal_id,))
    conn.execute("DELETE FROM life_goals WHERE id = ?", (goal_id,))
    conn.commit()
    conn.close()
    return {"ok": True}


@app.put("/api/life-tree/north-star")
def update_north_star(payload: NorthStarUpdate):
    conn = get_connection()
    for key, value in (("life_tree_north_star", payload.text), ("life_tree_north_star_note", payload.note)):
        if value is None:
            conn.execute("DELETE FROM settings WHERE key = ?", (key,))
        else:
            conn.execute(
                "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (key, value),
            )
    conn.commit()
    conn.close()
    return {"ok": True}


# ---------- categories ----------

@app.get("/api/categories")
def list_categories():
    conn = get_connection()
    cur = conn.execute("SELECT * FROM categories ORDER BY id ASC")
    result = rows_to_dicts(cur)
    conn.close()
    return result


@app.post("/api/categories")
def create_category(category: CategoryCreate):
    name = category.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="name is required")
    conn = get_connection()
    existing = conn.execute("SELECT id FROM categories WHERE name = ?", (name,)).fetchone()
    if existing is not None:
        conn.close()
        raise HTTPException(status_code=400, detail="category already exists")
    color = _clean_color(category.color)
    if color is None:
        # まだどのカテゴリにも使われていない色から順に。全部使われていれば先頭から使い回す
        used = {r[0] for r in conn.execute("SELECT color FROM categories WHERE color IS NOT NULL").fetchall()}
        color = next((c for c in CATEGORY_COLOR_PALETTE if c not in used), CATEGORY_COLOR_PALETTE[0])
    cur = conn.execute(
        "INSERT INTO categories (name, counts_as_study, color) VALUES (?, ?, ?)",
        (name, int(category.counts_as_study), color),
    )
    conn.commit()
    new_id = cur.lastrowid
    conn.close()
    return {"id": new_id, "name": name, "counts_as_study": int(category.counts_as_study), "color": color}


@app.put("/api/categories/{category_id}")
def update_category(category_id: int, category: CategoryUpdate):
    name = category.name.strip() if category.name is not None else None
    if category.name is not None and not name:
        raise HTTPException(status_code=400, detail="name is required")
    conn = get_connection()
    color = _clean_color(category.color)
    row = conn.execute("SELECT name, counts_as_study, color FROM categories WHERE id = ?", (category_id,)).fetchone()
    if row is None:
        conn.close()
        raise HTTPException(status_code=404, detail="category not found")
    old_name, counts_as_study, old_color = row
    if name is not None and name != old_name:
        conn.execute("UPDATE categories SET name = ? WHERE id = ?", (name, category_id))
        conn.execute("UPDATE todos SET category = ? WHERE category = ?", (name, old_name))
        conn.execute("UPDATE study_logs SET subject = ? WHERE subject = ?", (name, old_name))
        conn.execute("UPDATE events SET category = ? WHERE category = ?", (name, old_name))
    if category.counts_as_study is not None:
        counts_as_study = int(category.counts_as_study)
        conn.execute("UPDATE categories SET counts_as_study = ? WHERE id = ?", (counts_as_study, category_id))
    if color is not None:
        conn.execute("UPDATE categories SET color = ? WHERE id = ?", (color, category_id))
    conn.commit()
    conn.close()
    return {"id": category_id, "name": name or old_name, "counts_as_study": counts_as_study, "color": color or old_color}


@app.delete("/api/categories/{category_id}")
def delete_category(category_id: int):
    conn = get_connection()
    conn.execute("DELETE FROM categories WHERE id = ?", (category_id,))
    conn.commit()
    conn.close()
    return {"ok": True}


# ---------- study logs ----------

@app.get("/api/study-logs")
def list_study_logs():
    # Drillの1問ごとの記録(0分・1問)は、ヒートマップ・今日の実績の問題数のためにDBには残すが、
    # Studyタブの学習ログ一覧には出さない(一覧が「数学 0分」の行で埋まるため、2026-10-02)
    conn = get_connection()
    cur = conn.execute(
        "SELECT * FROM study_logs WHERE start_trigger IS NULL OR start_trigger NOT LIKE 'drill-tracker:%' "
        "ORDER BY logged_at DESC LIMIT 200"
    )
    result = rows_to_dicts(cur)
    conn.close()
    return result


@app.get("/api/study-logs/summary")
def study_log_summary():
    conn = get_connection()
    cur = conn.execute(
        """
        SELECT subject, SUM(minutes) AS total_minutes
        FROM study_logs
        WHERE logged_at >= ?
        GROUP BY subject
        """,
        (nz_day_bound(offset_days=-7),),
    )
    result = rows_to_dicts(cur)
    conn.close()
    return result


# Scoresタブ最上部の科目別まとめ表(2026-10-01)用。直近days日と、その直前days日の科目ごとの合計時間を
# 1回の問い合わせで返す。成果の数字(Stack正答率・一橋ライティング・語彙)はScoresの各カードが既に
# 読み込んでいるデータをクライアント側で使い回し、ここでは時間だけを扱う(外部アプリへの取得を増やさないため)。
# 過去のDrill(drill-tracker)のログは科目名が「数学」で入っているので、Compassのカテゴリー名に寄せて合算する
# (Drillの解いた数は10/1のdrill-sync廃止後、/api/drill-statsから取る)。
SUBJECT_ALIASES = {"数学": "math"}


@app.get("/api/study-logs/subject-totals")
def study_log_subject_totals(days: int = 7):
    days = max(1, min(days, 180))
    current_start = nz_day_bound(offset_days=-(days - 1))
    previous_start = nz_day_bound(offset_days=-(2 * days - 1))
    conn = get_connection()
    rows = conn.execute(
        "SELECT subject, "
        "SUM(CASE WHEN logged_at >= ? THEN minutes ELSE 0 END), "
        "SUM(CASE WHEN logged_at < ? THEN minutes ELSE 0 END) "
        "FROM study_logs WHERE logged_at >= ? GROUP BY subject",
        (current_start, current_start, previous_start),
    ).fetchall()
    conn.close()
    totals: dict[str, dict] = {}
    for subject, cur_min, prev_min in rows:
        t = totals.setdefault(SUBJECT_ALIASES.get(subject, subject), {"minutes": 0, "prev_minutes": 0})
        t["minutes"] += cur_min or 0
        t["prev_minutes"] += prev_min or 0
    return {
        "days": days,
        "subjects": [
            {"subject": s, **t}
            for s, t in sorted(totals.items(), key=lambda kv: -kv[1]["minutes"])
            if t["minutes"] or t["prev_minutes"]
        ],
    }


@app.get("/api/study-logs/trigger-stats")
def study_log_trigger_stats(days: int = 30):
    conn = get_connection()
    cur = conn.execute(
        "SELECT start_trigger, COUNT(*) AS count FROM study_logs "
        "WHERE start_trigger IS NOT NULL AND logged_at >= ? "
        "GROUP BY start_trigger ORDER BY count DESC",
        (nz_day_bound(offset_days=-days),),
    )
    result = rows_to_dicts(cur)
    conn.close()
    return result


@app.post("/api/study-logs")
def create_study_log(log: StudyLogCreate):
    if log.session_id:
        with _session_end_lock:
            return _create_study_log(log)
    return _create_study_log(log)


def _create_study_log(log: StudyLogCreate):
    conn = get_connection()
    if log.session_id:
        # ほかの端末が先に止めて記録済み(remote-end)なら、開始端末からの記録は捨てる
        ended = _read_remote_ended(conn)
        if ended and ended.get("session_id") == log.session_id:
            conn.close()
            return {"already_ended": True, "action": ended.get("action")}
        # 開始端末が自分で止めた。旗を下ろすactive:falseより先にこの記録が届いた場合でも、
        # この直後にほかの端末のremote-endが通って二重に記録されないよう、ここで旗も下ろす
        current = conn.execute("SELECT value FROM settings WHERE key = 'session_id'").fetchone()
        if current and current[0] == log.session_id:
            _clear_session_flags(conn)
        _history_session_ended(conn, log.session_id, saved=True)
        conn.commit()
    if log.dedupe and log.logged_at:
        existing = conn.execute(
            "SELECT id FROM study_logs WHERE subject = ? AND minutes = ? AND logged_at = ?",
            (log.subject, log.minutes, log.logged_at),
        ).fetchone()
        if existing:
            conn.close()
            return {"id": existing[0]}
    timed = 1 if (log.timed or log.session_id) else None
    if log.logged_at:
        cur = conn.execute(
            "INSERT INTO study_logs (subject, minutes, note, logged_at, start_trigger, timed) VALUES (?, ?, ?, ?, ?, ?)",
            (log.subject, log.minutes, log.note, log.logged_at, log.start_trigger, timed),
        )
    else:
        cur = conn.execute(
            "INSERT INTO study_logs (subject, minutes, note, start_trigger, timed) VALUES (?, ?, ?, ?, ?)",
            (log.subject, log.minutes, log.note, log.start_trigger, timed),
        )
    conn.commit()
    new_id = cur.lastrowid
    conn.close()
    return {"id": new_id}


# vocab-app(別オリジン)からの復習セッション自動記録。CORSはこの2ルートにだけ手動で許可する
# (理由は上のVOCAB_APP_ORIGIN定義のコメント参照)。ブラウザは非simple request(Content-Type:
# application/json)だとPOST前にOPTIONSでpreflightを送るため、両方に同じCORSヘッダーを付ける。
MAX_VOCAB_SESSION_MINUTES = 240  # 復習セッション1回として物理的にあり得ない値の上限(screen-timeと同じ考え方)
MAX_VOCAB_SESSION_COUNT = 2000


def _vocab_cors_headers() -> dict[str, str]:
    return {
        "Access-Control-Allow-Origin": VOCAB_APP_ORIGIN,
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
    }


@app.options("/api/study-logs/vocab-sync")
def vocab_sync_preflight():
    return JSONResponse(content=None, headers=_vocab_cors_headers())


@app.post("/api/study-logs/vocab-sync")
def create_vocab_study_log(log: VocabAppStudyLogCreate, token: str | None = None):
    if not VOCAB_APP_TOKEN or token != VOCAB_APP_TOKEN:
        raise HTTPException(status_code=403, detail="invalid token", headers=_vocab_cors_headers())
    if not (0 <= log.minutes <= MAX_VOCAB_SESSION_MINUTES):
        raise HTTPException(
            status_code=400,
            detail=f"minutes out of range (0-{MAX_VOCAB_SESSION_MINUTES}): {log.minutes}",
            headers=_vocab_cors_headers(),
        )
    if log.count is not None and not (0 <= log.count <= MAX_VOCAB_SESSION_COUNT):
        raise HTTPException(
            status_code=400,
            detail=f"count out of range (0-{MAX_VOCAB_SESSION_COUNT}): {log.count}",
            headers=_vocab_cors_headers(),
        )
    for field_name, value in (("page_start", log.page_start), ("page_end", log.page_end)):
        if value is not None and not (0 <= value <= MAX_VOCAB_SESSION_COUNT):
            raise HTTPException(
                status_code=400,
                detail=f"{field_name} out of range (0-{MAX_VOCAB_SESSION_COUNT}): {value}",
                headers=_vocab_cors_headers(),
            )
    start_trigger = f"vocab-app:{log.mode}"
    conn = get_connection()
    if log.logged_at:
        cur = conn.execute(
            "INSERT INTO study_logs (subject, minutes, start_trigger, count, unit, logged_at, page_start, page_end) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (log.subject, log.minutes, start_trigger, log.count, log.unit, log.logged_at, log.page_start, log.page_end),
        )
    else:
        cur = conn.execute(
            "INSERT INTO study_logs (subject, minutes, start_trigger, count, unit, page_start, page_end) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            (log.subject, log.minutes, start_trigger, log.count, log.unit, log.page_start, log.page_end),
        )
    conn.commit()
    new_id = cur.lastrowid
    conn.close()
    return JSONResponse(content={"id": new_id}, headers=_vocab_cors_headers())


def _drill_cors_headers() -> dict[str, str]:
    return {
        "Access-Control-Allow-Origin": DRILL_TRACKER_ORIGIN,
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
    }


@app.options("/api/study-logs/drill-sync")
def drill_sync_preflight():
    return JSONResponse(content=None, headers=_drill_cors_headers())


@app.post("/api/study-logs/drill-sync")
def create_drill_study_log(log: DrillTrackerSyncCreate, token: str | None = None):
    if not DRILL_TRACKER_TOKEN or token != DRILL_TRACKER_TOKEN:
        raise HTTPException(status_code=403, detail="invalid token", headers=_drill_cors_headers())
    start_trigger = "drill-tracker:solve"
    conn = get_connection()
    if log.logged_at:
        cur = conn.execute(
            "INSERT INTO study_logs (subject, minutes, start_trigger, count, logged_at) VALUES (?, 0, ?, ?, ?)",
            (log.subject, start_trigger, log.count, log.logged_at),
        )
    else:
        cur = conn.execute(
            "INSERT INTO study_logs (subject, minutes, start_trigger, count) VALUES (?, 0, ?, ?)",
            (log.subject, start_trigger, log.count),
        )
    conn.commit()
    new_id = cur.lastrowid
    conn.close()
    return JSONResponse(content={"id": new_id}, headers=_drill_cors_headers())


def _stack_cors_headers() -> dict[str, str]:
    return {
        "Access-Control-Allow-Origin": STACK_APP_ORIGIN,
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
    }


def _check_stack_token(token: str | None) -> None:
    if not STACK_APP_TOKEN or token != STACK_APP_TOKEN:
        raise HTTPException(status_code=403, detail="invalid token", headers=_stack_cors_headers())


@app.options("/api/study-logs/stack-sync")
def stack_sync_preflight():
    return JSONResponse(content=None, headers=_stack_cors_headers())


# Stackの復習セッション(科目ごと)を学習ログに記録する。Stack側は届かなかった分をためて後から送り直すため、
# logged_atには復習した時点の時刻が入ってくる(2026-09-27)。
@app.post("/api/study-logs/stack-sync")
def create_stack_study_log(log: StackStudyLogCreate, token: str | None = None):
    _check_stack_token(token)
    if not (0 <= log.minutes <= MAX_VOCAB_SESSION_MINUTES):
        raise HTTPException(status_code=400, detail="minutes out of range", headers=_stack_cors_headers())
    if log.count is not None and not (0 <= log.count <= MAX_VOCAB_SESSION_COUNT):
        raise HTTPException(status_code=400, detail="count out of range", headers=_stack_cors_headers())
    conn = get_connection()
    if log.logged_at:
        cur = conn.execute(
            "INSERT INTO study_logs (subject, minutes, start_trigger, count, unit, logged_at) VALUES (?, ?, ?, ?, ?, ?)",
            (log.subject, log.minutes, "stack:review", log.count, log.unit, log.logged_at),
        )
    else:
        cur = conn.execute(
            "INSERT INTO study_logs (subject, minutes, start_trigger, count, unit) VALUES (?, ?, ?, ?, ?)",
            (log.subject, log.minutes, "stack:review", log.count, log.unit),
        )
    conn.commit()
    new_id = cur.lastrowid
    conn.close()
    return JSONResponse(content={"id": new_id}, headers=_stack_cors_headers())


@app.options("/api/stack-scores")
def stack_scores_preflight():
    return JSONResponse(content=None, headers=_stack_cors_headers())


# Stackの1日・科目ごとの成績(正答率・習得数)。同じ日・科目は上書き(その日の最新の値にする)
@app.post("/api/stack-scores")
def upsert_stack_score(score: StackScoreUpsert, token: str | None = None):
    _check_stack_token(token)
    if score.reviews < 0 or score.correct < 0 or score.correct > score.reviews or score.mastered < 0 or score.total < 0:
        raise HTTPException(status_code=400, detail="invalid score", headers=_stack_cors_headers())
    conn = get_connection()
    conn.execute(
        """
        INSERT INTO stack_scores (date, subject, reviews, correct, mastered, total) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(date, subject) DO UPDATE SET
            reviews = excluded.reviews, correct = excluded.correct, mastered = excluded.mastered,
            total = excluded.total, logged_at = datetime('now')
        """,
        (score.date, score.subject, score.reviews, score.correct, score.mastered, score.total),
    )
    conn.commit()
    conn.close()
    return JSONResponse(content={"ok": True}, headers=_stack_cors_headers())


@app.options("/api/stack-session/active")
def stack_session_active_preflight():
    return JSONResponse(content=None, headers=_stack_cors_headers())


# Stackの復習画面を開いている間、FocusGuard(PC)にもCompass本体のセッションと同じように
# ブロックを効かせるためのフラグ(2026-10-02)。書き込むのはstack_session_*という別キーだけ。
# 2026-10-16: 「オフ」が届かない/オンと順番が入れ替わると、何も開いていないのに古文が計測中のまま残った
# (開きっぱなしの復習画面が表に出た瞬間のオンだけが届いた)。Stackは復習中1分ごとにオンを送り直し、
# SESSION_HEARTBEAT_LEASEの間それが来なければここで自動で切る(オフが届くことに頼らない)
@app.post("/api/stack-session/active")
def stack_session_active(payload: StackSessionActiveSync, token: str | None = None):
    _check_stack_token(token)
    conn = get_connection()
    _write_heartbeat_flag(conn, "stack_session", "stack_session_subject", payload.active, payload.subject)
    conn.commit()
    conn.close()
    return JSONResponse(content={"ok": True}, headers=_stack_cors_headers())


@app.get("/api/stack-scores")
def list_stack_scores(days: int = 90):
    conn = get_connection()
    cur = conn.execute(
        "SELECT date, subject, reviews, correct, mastered, total FROM stack_scores WHERE date >= ? ORDER BY date ASC, subject ASC",
        ((nz_today() - timedelta(days=days)).isoformat(),),
    )
    result = rows_to_dicts(cur)
    conn.close()
    return result


# vocab-appの統計(ScoresタブのVocabカード)。Stackのように向こうから毎日送ってもらう方式にしなかったのは、
# 習得状況は単語データから、評価の割合はvocab-app側に残る日別記録からいつでも計算し直せるため
# (DBに写しを持つ必要がなく、Renderが止まっている間の分も欠けない)。
VOCAB_MATURE_INTERVAL_DAYS = 21  # vocab-app src/types.tsのMATURE_INTERVAL_DAYSと揃える
VOCAB_STATS_CACHE_SECONDS = 60  # タブを開き直すたびに単語データ全体を取りに行かないように
_vocab_stats_cache: dict = {"at": 0.0, "value": None}


def _fetch_vocab_app_json(path: str) -> dict:
    req = urllib.request.Request(
        f"{VOCAB_APP_ORIGIN}{path}", headers={"Authorization": f"Bearer {VOCAB_APP_SYNC_TOKEN}"}
    )
    with urllib.request.urlopen(req, timeout=15) as res:
        return json.loads(res.read().decode("utf-8"))


def _vocab_rating_days(rating_log: dict, days: int) -> list[dict]:
    # ratingLogの形: { "YYYY-MM-DD": { 端末ID: { at, r: [again, hard, good, easy], l: [同] } } }
    # r=卒業済みカードへの評価、l=新規・学習中カードへの評価。vocab-appのgoodEasyRateと同じく両方を合算する
    cutoff = (nz_today() - timedelta(days=days)).isoformat()
    rows = []
    for day in sorted(rating_log):
        if day < cutoff:
            continue
        counts = [0, 0, 0, 0]
        for entry in rating_log[day].values():
            for key in ("r", "l"):
                for i, n in enumerate((entry.get(key) or [])[:4]):
                    counts[i] += n or 0
        total = sum(counts)
        if total:
            rows.append({"date": day, "again": counts[0], "hard": counts[1], "good": counts[2], "easy": counts[3], "total": total})
    return rows


@app.get("/api/vocab-stats")
def vocab_stats(days: int = 90):
    if not VOCAB_APP_SYNC_TOKEN:
        return {"configured": False}
    now = time.time()
    cached = _vocab_stats_cache["value"]
    if cached is None or now - _vocab_stats_cache["at"] > VOCAB_STATS_CACHE_SECONDS:
        try:
            words = _fetch_vocab_app_json("/api/sync").get("words") or []
            activity = _fetch_vocab_app_json("/api/sync-activity")
        except (urllib.error.URLError, TimeoutError, ValueError) as e:
            raise HTTPException(status_code=502, detail=f"vocab-app unreachable: {e}")
        new = learning = mastered = 0
        for w in words:
            if w.get("isNew"):
                new += 1
            elif w.get("learningPhase") is None and (w.get("interval") or 0) >= VOCAB_MATURE_INTERVAL_DAYS:
                mastered += 1
            else:
                learning += 1
        cached = {
            "words": {"total": len(words), "new": new, "learning": learning, "mastered": mastered},
            "rating_log": activity.get("ratingLog") or {},
        }
        _vocab_stats_cache.update(at=now, value=cached)
    return {
        "configured": True,
        "words": cached["words"],
        "ratings": _vocab_rating_days(cached["rating_log"], days),
    }


# Scoresタブの科目別まとめ表のmathの行(2026-10-02)。drill-syncでの1問ごとの記録は10/1に廃止したので、
# 解いた数・進み具合はDrill(Vercel)の読み取り専用の集計APIから取る。vocab-statsと同じく短時間キャッシュする。
DRILL_API_ORIGIN = os.environ.get("DRILL_API_ORIGIN", "https://drill-tracker.vercel.app")
DRILL_STATS_CACHE_SECONDS = 60
_drill_stats_cache: dict = {}


@app.get("/api/drill-stats")
def drill_stats(days: int = 7):
    days = max(1, min(days, 180))
    today = nz_today().isoformat()
    key = (today, days)
    now = time.time()
    cached = _drill_stats_cache.get(key)
    if cached and now - cached[0] <= DRILL_STATS_CACHE_SECONDS:
        return cached[1]
    try:
        with urllib.request.urlopen(f"{DRILL_API_ORIGIN}/api/stats/summary?date={today}&days={days}", timeout=15) as res:
            value = json.loads(res.read().decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, ValueError) as e:
        raise HTTPException(status_code=502, detail=f"drill-tracker unreachable: {e}")
    _drill_stats_cache.clear()  # 日付が変わった古いキーを溜めないよう、持つのは直近の1件だけ
    _drill_stats_cache[key] = (now, value)
    return value


# ScoresタブのCanon(古文・漢文)カード用(2026-11-24)。Canon(Vercel)の集計APIから取得し短時間キャッシュする。
CANON_API_ORIGIN = os.environ.get("CANON_API_ORIGIN", "https://canon-phi-five.vercel.app")
CANON_STATS_CACHE_SECONDS = 60
_canon_stats_cache: dict = {}


@app.get("/api/canon-stats")
def canon_stats(days: int = 14):
    days = max(7, min(days, 90))
    today = nz_today().isoformat()
    key = (today, days)
    now = time.time()
    cached = _canon_stats_cache.get(key)
    if cached and now - cached[0] <= CANON_STATS_CACHE_SECONDS:
        return cached[1]
    try:
        with urllib.request.urlopen(f"{CANON_API_ORIGIN}/api/stats?days={days}", timeout=15) as res:
            value = json.loads(res.read().decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, ValueError) as e:
        raise HTTPException(status_code=502, detail=f"canon unreachable: {e}")
    _canon_stats_cache.clear()
    _canon_stats_cache[key] = (now, value)
    return value


# 3アプリ統合ヒートマップ(Studyタブ)用の日次集計。start_triggerのプレフィックスで
# 発生元アプリを判定する: "vocab-app:*" / "drill-tracker:*" / それ以外はCompass純正
# (手動記録・フォーカスセッション等)。新規テーブルは作らずstudy_logsだけで完結させる。
@app.get("/api/study-logs/heatmap")
def get_study_heatmap(days: int = 180):
    days = max(1, min(days, 400))
    conn = get_connection()
    rows = conn.execute(
        "SELECT date(logged_at) AS d, "
        "SUM(CASE WHEN start_trigger LIKE 'vocab-app:%' THEN minutes ELSE 0 END) AS vocab_minutes, "
        "SUM(CASE WHEN start_trigger LIKE 'drill-tracker:%' THEN COALESCE(count, 0) ELSE 0 END) AS drill_count, "
        "SUM(CASE WHEN start_trigger IS NULL OR "
        "(start_trigger NOT LIKE 'vocab-app:%' AND start_trigger NOT LIKE 'drill-tracker:%' AND start_trigger NOT LIKE 'stack:%') "
        "THEN minutes ELSE 0 END) AS compass_minutes, "
        "SUM(CASE WHEN start_trigger LIKE 'stack:%' THEN minutes ELSE 0 END) AS stack_minutes "
        "FROM study_logs "
        "WHERE date(logged_at) >= ? "
        "GROUP BY d ORDER BY d",
        ((nz_today() - timedelta(days=days)).isoformat(),),
    ).fetchall()
    conn.close()
    return [
        {
            "date": row[0],
            "vocab_minutes": row[1] or 0,
            "drill_count": row[2] or 0,
            "compass_minutes": row[3] or 0,
            "stack_minutes": row[4] or 0,
        }
        for row in rows
    ]


# 時間帯ごとの勉強時間(2026-09-30、Ankiの「時間帯の分析」相当)。Compassタイマー・vocab-app・Stackとも
# logged_atは終わった時刻(NZローカル)なので「終わり - minutes」を始まりとみなし、時間帯をまたぐ分は按分する。
# drill-trackerの行はminutes=0(問題数だけ)なので入らない。
@app.get("/api/study-logs/hourly")
def get_study_hourly(days: int = 30):
    days = max(1, min(days, 400))
    conn = get_connection()
    rows = conn.execute(
        "SELECT logged_at, minutes FROM study_logs WHERE minutes > 0 AND logged_at >= ?",
        (nz_day_bound(-(days - 1)),),
    ).fetchall()
    conn.close()
    minutes = [0.0] * 24
    for row in rows:
        try:
            end = datetime.fromisoformat(str(row[0])[:19])
        except ValueError:
            continue
        cursor = end - timedelta(minutes=row[1])
        while cursor < end:
            chunk_end = min(cursor.replace(minute=0, second=0, microsecond=0) + timedelta(hours=1), end)
            minutes[cursor.hour] += (chunk_end - cursor).total_seconds() / 60
            cursor = chunk_end
    return {"days": days, "minutes": [round(m) for m in minutes]}


@app.options("/api/vocab-session/active")
def vocab_session_active_preflight():
    return JSONResponse(content=None, headers=_vocab_cors_headers())


# vocab-appのreview/reading/newsモード中、FocusGuard(PC)にもCompass本体のセッションと
# 同じようにブロック/通知抑制を効かせるためのフラグ(2026-09-02)。書き込むのは
# vocab_session_*という別キー(session_active等には触らない、上のVocabSessionActiveSync参照)。
# 2026-10-16: Stackと同じく生存連絡(1分ごとのオン)方式。SESSION_HEARTBEAT_LEASEの間来なければ自動で切る
@app.post("/api/vocab-session/active")
def vocab_session_active(payload: VocabSessionActiveSync, token: str | None = None):
    if not VOCAB_APP_TOKEN or token != VOCAB_APP_TOKEN:
        raise HTTPException(status_code=403, detail="invalid token", headers=_vocab_cors_headers())
    conn = get_connection()
    _write_heartbeat_flag(conn, "vocab_session", "vocab_session_mode", payload.active, payload.mode)
    conn.commit()
    conn.close()
    return JSONResponse(content={"ok": True}, headers=_vocab_cors_headers())


@app.delete("/api/study-logs/{log_id}")
def delete_study_log(log_id: int):
    conn = get_connection()
    conn.execute("DELETE FROM study_logs WHERE id = ?", (log_id,))
    conn.commit()
    conn.close()
    return {"ok": True}


@app.get("/api/study-logs/days")
def study_log_days(year: int, month: int):
    conn = get_connection()
    cur = conn.execute(
        "SELECT DISTINCT date(logged_at) AS d FROM study_logs "
        "WHERE strftime('%Y', logged_at) = ? AND strftime('%m', logged_at) = ?",
        (str(year), f"{month:02d}"),
    )
    result = [row[0] for row in cur.fetchall()]
    conn.close()
    return result


@app.get("/api/study-logs/minimum-achieved-days")
def study_log_minimum_achieved_days(year: int, month: int):
    conn = get_connection()
    settings = _read_settings(conn)
    minimum = settings.get("daily_minimum_minutes")
    if not minimum:
        conn.close()
        return []
    cur = conn.execute(
        "SELECT date(logged_at) AS d, SUM(minutes) AS total_minutes FROM study_logs "
        "WHERE strftime('%Y', logged_at) = ? AND strftime('%m', logged_at) = ? "
        "GROUP BY d HAVING total_minutes >= ?",
        (str(year), f"{month:02d}", minimum),
    )
    result = [row[0] for row in cur.fetchall()]
    conn.close()
    return result


@app.get("/api/study-logs/day-totals")
def study_log_day_totals(year: int, month: int):
    # カレンダー用に、その月の日ごとの勉強時間と最低ライン達成をまとめて返す(2026-10-02)。
    # 以前は/days・/minimum-achieved-days・/api/activation-logs/daysの3本を毎月取っていたが、
    # マス目の点をやめて日付パネルに「Studied N min」を出すことにしたので、これ1本にした
    conn = get_connection()
    minimum = _read_settings(conn).get("daily_minimum_minutes")
    cur = conn.execute(
        "SELECT date(logged_at) AS d, SUM(minutes) AS total_minutes FROM study_logs "
        "WHERE strftime('%Y', logged_at) = ? AND strftime('%m', logged_at) = ? GROUP BY d",
        (str(year), f"{month:02d}"),
    )
    result = [
        {"d": d, "minutes": total, "min_reached": bool(minimum) and total >= minimum}
        for d, total in cur.fetchall()
    ]
    conn.close()
    return result


@app.get("/api/study-logs/daily")
def study_log_daily(days: int = 14):
    # PCの2列表示では28日分を描く(2026-10-02)。スマホは従来どおり14日
    days = max(1, min(days, 90))
    conn = get_connection()
    cur = conn.execute(
        """
        SELECT date(logged_at) AS d, subject, SUM(minutes) AS total_minutes
        FROM study_logs
        WHERE logged_at >= ?
        GROUP BY d, subject
        ORDER BY d
        """,
        (nz_day_bound(offset_days=-(days - 1)),),
    )
    result = rows_to_dicts(cur)
    conn.close()
    return result


LOW_MOOD_THRESHOLD = 4  # 日ごとの気分(daily_mood_by_date)がこれ以下なら「低調な日」

# ---------- mood (2026-10-03 ボタン再設計) ----------
# 詳細: Obsidian「アプリ開発/Compass/2026-10-02_Compass気分記録の見直し(ボタン再設計).md」
# 画面のボタンの並び・絵文字はapp.jsのMOOD_TAGSが正。ここはサーバー側の判定に使う名前だけ持つ
MOOD_BUILTIN_TAGS = [
    "Tired", "Stressed", "Lonely", "Meh", "Calm", "Proud", "Moved", "Too much",
    "Study", "English", "Friends", "Family",
]
MOOD_OTHER_TAG = "Other"
MOOD_KINDS = ("wake", "moment", "day", "slacking")
# Otherに同じ言葉をこの回数書いたら、ボタンとして自動で足す
MOOD_CUSTOM_TAG_PROMOTE_COUNT = 2
MOOD_CUSTOM_TAGS_KEY = "mood_custom_tags"


def _parse_tags(raw) -> list[str]:
    if not raw:
        return []
    try:
        tags = json.loads(raw)
    except (TypeError, ValueError):
        return []
    return [t for t in tags if isinstance(t, str)] if isinstance(tags, list) else []


def _clean_tags(tags: list[str] | None) -> str | None:
    """重複・空文字を除いてJSON文字列にする。何も残らなければNone"""
    if tags is None:
        return None
    seen = []
    for t in tags:
        t = (t or "").strip()[:40]
        if t and t not in seen:
            seen.append(t)
    return json.dumps(seen, ensure_ascii=False) if seen else None


def daily_mood_by_date(rows) -> dict[str, float]:
    """(date, score, kind) の並びから、日ごとの代表値を出す。
    寝る前の「1日の振り返り」(kind='day')があればそれを使い、なければその日の記録の平均にする
    (朝・昼・寝る前を単純平均すると、グラフの点同士を比べにくかったため)"""
    all_scores: dict[str, list[int]] = {}
    day_scores: dict[str, list[int]] = {}
    for d, score, kind in rows:
        all_scores.setdefault(d, []).append(score)
        if kind == "day":
            day_scores.setdefault(d, []).append(score)
    result = {}
    for d, scores in all_scores.items():
        use = day_scores.get(d) or scores
        result[d] = sum(use) / len(use)
    return result


def _mood_rows_since(conn, since: str):
    return conn.execute(
        "SELECT date, score, kind FROM mood_logs WHERE date >= ?", (since,)
    ).fetchall()


def _read_custom_mood_tags(conn) -> list[str]:
    row = conn.execute("SELECT value FROM settings WHERE key = ?", (MOOD_CUSTOM_TAGS_KEY,)).fetchone()
    return _parse_tags(row[0]) if row else []


def _write_custom_mood_tags(conn, tags: list[str]):
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (MOOD_CUSTOM_TAGS_KEY, json.dumps(tags, ensure_ascii=False)),
    )


def _maybe_promote_other(conn, tags_json: str | None, note: str | None) -> str | None:
    """Otherに書いた言葉が2回目なら、ボタン一覧(settings)に足して、その名前を返す。
    過去の記録はOther+noteのまま残す(「ボタンが合っていなかった率」を正しく数えるため)"""
    if not note or MOOD_OTHER_TAG not in _parse_tags(tags_json):
        return None
    phrase = note.strip()[:40]
    if not phrase:
        return None
    key = phrase.casefold()
    custom = _read_custom_mood_tags(conn)
    if key in {t.casefold() for t in MOOD_BUILTIN_TAGS + custom}:
        return None
    count = conn.execute(
        "SELECT COUNT(*) FROM mood_logs WHERE tags LIKE ? AND lower(trim(note)) = ?",
        (f'%"{MOOD_OTHER_TAG}"%', phrase.lower()),
    ).fetchone()[0]
    if count < MOOD_CUSTOM_TAG_PROMOTE_COUNT:
        return None
    label = phrase[0].upper() + phrase[1:]  # ボタンの見た目を他とそろえる(homesick → Homesick)
    _write_custom_mood_tags(conn, custom + [label])
    return label


def _mood_log_dict(row: dict) -> dict:
    row["tags"] = _parse_tags(row.get("tags"))
    return row


@app.get("/api/mood-logs")
def list_mood_logs(days: int = 14):
    conn = get_connection()
    cur = conn.execute(
        "SELECT id, date, score, note, reason, tags, kind, activation_log_id, logged_at FROM mood_logs "
        "WHERE date >= ? ORDER BY logged_at ASC",
        ((nz_today() - timedelta(days=days - 1)).isoformat(),),
    )
    result = [_mood_log_dict(r) for r in rows_to_dicts(cur)]
    conn.close()
    return result


def _low_mood_achievement(daily: dict[str, float], minutes_by_date: dict[str, int], minimum: int | None) -> dict:
    if not minimum:
        return {"status": "not_configured", "low_mood_days": 0, "achieved_days": 0, "rate": None}
    low_mood_dates = [d for d, v in daily.items() if v <= LOW_MOOD_THRESHOLD]
    if not low_mood_dates:
        return {"status": "insufficient_data", "low_mood_days": 0, "achieved_days": 0, "rate": None}
    achieved_days = sum(1 for d in low_mood_dates if (minutes_by_date.get(d) or 0) >= minimum)
    return {
        "status": "ok",
        "low_mood_days": len(low_mood_dates),
        "achieved_days": achieved_days,
        "rate": round(achieved_days / len(low_mood_dates) * 100),
    }


def _avg(values) -> float | None:
    values = list(values)
    return round(sum(values) / len(values), 1) if values else None


@app.get("/api/mood/overview")
def mood_overview(days: int = 14):
    """Moodタブを開いた時に要るものを1回で返す(2026-10-03)。
    以前は記録・平均・理由別・低調な日の4本を別々に取っていて、NZ→東京Tursoの往復がその分積み上がっていた。
    ここではDBへの問い合わせを3回(30日分の記録・勉強時間・設定)にまとめ、残りはPythonで数える"""
    today = nz_today()
    since30 = (today - timedelta(days=30)).isoformat()
    conn = get_connection()
    cur = conn.execute(
        "SELECT id, date, score, note, reason, tags, kind, activation_log_id, logged_at FROM mood_logs "
        "WHERE date >= ? ORDER BY logged_at ASC",
        (since30,),
    )
    rows = [_mood_log_dict(r) for r in rows_to_dicts(cur)]
    study_rows = conn.execute(
        "SELECT date(logged_at) AS d, SUM(minutes) FROM study_logs WHERE logged_at >= ? GROUP BY d",
        (nz_day_bound(offset_days=-30),),
    ).fetchall()
    settings_rows = dict(conn.execute("SELECT key, value FROM settings").fetchall())
    conn.close()

    daily = daily_mood_by_date([(r["date"], r["score"], r["kind"]) for r in rows])
    week_start = (today - timedelta(days=6)).isoformat()
    prev_start = (today - timedelta(days=13)).isoformat()
    week_avg = _avg(v for d, v in daily.items() if d >= week_start)
    prev_week_avg = _avg(v for d, v in daily.items() if prev_start <= d < week_start)

    # ボタン別: 回数と、そのボタンが付いた記録の気分の平均。対応するボタンがない古い理由はその名前のまま数える
    tag_stats: dict[str, list[int]] = {}
    tagged_logs = 0
    other_logs = 0
    for r in rows:
        labels = r["tags"] or ([r["reason"]] if r["reason"] else [])
        if r["tags"]:
            tagged_logs += 1
            if MOOD_OTHER_TAG in r["tags"]:
                other_logs += 1
        for t in labels:
            tag_stats.setdefault(t, []).append(r["score"])
    tags = sorted(
        ({"tag": t, "count": len(s), "avg_score": round(sum(s) / len(s), 1)} for t, s in tag_stats.items()),
        key=lambda x: (-x["count"], x["avg_score"]),
    )

    minimum = int(settings_rows["daily_minimum_minutes"]) if settings_rows.get("daily_minimum_minutes") else None
    since_days = (today - timedelta(days=days - 1)).isoformat()
    return {
        "logs": [r for r in rows if r["date"] >= since_days],
        "daily": {d: round(v, 2) for d, v in daily.items() if d >= since_days},
        "week_avg": week_avg,
        "prev_week_avg": prev_week_avg,
        "low_mood": _low_mood_achievement(daily, dict(study_rows), minimum),
        "tag_stats": tags,
        "tagged_logs": tagged_logs,
        "other_logs": other_logs,
        "custom_tags": _parse_tags(settings_rows.get(MOOD_CUSTOM_TAGS_KEY)),
        "location": _current_weather_location(settings_rows),
    }


@app.get("/api/mood-logs/stats")
def mood_log_stats():
    # 日ごとの代表値(寝る前の振り返り優先、なければ平均)にしてから週/月平均を出す
    # (記録件数が多い日に平均が引っ張られないよう、日ごとの重みを揃える)
    conn = get_connection()
    month_start = nz_today().replace(day=1)
    week_start = nz_today() - timedelta(days=6)
    daily = daily_mood_by_date(_mood_rows_since(conn, min(month_start, week_start).isoformat()))
    conn.close()
    return {
        "week_avg": _avg(v for d, v in daily.items() if d >= week_start.isoformat()),
        "month_avg": _avg(v for d, v in daily.items() if d >= month_start.isoformat()),
    }


@app.get("/api/mood-logs/reason-stats")
def mood_log_reason_stats(days: int = 30):
    conn = get_connection()
    cur = conn.execute(
        "SELECT reason, COUNT(*) AS count, AVG(score) AS avg_score FROM mood_logs "
        "WHERE reason IS NOT NULL AND date >= ? "
        "GROUP BY reason ORDER BY avg_score ASC",
        ((nz_today() - timedelta(days=days)).isoformat(),),
    )
    result = rows_to_dicts(cur)
    conn.close()
    for row in result:
        row["avg_score"] = round(row["avg_score"], 1)
    return result


@app.get("/api/mood-logs/low-mood-achievement")
def mood_log_low_mood_achievement(days: int = 30):
    conn = get_connection()
    minimum = _read_settings(conn).get("daily_minimum_minutes")
    if not minimum:
        conn.close()
        return _low_mood_achievement({}, {}, None)
    daily = daily_mood_by_date(_mood_rows_since(conn, (nz_today() - timedelta(days=days)).isoformat()))
    study_rows = conn.execute(
        "SELECT date(logged_at) AS d, SUM(minutes) AS total_minutes FROM study_logs "
        "WHERE logged_at >= ? GROUP BY d",
        (nz_day_bound(offset_days=-days),),
    ).fetchall()
    conn.close()
    return _low_mood_achievement(daily, dict(study_rows), minimum)


def _validate_mood_kind(kind: str | None):
    if kind is not None and kind not in MOOD_KINDS:
        raise HTTPException(status_code=422, detail=f"kind must be one of {MOOD_KINDS}")


@app.post("/api/mood-logs")
def create_mood_log(payload: MoodLogCreate):
    _validate_mood_kind(payload.kind)
    tags_json = _clean_tags(payload.tags)
    conn = get_connection()
    cols = ["date", "score", "note", "reason", "tags", "kind", "activation_log_id"]
    values = [payload.date, payload.score, payload.note, payload.reason, tags_json, payload.kind, payload.activation_log_id]
    if payload.logged_at:
        cols.append("logged_at")
        values.append(payload.logged_at)
    cur = conn.execute(
        f"INSERT INTO mood_logs ({', '.join(cols)}) VALUES ({', '.join('?' for _ in cols)})",
        values,
    )
    new_id = cur.lastrowid
    new_tag = _maybe_promote_other(conn, tags_json, payload.note)
    conn.commit()
    conn.close()
    # idは「数字を押した瞬間に保存→あとからボタンを足す」ために返す(2026-10-02)
    return {"ok": True, "id": new_id, "new_tag": new_tag}


@app.put("/api/mood-logs/{log_id}")
def update_mood_log(log_id: int, payload: MoodLogUpdate):
    conn = get_connection()
    row = conn.execute("SELECT tags, note FROM mood_logs WHERE id = ?", (log_id,)).fetchone()
    if row is None:
        conn.close()
        raise HTTPException(status_code=404, detail="mood log not found")
    fields = {k: v for k, v in (("score", payload.score), ("reason", payload.reason), ("note", payload.note)) if v is not None}
    if payload.tags is not None:
        fields["tags"] = _clean_tags(payload.tags)
    new_tag = None
    if fields:
        if "note" in fields and fields["note"] == "":
            fields["note"] = None
        sets = ", ".join(f"{k} = ?" for k in fields)
        conn.execute(f"UPDATE mood_logs SET {sets} WHERE id = ?", (*fields.values(), log_id))
        tags_json = fields["tags"] if "tags" in fields else row[0]
        note = fields["note"] if "note" in fields else row[1]
        if "note" in fields or "tags" in fields:
            new_tag = _maybe_promote_other(conn, tags_json, note)
        conn.commit()
    conn.close()
    return {"ok": True, "new_tag": new_tag}


@app.delete("/api/mood-logs/{log_id}")
def delete_mood_log(log_id: int):
    conn = get_connection()
    conn.execute("DELETE FROM mood_logs WHERE id = ?", (log_id,))
    conn.commit()
    conn.close()
    return {"ok": True}


@app.put("/api/mood/config")
def update_mood_config(payload: MoodConfigUpdate):
    conn = get_connection()
    if payload.location is not None:
        if payload.location not in WEATHER_LOCATIONS:
            conn.close()
            raise HTTPException(status_code=422, detail=f"location must be one of {list(WEATHER_LOCATIONS)}")
        settings_rows = dict(conn.execute("SELECT key, value FROM settings").fetchall())
        history = _weather_location_history(settings_rows)
        if not history or history[-1]["key"] != payload.location:
            today = nz_today().isoformat()
            history = [h for h in history if h["since"] < today] + [{"since": today, "key": payload.location}]
            conn.execute(
                "INSERT INTO settings (key, value) VALUES (?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (WEATHER_LOCATION_HISTORY_KEY, json.dumps(history)),
            )
    if payload.remove_custom_tag:
        custom = [t for t in _read_custom_mood_tags(conn) if t != payload.remove_custom_tag]
        _write_custom_mood_tags(conn, custom)
    conn.commit()
    settings_rows = dict(conn.execute("SELECT key, value FROM settings").fetchall())
    conn.close()
    return {
        "custom_tags": _parse_tags(settings_rows.get(MOOD_CUSTOM_TAGS_KEY)),
        "location": _current_weather_location(settings_rows),
    }


# ---------- weather (Open-Meteo、2026-10-03) ----------
# 「天気が悪いと気分が下がる」をボタンにせず自動で記録する。登録・APIキー不要。
# 直近は予報API、それより前は過去データAPI(数日遅れで入る)から取る。予報APIは過去約60日分しか値がなく
# (2026-10-03に確認、それより前はnullが返る)、どちらかで値が空だった日はもう一方で取り直す。
# 1度取った日は保存して取り直さない。取得に失敗しても気分の画面は止めない(天気が空になるだけ)。
WEATHER_LOCATIONS = {
    "waiuku": {"label": "Waiuku, NZ", "lat": -37.25, "lon": 174.73},
    "kyodo": {"label": "Kyodo, Tokyo", "lat": 35.65, "lon": 139.63},
}
WEATHER_DEFAULT_LOCATION = "waiuku"
WEATHER_LOCATION_HISTORY_KEY = "weather_location_history"  # [{"since": "YYYY-MM-DD", "key": "kyodo"}, ...]
WEATHER_FORECAST_MAX_PAST_DAYS = 55
WEATHER_TIMEOUT_S = 6
# 取得に失敗したら、しばらくは取りに行かない(Open-Meteoが落ちている間、毎回6秒待たされないように)
WEATHER_RETRY_WAIT_S = 30 * 60
_weather_retry_after = 0.0


def _weather_location_history(settings_rows: dict) -> list[dict]:
    try:
        history = json.loads(settings_rows.get(WEATHER_LOCATION_HISTORY_KEY) or "[]")
    except ValueError:
        history = []
    return [h for h in history if isinstance(h, dict) and h.get("key") in WEATHER_LOCATIONS and h.get("since")]


def _current_weather_location(settings_rows: dict) -> str:
    history = _weather_location_history(settings_rows)
    return history[-1]["key"] if history else WEATHER_DEFAULT_LOCATION


def _weather_location_on(history: list[dict], d: str) -> str:
    """その日にいた場所。設定を切り替えた日より前は前の場所(帰国後も過去の日はNZの天気になる)"""
    key = WEATHER_DEFAULT_LOCATION
    for h in history:
        if h["since"] <= d:
            key = h["key"]
    return key


def _fetch_open_meteo(location: str, start: str, end: str, archive: bool) -> list[tuple]:
    loc = WEATHER_LOCATIONS[location]
    base = "https://archive-api.open-meteo.com/v1/archive" if archive else "https://api.open-meteo.com/v1/forecast"
    url = (
        f"{base}?latitude={loc['lat']}&longitude={loc['lon']}"
        "&daily=precipitation_sum,sunshine_duration,temperature_2m_max,temperature_2m_min,weather_code"
        f"&timezone=auto&start_date={start}&end_date={end}"
    )
    with urllib.request.urlopen(url, timeout=WEATHER_TIMEOUT_S) as res:
        data = json.loads(res.read().decode("utf-8"))
    daily = data.get("daily") or {}
    out = []
    for i, d in enumerate(daily.get("time") or []):
        precip = daily["precipitation_sum"][i]
        sunshine = daily["sunshine_duration"][i]
        tmax = daily["temperature_2m_max"][i]
        if precip is None and sunshine is None and tmax is None:
            continue  # 値がない日は保存しない(呼び出し側がもう一方のAPIで取り直す・次回また取りに行く)
        out.append((
            d, location, precip,
            round(sunshine / 3600, 1) if sunshine is not None else None,
            tmax, daily["temperature_2m_min"][i], daily["weather_code"][i],
        ))
    return out


def _ensure_weather(conn, dates: list[str], have: dict[str, dict]) -> dict[str, dict]:
    """dates(今日より前)の天気を返す。haveは保存済みの分({date: {rain, sun, temp}})。
    保存されていない日だけOpen-Meteoから取って保存する(普段はDBへの追加の往復なし)"""
    global _weather_retry_after
    missing = [d for d in dates if d not in have]
    if missing and time.time() >= _weather_retry_after:
        settings_rows = dict(conn.execute("SELECT key, value FROM settings").fetchall())
        history = _weather_location_history(settings_rows)
        by_loc: dict[str, list[str]] = {}
        for d in missing:
            by_loc.setdefault(_weather_location_on(history, d), []).append(d)
        recent_limit = (nz_today() - timedelta(days=WEATHER_FORECAST_MAX_PAST_DAYS)).isoformat()
        fetched = []
        for loc, ds in by_loc.items():
            # 予報APIと過去データAPIの境目をまたぐ時は2回に分け、値が空だった日はもう一方で取り直す
            for part, archive in (([d for d in ds if d < recent_limit], True), ([d for d in ds if d >= recent_limit], False)):
                for use_archive in (archive, not archive):
                    if not part:
                        break
                    try:
                        got = [r for r in _fetch_open_meteo(loc, min(part), max(part), use_archive) if r[0] in set(part)]
                    except (urllib.error.URLError, TimeoutError, ValueError, KeyError, OSError) as e:
                        print(f"weather fetch failed ({loc} {min(part)}..{max(part)}): {e}")
                        _weather_retry_after = time.time() + WEATHER_RETRY_WAIT_S
                        break
                    fetched += got
                    got_dates = {r[0] for r in got}
                    part = [d for d in part if d not in got_dates]
        if fetched:
            conn.executemany(
                "INSERT OR REPLACE INTO weather_daily "
                "(date, location, precip_mm, sunshine_h, temp_max, temp_min, weather_code) VALUES (?, ?, ?, ?, ?, ?, ?)",
                fetched,
            )
            conn.commit()
            for d, _loc, p, s, t, _tmin, _code in fetched:
                have[d] = {"rain": p, "sun": s, "temp": t}
    return have


WEEKLY_CHART_WEEKS = 10


@app.get("/api/study-logs/weekly")
def study_log_weekly():
    conn = get_connection()
    cur = conn.execute(
        """
        SELECT date(logged_at) AS d, subject, SUM(minutes) AS total_minutes
        FROM study_logs
        WHERE logged_at >= ?
        GROUP BY d, subject
        ORDER BY d
        """,
        (nz_day_bound(offset_days=-(WEEKLY_CHART_WEEKS * 7 - 1)),),
    )
    rows = rows_to_dicts(cur)
    conn.close()
    weekly: dict[str, dict[str, int]] = {}
    for row in rows:
        d = date.fromisoformat(row["d"])
        week_start = (d - timedelta(days=d.weekday())).isoformat()  # Monday of that week
        bucket = weekly.setdefault(week_start, {})
        bucket[row["subject"]] = bucket.get(row["subject"], 0) + row["total_minutes"]
    result = [
        {"week_start": week_start, "subject": subject, "total_minutes": total_minutes}
        for week_start, subjects in weekly.items()
        for subject, total_minutes in subjects.items()
    ]
    result.sort(key=lambda r: r["week_start"])
    return result


def _read_settings(conn):
    rows = conn.execute("SELECT key, value FROM settings").fetchall()
    d = {row[0]: row[1] for row in rows}
    return {
        "weekly_goal_minutes": int(d["weekly_goal_minutes"]) if "weekly_goal_minutes" in d else None,
        "monthly_goal_minutes": int(d["monthly_goal_minutes"]) if "monthly_goal_minutes" in d else None,
        "daily_minimum_minutes": int(d["daily_minimum_minutes"]) if "daily_minimum_minutes" in d else None,
        "sleep_lock_until": d.get("sleep_lock_until", SLEEP_LOCK_UNTIL_DEFAULT),
    }


@app.get("/api/study-logs/progress")
def study_log_progress():
    conn = get_connection()
    today_bound = nz_day_bound()
    week_bound = nz_week_bound()
    month_bound = nz_month_bound()
    # 以前は今日/今週/今月/全期間/今日の件数系を5回に分けて問い合わせていた。NZ→東京Tursoは1往復約0.3秒で、
    # このエンドポイントだけで約4秒かかりStop後の表示更新を遅らせていたため、1回の問い合わせにまとめた(2026-09-29)
    row = conn.execute(
        "SELECT "
        "COALESCE(SUM(CASE WHEN logged_at >= ? THEN minutes END), 0), "
        "COALESCE(SUM(CASE WHEN logged_at >= ? THEN minutes END), 0), "
        "COALESCE(SUM(CASE WHEN logged_at >= ? THEN minutes END), 0), "
        "COALESCE(SUM(minutes), 0), "
        # 達成率%はタイマーのminutes放置に弱い(2026-09-19の監査で確認済み)。数字自体は直さず、
        # 他アプリの実績を並べて表示するだけの参考情報として今日分のcount系だけ追加で返す。
        "SUM(CASE WHEN logged_at >= ? AND start_trigger IN ('vocab-app:review', 'vocab-app:news') THEN COALESCE(count, 0) ELSE 0 END), "
        "SUM(CASE WHEN logged_at >= ? AND start_trigger LIKE 'drill-tracker:%' THEN COALESCE(count, 0) ELSE 0 END), "
        "SUM(CASE WHEN logged_at >= ? AND start_trigger = 'vocab-app:reading' THEN COALESCE(count, 0) ELSE 0 END) "
        "FROM study_logs",
        (today_bound, week_bound, month_bound, today_bound, today_bound, today_bound),
    ).fetchone()
    today_total, week_total, month_total, all_time_total = row[0], row[1], row[2], row[3]
    today_activity = row[4:7]
    settings = _read_settings(conn)
    conn.close()
    return {
        "today_minutes": today_total,
        "week_minutes": week_total,
        "month_minutes": month_total,
        "total_minutes": all_time_total,
        "today_vocab_count": today_activity[0] or 0,
        "today_drill_count": today_activity[1] or 0,
        "today_reading_pages": today_activity[2] or 0,
        **settings,
    }


@app.get("/api/settings")
def get_settings():
    conn = get_connection()
    result = _read_settings(conn)
    conn.close()
    return result


@app.put("/api/settings")
def update_settings(payload: SettingsUpdate):
    if payload.sleep_lock_until is not None and not _parse_hhmm(payload.sleep_lock_until):
        raise HTTPException(status_code=400, detail="sleep_lock_until must be HH:MM")
    conn = get_connection()
    if payload.weekly_goal_minutes is not None:
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('weekly_goal_minutes', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (str(payload.weekly_goal_minutes),),
        )
    if payload.monthly_goal_minutes is not None:
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('monthly_goal_minutes', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (str(payload.monthly_goal_minutes),),
        )
    if payload.daily_minimum_minutes is not None:
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('daily_minimum_minutes', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (str(payload.daily_minimum_minutes),),
        )
    if payload.sleep_lock_until is not None:
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('sleep_lock_until', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (payload.sleep_lock_until,),
        )
    conn.commit()
    result = _read_settings(conn)
    conn.close()
    return result


# ---------- activation logs ----------

ACTIVATION_REMINDER_MINUTES = 45
ACTIVATION_ENCOURAGEMENT_WINDOW_DAYS = 14
ACTIVATION_ENCOURAGEMENT_HOUR = 18

# モチベーション記録は単独の21時リマインダーを廃止し、就寝前後の2回に統合した
# (2026-09-18、アプリ開発/Compass/2026-09-18_Compassのサボりログ・モチベーション・睡眠ログの習慣化設計.md参照)。
BEDTIME_REMINDER_HOUR = 22
BEDTIME_REMINDER_MINUTE = 30
WAKE_REMINDER_HOUR = 7
WAKE_REMINDER_MINUTE = 0


def _post_return_minutes(conn, returned_at: str) -> int:
    return conn.execute(
        "SELECT COALESCE(SUM(minutes), 0) FROM study_logs "
        "WHERE logged_at > ? AND date(logged_at) = date(?)",
        (returned_at, returned_at),
    ).fetchone()[0]


@app.get("/api/activation-logs")
def list_activation_logs(limit: int = 200):
    conn = get_connection()
    cur = conn.execute(
        "SELECT * FROM activation_logs ORDER BY triggered_at DESC LIMIT ?", (limit,)
    )
    result = rows_to_dicts(cur)
    for row in result:
        row["post_return_minutes"] = (
            _post_return_minutes(conn, row["returned_at"]) if row["returned_at"] else None
        )
    # Back to workの時に付けた気分(2026-10-03〜)。1回の問い合わせでまとめて取る
    ids = [row["id"] for row in result]
    moods = {}
    if ids:
        mood_rows = conn.execute(
            f"SELECT activation_log_id, score, tags, note FROM mood_logs "
            f"WHERE activation_log_id IN ({', '.join('?' for _ in ids)}) ORDER BY logged_at ASC",
            ids,
        ).fetchall()
        for aid, score, tags, note in mood_rows:
            moods[aid] = {"score": score, "tags": _parse_tags(tags), "note": note}
    for row in result:
        row["return_mood"] = moods.get(row["id"])
    conn.close()
    return result


@app.get("/api/activation-logs/active")
def active_activation_log():
    conn = get_connection()
    cur = conn.execute(
        "SELECT * FROM activation_logs WHERE returned_at IS NULL ORDER BY triggered_at DESC LIMIT 1"
    )
    row = cur.fetchone()
    result = row_to_dict(cur, row)
    conn.close()
    return result


@app.get("/api/activation-logs/days")
def activation_log_days(year: int, month: int):
    conn = get_connection()
    cur = conn.execute(
        "SELECT DISTINCT date(triggered_at) AS d FROM activation_logs "
        "WHERE strftime('%Y', triggered_at) = ? AND strftime('%m', triggered_at) = ?",
        (str(year), f"{month:02d}"),
    )
    result = [row[0] for row in cur.fetchall()]
    conn.close()
    return result


@app.get("/api/activation-logs/stats")
def activation_log_stats():
    conn = get_connection()
    week_count = conn.execute(
        "SELECT COUNT(*) FROM activation_logs WHERE triggered_at >= ?", (nz_week_bound(),)
    ).fetchone()[0]
    month_count = conn.execute(
        "SELECT COUNT(*) FROM activation_logs WHERE triggered_at >= ?", (nz_month_bound(),)
    ).fetchone()[0]
    total_count = conn.execute("SELECT COUNT(*) FROM activation_logs").fetchone()[0]
    conn.close()
    return {"week_count": week_count, "month_count": month_count, "total_count": total_count}


@app.get("/api/activation-logs/post-return-stats")
def activation_log_post_return_stats(days: int = 30):
    conn = get_connection()
    cur = conn.execute(
        "SELECT returned_at FROM activation_logs "
        "WHERE returned_at IS NOT NULL AND triggered_at >= ?",
        (nz_day_bound(offset_days=-days),),
    )
    minutes_list = [_post_return_minutes(conn, row[0]) for row in cur.fetchall()]
    conn.close()
    count = len(minutes_list)
    avg_minutes = round(sum(minutes_list) / count, 1) if count else 0
    return {"count": count, "avg_minutes": avg_minutes}


@app.get("/api/activation-logs/mood-reasons")
def activation_log_mood_reasons(days: int = 30):
    """サボりのあとの気分(Back to workで付けたボタン)の内訳。2026-10-03以前の開始時の理由(Heavyの時だけ)も合算する"""
    conn = get_connection()
    rows = conn.execute(
        "SELECT 'tags', tags, score FROM mood_logs WHERE kind = 'slacking' AND date >= ? "
        "UNION ALL SELECT 'legacy', mood_reason, NULL FROM activation_logs "
        "WHERE mood = 'heavy' AND mood_reason IS NOT NULL AND triggered_at >= ?",
        ((nz_today() - timedelta(days=days)).isoformat(), nz_day_bound(offset_days=-days)),
    ).fetchall()
    conn.close()
    counts: dict[str, int] = {}
    scores = []
    for src, value, score in rows:
        labels = _parse_tags(value) if src == "tags" else [value]
        if score is not None:
            scores.append(score)
        for label in labels:
            counts[label] = counts.get(label, 0) + 1
    return {
        "reasons": [{"mood_reason": k, "count": v} for k, v in sorted(counts.items(), key=lambda kv: -kv[1])],
        "avg_score": _avg(scores),
        "logged": len(scores),
    }


@app.get("/api/activation-logs/export")
def export_activation_logs(since: str | None = None):
    conn = get_connection()
    if since:
        cur = conn.execute(
            "SELECT * FROM activation_logs WHERE triggered_at >= ? ORDER BY triggered_at ASC",
            (since,),
        )
    else:
        cur = conn.execute("SELECT * FROM activation_logs ORDER BY triggered_at ASC")
    rows = rows_to_dicts(cur)
    conn.close()
    lines = []
    for r in rows:
        triggered = r["triggered_at"][:16]
        note = r["note"] or ""
        line = f"- Activation {triggered} trigger: {note}"
        if r["returned_at"]:
            line += f" / Return {r['returned_at'][:16]}"
        lines.append(line)
    return {"text": "\n".join(lines), "count": len(lines)}


@app.post("/api/activation-logs")
def create_activation_log(log: ActivationLogCreate):
    conn = get_connection()
    cur = conn.execute(
        "INSERT INTO activation_logs (triggered_at, note, mood, mood_reason) VALUES (?, ?, ?, ?)",
        (log.triggered_at, log.note, log.mood, log.mood_reason if log.mood == "heavy" else None),
    )
    conn.commit()
    new_id = cur.lastrowid
    conn.close()
    return {"id": new_id}


@app.put("/api/activation-logs/{log_id}/return")
def return_activation_log(log_id: int, payload: ActivationLogReturn):
    conn = get_connection()
    row = conn.execute("SELECT id FROM activation_logs WHERE id = ?", (log_id,)).fetchone()
    if row is None:
        conn.close()
        raise HTTPException(status_code=404, detail="activation log not found")
    conn.execute(
        "UPDATE activation_logs SET returned_at = ? WHERE id = ?",
        (payload.returned_at, log_id),
    )
    conn.commit()
    conn.close()
    return {"ok": True}


@app.delete("/api/activation-logs/{log_id}")
def delete_activation_log(log_id: int):
    conn = get_connection()
    conn.execute("DELETE FROM activation_logs WHERE id = ?", (log_id,))
    conn.commit()
    conn.close()
    return {"ok": True}


# ---------- sleep logs ----------

# 睡眠ロック(2026-10-03): 寝ている記録がある間、JpBlockerがスマホのロック解除を即ロックし直す。
# 夜中にスマホのCompassで「起きた」を押して抜けられないよう、指定時刻(sleep_lock_until)までは
# 外れない。朝はその時刻で自動で外れるので、「起きた」の押し忘れでスマホが使えなくなることもない。
# 寝た時刻から解除時刻まで12時間を超える記録(夕方より前の昼寝)はロックしない。
SLEEP_LOCK_UNTIL_DEFAULT = "06:00"
SLEEP_LOCK_MAX_HOURS = 12


def _parse_hhmm(value: str):
    m = re.fullmatch(r"([01]\d|2[0-3]):([0-5]\d)", value or "")
    return (int(m.group(1)), int(m.group(2))) if m else None


def _sleep_lock_until(conn):
    """睡眠ロックが外れる時刻(NZ時刻、naive)。いまロック中でなければNone。"""
    row = conn.execute(
        "SELECT bedtime_at FROM sleep_logs WHERE wake_at IS NULL ORDER BY bedtime_at DESC LIMIT 1"
    ).fetchone()
    if not row:
        return None
    until_row = conn.execute("SELECT value FROM settings WHERE key = 'sleep_lock_until'").fetchone()
    hm = _parse_hhmm(until_row[0] if until_row else "") or _parse_hhmm(SLEEP_LOCK_UNTIL_DEFAULT)
    bedtime = datetime.fromisoformat(row[0][:19].replace(" ", "T"))
    unlock = bedtime.replace(hour=hm[0], minute=hm[1], second=0, microsecond=0)
    if unlock <= bedtime:
        unlock += timedelta(days=1)
    if unlock - bedtime > timedelta(hours=SLEEP_LOCK_MAX_HOURS):
        return None
    if not (bedtime <= nz_now_naive() < unlock):
        return None
    return unlock


def _sleep_lock_remaining_sec(conn) -> int:
    """睡眠ロックがあと何秒続くか(0 = ロックなし)。JpBlockerはこの秒数を手元に控えて、
    機内モード等で問い合わせが失敗してもその時刻まではロックを続ける。"""
    unlock = _sleep_lock_until(conn)
    return int((unlock - nz_now_naive()).total_seconds()) if unlock else 0


SLEEP_NAP_MAX_MINUTES = 180     # これ未満で、寝た時刻が9〜21時なら昼寝
SLEEP_FLAG_MIN_MINUTES = 14 * 60  # これを超えたら「起きたの押し忘れ?」


def sleep_kind(bedtime_at: str, wake_at: str | None) -> str | None:
    """睡眠記録を main(夜の睡眠) / nap(昼寝) / flag(14時間超、押し忘れ?) に分ける(2026-10-02)。
    昼寝と押し忘れは平均睡眠時間を歪めるので、グラフでは色を分けて平均からは外す。
    寝ている途中(wake_at なし)は None。"""
    if not wake_at:
        return None
    bed = datetime.fromisoformat(bedtime_at)
    minutes = (datetime.fromisoformat(wake_at) - bed).total_seconds() / 60
    if minutes > SLEEP_FLAG_MIN_MINUTES:
        return "flag"
    if minutes < SLEEP_NAP_MAX_MINUTES and 9 <= bed.hour < 21:
        return "nap"
    return "main"


@app.get("/api/sleep-logs")
def list_sleep_logs(limit: int = 30):
    conn = get_connection()
    cur = conn.execute(
        "SELECT * FROM sleep_logs ORDER BY bedtime_at DESC LIMIT ?", (limit,)
    )
    result = rows_to_dicts(cur)
    conn.close()
    for row in result:
        row["kind"] = sleep_kind(row["bedtime_at"], row["wake_at"])
    return result


@app.get("/api/sleep-logs/active")
def active_sleep_log():
    conn = get_connection()
    cur = conn.execute(
        "SELECT * FROM sleep_logs WHERE wake_at IS NULL ORDER BY bedtime_at DESC LIMIT 1"
    )
    row = cur.fetchone()
    result = row_to_dict(cur, row)
    if result is not None:
        # スマホのCompassはこの時刻まで「I'm up」を出さない(睡眠ロックの抜け道をふさぐ、2026-10-03)
        unlock = _sleep_lock_until(conn)
        result["lock_until"] = unlock.strftime("%Y-%m-%d %H:%M:%S") if unlock else None
    conn.close()
    return result


@app.get("/api/sleep-logs/stats")
def sleep_log_stats(days: int = 30):
    conn = get_connection()
    cur = conn.execute(
        "SELECT bedtime_at, wake_at, (julianday(wake_at) - julianday(bedtime_at)) * 24 * 60 AS minutes "
        "FROM sleep_logs WHERE wake_at IS NOT NULL AND bedtime_at >= ?",
        (nz_day_bound(offset_days=-days),),
    )
    # 昼寝・押し忘れ(14時間超)は平均から外す(2026-10-02)
    minutes_list = [m for b, w, m in cur.fetchall() if sleep_kind(b, w) == "main"]
    conn.close()
    count = len(minutes_list)
    avg_minutes = round(sum(minutes_list) / count, 1) if count else 0
    return {"count": count, "avg_minutes": avg_minutes}


@app.post("/api/sleep-logs")
def create_sleep_log(log: SleepLogCreate):
    conn = get_connection()
    cur = conn.execute(
        "INSERT INTO sleep_logs (bedtime_at, wake_at) VALUES (?, ?)",
        (log.bedtime_at, log.wake_at),
    )
    conn.commit()
    new_id = cur.lastrowid
    conn.close()
    return {"id": new_id}


@app.put("/api/sleep-logs/{log_id}")
def update_sleep_log(log_id: int, payload: SleepLogUpdate):
    conn = get_connection()
    cur = conn.execute("SELECT * FROM sleep_logs WHERE id = ?", (log_id,))
    row = cur.fetchone()
    if row is None:
        conn.close()
        raise HTTPException(status_code=404, detail="sleep log not found")
    current = row_to_dict(cur, row)
    bedtime_at = payload.bedtime_at if payload.bedtime_at is not None else current["bedtime_at"]
    wake_at = payload.wake_at if payload.wake_at is not None else current["wake_at"]
    conn.execute(
        "UPDATE sleep_logs SET bedtime_at = ?, wake_at = ? WHERE id = ?",
        (bedtime_at, wake_at, log_id),
    )
    conn.commit()
    conn.close()
    return {"ok": True}


@app.delete("/api/sleep-logs/{log_id}")
def delete_sleep_log(log_id: int):
    conn = get_connection()
    conn.execute("DELETE FROM sleep_logs WHERE id = ?", (log_id,))
    conn.commit()
    conn.close()
    return {"ok": True}


# ---------- insights (2026-10-02) ----------
# 「What moves my mood / study」カードとStudy › Insightsの表の材料。
# 1日1行に、気分(日ごとの代表値)・勉強分・睡眠分(その日の朝に起きた夜の睡眠)・スクリーンタイム・サボり回数・
# 日記スコア・天気(雨mm・日照時間・最高気温、2026-10-03)を並べて返す。比べ方(2グループ比較・関係の強さ)はクライアント側で計算する。
# Tursoは東京にあり1クエリごとに往復が積み上がるので、UNION ALLで1回にまとめる。

@app.get("/api/insights/daily")
def insights_daily(days: int = 30):
    days = max(7, min(days, 120))
    today = nz_today()
    since = (today - timedelta(days=days)).isoformat()
    since_ts = nz_day_bound(offset_days=-days)
    conn = get_connection()
    rows = conn.execute(
        "SELECT 'mood', date, score, kind FROM mood_logs WHERE date >= ? "
        "UNION ALL SELECT 'study', date(logged_at), SUM(minutes), NULL FROM study_logs "
        "WHERE logged_at >= ? GROUP BY date(logged_at) "
        "UNION ALL SELECT 'screen', date, SUM(total_minutes), NULL FROM screen_time_logs "
        "WHERE date >= ? GROUP BY date "
        "UNION ALL SELECT 'slacking', date(triggered_at), COUNT(*), NULL FROM activation_logs "
        "WHERE triggered_at >= ? GROUP BY date(triggered_at) "
        "UNION ALL SELECT 'diary', date, overall, NULL FROM diary_scores WHERE date >= ? "
        "UNION ALL SELECT 'sleep', bedtime_at, NULL, wake_at FROM sleep_logs "
        "WHERE wake_at IS NOT NULL AND wake_at >= ? "
        "UNION ALL SELECT 'rain', date, precip_mm, NULL FROM weather_daily WHERE date >= ? "
        "UNION ALL SELECT 'sun', date, sunshine_h, NULL FROM weather_daily WHERE date >= ? "
        "UNION ALL SELECT 'temp', date, temp_max, NULL FROM weather_daily WHERE date >= ?",
        (since, since_ts, since, since_ts, since, since_ts, since, since, since),
    ).fetchall()
    # 今日は勉強・スクリーンタイムが途中なので入れない
    dates = [(today - timedelta(days=i)).isoformat() for i in range(days, 0, -1)]
    stored_weather: dict[str, dict] = {}
    for kind, key, value, _ in rows:
        if kind in ("rain", "sun", "temp"):
            stored_weather.setdefault(key, {})[kind] = value
    weather = _ensure_weather(conn, dates, stored_weather)
    conn.close()

    by_date = {d: {"date": d, "mood": None, "study": 0, "sleep": None, "screen": None,
                   "slacking": 0, "diary": None, "rain": None, "sun": None, "temp": None} for d in dates}
    for d, w in weather.items():
        if d in by_date:
            by_date[d].update(w)
    # 気分は日ごとの代表値(寝る前の振り返り優先、2026-10-03)
    for d, v in daily_mood_by_date([(key, value, extra) for kind, key, value, extra in rows if kind == "mood"]).items():
        if d in by_date:
            by_date[d]["mood"] = round(v, 2)
    for kind, key, value, extra in rows:
        if kind in ("mood", "rain", "sun", "temp"):
            continue
        if kind == "sleep":
            if sleep_kind(key, extra) != "main":
                continue
            d = extra[:10]
            if d in by_date:
                minutes = (datetime.fromisoformat(extra) - datetime.fromisoformat(key)).total_seconds() / 60
                by_date[d]["sleep"] = round((by_date[d]["sleep"] or 0) + minutes)
            continue
        if key not in by_date:
            continue
        if kind == "diary":
            by_date[key]["diary"] = value
        else:
            by_date[key][kind] = int(value or 0)
    return [by_date[d] for d in dates]


# ---------- guard (ブロックの部品が手でオフにされていないかの見張り、2026-10-14) ----------
# 端末の中だけで見張っても、見張り役(FocusGuard/JpBlocker)ごと止められたら気づけないので、
# 検知役はここ(サーバー)に置く。端末は1分ごとに部品ごとのon/offを送るだけ(FocusGuardの
# guard_report.py、JpBlockerのGuardReporter)。ここで前回からの変化を見て通知する:
# - 部品がオフになった/戻った → とっつー・美緒・ボットの3人グループへ(端末自身の報告なので
#   誤報にならない。同じ場所で美緒がその場で反応できるようにグループにした)
# - 端末からの連絡が途絶えた → とっつー個人へ(電源オフ・電池切れ・圏外と見分けられないため)
# 通知は専用のTelegramボット。未設定なら記録だけして送らない。
GUARD_TELEGRAM_BOT_TOKEN = _env_token("GUARD_TELEGRAM_BOT_TOKEN")
GUARD_TELEGRAM_CHAT_ID_SELF = _env_token("GUARD_TELEGRAM_CHAT_ID_SELF")
GUARD_TELEGRAM_CHAT_ID_GROUP = _env_token("GUARD_TELEGRAM_CHAT_ID_GROUP")

GUARD_DEVICE_LABELS = {"pc": "PC", "tablet": "タブレット", "phone": "スマホ"}
GUARD_COMPONENT_LABELS = {
    "brave_extension": "Brave拡張(サイトブロック)",
    "keepalive_task": "FocusGuardの自動復帰",
    "startup_shortcut": "FocusGuardの自動起動",
    "brave_private_block": "Braveのプライベートウィンドウ禁止",
    "jpblocker_accessibility": "JpBlockerのアプリブロック(ユーザー補助)",
    "jpblocker_device_admin": "JpBlockerの画面ロック(デバイス管理者)",
    "jpblocker_dnd_access": "勉強中の通知オフ(JpBlockerのマナーモード権限)",
}
# これ以上連絡が無ければ「途絶えた」とみなす。スマホはほぼ常に電源が入っているので短く、
# 学校のタブレットは週末に丸2日使わないことがあるので長く
GUARD_SILENT_AFTER = {"phone": timedelta(hours=6), "pc": timedelta(hours=24), "tablet": timedelta(hours=72)}
GUARD_REMIND_INTERVAL = timedelta(hours=12)


class GuardReport(BaseModel):
    device: str
    components: dict[str, str]


def _guard_send_telegram(text: str, shared: bool):
    chat_id = GUARD_TELEGRAM_CHAT_ID_GROUP if shared else GUARD_TELEGRAM_CHAT_ID_SELF
    if not GUARD_TELEGRAM_BOT_TOKEN or not chat_id:
        return

    def send():
        req = urllib.request.Request(
            f"https://api.telegram.org/bot{GUARD_TELEGRAM_BOT_TOKEN}/sendMessage",
            data=json.dumps({"chat_id": chat_id, "text": text}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        try:
            urllib.request.urlopen(req, timeout=10).close()
        except OSError as e:
            print(f"[guard] telegram send failed: {e}")

    # 端末への応答をTelegramの往復で待たせない
    threading.Thread(target=send, daemon=True).start()


def _guard_fmt_time(utc_naive: datetime) -> str:
    return utc_naive.replace(tzinfo=timezone.utc).astimezone(NZ_TZ).strftime("%m/%d %H:%M")


def _guard_fmt_duration(delta: timedelta) -> str:
    minutes = int(delta.total_seconds() // 60)
    return f"{minutes // 60}時間{minutes % 60}分" if minutes >= 60 else f"{minutes}分"


def _guard_setting_get_dt(conn, key: str) -> datetime | None:
    row = conn.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
    if not row or not row[0]:
        return None
    try:
        return datetime.fromisoformat(row[0])
    except ValueError:
        return None


def _guard_setting_set(conn, key: str, value: str):
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (key, value),
    )


def _guard_check_silent(conn, now: datetime, reporting_device: str):
    now_s = now.isoformat(timespec="seconds")
    for row in conn.execute("SELECT device, last_seen, silent_alerted FROM guard_devices").fetchall():
        device, last_seen_s, silent_alerted = row[0], row[1], row[2]
        last_seen = datetime.fromisoformat(last_seen_s)
        limit = GUARD_SILENT_AFTER.get(device)
        if device == reporting_device or limit is None or now - last_seen < limit:
            continue
        remind_key = f"guard_silent_reminded_at:{device}"
        last_reminded = _guard_setting_get_dt(conn, remind_key)
        if silent_alerted and last_reminded and now - last_reminded < GUARD_REMIND_INTERVAL:
            continue
        conn.execute("UPDATE guard_devices SET silent_alerted = 1 WHERE device = ?", (device,))
        _guard_setting_set(conn, remind_key, now_s)
        _guard_send_telegram(
            f"📵 {GUARD_DEVICE_LABELS.get(device, device)}から{_guard_fmt_duration(now - last_seen)}連絡がありません"
            f"(最後: {_guard_fmt_time(last_seen)})。アンインストールされたか電源が切れている可能性があります",
            shared=True,
        )

    # オフのまま放置されている部品も12時間おきに見張りグループへ再通知する
    for row in conn.execute("SELECT device, component, changed_at FROM guard_components WHERE state = 'off'").fetchall():
        device, component, changed_at_s = row[0], row[1], row[2]
        if component not in GUARD_COMPONENT_LABELS:
            continue
        changed_at = datetime.fromisoformat(changed_at_s)
        if now - changed_at < GUARD_REMIND_INTERVAL:
            continue
        remind_key = f"guard_off_reminded_at:{device}:{component}"
        last_reminded = _guard_setting_get_dt(conn, remind_key)
        if last_reminded and now - last_reminded < GUARD_REMIND_INTERVAL:
            continue
        _guard_setting_set(conn, remind_key, now_s)
        label = f"{GUARD_DEVICE_LABELS.get(device, device)}: {GUARD_COMPONENT_LABELS[component]}"
        _guard_send_telegram(
            f"⚠️ {label} がオフのまま{_guard_fmt_duration(now - changed_at)}経過しています",
            shared=True,
        )


@app.post("/api/guard/report")
def guard_report(payload: GuardReport, token: str | None = None):
    if not DEVICE_TOKEN or token != DEVICE_TOKEN:
        raise HTTPException(status_code=403, detail="invalid token")
    if payload.device not in GUARD_DEVICE_LABELS:
        raise HTTPException(status_code=400, detail="unknown device")
    now = utc_now_naive()
    now_s = now.isoformat(timespec="seconds")
    device_label = GUARD_DEVICE_LABELS[payload.device]
    conn = get_connection()

    # 廃止されたstayfree_accessibilityの古い行が残っていれば掃除する
    conn.execute("DELETE FROM guard_components WHERE component = 'stayfree_accessibility'")

    prev = conn.execute("SELECT silent_alerted FROM guard_devices WHERE device = ?", (payload.device,)).fetchone()
    if prev and prev[0]:
        _guard_send_telegram(f"📶 {device_label}からの連絡が戻りました", shared=True)
        conn.execute("DELETE FROM settings WHERE key = ?", (f"guard_silent_reminded_at:{payload.device}",))
    conn.execute(
        "INSERT INTO guard_devices (device, last_seen, silent_alerted) VALUES (?, ?, 0) "
        "ON CONFLICT(device) DO UPDATE SET last_seen = excluded.last_seen, silent_alerted = 0",
        (payload.device, now_s),
    )

    for component, state in payload.components.items():
        if component not in GUARD_COMPONENT_LABELS or state not in ("on", "off"):
            continue
        row = conn.execute(
            "SELECT state, changed_at FROM guard_components WHERE device = ? AND component = ?",
            (payload.device, component),
        ).fetchone()
        if row and row[0] == state:
            continue
        conn.execute(
            "INSERT INTO guard_components (device, component, state, changed_at) VALUES (?, ?, ?, ?) "
            "ON CONFLICT(device, component) DO UPDATE SET state = excluded.state, changed_at = excluded.changed_at",
            (payload.device, component, state, now_s),
        )
        conn.execute(
            "INSERT INTO guard_events (device, component, state, at) VALUES (?, ?, ?, ?)",
            (payload.device, component, state, now_s),
        )
        remind_key = f"guard_off_reminded_at:{payload.device}:{component}"
        conn.execute("DELETE FROM settings WHERE key = ?", (remind_key,))
        label = f"{device_label}: {GUARD_COMPONENT_LABELS[component]}"
        if state == "off":
            if payload.device == "phone":
                _guard_send_telegram(
                    f"🚨⚠️ {label} がオフにされました({_guard_fmt_time(now)})。"
                    f"この男は誘惑に負けて制限を外した意思の弱いクズ男です",
                    shared=True,
                )
            else:
                _guard_send_telegram(f"⚠️ {label} がオフになりました({_guard_fmt_time(now)})", shared=True)
        elif row:  # 初回の"on"は知らせない(導入したてで毎回届くだけなので)
            off_for = now - datetime.fromisoformat(row[1])
            _guard_send_telegram(f"✅ {label} がオンに戻りました(オフだった時間: {_guard_fmt_duration(off_for)})",
                                 shared=True)

    _guard_check_silent(conn, now, payload.device)
    conn.commit()
    conn.close()
    return {"ok": True}


class GuardTamperReport(BaseModel):
    device: str = "phone"
    kind: str = "settings_guard"


@app.post("/api/guard/tamper")
def guard_tamper(payload: GuardTamperReport, token: str | None = None):
    if not DEVICE_TOKEN or token != DEVICE_TOKEN:
        raise HTTPException(status_code=403, detail="invalid token")
    now = utc_now_naive()
    now_nz = now.replace(tzinfo=timezone.utc).astimezone(NZ_TZ)
    today_nz = now_nz.strftime("%Y-%m-%d")
    time_str = now_nz.strftime("%m/%d %H:%M")

    conn = get_connection()
    raw = conn.execute("SELECT value FROM settings WHERE key = 'guard_tamper_state'").fetchone()
    count = 0
    if raw and raw[0]:
        try:
            data = json.loads(raw[0])
            if data.get("date") == today_nz:
                count = int(data.get("count", 0))
        except (ValueError, TypeError):
            count = 0
    count += 1
    _guard_setting_set(conn, "guard_tamper_state", json.dumps({"date": today_nz, "count": count}))
    conn.commit()
    conn.close()

    if payload.kind == "device_admin_disable" or count == 2:
        msg = (
            f"🚨 【警告・本日{count}回目】とっつーがUtilityをアンインストールしようとしています。"
            f"この男は誘惑に負けてすぐ制限を消そうとする意思の弱いクズ男です({time_str})"
        )
    elif count >= 3:
        msg = (
            f"🚨🚨 【連打検知・本日{count}回目】この意思の弱いクズ男が、"
            f"目先のスマホ欲しさに目標を投げ出して必死にUtilityを消そうと連打しています(自動ブロック継続中 / {time_str})"
        )
    else:
        msg = (
            f"🚨 【見張り通報】とっつーが今、Utility(制限アプリ)の設定画面を開いて解除を試みました"
            f"(自動ブロック済み・本日1回目 / {time_str})"
        )
    _guard_send_telegram(msg, shared=True)
    return {"ok": True, "count": count}


@app.get("/api/guard/status")
def guard_status(token: str | None = None):
    if not DEVICE_TOKEN or token != DEVICE_TOKEN:
        raise HTTPException(status_code=403, detail="invalid token")
    conn = get_connection()
    devices = rows_to_dicts(conn.execute("SELECT device, last_seen, silent_alerted FROM guard_devices"))
    components = rows_to_dicts(conn.execute("SELECT device, component, state, changed_at FROM guard_components"))
    events = rows_to_dicts(conn.execute(
        "SELECT device, component, state, at FROM guard_events ORDER BY id DESC LIMIT 50"))
    conn.close()
    return {"devices": devices, "components": components, "events": events}


# ---------- screen time (JpBlocker連携、Part B) ----------

@app.put("/api/screen-time")
def upsert_screen_time(payload: ScreenTimeUpsert, token: str | None = None):
    if not DEVICE_TOKEN or token != DEVICE_TOKEN:
        raise HTTPException(status_code=403, detail="invalid token")
    # 2026-08-30に発覚した異常値(1003分・1100分・990分・2327分)の再発防止。
    # JpBlocker側の画面ロック未検知バグは修正済みだが、1日の物理上限(1440分)を
    # 超える値をサーバー側でも弾いておき、クライアント側の不具合が再発してもDBを汚さない。
    if not (0 <= payload.total_minutes <= 1440):
        raise HTTPException(
            status_code=400,
            detail=f"total_minutes out of range (0-1440): {payload.total_minutes}",
        )
    by_hour = _sanitize_by_hour(payload.by_hour)
    conn = get_connection()
    # by_hourを送らない古いクライアント(NULL)の時は、すでにある時間帯別を消さずに残す
    conn.execute(
        "INSERT INTO screen_time_logs (date, device, total_minutes, by_app, by_hour, updated_at) "
        "VALUES (?, ?, ?, ?, ?, datetime('now')) "
        "ON CONFLICT(date, device) DO UPDATE SET total_minutes = excluded.total_minutes, "
        "by_app = excluded.by_app, by_hour = COALESCE(excluded.by_hour, screen_time_logs.by_hour), "
        "updated_at = excluded.updated_at",
        (payload.date, payload.device, payload.total_minutes, payload.by_app, by_hour),
    )
    conn.commit()
    conn.close()
    return {"ok": True}


def _sanitize_by_hour(raw: str | None) -> str | None:
    """時間帯別のJSON文字列を検査して正規化する。壊れた値でDBを汚さないため、読めない・形が違う時は
    保存せず(None=既存の値を残す)、時は0〜23だけ・1時間の分は0〜60に丸める。"""
    if not raw:
        return None
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        return None
    if not isinstance(parsed, dict):
        return None
    clean: dict[str, int] = {}
    for key, value in parsed.items():
        try:
            hour, minutes = int(key), int(value)
        except (TypeError, ValueError):
            continue
        if 0 <= hour <= 23 and minutes > 0:
            clean[str(hour)] = min(minutes, 60)
    # 空の時はNoneにして既存の値を残す(端末がまだ何も計っていない瞬間の送信で、その日の記録を消さないため)
    return json.dumps(clean) if clean else None


@app.get("/api/screen-time/{date}/by-app")
def screen_time_by_app(date: str, device: str = "phone"):
    # ランチャー除外修正(2026-08-31)後もDigital Wellbeingとの乖離が残っていないか、
    # アプリ別内訳を見て原因を切り分けるためのデバッグ用エンドポイント。
    conn = get_connection()
    row = conn.execute(
        "SELECT total_minutes, by_app, updated_at, by_hour FROM screen_time_logs WHERE date = ? AND device = ?",
        (date, device),
    ).fetchone()
    conn.close()
    if row is None:
        return {"found": False}
    total_minutes, by_app_raw, updated_at, by_hour_raw = row
    return {
        "found": True,
        "total_minutes": total_minutes,
        "updated_at": updated_at,
        "by_app_raw": by_app_raw,
        "by_app_parsed": json.loads(by_app_raw) if by_app_raw else None,
        # FocusGuardが再起動した時に、その日の時間帯別も積算の初期値として読み込むために使う(2026-11-06)
        "by_hour_parsed": json.loads(by_hour_raw) if by_hour_raw else None,
    }


SCREEN_TIME_DEVICES = ("phone", "pc", "tablet")


@app.get("/api/screen-time/overview")
def screen_time_overview(date: str, days: int = 7):
    """Compassの Study > Screen 画面用(2026-11-06)。dateは予算日("YYYY-MM-DD"、3時区切り)。
    今日(date)の端末別の合計・アプリ別・時間帯別と、直近days日の端末別の日ごとの合計+その日の勉強分数を返す。
    アプリ別・時間帯別は選んだ1日分だけ(日ごとの推移には合計だけ入れて、通信量を抑える)。
    予算そのもの(残り分数や内訳)は重いので、既存の /api/screen-budget/current?date= を別に呼ぶ。"""
    try:
        end = datetime.fromisoformat(date).date()
    except ValueError:
        raise HTTPException(status_code=400, detail="date must be YYYY-MM-DD")
    days = max(1, min(days, 60))
    start = end - timedelta(days=days - 1)
    conn = get_connection()
    rows = conn.execute(
        "SELECT date, device, total_minutes, by_app, by_hour, updated_at FROM screen_time_logs "
        "WHERE date >= ? AND date <= ? ORDER BY date",
        (start.isoformat(), end.isoformat()),
    ).fetchall()
    # 予算日(3時区切り)ごとのタイマー経由の勉強分数。予算の勉強ボーナスと同じ数え方(_compute_screen_budget_status)
    study_rows = conn.execute(
        f"SELECT date(datetime(logged_at, '-{SCREEN_BUDGET_DAY_START_HOUR} hours')) AS d, SUM(minutes) "
        "FROM study_logs WHERE (timed = 1 OR start_trigger IS NOT NULL) "
        f"AND datetime(logged_at) >= datetime(?, '+{SCREEN_BUDGET_DAY_START_HOUR} hours') "
        f"AND datetime(logged_at) < datetime(?, '+{24 + SCREEN_BUDGET_DAY_START_HOUR} hours') "
        "GROUP BY d",
        (start.isoformat(), end.isoformat()),
    ).fetchall()
    conn.close()

    study_by_date = {d: int(m or 0) for d, m in study_rows}
    per_day: dict[str, dict[str, int]] = {}
    today: dict[str, dict] = {}
    for d, device, total, by_app_raw, by_hour_raw, updated_at in rows:
        per_day.setdefault(d, {})[device] = total
        if d == end.isoformat():
            today[device] = {
                "total_minutes": total,
                "updated_at": updated_at,
                "by_app": json.loads(by_app_raw) if by_app_raw else {},
                # NULL=この日は時間帯別を送る版の端末がまだ動いていない(Noneのまま返し、画面で「記録なし」と出す)
                "by_hour": json.loads(by_hour_raw) if by_hour_raw else None,
            }
    daily = []
    for i in range(days):
        d = (start + timedelta(days=i)).isoformat()
        devices = {dev: per_day.get(d, {}).get(dev, 0) for dev in SCREEN_TIME_DEVICES}
        daily.append({
            "date": d,
            "devices": devices,
            "total_minutes": sum(devices.values()),
            "study_minutes": study_by_date.get(d, 0),
        })
    return {"date": end.isoformat(), "days": days, "today": today, "daily": daily}


@app.get("/api/screen-time/daily")
def screen_time_daily(days: int = 14):
    # mood-logsチャートの重ね合わせ表示用。study-logs/dailyと同じ「範囲内は気分記録の有無を問わず返す」流儀。
    # 2026-09-14、PC/タブレット対応でdevice列が増えたため、同じdateの複数デバイス分をSUMして
    # 「その日の合計利用時間」として返す(呼び出し側はこれまで通り1日1値の前提で使える)。
    conn = get_connection()
    cur = conn.execute(
        "SELECT date, SUM(total_minutes) AS total_minutes FROM screen_time_logs "
        "WHERE date >= ? GROUP BY date ORDER BY date",
        ((nz_today() - timedelta(days=days - 1)).isoformat(),),
    )
    result = rows_to_dicts(cur)
    conn.close()
    return result


@app.get("/api/screen-time/mood-correlation")
def screen_time_mood_correlation(days: int = 30):
    # スクリーンタイムが多い日と少ない日で気分平均に差があるかを見る(中央値で2群に分ける簡易分析)。
    # daily()と同じ理由でデバイス合算のSUMにする。
    conn = get_connection()
    since = (nz_today() - timedelta(days=days)).isoformat()
    screen_rows = conn.execute(
        "SELECT date, SUM(total_minutes) AS total_minutes FROM screen_time_logs "
        "WHERE date >= ? GROUP BY date",
        (since,),
    ).fetchall()
    daily = daily_mood_by_date(_mood_rows_since(conn, since))
    conn.close()

    paired = [(minutes, daily[d]) for d, minutes in screen_rows if d in daily]
    if len(paired) < 4:
        return {"status": "insufficient_data", "paired_days": len(paired)}

    paired.sort(key=lambda p: p[0])
    mid = len(paired) // 2
    low_half, high_half = paired[:mid], paired[-mid:]
    return {
        "status": "ok",
        "paired_days": len(paired),
        "low_screen_time_avg_minutes": round(sum(m for m, _ in low_half) / len(low_half)),
        "low_screen_time_avg_mood": round(sum(s for _, s in low_half) / len(low_half), 1),
        "high_screen_time_avg_minutes": round(sum(m for m, _ in high_half) / len(high_half)),
        "high_screen_time_avg_mood": round(sum(s for _, s in high_half) / len(high_half), 1),
    }


# ---------- スマホ利用時間連動機能(JpBlocker×study-tracker、B案) ----------
#
# 経緯: Obsidian「2026-08-30_スマホ利用時間連動機能(JpBlocker×study-tracker)検討.md」参照。
# ボーナス型・即日反映・計算式を本人が確認/調整可能、の3条件を満たす設計(B案)として、
# 「最低保証+勉強時間ボーナス+ToDo達成ボーナス、上限あり」の予算を毎日計算する。
#
# パラメータ変更(本人が調整可能な部分)は既存のPIN+美緒承認+24時間遅延フロー
# (pending_changes、action_type="screen_budget_params")に統合する。ただしmode/limit等の
# 既存action_typeと違い、この値はJpBlocker/FocusGuardのローカル設定ではなくCompass自身が
# 予算計算に使うサーバー側の値なので、デバイス側のApprovalSync.applyChange()が適用するのではなく
# Compass自身が「猶予時間を過ぎたら自分でsettingsに書き込む」(_apply_due_screen_budget_changes)。
# list_due_pending_changes()の中でこれを呼んでおけば、既存のポーリング(ApprovalSync.startPolling、
# 5分間隔)に相乗りする形で反映される。

SCREEN_BUDGET_DEFAULTS = {
    "baseline_minutes": 220,   # 何もしなかった日の最低保証(2026-09-14、実績10日分の平均340分の6.5割から算出)
    "study_ratio": 0.75,       # 勉強1分につき何分ボーナスを与えるか
    "todo_bonus_max": 60,      # ToDo全件達成時の最大ボーナス(分)
    "daily_cap": 420,          # 1日の合計予算上限(分)
    # 夜のゲート(2026-11-04): 夜枠はセッションを始めないとYouTubeが開けず、Instagramは丸ごと止まる。
    # 夜枠のセッションは勉強ごほうび(study_ratio)に factor を掛けて目減りさせる(視聴でも増える抜け道の抑え)
    "evening_gate_enabled": 1,
    "evening_gate_start": "19:45",
    "evening_gate_end": "03:00",
    "evening_ratio_factor": 0.5,
    "evening_unlock_minutes": 20,  # 夜枠に保存した勉強がこの合計分に届いたら、その夜はYouTube/Instagramを開ける
}
# 集計除外(ノーカウント)対象のアプリ。ランチャー除外と同じ思想で、「勉強のためのスマホ利用」が
# 予算を消費してしまう本末転倒を防ぐ。2026-09-14時点の初期値は主要な単機能アプリのみ実機未検証で
# 投入したもの(パッケージ名の正確性は要確認、Obsidianの開発ログに詳細あり)。
# Compass/Drill/vocab-appのような自作Webアプリはブラウザ経由アクセスだと個別のパッケージ名を
# 持たない(PWAとしてホーム画面に追加していれば独自のWebAPKパッケージが振られるが、実機で
# 確認しないと正確な値は分からない)ため、初期値には含めていない。
SCREEN_BUDGET_DEFAULT_STUDY_PACKAGES = [
    "com.ichi2.anki",       # AnkiDroid
    "us.nobarriers.elsa",   # ELSA Speak (2026-09-14 実機adbで確認・修正。旧値com.elsanow.speakは誤り)
    "com.openai.chatgpt",   # ChatGPT公式アプリ
    "com.anthropic.claude",  # Claude公式アプリ
    # 2026-09-14の事故で発覚: このリストはAndroid(JpBlocker)とWindows(FocusGuard)
    # 両方が「除外対象アプリ一覧」として共有・上書きされる。Android名しか
    # 入っていなかったため、FocusGuard側のconfig.jsonがサーバーの権威あるリストで
    # 上書きされた瞬間、PC側のexe名指定(anki.exe等)が消えてPCでの勉強アプリ除外が
    # 効かなくなる実害が出た。両OS分を1つのリストに同居させることでその場しのぎで
    # 直す(各プラットフォームは知らない識別子を無視するだけなので実害はない)。
    # 恒久対応はstudy_packagesをプラットフォーム別に分割すること(Obsidian開発ログ参照)。
    "anki.exe",             # AnkiDroid(Windows版Anki)
    "Claude.exe",           # Claudeデスクトップアプリ
    "ChatGPT.exe",          # ChatGPTデスクトップアプリ
]
# 「使用」ではないのに前面に出続けるアプリ。保存済みのstudy_packagesの有無にかかわらず常に除外する
# (2026-10-18。Sleep If U Canが夜間の睡眠モード表示で127分計上され、予算の大半を食っていた)。
# 勉強アプリと違い緩める理由がないので、猶予つき変更(pending_changes)の対象外にしている。
SCREEN_BUDGET_ALWAYS_EXCLUDED_PACKAGES = [
    "droom.sleepIfUCan",    # Sleep If U Can(アラーム)
]


def _read_screen_budget_params(conn) -> dict:
    rows = conn.execute(
        "SELECT key, value FROM settings WHERE key LIKE 'screen_budget_%'"
    ).fetchall()
    d = {row[0]: row[1] for row in rows}
    packages_raw = d.get("screen_budget_study_packages")
    study_packages = json.loads(packages_raw) if packages_raw else list(SCREEN_BUDGET_DEFAULT_STUDY_PACKAGES)
    study_packages += [p for p in SCREEN_BUDGET_ALWAYS_EXCLUDED_PACKAGES if p not in study_packages]
    return {
        "baseline_minutes": int(d.get("screen_budget_baseline_minutes", SCREEN_BUDGET_DEFAULTS["baseline_minutes"])),
        "study_ratio": float(d.get("screen_budget_study_ratio", SCREEN_BUDGET_DEFAULTS["study_ratio"])),
        "todo_bonus_max": int(d.get("screen_budget_todo_bonus_max", SCREEN_BUDGET_DEFAULTS["todo_bonus_max"])),
        "daily_cap": int(d.get("screen_budget_daily_cap", SCREEN_BUDGET_DEFAULTS["daily_cap"])),
        "evening_gate_enabled": int(d.get("screen_budget_evening_gate_enabled", SCREEN_BUDGET_DEFAULTS["evening_gate_enabled"])),
        "evening_gate_start": d.get("screen_budget_evening_gate_start") or SCREEN_BUDGET_DEFAULTS["evening_gate_start"],
        "evening_gate_end": d.get("screen_budget_evening_gate_end") or SCREEN_BUDGET_DEFAULTS["evening_gate_end"],
        "evening_ratio_factor": float(d.get("screen_budget_evening_ratio_factor", SCREEN_BUDGET_DEFAULTS["evening_ratio_factor"])),
        "evening_unlock_minutes": int(d.get("screen_budget_evening_unlock_minutes", SCREEN_BUDGET_DEFAULTS["evening_unlock_minutes"])),
        "study_packages": study_packages,
    }


def _write_screen_budget_params(conn, params: dict):
    key_map = {
        "baseline_minutes": "screen_budget_baseline_minutes",
        "study_ratio": "screen_budget_study_ratio",
        "todo_bonus_max": "screen_budget_todo_bonus_max",
        "daily_cap": "screen_budget_daily_cap",
        "evening_gate_enabled": "screen_budget_evening_gate_enabled",
        "evening_gate_start": "screen_budget_evening_gate_start",
        "evening_gate_end": "screen_budget_evening_gate_end",
        "evening_ratio_factor": "screen_budget_evening_ratio_factor",
        "evening_unlock_minutes": "screen_budget_evening_unlock_minutes",
    }
    for field, key in key_map.items():
        if params.get(field) is None:
            continue
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, str(params[field])),
        )
    if params.get("study_packages") is not None:
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('screen_budget_study_packages', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (json.dumps(params["study_packages"]),),
        )


def _hm_to_minutes(value: str, fallback: str) -> int:
    parsed = _parse_hhmm(value) or _parse_hhmm(fallback)
    return parsed[0] * 60 + parsed[1]


def _in_evening_window(minute_of_day: int, params: dict) -> bool:
    """夜枠(start〜end、終わりが翌日にまたがる)に入っているか。無効なら常にFalse。"""
    if not params["evening_gate_enabled"]:
        return False
    start = _hm_to_minutes(params["evening_gate_start"], SCREEN_BUDGET_DEFAULTS["evening_gate_start"])
    end = _hm_to_minutes(params["evening_gate_end"], SCREEN_BUDGET_DEFAULTS["evening_gate_end"])
    if start == end:
        return False
    if start < end:
        return start <= minute_of_day < end
    return minute_of_day >= start or minute_of_day < end


def _evening_gate_active_now(conn) -> bool:
    now = nz_now()
    return _in_evening_window(now.hour * 60 + now.minute, _read_screen_budget_params(conn))


# 夜のゲートのスキップ権(2026-11-04): 崩れた夜の逃げ道。その予算日(3時区切り)だけYouTubeも
# Instagramもセッションなしで開ける。週(月〜日)に2回まで。回数は数字を
# 変えて再デプロイしないと変えられない(美緒の承認フローには載せていない)
EVENING_GATE_SKIPS_PER_WEEK = 2


def _budget_day_now() -> date:
    return (nz_now() - timedelta(hours=SCREEN_BUDGET_DAY_START_HOUR)).date()


def _read_evening_skips(conn) -> list[str]:
    row = conn.execute("SELECT value FROM settings WHERE key = 'evening_gate_skips'").fetchone()
    try:
        return list(json.loads(row[0])) if row and row[0] else []
    except (json.JSONDecodeError, TypeError):
        return []


def _evening_study_minutes(conn, budget_date: str, params: dict) -> int:
    """予算日の夜枠に保存された勉強の合計分(予算のごほうびと同じく、タイマー・連携アプリの記録だけ)。"""
    rows = conn.execute(
        "SELECT minutes, logged_at FROM study_logs "
        "WHERE (timed = 1 OR start_trigger IS NOT NULL) "
        "AND datetime(logged_at) >= datetime(?, ?) AND datetime(logged_at) < datetime(?, ?)",
        (budget_date, f"+{SCREEN_BUDGET_DAY_START_HOUR} hours", budget_date, f"+{24 + SCREEN_BUDGET_DAY_START_HOUR} hours"),
    ).fetchall()
    total = 0
    for m, logged_at in rows:
        t = datetime.fromisoformat(logged_at)
        if _in_evening_window(t.hour * 60 + t.minute, params):
            total += m
    return total


def _evening_gate_state(conn) -> dict:
    today = _budget_day_now()
    week_start = today - timedelta(days=today.weekday())
    skips = _read_evening_skips(conn)
    used = sum(1 for d in skips if week_start.isoformat() <= d <= (week_start + timedelta(days=6)).isoformat())
    params = _read_screen_budget_params(conn)
    evening_minutes = _evening_study_minutes(conn, today.isoformat(), params)
    return {
        "enabled": bool(params["evening_gate_enabled"]),
        "active": _evening_gate_active_now(conn),
        "skipped_today": today.isoformat() in skips,
        "evening_study_minutes": evening_minutes,
        "unlock_minutes": params["evening_unlock_minutes"],
        "unlocked": evening_minutes >= params["evening_unlock_minutes"],
        "week_used": used,
        "week_limit": EVENING_GATE_SKIPS_PER_WEEK,
        "week_left": max(0, EVENING_GATE_SKIPS_PER_WEEK - used),
    }


# 朝のゲート(2026-11-05): 朝(5:00〜12:00)に今日の起床記録(Good morningパネルの就寝時刻入力)が
# 入るまで、JpBlockerがCompass以外のアプリを開けなくする。パネルを出す朝の時間帯(クライアントの
# MORNING_START_HOUR〜)と同じ5時から始め、12時で自動的に外れる(記録できない日にスマホが丸一日
# 使えなくなるのを防ぐ)。寝ている最中(睡眠ロック中・寝てから3時間未満)はパネルが出ないので対象外
MORNING_GATE_START_HOUR = 5
MORNING_GATE_END_HOUR = 12
MORNING_GATE_MIN_SLEEP_HOURS = 3  # クライアントのmaybeShowMorningPanelと同じ「寝てすぐは聞かない」


def _morning_gate_active(conn, now: datetime) -> bool:
    """nowはNZのnaive時刻。今日の起床記録がまだ無く、パネルで入力できる状態ならTrue。"""
    if not (MORNING_GATE_START_HOUR <= now.hour < MORNING_GATE_END_HOUR):
        return False
    today = now.date().isoformat()
    if conn.execute("SELECT 1 FROM sleep_logs WHERE datetime(wake_at) >= datetime(?) LIMIT 1", (today,)).fetchone():
        return False
    open_log = conn.execute(
        "SELECT bedtime_at FROM sleep_logs WHERE wake_at IS NULL ORDER BY bedtime_at DESC LIMIT 1"
    ).fetchone()
    if open_log:
        bedtime = datetime.fromisoformat(open_log[0][:19].replace(" ", "T"))
        if now - bedtime < timedelta(hours=MORNING_GATE_MIN_SLEEP_HOURS):
            return False
        if _sleep_lock_until(conn):
            return False
    return True


@app.get("/api/morning-gate")
def get_morning_gate():
    conn = get_connection()
    active = _morning_gate_active(conn, nz_now_naive())
    conn.close()
    return {"active": active, "end_hour": MORNING_GATE_END_HOUR}


@app.get("/api/evening-gate")
def get_evening_gate():
    conn = get_connection()
    _apply_due_screen_budget_changes(conn)
    result = _evening_gate_state(conn)
    conn.close()
    return result


@app.post("/api/evening-gate/skip")
def skip_evening_gate():
    conn = get_connection()
    _apply_due_screen_budget_changes(conn)
    state = _evening_gate_state(conn)
    if not state["enabled"]:
        conn.close()
        raise HTTPException(status_code=400, detail="evening gate is off")
    if state["skipped_today"]:
        conn.close()
        return state  # 押し直しても回数は減らない
    if state["week_left"] <= 0:
        conn.close()
        raise HTTPException(status_code=409, detail="no skips left this week")
    today = _budget_day_now().isoformat()
    keep_from = (_budget_day_now() - timedelta(days=60)).isoformat()
    skips = [d for d in _read_evening_skips(conn) if d >= keep_from] + [today]
    conn.execute(
        "INSERT INTO settings (key, value) VALUES ('evening_gate_skips', ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (json.dumps(skips),),
    )
    conn.commit()
    state = _evening_gate_state(conn)
    conn.close()
    return state


def _apply_due_screen_budget_changes(conn):
    """猶予時間を過ぎたscreen_budget_paramsのpending_changesを、Compass自身の設定へ反映する。
    mode/limit等と違い適用先がJpBlocker/FocusGuardのローカル設定ではないため、デバイス側の
    ApprovalSync.applyChange()は関与しない(実際unknown action_typeとしてログに出るだけで無害)。
    """
    now = utc_now_naive()
    rows = rows_to_dicts(conn.execute(
        "SELECT id, payload, apply_after FROM pending_changes "
        "WHERE applied = 0 AND action_type = 'screen_budget_params'"
    ))
    for row in rows:
        if datetime.fromisoformat(row["apply_after"]) > now:
            continue
        try:
            payload = json.loads(row["payload"])
        except (json.JSONDecodeError, TypeError):
            payload = {}
        _write_screen_budget_params(conn, payload)
        conn.execute(
            "UPDATE pending_changes SET applied = 1, applied_at = datetime('now') WHERE id = ?",
            (row["id"],),
        )
    if rows:
        conn.commit()


@app.get("/api/screen-budget/params")
def get_screen_budget_params(token: str | None = None):
    _require_device_token(token)
    conn = get_connection()
    _apply_due_screen_budget_changes(conn)
    params = _read_screen_budget_params(conn)
    conn.close()
    return params


# スクリーンタイム予算の1日は3時(27時)に切り替わる(2026-10-04)。0〜3時の夜ふかしを前日分として
# 数え、日付が変わった瞬間に予算が復活して夜中に使えてしまうのを防ぐ。dateは「3時間前の日付」で、
# JpBlocker(ScreenBudgetSync/ScreenTimeSync)・FocusGuard(screen_budget.py)・app.jsの
# screenBudgetDateStr()も同じ区切りで日付を作って送ってくる。値を変える時は4か所そろえること。
SCREEN_BUDGET_DAY_START_HOUR = 3


def _compute_screen_budget_status(conn, date: str) -> dict:
    # dateはJpBlocker/FocusGuardなど呼び出し側の「予算日」("YYYY-MM-DD"、上の3時区切り)を必須で受け取る。
    # タイマー経由のstudy_logs.logged_atはクライアントがNZのローカル時刻で送ってくる(app.jsの
    # localDatetimeNow)ので、date(logged_at)がそのままNZの日付になる。以前はUTCとみなして
    # '+12 hours'で補正していたが、実際には二重補正になっており、NZの正午以降の勉強が翌日分に
    # 数えられていた(2026-09-26修正)。
    _apply_due_screen_budget_changes(conn)
    params = _read_screen_budget_params(conn)

    # 抜け穴塞ぎ(2026-08-30決定): タイマー経由の記録のみボーナス対象。
    # 手動ログ入力(タイマーを使わず分数を直接入力)は実績を盛れてしまうため対象外にする。
    # timed=1がCompassタイマー、start_trigger付きはStack/vocab-app等の連携アプリの自動記録。
    # timed列ができる前(〜2026-10-05)のタイマー記録は、「きっかけ」を選んだものしか数えられない
    study_rows = conn.execute(
        "SELECT minutes, logged_at FROM study_logs "
        "WHERE (timed = 1 OR start_trigger IS NOT NULL) "
        "AND datetime(logged_at) >= datetime(?, ?) AND datetime(logged_at) < datetime(?, ?)",
        (date, f"+{SCREEN_BUDGET_DAY_START_HOUR} hours", date, f"+{24 + SCREEN_BUDGET_DAY_START_HOUR} hours"),
    ).fetchall()
    study_minutes = sum(m for m, _ in study_rows)
    # 夜枠の勉強は、記録した時刻(logged_at)が夜枠に入っているものを目減りさせる(2026-11-04)
    evening_minutes = 0
    for m, logged_at in study_rows:
        t = datetime.fromisoformat(logged_at)
        if _in_evening_window(t.hour * 60 + t.minute, params):
            evening_minutes += m

    todo_row = conn.execute(
        f"SELECT COUNT(*), COALESCE(SUM(done), 0) FROM todos WHERE due_date = ? AND skipped = 0 AND {STUDY_TODO_FILTER}",
        (date,),
    ).fetchone()
    todo_total, todo_done = todo_row
    # 抜け穴塞ぎ: ToDoを1件も登録しない日にボーナス満額(1.0扱い)を与えると、
    # 「何も登録しなければ毎日満額」というやり得になってしまう。未登録日は0扱いにする。
    todo_rate = (todo_done / todo_total) if todo_total > 0 else 0.0

    by_device_rows = conn.execute(
        "SELECT device, total_minutes FROM screen_time_logs WHERE date = ?", (date,)
    ).fetchall()

    study_bonus = round(
        (study_minutes - evening_minutes) * params["study_ratio"]
        + evening_minutes * params["study_ratio"] * params["evening_ratio_factor"]
    )
    todo_bonus = round(params["todo_bonus_max"] * todo_rate)
    budget = min(params["baseline_minutes"] + study_bonus + todo_bonus, params["daily_cap"])
    workout_penalty = _workout_penalty(_workout_summary(False) if WORKOUT_PENALTY_ENABLED else None, date)
    if workout_penalty["applied"]:
        workout_penalty["minutes_removed"] = budget - round(budget * WORKOUT_PENALTY_FACTOR)
        budget -= workout_penalty["minutes_removed"]
    consumed_by_device = {device: minutes for device, minutes in by_device_rows}
    consumed = sum(consumed_by_device.values())

    # 記録されずに終わったセッション(2026-10-14)。予算日と同じ3時区切りで、今日と直近7日分
    day = datetime.fromisoformat(date) + timedelta(hours=SCREEN_BUDGET_DAY_START_HOUR)
    fmt = lambda d: d.isoformat(sep=" ", timespec="seconds")
    discarded_today = _discarded_sessions_summary(conn, fmt(day), fmt(day + timedelta(days=1)))
    discarded_7d = _discarded_sessions_summary(conn, fmt(day - timedelta(days=6)), fmt(day + timedelta(days=1)))

    return {
        "date": date,
        "budget_minutes": budget,
        "consumed_minutes": consumed,
        "remaining_minutes": budget - consumed,
        "consumed_by_device": consumed_by_device,
        "breakdown": {
            "baseline_minutes": params["baseline_minutes"],
            "study_minutes": study_minutes,
            "evening_study_minutes": evening_minutes,
            "study_ratio": params["study_ratio"],
            "study_bonus_minutes": study_bonus,
            "todo_total": todo_total,
            "todo_done": todo_done,
            "todo_completion_rate": round(todo_rate, 3),
            "todo_bonus_minutes": todo_bonus,
            "daily_cap": params["daily_cap"],
            "capped": (params["baseline_minutes"] + study_bonus + todo_bonus) > params["daily_cap"],
            "workout_penalty": workout_penalty,
        },
        "study_packages": params["study_packages"],
        "discarded_sessions": {"today": discarded_today, "last_7_days": discarded_7d},
    }


@app.get("/api/screen-budget/status")
def get_screen_budget_status(date: str, token: str | None = None):
    # JpBlocker/FocusGuard(デバイス側)専用、ロック判定に使うためDEVICE_TOKEN必須。
    _require_device_token(token)
    conn = get_connection()
    result = _compute_screen_budget_status(conn, date)
    conn.close()
    return result


# 上のstatus()はデバイス側専用でDEVICE_TOKEN必須。こちらはWebフロント(PWA)が「残り時間・
# 端末別内訳」を表示するための公開版。/api/focus-session/current と同じ線引き
# (このアプリは個人利用でユーザー認証が無く、読み取り系は無認証で公開する方針)。
@app.get("/api/screen-budget/current")
def get_screen_budget_current(date: str):
    conn = get_connection()
    result = _compute_screen_budget_status(conn, date)
    conn.close()
    return result


# ---------- 設定変更の遠隔承認(美緒)+ PIN + 設定変更の時間遅延(JpBlocker連携) ----------
#
# 経緯(2026-08-19):
# 第1版はPINを美緒(第三者)に預ける方式だった。しかしとっつーが実際に設定を解除したい
# 場面では、美緒がPINを口頭かメッセージで教えるしかなく、一度でも教えた時点で「本人がPINを
# 知らない」という前提そのものが崩れてしまう欠陥があった。
#
# そこで第2版としてPINという「共有される秘密」自体を廃止し、美緒が専用ページ(/approve)で
# ボタンを押すだけで15分間のウィンドウが開く方式に置き換えたが、これにはさらに別の欠陥が
# あった。認証情報が「URLに含まれるトークン」だけになってしまい、そのトークンは
# インフラの所有者であるとっつー自身も(Renderの環境変数として)見える/知り得る。つまり
# 「美緒が承認した」ことは何も保証されず、とっつーが別端末でそのURLを開いて自分で
# 承認ボタンを押すことも技術的には可能だった(とっつー本人が指摘して発覚)。
#
# 第3版(現在)はPINを復活させ、承認ボタンを押す操作そのものにPIN入力を必須にする。
# トークン(URL)は「そもそも他人に見つからない」ための外側の壁に過ぎず、実質的な認証は
# PIN(美緒だけが知り、とっつーには一度も開示されない値)が担う。PINは/approveページの中で
# 美緒のブラウザ上でだけ入力され、とっつーの端末には一切降りてこない(=第1版の「口頭で
# 教える羽目になる」問題は解決したまま)。トークンだけを知っていてもPINを知らなければ
# 承認できないので、第2版の欠陥(=とっつーが自分で承認できてしまう)も塞がれる。
#
# PIN変更時は「現在のPINを知っている」ことを要求する(トークンだけを持つ人物が勝手に
# 上書きできてしまうと、この仕組み全体の前提が崩れるため)。ただし初回設定だけは
# トークンのみで可能(まだPINが存在しないので他に検証しようがない、既知の限界)。
#
# 承認ウィンドウが開いていても、実際の設定反映はこれまで通りPENDING_CHANGE_DELAY_HOURS
# (24時間)後(「エスケープなし」方針、開発の教訓43/48)。承認は「変更を申請できる入口」を
# 開けるだけで、反映タイミングまでは早めない。
#
# ウィンドウの状態・PINのハッシュ/saltはいずれもsettingsテーブルに間借りする
# (単一の値なので新規テーブルは作らない)。

UNLOCK_WINDOW_MINUTES = 15
PIN_HASH_ITERATIONS = 260_000
PIN_MIN_LENGTH = 4

ACTION_TYPE_LABELS = {
    "mode": "検知後の挙動",
    "limit": "1日の利用上限(分)",
    "youtube_lockout": "YouTubeロック時間(分)",
    "block_list": "study-tracker連携ブロックリスト",
    "open_limits": "起動回数上限",
    "screen_budget_params": "スマホ利用予算パラメータ",
}


def _require_device_token(token: str | None):
    if not DEVICE_TOKEN or token != DEVICE_TOKEN:
        raise HTTPException(status_code=403, detail="invalid token")


def _hash_pin(pin: str, salt: bytes) -> str:
    return hashlib.pbkdf2_hmac("sha256", pin.encode("utf-8"), salt, PIN_HASH_ITERATIONS).hex()


def _read_pin(conn) -> tuple[str, str] | None:
    rows = conn.execute(
        "SELECT key, value FROM settings WHERE key IN ('pin_hash', 'pin_salt')"
    ).fetchall()
    d = {k: v for k, v in rows}
    if "pin_hash" not in d or "pin_salt" not in d:
        return None
    return d["pin_hash"], d["pin_salt"]


def _verify_pin(conn, pin: str) -> bool:
    stored = _read_pin(conn)
    if stored is None:
        return False
    pin_hash, salt_hex = stored
    candidate = _hash_pin(pin, bytes.fromhex(salt_hex))
    return secrets.compare_digest(candidate, pin_hash)


def _set_pin(conn, pin: str):
    salt = secrets.token_bytes(16)
    pin_hash = _hash_pin(pin, salt)
    conn.execute(
        "INSERT INTO settings (key, value) VALUES ('pin_salt', ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (salt.hex(),),
    )
    conn.execute(
        "INSERT INTO settings (key, value) VALUES ('pin_hash', ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (pin_hash,),
    )


def _unlock_status(conn) -> dict:
    row = conn.execute("SELECT value FROM settings WHERE key = 'unlock_expires_at'").fetchone()
    if row is None:
        return {"active": False, "expires_at": None}
    expires_at = row[0]
    active = datetime.fromisoformat(expires_at) > utc_now_naive()
    return {"active": active, "expires_at": expires_at if active else None}


def _render_pending_html(pending: list[dict]) -> str:
    if not pending:
        return '<p class="empty">なし</p>'
    items = []
    for row in pending:
        label = ACTION_TYPE_LABELS.get(row["action_type"], row["action_type"])
        items.append(
            '<div class="pending-item">'
            f'<div class="type">{html.escape(label)}</div>'
            f'<div>内容: {html.escape(row["payload"])}</div>'
            f'<div>申請 {html.escape(row["created_at"])} / 反映予定 {html.escape(row["apply_after"])}</div>'
            f'<button class="cancel" data-id="{row["id"]}">この変更を取り消す</button>'
            '</div>'
        )
    return "".join(items)


# __BODY__だけをプレースホルダにして、CSS/JS中の{}をformat()のエスケープ対象にしない
# (このページはPIN設定/変更フォームの有無で中身が分岐するため、迂闊にformat()を使うと
# 二重波括弧だらけになって事故りやすい。単純なreplace()で組み立てる)。
APPROVE_PAGE_SHELL = """<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>JpBlocker 設定変更の承認</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 480px; margin: 40px auto; padding: 0 16px; color: #222; }
  h1 { font-size: 1.2rem; }
  h2 { font-size: 1rem; margin-top: 28px; }
  p.note { color: #666; font-size: 0.85rem; line-height: 1.6; }
  .status { padding: 14px; margin: 14px 0; border-radius: 8px; font-size: 0.95rem; }
  .status.locked { background: #fdecea; color: #c62828; }
  .status.active { background: #e6f4ea; color: #1e7e34; }
  input { width: 100%; box-sizing: border-box; padding: 10px; font-size: 1rem; margin-bottom: 8px; border: 1px solid #ccc; border-radius: 6px; }
  button { width: 100%; padding: 14px; font-size: 1.05rem; border: none; border-radius: 8px; background: #1a73e8; color: white; margin-top: 4px; }
  button.secondary { background: #555; }
  button.cancel { width: auto; padding: 8px 12px; font-size: 0.8rem; background: #c62828; margin-top: 8px; }
  .pending-item { border: 1px solid #ddd; border-radius: 8px; padding: 10px 12px; margin-bottom: 10px; font-size: 0.85rem; }
  .pending-item .type { font-weight: bold; margin-bottom: 4px; }
  .empty { color: #999; font-size: 0.85rem; }
</style>
</head>
<body>
<h1>JpBlocker 設定変更の承認</h1>
<p class="note">とっつーが端末の設定を変更したいときに使うページです。PINは美緒だけが知っている状態を保ってください(とっつーには教えない)。「承認する」を押すと15分間だけ変更の申請を受け付けられるようになります(実際に反映されるのはそこからさらに24時間後です)。</p>
__BODY__
</body>
</html>"""


def _read_device_lock_raw(conn, settings_key: str) -> dict | None:
    row = conn.execute("SELECT value FROM settings WHERE key = ?", (settings_key,)).fetchone()
    if row is None or not row[0]:
        return None
    try:
        data = json.loads(row[0])
        return data if isinstance(data, dict) else None
    except json.JSONDecodeError:
        return None


def _read_revoked_device_lock_ids(conn, revoked_key: str) -> list[str]:
    row = conn.execute("SELECT value FROM settings WHERE key = ?", (revoked_key,)).fetchone()
    if row is None or not row[0]:
        return []
    try:
        data = json.loads(row[0])
        return [str(x) for x in data if isinstance(x, str)][-20:] if isinstance(data, list) else []
    except json.JSONDecodeError:
        return []


def _record_revoked_device_lock_id(conn, revoked_key: str, lock_id: str | None):
    if not lock_id:
        return
    ids = _read_revoked_device_lock_ids(conn, revoked_key)
    if lock_id not in ids:
        ids.append(lock_id)
    ids = ids[-20:]
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (revoked_key, json.dumps(ids)),
    )


def _device_lock_status(conn, settings_key: str, revoked_key: str) -> dict:
    revoked = _read_revoked_device_lock_ids(conn, revoked_key)
    raw = _read_device_lock_raw(conn, settings_key)
    if not raw or not raw.get("unlock_at"):
        return {
            "active": False,
            "lock_id": None,
            "mode": None,
            "remaining_sec": 0,
            "unlock_at_utc": None,
            "unlock_at_nz": None,
            "unlock_time_nz": None,
            "source": None,
            "revoked_ids": revoked,
        }
    try:
        unlock_dt = datetime.fromisoformat(str(raw["unlock_at"]))
    except ValueError:
        return {
            "active": False,
            "lock_id": None,
            "mode": None,
            "remaining_sec": 0,
            "unlock_at_utc": None,
            "unlock_at_nz": None,
            "unlock_time_nz": None,
            "source": None,
            "revoked_ids": revoked,
        }
    now_utc = utc_now_naive()
    remaining_sec = int((unlock_dt - now_utc).total_seconds())
    if remaining_sec <= 0:
        return {
            "active": False,
            "lock_id": None,
            "mode": None,
            "remaining_sec": 0,
            "unlock_at_utc": None,
            "unlock_at_nz": None,
            "unlock_time_nz": None,
            "source": None,
            "revoked_ids": revoked,
        }
    unlock_nz = unlock_dt.replace(tzinfo=timezone.utc).astimezone(NZ_TZ).replace(tzinfo=None)
    mode = raw.get("mode") if raw.get("mode") in ("strict", "study") else "strict"
    return {
        "active": True,
        "lock_id": raw.get("lock_id"),
        "mode": mode,
        "remaining_sec": remaining_sec,
        "unlock_at_utc": unlock_dt.isoformat(timespec="seconds"),
        "unlock_at_nz": unlock_nz.strftime("%Y-%m-%d %H:%M:%S"),
        "unlock_time_nz": unlock_nz.strftime("%H:%M"),
        "source": raw.get("source"),
        "revoked_ids": revoked,
    }


def _read_phone_lock_raw(conn) -> dict | None:
    return _read_device_lock_raw(conn, "phone_lock")


def _read_revoked_phone_lock_ids(conn) -> list[str]:
    return _read_revoked_device_lock_ids(conn, "phone_lock_revoked_ids")


def _record_revoked_phone_lock_id(conn, lock_id: str | None):
    _record_revoked_device_lock_id(conn, "phone_lock_revoked_ids", lock_id)


def _phone_lock_status(conn) -> dict:
    return _device_lock_status(conn, "phone_lock", "phone_lock_revoked_ids")


def _read_pc_lock_raw(conn) -> dict | None:
    return _read_device_lock_raw(conn, "pc_lock")


def _read_revoked_pc_lock_ids(conn) -> list[str]:
    return _read_revoked_device_lock_ids(conn, "pc_lock_revoked_ids")


def _record_revoked_pc_lock_id(conn, lock_id: str | None):
    _record_revoked_device_lock_id(conn, "pc_lock_revoked_ids", lock_id)


def _pc_lock_status(conn) -> dict:
    return _device_lock_status(conn, "pc_lock", "pc_lock_revoked_ids")


def _render_device_lock_approve_html(
    lock_state: dict,
    pin_is_set: bool,
    label_ja: str,
    input_id: str,
    btn_id: str,
) -> str:
    if not lock_state.get("active"):
        return ""
    remaining_min = max(1, (int(lock_state.get("remaining_sec") or 0) + 59) // 60)
    mode_label = "完全ロック" if lock_state.get("mode") == "strict" else "勉強アプリのみ許可"
    unlock_time = html.escape(str(lock_state.get("unlock_time_nz") or ""))
    if not pin_is_set:
        return (
            '<div class="status locked">'
            f'現在{label_ja}中(残り約{remaining_min}分、{unlock_time}まで / {mode_label})。'
            '解除するには下で先にPINを設定してください。'
            '</div>'
        )
    return (
        '<div class="pending-item" style="border-color:#c62828;background:#fdecea;margin-bottom:16px;">'
        f'<div class="type" style="color:#c62828;">{label_ja}を今すぐ解除する</div>'
        f'<p class="note" style="margin:4px 0 10px;color:#333;">現在ロック中: 残り約{remaining_min}分 ({unlock_time}まで・{mode_label})</p>'
        f'<input type="password" id="{input_id}" placeholder="PIN" autocomplete="off">'
        f'<button type="button" id="{btn_id}" style="background:#c62828;">{label_ja}を今すぐ解除する</button>'
        '</div>'
    )


def _render_phone_lock_approve_html(phone_lock: dict, pin_is_set: bool) -> str:
    return _render_device_lock_approve_html(
        phone_lock, pin_is_set, "スマホロック", "phoneLockUnlockPin", "phoneLockUnlockBtn"
    )


def _render_pc_lock_approve_html(pc_lock: dict, pin_is_set: bool) -> str:
    return _render_device_lock_approve_html(
        pc_lock, pin_is_set, "PCロック", "pcLockUnlockPin", "pcLockUnlockBtn"
    )


def _render_approve_page(
    status: dict,
    pin_is_set: bool,
    pending: list[dict],
    token: str | None,
    phone_lock: dict | None = None,
    pc_lock: dict | None = None,
) -> str:
    if status["active"]:
        remaining_min = max(
            0,
            int((datetime.fromisoformat(status["expires_at"]) - utc_now_naive()).total_seconds() // 60) + 1,
        )
        status_class = "active"
        status_text = f"承認中(残り約{remaining_min}分、{status['expires_at']}まで申請を受け付けます)"
    else:
        status_class = "locked"
        status_text = "現在は変更を申請できません(承認が必要です)"

    if pin_is_set:
        approve_html = (
            '<div class="status ' + status_class + '">' + status_text + '</div>'
            '<input type="password" id="approvePin" placeholder="PIN" autocomplete="off">'
            '<button id="approveBtn">承認する(15分間)</button>'
        )
        approve_script = """
document.getElementById('approveBtn').addEventListener('click', async () => {
  const pin = document.getElementById('approvePin').value;
  const res = await fetch('/approve', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({token: TOKEN, pin: pin}),
  });
  if (res.ok) { location.reload(); } else { alert('承認に失敗しました(PINを確認してください)'); }
});
"""
        pin_manage_html = (
            '<h2>PINを変更</h2>'
            '<input type="password" id="currentPin" placeholder="現在のPIN" autocomplete="off">'
            '<input type="password" id="changeNewPin" placeholder="新しいPIN(4桁以上)" autocomplete="off">'
            '<input type="password" id="changeNewPinConfirm" placeholder="確認のためもう一度" autocomplete="off">'
            '<button class="secondary" id="changePinBtn">変更する</button>'
        )
        pin_manage_script = """
document.getElementById('changePinBtn').addEventListener('click', async () => {
  const current = document.getElementById('currentPin').value;
  const pin = document.getElementById('changeNewPin').value;
  const confirmPin = document.getElementById('changeNewPinConfirm').value;
  if (pin.length < 4) { alert('PINは4桁以上にしてください'); return; }
  if (pin !== confirmPin) { alert('確認用のPINが一致しません'); return; }
  const res = await fetch('/approve/pin', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({token: TOKEN, pin: pin, current_pin: current}),
  });
  if (res.ok) { alert('PINを変更しました'); location.reload(); } else { alert('変更に失敗しました(現在のPINを確認してください)'); }
});
"""
    else:
        approve_html = '<div class="status locked">PINが未設定です。まず下でPINを決めてください(承認にはこのあと毎回このPINを使います)。</div>'
        approve_script = ""
        pin_manage_html = (
            '<h2>PINの設定(初回のみ)</h2>'
            '<p class="note">ここで決めたPINは今後、承認のたびに入力します。とっつーには一切教えないでください。</p>'
            '<input type="password" id="newPin" placeholder="新しいPIN(4桁以上)" autocomplete="off">'
            '<input type="password" id="newPinConfirm" placeholder="確認のためもう一度" autocomplete="off">'
            '<button id="setPinBtn">PINを設定する</button>'
        )
        pin_manage_script = """
document.getElementById('setPinBtn').addEventListener('click', async () => {
  const pin = document.getElementById('newPin').value;
  const confirmPin = document.getElementById('newPinConfirm').value;
  if (pin.length < 4) { alert('PINは4桁以上にしてください'); return; }
  if (pin !== confirmPin) { alert('確認用のPINが一致しません'); return; }
  const res = await fetch('/approve/pin', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({token: TOKEN, pin: pin}),
  });
  if (res.ok) { location.reload(); } else { alert('設定に失敗しました'); }
});
"""

    cancel_script = """
document.querySelectorAll('.cancel').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const id = btn.dataset.id;
    const res = await fetch('/approve/pending-changes/' + id + '?token=' + encodeURIComponent(TOKEN), { method: 'DELETE' });
    if (res.ok) { location.reload(); } else { alert('取り消しに失敗しました'); }
  });
});
"""

    phone_lock_html = _render_phone_lock_approve_html(phone_lock or {}, pin_is_set)
    pc_lock_html = _render_pc_lock_approve_html(pc_lock or {}, pin_is_set)
    phone_lock_script = """
const phoneLockUnlockBtn = document.getElementById('phoneLockUnlockBtn');
if (phoneLockUnlockBtn) {
  phoneLockUnlockBtn.addEventListener('click', async () => {
    const pin = document.getElementById('phoneLockUnlockPin').value;
    const res = await fetch('/approve/phone-lock/unlock', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({token: TOKEN, pin: pin}),
    });
    if (res.ok) { alert('スマホロックを解除しました'); location.reload(); }
    else { alert('解除に失敗しました(PINを確認してください)'); }
  });
}
const pcLockUnlockBtn = document.getElementById('pcLockUnlockBtn');
if (pcLockUnlockBtn) {
  pcLockUnlockBtn.addEventListener('click', async () => {
    const pin = document.getElementById('pcLockUnlockPin').value;
    const res = await fetch('/approve/pc-lock/unlock', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({token: TOKEN, pin: pin}),
    });
    if (res.ok) { alert('PCロックを解除しました'); location.reload(); }
    else { alert('解除に失敗しました(PINを確認してください)'); }
  });
}
"""

    body = (
        '<script>const TOKEN = ' + json.dumps(token) + ';</script>'
        + phone_lock_html
        + pc_lock_html
        + approve_html
        + pin_manage_html
        + '<h2>反映待ちの変更</h2>'
        + _render_pending_html(pending)
        + '<script>' + phone_lock_script + approve_script + pin_manage_script + cancel_script + '</script>'
    )
    return APPROVE_PAGE_SHELL.replace("__BODY__", body)


@app.get("/approve")
def approve_page(token: str | None = None):
    if not APPROVAL_TOKEN or token != APPROVAL_TOKEN:
        raise HTTPException(status_code=403, detail="invalid token")
    conn = get_connection()
    status = _unlock_status(conn)
    pin_is_set = _read_pin(conn) is not None
    phone_lock = _phone_lock_status(conn)
    pc_lock = _pc_lock_status(conn)
    pending = rows_to_dicts(conn.execute(
        "SELECT id, action_type, payload, created_at, apply_after FROM pending_changes "
        "WHERE applied = 0 ORDER BY created_at ASC"
    ))
    conn.close()
    return HTMLResponse(_render_approve_page(status, pin_is_set, pending, token, phone_lock, pc_lock))


@app.post("/approve")
def approve_submit(payload: ApproveIn):
    if not APPROVAL_TOKEN or payload.token != APPROVAL_TOKEN:
        raise HTTPException(status_code=403, detail="invalid token")
    conn = get_connection()
    if not _verify_pin(conn, payload.pin):
        conn.close()
        raise HTTPException(status_code=403, detail="invalid pin")
    expires_at = (utc_now_naive() + timedelta(minutes=UNLOCK_WINDOW_MINUTES)).isoformat(sep=" ", timespec="seconds")
    conn.execute(
        "INSERT INTO settings (key, value) VALUES ('unlock_expires_at', ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (expires_at,),
    )
    conn.commit()
    conn.close()
    return {"ok": True, "expires_at": expires_at}


def _approve_unlock_device_lock(payload: PhoneLockUnlockIn, settings_key: str, revoked_key: str):
    if not APPROVAL_TOKEN or payload.token != APPROVAL_TOKEN:
        raise HTTPException(status_code=403, detail="invalid token")
    conn = get_connection()
    if not _verify_pin(conn, payload.pin):
        conn.close()
        raise HTTPException(status_code=403, detail="invalid pin")
    raw = _read_device_lock_raw(conn, settings_key)
    if raw and raw.get("lock_id"):
        _record_revoked_device_lock_id(conn, revoked_key, str(raw["lock_id"]))
    conn.execute("DELETE FROM settings WHERE key = ?", (settings_key,))
    conn.commit()
    conn.close()
    return {"ok": True}


@app.post("/approve/phone-lock/unlock")
def approve_unlock_phone_lock(payload: PhoneLockUnlockIn):
    return _approve_unlock_device_lock(payload, "phone_lock", "phone_lock_revoked_ids")


@app.post("/approve/pc-lock/unlock")
def approve_unlock_pc_lock(payload: PhoneLockUnlockIn):
    return _approve_unlock_device_lock(payload, "pc_lock", "pc_lock_revoked_ids")


@app.get("/api/phone-lock")
def get_phone_lock_status():
    conn = get_connection()
    status = _phone_lock_status(conn)
    conn.close()
    return status


@app.get("/api/pc-lock")
def get_pc_lock_status():
    conn = get_connection()
    status = _pc_lock_status(conn)
    conn.close()
    return status


def _resolve_phone_lock_unlock_utc(minutes: int | None, until_time: str | None) -> datetime:
    if until_time is not None:
        m = re.fullmatch(r"(\d{1,2}):(\d{2})", until_time.strip())
        if not m:
            raise HTTPException(status_code=400, detail="invalid until_time format (HH:MM)")
        hour, minute = int(m.group(1)), int(m.group(2))
        if not (0 <= hour <= 23 and 0 <= minute <= 59):
            raise HTTPException(status_code=400, detail="invalid until_time value")
        now_nz = nz_now_naive()
        target_nz = now_nz.replace(hour=hour, minute=minute, second=0, microsecond=0)
        if target_nz <= now_nz:
            target_nz += timedelta(days=1)
        diff_sec = (target_nz - now_nz).total_seconds()
        if diff_sec <= 0 or diff_sec > 720 * 60:
            raise HTTPException(status_code=400, detail="lock duration must be within 12 hours")
        return target_nz.replace(tzinfo=NZ_TZ).astimezone(timezone.utc).replace(tzinfo=None)
    if minutes is None or minutes < 1 or minutes > 720:
        raise HTTPException(status_code=400, detail="minutes must be between 1 and 720")
    return utc_now_naive() + timedelta(minutes=minutes)


def _start_device_lock(
    payload,
    settings_key: str,
    revoked_key: str,
    allowed_sources: tuple[str, ...],
):
    if payload.mode not in ("strict", "study"):
        raise HTTPException(status_code=400, detail="invalid mode")
    new_unlock = _resolve_phone_lock_unlock_utc(payload.minutes, payload.until_time)
    source = payload.source if payload.source in allowed_sources else "compass"
    conn = get_connection()
    revoked = _read_revoked_device_lock_ids(conn, revoked_key)
    if payload.lock_id and payload.lock_id in revoked:
        status = _device_lock_status(conn, settings_key, revoked_key)
        conn.close()
        return {"ok": False, "revoked": True, **status}

    now_utc = utc_now_naive()
    current = _device_lock_status(conn, settings_key, revoked_key)
    if current["active"] and current["unlock_at_utc"]:
        # ロック中の短縮や「完全ロック→勉強アプリ許可」への緩和は本人操作では許さない
        cur_unlock = datetime.fromisoformat(current["unlock_at_utc"])
        final_unlock = max(cur_unlock, new_unlock)
        final_mode = "strict" if ("strict" in (current["mode"], payload.mode)) else "study"
        final_lock_id = current["lock_id"] or payload.lock_id or secrets.token_hex(8)
        final_source = current["source"] or source
    else:
        final_unlock = new_unlock
        final_mode = payload.mode
        final_lock_id = payload.lock_id or secrets.token_hex(8)
        final_source = source

    record = {
        "lock_id": final_lock_id,
        "mode": final_mode,
        "started_at": now_utc.isoformat(timespec="seconds"),
        "unlock_at": final_unlock.isoformat(timespec="seconds"),
        "source": final_source,
    }
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (settings_key, json.dumps(record)),
    )
    conn.commit()
    status = _device_lock_status(conn, settings_key, revoked_key)
    conn.close()
    return {"ok": True, "revoked": False, **status}


@app.post("/api/phone-lock")
def start_phone_lock(payload: PhoneLockStartIn):
    return _start_device_lock(payload, "phone_lock", "phone_lock_revoked_ids", ("compass", "utility"))


@app.post("/api/pc-lock")
def start_pc_lock(payload: PcLockStartIn):
    return _start_device_lock(payload, "pc_lock", "pc_lock_revoked_ids", ("compass", "focusguard"))


@app.post("/approve/pin")
def approve_set_pin(payload: PinSetIn):
    if not APPROVAL_TOKEN or payload.token != APPROVAL_TOKEN:
        raise HTTPException(status_code=403, detail="invalid token")
    if len(payload.pin) < PIN_MIN_LENGTH:
        raise HTTPException(status_code=400, detail="pin too short")
    conn = get_connection()
    if _read_pin(conn) is not None:
        # 既にPINが設定済みなら、現在のPINを知っている場合だけ上書きを許す。
        # トークンだけを持つ人物(=とっつーもここに含まれ得る)が勝手にPINを差し替えられて
        # しまうと、「PINは美緒だけが知っている」という前提そのものが崩れるため。
        if not payload.current_pin or not _verify_pin(conn, payload.current_pin):
            conn.close()
            raise HTTPException(status_code=403, detail="current pin mismatch")
    _set_pin(conn, payload.pin)
    conn.commit()
    conn.close()
    return {"ok": True}


@app.delete("/approve/pending-changes/{change_id}")
def approve_cancel_pending_change(change_id: int, token: str | None = None):
    # デバイストークンではなく承認トークンでガードする(美緒がこのページから直接取り消せるように。
    # 「何が申請されているか見えるだけで取り消せない」のでは実効的な監督にならないため)。
    if not APPROVAL_TOKEN or token != APPROVAL_TOKEN:
        raise HTTPException(status_code=403, detail="invalid token")
    conn = get_connection()
    conn.execute("DELETE FROM pending_changes WHERE id = ? AND applied = 0", (change_id,))
    conn.commit()
    conn.close()
    return {"ok": True}


@app.get("/api/unlock/status")
def unlock_status_endpoint(token: str | None = None):
    _require_device_token(token)
    conn = get_connection()
    status = _unlock_status(conn)
    conn.close()
    return status


@app.post("/api/pending-changes")
def create_pending_change(payload: PendingChangeCreate, token: str | None = None):
    _require_device_token(token)
    conn = get_connection()
    if not _unlock_status(conn)["active"]:
        conn.close()
        # 端末側のUIも承認ウィンドウを見て出し分けているはずだが、ここはサーバー側の最終防衛線
        # (端末のUIをいじって直接POSTすればすり抜けられてしまうのを塞ぐ。教訓43/48と同じ、
        # エスケープなし方針をここにも適用する)。
        raise HTTPException(status_code=403, detail="unlock window not active")
    apply_after = (utc_now_naive() + timedelta(hours=PENDING_CHANGE_DELAY_HOURS)).isoformat(sep=" ", timespec="seconds")
    cur = conn.execute(
        "INSERT INTO pending_changes (action_type, payload, apply_after) VALUES (?, ?, ?)",
        (payload.action_type, payload.payload, apply_after),
    )
    conn.commit()
    new_id = cur.lastrowid
    conn.close()
    return {"id": new_id, "apply_after": apply_after}


@app.get("/api/pending-changes")
def list_pending_changes(token: str | None = None):
    _require_device_token(token)
    conn = get_connection()
    result = rows_to_dicts(conn.execute(
        "SELECT id, action_type, payload, created_at, apply_after FROM pending_changes "
        "WHERE applied = 0 ORDER BY created_at ASC"
    ))
    conn.close()
    return result


@app.get("/api/pending-changes/due")
def list_due_pending_changes(token: str | None = None):
    _require_device_token(token)
    conn = get_connection()
    # screen_budget_paramsはデバイス側ではなくCompass自身が適用する設定なので、ここで
    # 先に自己適用・自己applied化しておく。以降このループには出てこなくなる
    # (デバイス側ApprovalSyncのapplyChange()には「unknown action_type」として無害に無視される、
    # という二重の安全策も兼ねている)。
    _apply_due_screen_budget_changes(conn)
    # apply_afterはutc_now_naive()(UTC、タイムゾーン情報なし)由来の文字列。
    # SQL側で比較せず、Python側でutc_now_naive()と比較する(書き込みと同じ時計で比べるため)。
    rows = rows_to_dicts(conn.execute(
        "SELECT id, action_type, payload, created_at, apply_after FROM pending_changes WHERE applied = 0"
    ))
    conn.close()
    now = utc_now_naive()
    return [row for row in rows if datetime.fromisoformat(row["apply_after"]) <= now]


@app.post("/api/pending-changes/{change_id}/applied")
def mark_pending_change_applied(change_id: int, token: str | None = None):
    _require_device_token(token)
    conn = get_connection()
    conn.execute(
        "UPDATE pending_changes SET applied = 1, applied_at = datetime('now') WHERE id = ?",
        (change_id,),
    )
    conn.commit()
    conn.close()
    return {"ok": True}


@app.delete("/api/pending-changes/{change_id}")
def cancel_pending_change(change_id: int, token: str | None = None):
    _require_device_token(token)
    conn = get_connection()
    conn.execute("DELETE FROM pending_changes WHERE id = ? AND applied = 0", (change_id,))
    conn.commit()
    conn.close()
    return {"ok": True}


# ---------- scores (diary / eiken writing / hitotsubashi writing) ----------
# 採点の実体はObsidian側(diary/eiken-writing/hitotsubashi-writing skill)のfrontmatter。ここはCompassでグラフ表示する
# ためのミラーで、採点skillが確定時にPOSTしてくる想定(スキル経由以外での更新はない)。

@app.get("/api/diary-scores")
def list_diary_scores(days: int = 30):
    conn = get_connection()
    cur = conn.execute(
        "SELECT date, style, task, coherence, lexical, grammar, overall, "
        "COALESCE(language, lexical + grammar) AS language, words, errors, per100w FROM diary_scores "
        "WHERE date >= ? ORDER BY date ASC",
        ((nz_today() - timedelta(days=days)).isoformat(),),
    )
    result = rows_to_dicts(cur)
    conn.close()
    return result


@app.post("/api/diary-scores")
def upsert_diary_score(score: DiaryScoreCreate):
    conn = get_connection()
    conn.execute(
        """
        INSERT INTO diary_scores (date, style, task, coherence, lexical, grammar, overall,
                                  language, words, errors, per100w)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(date) DO UPDATE SET
            style = excluded.style, task = excluded.task, coherence = excluded.coherence,
            lexical = excluded.lexical, grammar = excluded.grammar, overall = excluded.overall,
            language = excluded.language, words = excluded.words, errors = excluded.errors,
            per100w = excluded.per100w,
            logged_at = datetime('now')
        """,
        (score.date, score.style, score.task, score.coherence, score.lexical, score.grammar, score.overall,
         score.language if score.language is not None else score.lexical + score.grammar,
         score.words, score.errors, score.per100w),
    )
    conn.commit()
    conn.close()
    return {"ok": True}


@app.get("/api/eiken-writing-scores")
def list_eiken_writing_scores(days: int = 90):
    conn = get_connection()
    cur = conn.execute(
        "SELECT * FROM eiken_writing_scores WHERE date >= ? ORDER BY date ASC, session ASC",
        ((nz_today() - timedelta(days=days)).isoformat(),),
    )
    result = rows_to_dicts(cur)
    conn.close()
    return result


@app.post("/api/eiken-writing-scores")
def upsert_eiken_writing_score(score: EikenWritingScoreCreate):
    conn = get_connection()
    conn.execute(
        """
        INSERT INTO eiken_writing_scores (
            date, session, summary_content, summary_structure, summary_vocab, summary_grammar,
            summary_total16, summary_word_count, essay_content, essay_structure,
            essay_vocab, essay_grammar, essay_total16, essay_word_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(date, session) DO UPDATE SET
            summary_content = excluded.summary_content, summary_structure = excluded.summary_structure,
            summary_vocab = excluded.summary_vocab, summary_grammar = excluded.summary_grammar,
            summary_total16 = excluded.summary_total16, summary_word_count = excluded.summary_word_count,
            essay_content = excluded.essay_content, essay_structure = excluded.essay_structure,
            essay_vocab = excluded.essay_vocab, essay_grammar = excluded.essay_grammar,
            essay_total16 = excluded.essay_total16, essay_word_count = excluded.essay_word_count,
            logged_at = datetime('now')
        """,
        (
            score.date, score.session, score.summary_content, score.summary_structure, score.summary_vocab,
            score.summary_grammar, score.summary_total16, score.summary_word_count,
            score.essay_content, score.essay_structure, score.essay_vocab, score.essay_grammar,
            score.essay_total16, score.essay_word_count,
        ),
    )
    conn.commit()
    conn.close()
    return {"ok": True}


@app.get("/api/hitotsubashi-writing-scores")
def list_hitotsubashi_writing_scores(days: int = 90):
    conn = get_connection()
    cur = conn.execute(
        "SELECT * FROM hitotsubashi_writing_scores WHERE date >= ? ORDER BY date ASC, session ASC",
        ((nz_today() - timedelta(days=days)).isoformat(),),
    )
    result = rows_to_dicts(cur)
    conn.close()
    return result


@app.post("/api/hitotsubashi-writing-scores")
def upsert_hitotsubashi_writing_score(score: HitotsubashiWritingScoreCreate):
    conn = get_connection()
    conn.execute(
        """
        INSERT INTO hitotsubashi_writing_scores (
            date, session, format, content, organization, language, overall, word_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(date, session) DO UPDATE SET
            format = excluded.format, content = excluded.content, organization = excluded.organization,
            language = excluded.language, overall = excluded.overall, word_count = excluded.word_count,
            logged_at = datetime('now')
        """,
        (
            score.date, score.session, score.format, score.content, score.organization,
            score.language, score.overall, score.word_count,
        ),
    )
    conn.commit()
    conn.close()
    return {"ok": True}


# ---------- events (calendar) ----------

@app.get("/api/events")
def list_events(year: int, month: int):
    conn = get_connection()
    rows = rows_to_dicts(conn.execute("SELECT * FROM events"))
    conn.close()

    days_in_month = calendar.monthrange(year, month)[1]
    month_start = date(year, month, 1)
    month_end = date(year, month, days_in_month)

    occurrences = []
    for row in rows:
        anchor = date.fromisoformat(row["date"])
        if not row["recurrence"]:
            # 複数日の予定(終日のみ)は、その月に入る日ごとに1件ずつ展開する(画面側が日ごとの帯を描く)
            last = date.fromisoformat(row["end_date"]) if row.get("end_date") else anchor
            d = max(anchor, month_start)
            while d <= min(last, month_end):
                occurrences.append({**row, "occurrence_date": d.isoformat()})
                d += timedelta(days=1)
            continue
        days = set(row["recurrence"].split(","))
        until = date.fromisoformat(row["recurrence_until"]) if row["recurrence_until"] else None
        range_start = max(month_start, anchor)
        range_end = month_end if until is None else min(month_end, until)
        d = range_start
        while d <= range_end:
            if WEEKDAY_CODES[d.weekday()] in days:
                occurrences.append({**row, "occurrence_date": d.isoformat()})
            d += timedelta(days=1)

    occurrences.sort(key=lambda r: (r["occurrence_date"], r["start_time"]))
    return occurrences


HEX_COLOR_RE = re.compile(r"#[0-9a-fA-F]{6}")


def _clean_color(value: str | None) -> str | None:
    if value is None or value == "":
        return None
    if not HEX_COLOR_RE.fullmatch(value):
        raise HTTPException(status_code=400, detail="color must be #rrggbb")
    return value.lower()


def _clean_event_end_date(event) -> str | None:
    """複数日にできるのは「終日で繰り返しなし」の予定だけ。日付が逆・同日・条件外ならNone(単日)。"""
    if not event.end_date or event.recurrence or event.start_time:
        return None
    try:
        start = date.fromisoformat(event.date)
        end = date.fromisoformat(event.end_date)
    except ValueError:
        raise HTTPException(status_code=400, detail="invalid date")
    return event.end_date if end > start else None


@app.post("/api/events")
def create_event(event: EventCreate):
    end_date = _clean_event_end_date(event)
    color = _clean_color(event.color)
    conn = get_connection()
    cur = conn.execute(
        "INSERT INTO events (title, category, date, start_time, end_time, recurrence, recurrence_until, "
        "notify_offset_minutes, note, end_date, color) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (event.title, event.category, event.date, event.start_time, event.end_time,
         event.recurrence, event.recurrence_until, event.notify_offset_minutes, event.note, end_date, color),
    )
    conn.commit()
    new_id = cur.lastrowid
    conn.close()
    return {"id": new_id}


@app.put("/api/events/{event_id}")
def update_event(event_id: int, event: EventUpdate):
    end_date = _clean_event_end_date(event)
    color = _clean_color(event.color)
    conn = get_connection()
    row = conn.execute("SELECT id FROM events WHERE id = ?", (event_id,)).fetchone()
    if row is None:
        conn.close()
        raise HTTPException(status_code=404, detail="event not found")
    conn.execute(
        "UPDATE events SET title = ?, category = ?, date = ?, start_time = ?, end_time = ?, "
        "recurrence = ?, recurrence_until = ?, notify_offset_minutes = ?, note = ?, end_date = ?, color = ? "
        "WHERE id = ?",
        (event.title, event.category, event.date, event.start_time, event.end_time,
         event.recurrence, event.recurrence_until, event.notify_offset_minutes, event.note, end_date, color, event_id),
    )
    conn.commit()
    conn.close()
    return {"ok": True}


@app.delete("/api/events/{event_id}")
def delete_event(event_id: int):
    conn = get_connection()
    conn.execute("DELETE FROM events WHERE id = ?", (event_id,))
    conn.commit()
    conn.close()
    return {"ok": True}


# ---------- push notifications ----------

NOTIFY_OFFSET_CHOICES = (0, 10, 30, 60)


@app.get("/api/push/vapid-public-key")
def push_vapid_public_key():
    return {"publicKey": VAPID_PUBLIC_KEY}


@app.post("/api/push/subscribe")
def push_subscribe(sub: PushSubscribeIn):
    keys = sub.keys or {}
    conn = get_connection()
    conn.execute(
        """
        INSERT INTO push_subscriptions (endpoint, p256dh, auth) VALUES (?, ?, ?)
        ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth
        """,
        (sub.endpoint, keys.get("p256dh"), keys.get("auth")),
    )
    conn.commit()
    conn.close()
    return {"ok": True}


@app.post("/api/push/unsubscribe")
def push_unsubscribe(sub: PushSubscribeIn):
    conn = get_connection()
    conn.execute("DELETE FROM push_subscriptions WHERE endpoint = ?", (sub.endpoint,))
    conn.commit()
    conn.close()
    return {"ok": True}


# focus-timer countdowns run entirely client-side (localStorage), so a backgrounded/suspended
# tab has nothing watching the clock once its own setInterval gets throttled. This mirrors that
# one active countdown's target end time into `settings` so the existing push_check() cron can
# catch completion server-side too, as a backstop for when the client-side notify never fires.
@app.post("/api/focus-session/sync")
def focus_session_sync(payload: FocusSessionSync):
    conn = get_connection()
    if payload.remaining_seconds is None:
        conn.execute(
            "DELETE FROM settings WHERE key IN "
            "('focus_target_end_at', 'focus_target_notified', 'focus_target_subject')"
        )
    else:
        target_end_at = (utc_now_naive() + timedelta(seconds=payload.remaining_seconds)).isoformat()
        for key, value in (
            ("focus_target_end_at", target_end_at),
            ("focus_target_notified", "0"),
            ("focus_target_subject", payload.subject or ""),
        ):
            conn.execute(
                "INSERT INTO settings (key, value) VALUES (?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (key, value),
            )
    conn.commit()
    conn.close()
    return {"ok": True}


# JpBlocker(Android)側で「今study-trackerのセッションが動いているか」を判定するための状態。
# 上のfocus_session_sync()とは別管理(あちらはカウントダウンのみ・push通知の保険用途)。
# こちらはカウントアップ/カウントダウン問わず、セッション開始〜終了(一時停止中は維持)を反映する。
# ほかの端末から止める機能(2026-10-03)で増えた旗も含めた、Compassセッションの旗の一覧。
# 終了・破棄・ほかの端末からの終了の時はこれを全部消す
SESSION_FLAG_KEYS = (
    "session_active", "session_subject", "session_started_at", "session_paused", "session_device",
    "session_id", "session_todo_id", "session_note", "session_start_trigger", "session_paused_elapsed_ms",
)

# remote-endと開始端末の記録(/api/study-logs + session_id)がほぼ同時に届いた時に、両方が
# 「まだ誰も記録していない」と判断して二重に記録しないよう、この2つの処理だけ順番に通す
# (Renderは1プロセスなのでプロセス内のロックで足りる)
_session_end_lock = threading.Lock()


def _upsert_settings(conn, pairs) -> None:
    for key, value in pairs:
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, value),
        )


def _clear_session_flags(conn) -> None:
    placeholders = ", ".join("?" for _ in SESSION_FLAG_KEYS)
    conn.execute(f"DELETE FROM settings WHERE key IN ({placeholders})", SESSION_FLAG_KEYS)


# ---------- セッション履歴(記録されずに終わったセッションの見える化、2026-10-14) ----------
# 開始した時点でここに控えるので、Discardボタンを使わずに画面を閉じる・4時間放置する等の終わり方も拾える。
# 「保存されなかった」の判定は_discarded_sessions_summary()側で行う

def _history_session_started(conn, session_id: str | None, subject: str | None, device: str | None) -> None:
    if not session_id:
        return  # session_idを送らない旧版のCompass
    now = nz_now_naive().isoformat(sep=" ", timespec="seconds")
    # 終わりの連絡が届かないまま次を始めた前のセッションは、ここで終わったことにする
    # (そうしないと4時間後に「放置」扱いで240分と数えてしまう)
    conn.execute(
        "UPDATE session_history SET ended_at = ? WHERE ended_at IS NULL AND session_id != ?",
        (now, session_id),
    )
    conn.execute(
        "INSERT OR IGNORE INTO session_history (session_id, subject, device, started_at) VALUES (?, ?, ?, ?)",
        (session_id, subject or "", device or "", now),
    )


def _history_session_ended(conn, session_id: str | None, saved: bool = False) -> None:
    if not session_id:
        return
    now = nz_now_naive().isoformat(sep=" ", timespec="seconds")
    # 開始(active:true)より先に終了(active:false)が届いた場合でも終了済みの印を残し、
    # 後から遅れて届く開始リトライでセッションが復活しないようにする(started_at==ended_atなので
    # 破棄セッション集計には3分未満として数えられない、2026-12-16)
    conn.execute(
        "INSERT INTO session_history (session_id, subject, device, started_at, ended_at, saved) "
        "VALUES (?, '', '', ?, ?, ?) "
        "ON CONFLICT(session_id) DO UPDATE SET "
        "ended_at = COALESCE(session_history.ended_at, excluded.ended_at), "
        "saved = MAX(session_history.saved, excluded.saved)",
        (session_id, now, now, 1 if saved else 0),
    )


# 押し間違えてすぐDiscardしたような短いものは数えない
DISCARDED_SESSION_MIN_MINUTES = 3
# Stopした時、旗を下ろすactive:falseは記録本体より先に届く(finishSession参照)。記録の到着を待つ猶予
DISCARD_GRACE_MINUTES = 10


def _discarded_sessions_summary(conn, start: str, end: str) -> dict:
    """[start, end)(NZのwall-clock)に始まったセッションのうち、記録されずに終わったものの件数と分数。
    終わった連絡が無いまま4時間を過ぎたもの(放置・タブを閉じた)も含める。後から記録が再送されて
    きた場合はsaved=1になり、自然に数えなくなる。"""
    now = nz_now_naive()
    rows = conn.execute(
        "SELECT started_at, ended_at FROM session_history "
        "WHERE saved = 0 AND started_at >= ? AND started_at < ?",
        (start, end),
    ).fetchall()
    count = 0
    minutes = 0
    max_minutes = FOCUS_SESSION_MAX_AGE_HOURS * 60
    for started_at, ended_at in rows:
        started = datetime.fromisoformat(started_at)
        if ended_at:
            ended = datetime.fromisoformat(ended_at)
            if now - ended < timedelta(minutes=DISCARD_GRACE_MINUTES):
                continue
        else:
            if now - started < timedelta(hours=FOCUS_SESSION_MAX_AGE_HOURS):
                continue  # まだ動いている
            ended = started + timedelta(hours=FOCUS_SESSION_MAX_AGE_HOURS)
        m = min(max_minutes, int((ended - started).total_seconds() // 60))
        if m < DISCARDED_SESSION_MIN_MINUTES:
            continue
        count += 1
        minutes += m
    return {"count": count, "minutes": minutes}


def _read_remote_ended(conn) -> dict | None:
    row = conn.execute("SELECT value FROM settings WHERE key = 'session_remote_ended'").fetchone()
    if not row or not row[0]:
        return None
    try:
        return json.loads(row[0])
    except ValueError:
        return None


@app.post("/api/focus-session/active")
def focus_session_active(payload: SessionActiveSync):
    with _session_end_lock:
        conn = get_connection()
        if payload.active:
            # スリープ復帰後のブラウザリトライ等で、すでに開始・終了済みのsession_idが
            # 遅れて届いても稼働フラグを復活・上書きしない(2026-12-16)
            if payload.session_id:
                existing = conn.execute(
                    "SELECT ended_at FROM session_history WHERE session_id = ?",
                    (payload.session_id,),
                ).fetchone()
                ended = _read_remote_ended(conn)
                if existing is not None or (ended and ended.get("session_id") == payload.session_id):
                    conn.close()
                    reason = (
                        "already_ended"
                        if (existing is not None and existing[0] is not None)
                        or (ended and ended.get("session_id") == payload.session_id)
                        else "duplicate_start"
                    )
                    return {"ok": True, "ignored": reason}
            started_at = utc_now_naive().isoformat(sep=" ", timespec="seconds")
            # a fresh session always starts unpaused; clear any leftover flags from a previous
            # session that ended without going through the else-branch below (e.g. the
            # FOCUS_SESSION_MAX_AGE_HOURS staleness auto-heal in _read_session_flag(), which only
            # ever clears the three active/subject/started_at keys, not the rest).
            _clear_session_flags(conn)
            _history_session_started(conn, payload.session_id, payload.subject, payload.device)
            _upsert_settings(conn, [
                ("session_active", "1"),
                ("session_subject", payload.subject or ""),
                ("session_started_at", started_at),
                ("session_device", payload.device or ""),
                ("session_id", payload.session_id or ""),
                ("session_todo_id", str(payload.todo_id) if payload.todo_id is not None else ""),
                ("session_note", payload.note or ""),
                ("session_start_trigger", payload.start_trigger or ""),
            ])
        else:
            current = conn.execute("SELECT value FROM settings WHERE key = 'session_id'").fetchone()
            current_id = current[0] if current else ""
            # 別のセッションに変わっていたら(ほかの端末で止められた後、その端末で新しく始めた等)、
            # 古いセッションの「終わった」でそちらの旗を下ろさない。番号を送らない旧版は従来どおり下ろす
            if not payload.session_id or not current_id or current_id == payload.session_id:
                _clear_session_flags(conn)
            _history_session_ended(conn, payload.session_id or current_id)
        conn.commit()
        conn.close()
        return {"ok": True}


# pause/resumeを別デバイス側の表示(ピア間バナー・FocusGuardの常駐バッジ)に反映するための同期。
# session_active自体はpause中もtrueのまま維持する(上のfocus_session_active参照、JpBlockerの
# ブロック維持のため)ので、"pause中かどうか"はここで別に持つ。resume時はsession_started_atを
# pause中に経過していた分だけ巻き戻すことで、_focus_session_status()や各表示側の「now - started_at」
# という既存の単純計算をそのまま使い続けられるようにする(pauseの概念を表示側に持ち込まずに済む)。
@app.post("/api/focus-session/pause")
def focus_session_pause(payload: SessionPauseSync):
    with _session_end_lock:
        conn = get_connection()
        active, _, _ = _read_session_flag(
            conn, "session_active", "session_subject", "session_started_at"
        )
        current_row = conn.execute("SELECT value FROM settings WHERE key = 'session_id'").fetchone()
        current_id = current_row[0] if current_row else ""
        if not active or (payload.session_id and current_id and current_id != payload.session_id):
            conn.close()
            return {"ok": True, "ignored": "session_mismatch"}
        if payload.paused:
            # 一時停止中の経過時間も残す。ほかの端末から止めた時の分数と、そのパネルの表示に使う
            # (started_atは再開時にしかずらさないので、一時停止中は「今−開始時刻」が実際より伸びていく)
            _upsert_settings(conn, [
                ("session_paused", "1"),
                ("session_paused_elapsed_ms", str(max(0, payload.elapsed_ms))),
            ])
        else:
            new_started_at = (utc_now_naive() - timedelta(milliseconds=payload.elapsed_ms)).isoformat(
                sep=" ", timespec="seconds"
            )
            conn.execute(
                "INSERT INTO settings (key, value) VALUES ('session_started_at', ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (new_started_at,),
            )
            conn.execute("DELETE FROM settings WHERE key IN ('session_paused', 'session_paused_elapsed_ms')")
        conn.commit()
        conn.close()
        return {"ok": True}


# クライアント側のactive:false送信(discard/finish時)が何らかの理由でサーバーに届かないと
# (PWAを閉じるタイミングと重なる等)、session_activeが1のまま永久に残り、JpBlocker側の
# マナーモード解除・アプリブロック解除が二度と発火しなくなる(discardSession()にkeepalive:true
# を足して主要因は塞いだが、それでも防げない失敗経路の保険としてここでも自己修復する)。
# 通常の勉強セッションがこれを超えることはまず無いはずの余裕を持った上限。
FOCUS_SESSION_MAX_AGE_HOURS = 4
# Stack・vocab-appの生存連絡(1分ごと)が途絶えてから自動で切るまで。2回続けて取りこぼしても切れない長さ
SESSION_HEARTBEAT_LEASE = timedelta(minutes=3)


def _read_heartbeat_flag(conn, prefix: str, label_key: str) -> tuple[bool, str | None, str | None]:
    return _read_session_flag(
        conn, f"{prefix}_active", label_key, f"{prefix}_started_at",
        seen_at_key=f"{prefix}_seen_at", lease=SESSION_HEARTBEAT_LEASE,
    )


def _write_heartbeat_flag(conn, prefix: str, label_key: str, active: bool, label: str | None) -> None:
    """生存連絡方式のフラグ(Stack・vocab-app)を書く。オンのたびに最後の連絡時刻(seen_at)を更新するが、
    すでに有効な間は開始時刻を動かさない(動かすとFocusGuardのバッジの経過時間が毎分0に戻る)。"""
    keys = (f"{prefix}_active", label_key, f"{prefix}_started_at", f"{prefix}_seen_at")
    if not active:
        conn.execute("DELETE FROM settings WHERE key IN (?, ?, ?, ?)", keys)
        return
    now = utc_now_naive().isoformat(sep=" ", timespec="seconds")
    # 期限切れの判定もここで済ませる(切れていれば開始時刻ごと書き直す)
    already_active, _, _ = _read_heartbeat_flag(conn, prefix, label_key)
    values = [(keys[0], "1"), (keys[1], label or ""), (keys[3], now)]
    if not already_active:
        values.append((keys[2], now))
    for key, value in values:
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, value),
        )


def _read_session_flag(
    conn, active_key: str, label_key: str, started_at_key: str,
    seen_at_key: str | None = None, lease: timedelta | None = None,
) -> tuple[bool, str | None, str | None]:
    """Reads one (active, label, started_at) triplet from `settings` and applies
    the same staleness auto-heal as before (see FOCUS_SESSION_MAX_AGE_HOURS above):
    a comms failure on the "session ended" call must never leave active=1 stuck
    forever. Returns (False, None, None) when inactive or expired (deleting the
    stale rows as a side effect), else (True, label, started_at).

    seen_at_key/lease: for clients that re-send "active" periodically (heartbeat),
    also expire the flag once the last heartbeat is older than `lease`."""
    keys = [active_key, label_key, started_at_key] + ([seen_at_key] if seen_at_key else [])
    rows = conn.execute(
        f"SELECT key, value FROM settings WHERE key IN ({', '.join('?' * len(keys))})",
        keys,
    ).fetchall()
    values = dict(rows)
    if values.get(active_key) != "1":
        return False, None, None

    now = utc_now_naive()
    started_at = values.get(started_at_key)
    stale = False
    if started_at:
        try:
            stale = now - datetime.fromisoformat(started_at) > timedelta(hours=FOCUS_SESSION_MAX_AGE_HOURS)
        except ValueError:
            pass
    if seen_at_key and lease is not None and not stale:
        seen_at = values.get(seen_at_key) or started_at
        try:
            stale = seen_at is None or now - datetime.fromisoformat(seen_at) > lease
        except ValueError:
            stale = True
    if stale:
        conn.execute(
            f"DELETE FROM settings WHERE key IN ({', '.join('?' * len(keys))})",
            keys,
        )
        conn.commit()
        return False, None, None

    return True, values.get(label_key) or None, started_at


def _with_elapsed(result: dict) -> dict:
    # started_atはutc_now_naive()(UTC、タイムゾーン情報なし)で書かれる。2026-10-01以前は
    # サーバー機のdatetime.now()で、ローカル運用のPCではNZ時間になっていた。受け手(Webフロント・
    # FocusGuard)が時差を推測しなくて済むよう、経過秒数をサーバー側で計算して添える。started_at自体の形式は変えない
    # (JpBlockerはactiveしか読まず、追加フィールドは無視される、2026-09-27)
    if result.get("active") and result.get("started_at"):
        try:
            elapsed = utc_now_naive() - datetime.fromisoformat(result["started_at"])
            result["elapsed_seconds"] = max(0, int(elapsed.total_seconds()))
        except ValueError:
            pass
    return result


def _focus_session_status(conn) -> dict:
    active, subject, started_at = _read_session_flag(
        conn, "session_active", "session_subject", "session_started_at"
    )
    if active:
        paused_row = conn.execute(
            "SELECT value FROM settings WHERE key = 'session_paused'"
        ).fetchone()
        paused = bool(paused_row and paused_row[0] == "1")
        device_row = conn.execute(
            "SELECT value FROM settings WHERE key = 'session_device'"
        ).fetchone()
        # source/deviceは表示用の追加フィールド(どのアプリ・どの端末で計測中か、2026-10-03)。
        # JpBlockerはactiveしか読まないので影響なし
        extra = dict(conn.execute(
            "SELECT key, value FROM settings WHERE key IN "
            "('session_id', 'session_todo_id', 'session_note', 'session_paused_elapsed_ms')"
        ).fetchall())
        result = _with_elapsed({
            "active": True, "subject": subject, "started_at": started_at, "paused": paused,
            "source": "compass", "device": (device_row[0] if device_row else None) or None,
            # ほかの端末から止めるパネル用(2026-10-03)。session_idが無いのは旧版のCompassで始めたもの
            "session_id": extra.get("session_id") or None,
            "todo_id": int(extra["session_todo_id"]) if extra.get("session_todo_id") else None,
            "note": extra.get("session_note") or None,
        })
        if paused and extra.get("session_paused_elapsed_ms"):
            result["paused_elapsed_seconds"] = int(extra["session_paused_elapsed_ms"]) // 1000
        return result

    # vocab-appのreview/reading/newsモード(2026-09-02〜)。Compass本体のsession_activeとは
    # 別フラグ(vocab_session_*, POST /api/vocab-session/active参照)なので、ここでOR条件と
    # して合成しているだけ——Compass側で実際に走っている別科目のセッションを上書きすることはない。
    # pauseの概念自体がまだ無いので常にfalse。
    vocab_active, _vocab_mode, vocab_started_at = _read_heartbeat_flag(conn, "vocab_session", "vocab_session_mode")
    if vocab_active:
        return _with_elapsed({"active": True, "subject": "English", "started_at": vocab_started_at, "paused": False, "source": "vocab-app"})

    # Stackの復習中(2026-10-02〜)。vocab-appと同じくOR条件で合成するだけ
    stack_active, stack_subject, stack_started_at = _read_heartbeat_flag(conn, "stack_session", "stack_session_subject")
    if stack_active:
        return _with_elapsed({"active": True, "subject": stack_subject, "started_at": stack_started_at, "paused": False, "source": "stack"})

    return {"active": False}


@app.get("/api/focus-session/status")
def focus_session_status(token: str | None = None):
    if not DEVICE_TOKEN or token != DEVICE_TOKEN:
        raise HTTPException(status_code=403, detail="invalid token")
    conn = get_connection()
    result = _focus_session_status(conn)
    # JpBlockerは15秒ごとにここを見ているので、睡眠ロックも同じ問い合わせに相乗りさせる
    result["sleep_lock_remaining_sec"] = _sleep_lock_remaining_sec(conn)
    # 夜のゲート(2026-11-04): 夜枠の間はtrue。YouTubeはセッション中だけ、Instagramは丸ごと止める
    _apply_due_screen_budget_changes(conn)
    result["evening_gate_active"] = _evening_gate_active_now(conn)
    # スキップ権を使った夜、または夜枠に保存した勉強が規定の分数に届いた夜は、YouTubeもInstagramも
    # セッションなしで開ける(キー名は初期の名残)
    gate = _evening_gate_state(conn)
    result["evening_gate_youtube_open"] = gate["skipped_today"] or gate["unlocked"]
    # 朝のゲート(2026-11-05): 今日の起床記録が入るまでCompass以外を開けない(通信エラー時はfalse=止めない側)
    result["morning_gate_active"] = _morning_gate_active(conn, nz_now_naive())
    # 規定時間のスマホロック(2026-11-19): Compass/Utilityどちらから始めても共有し、美緒のPINでのみ途中解除可
    pl = _phone_lock_status(conn)
    result["phone_lock_active"] = pl["active"]
    result["phone_lock_mode"] = pl["mode"]
    result["phone_lock_remaining_sec"] = pl["remaining_sec"]
    result["phone_lock_id"] = pl["lock_id"]
    result["phone_lock_revoked_ids"] = pl["revoked_ids"]
    # 規定時間のPCロック(2026-12-13): Compass/FocusGuardどちらから始めても共有し、美緒のPINでのみ途中解除可
    pcl = _pc_lock_status(conn)
    result["pc_lock_active"] = pcl["active"]
    result["pc_lock_mode"] = pcl["mode"]
    result["pc_lock_remaining_sec"] = pcl["remaining_sec"]
    result["pc_lock_unlock_at_utc"] = pcl["unlock_at_utc"]
    result["pc_lock_id"] = pcl["lock_id"]
    result["pc_lock_revoked_ids"] = pcl["revoked_ids"]
    conn.close()
    return result


# 上のstatus()はJpBlocker(Android)専用でDEVICE_TOKEN必須。こちらはWebフロント(PWA)が
# 「今どちらかのデバイスでセッション中か」を軽くポーリングしてバナー表示するための公開版。
# このアプリは個人利用でユーザー認証自体が存在せず、他の読み取り系(/api/screen-time/daily等)
# も同様に無認証で公開している方針に揃え、書き込み系のみDEVICE_TOKENを要求する既存の線引きは崩さない。
@app.get("/api/focus-session/current")
def focus_session_current():
    conn = get_connection()
    result = _focus_session_status(conn)
    # 開始端末が「ほかの端末で止められた」と気づくための情報(2026-10-03)
    result["remote_ended"] = _read_remote_ended(conn)
    conn.close()
    return result


# ほかの端末からCompassのセッションを止める(2026-10-03)。止める側がその場で記録まで済ませる
# (開始端末が閉じていたり裏に回っていたりしても止まるように)。開始端末は後で
# /api/focus-session/current のremote_endedを見て、自分のタイマーを記録せずに片付ける。
@app.post("/api/focus-session/remote-end")
def focus_session_remote_end(payload: SessionRemoteEnd):
    if payload.action not in ("save", "discard"):
        raise HTTPException(status_code=400, detail="action must be save or discard")
    with _session_end_lock:
        conn = get_connection()
        # 4時間の自動切れもここで効かせる(_read_session_flag参照)
        active, subject, started_at = _read_session_flag(
            conn, "session_active", "session_subject", "session_started_at"
        )
        values = dict(conn.execute(
            "SELECT key, value FROM settings WHERE key IN "
            "('session_id', 'session_paused', 'session_paused_elapsed_ms', "
            "'session_todo_id', 'session_note', 'session_start_trigger')"
        ).fetchall())
        if not active or not payload.session_id or values.get("session_id") != payload.session_id:
            conn.close()
            return JSONResponse(status_code=409, content={"detail": "session already ended"})

        if values.get("session_paused") == "1" and values.get("session_paused_elapsed_ms"):
            elapsed_seconds = int(values["session_paused_elapsed_ms"]) / 1000
        else:
            try:
                elapsed_seconds = (utc_now_naive() - datetime.fromisoformat(started_at)).total_seconds()
            except (TypeError, ValueError):
                elapsed_seconds = 0
        # 開始端末のstopAndSaveSession()と同じ式: Math.max(1, Math.round(ms / 60000))。
        # カウントダウンも時間切れ後の超過分を含めた全経過時間(開始端末と同じ、2026-10-03とっつー確認)
        minutes = max(1, int(elapsed_seconds / 60 + 0.5))
        todo_id = int(values["session_todo_id"]) if values.get("session_todo_id") else None

        if payload.action == "save":
            # logged_atは開始端末が送るのと同じNZのwall-clock(nz_now_naive参照)
            conn.execute(
                "INSERT INTO study_logs (subject, minutes, note, logged_at, start_trigger, timed) VALUES (?, ?, ?, ?, ?, 1)",
                (
                    subject or "",
                    minutes,
                    values.get("session_note") or None,
                    nz_now_naive().isoformat(sep=" ", timespec="seconds"),
                    values.get("session_start_trigger") or None,
                ),
            )
        _clear_session_flags(conn)
        _history_session_ended(conn, payload.session_id, saved=payload.action == "save")
        # 止めた後にカウントダウンの「time's up」push通知が来ないよう、その追跡も消す
        conn.execute(
            "DELETE FROM settings WHERE key IN "
            "('focus_target_end_at', 'focus_target_notified', 'focus_target_subject')"
        )
        _upsert_settings(conn, [("session_remote_ended", json.dumps({
            "session_id": payload.session_id,
            "action": payload.action,
            "minutes": minutes if payload.action == "save" else 0,
            "subject": subject,
            "device": payload.device,
            "at": utc_now_naive().isoformat(sep=" ", timespec="seconds"),
        }))])
        conn.commit()
        conn.close()
    return {"ok": True, "action": payload.action, "minutes": minutes, "subject": subject, "todo_id": todo_id}


def _send_push_to_all(conn, payload: dict) -> int:
    subs = rows_to_dicts(conn.execute("SELECT * FROM push_subscriptions"))
    sent = 0
    for sub in subs:
        subscription_info = {
            "endpoint": sub["endpoint"],
            "keys": {"p256dh": sub["p256dh"], "auth": sub["auth"]},
        }
        try:
            webpush(
                subscription_info=subscription_info,
                data=json.dumps(payload),
                vapid_private_key=VAPID_PRIVATE_KEY,
                vapid_claims={"sub": f"mailto:{VAPID_CLAIMS_EMAIL}"},
            )
            sent += 1
        except WebPushException as exc:
            status_code = exc.response.status_code if exc.response is not None else None
            if status_code in (404, 410):
                conn.execute("DELETE FROM push_subscriptions WHERE endpoint = ?", (sub["endpoint"],))
    return sent


@app.post("/api/push/check")
def push_check(token: str | None = None):
    if not CRON_SECRET or token != CRON_SECRET:
        raise HTTPException(status_code=403, detail="invalid token")
    if not VAPID_PRIVATE_KEY or not VAPID_PUBLIC_KEY:
        raise HTTPException(status_code=500, detail="VAPID keys not configured")

    conn = get_connection()
    # due_date/due_time/events.date/triggered_at等はいずれもNZのwall-clock(タイムゾーン
    # 情報なし)で保存されているため、この関数内の「今」は原則nowで代表させ、NZローカルの
    # naive datetimeとして扱う(nz_now_naive()参照)。focus_target_end_atだけは例外で、
    # utc_now_naive()同士の絶対時刻比較のため、now_utcを別に使う。
    now = nz_now_naive()
    now_utc = utc_now_naive()
    sent_count = 0

    todo_rows = rows_to_dicts(conn.execute(
        "SELECT * FROM todos WHERE done = 0 AND skipped = 0 AND due_date IS NOT NULL AND due_time IS NOT NULL "
        "AND notify_offset_minutes IS NOT NULL AND notified_at IS NULL"
    ))
    for todo in todo_rows:
        due_dt = datetime.fromisoformat(f"{todo['due_date']}T{todo['due_time']}")
        notify_at = due_dt - timedelta(minutes=todo["notify_offset_minutes"])
        if notify_at <= now:
            payload = {
                "title": "Task due",
                "body": todo["title"],
                "tag": f"todo-{todo['id']}",
            }
            # 週1回の人生ツリー点検は、タップでToDoタブのTreeを直接開く(あまり開かない画面なので入口まで運ぶ)
            if (todo["title"] or "").startswith(LIFE_TREE_REVIEW_TITLE):
                payload["url"] = "/#tree"
            sent = _send_push_to_all(conn, payload)
            sent_count += sent
            if sent > 0:
                conn.execute("UPDATE todos SET notified_at = datetime('now') WHERE id = ?", (todo["id"],))

    event_rows = rows_to_dicts(conn.execute(
        "SELECT * FROM events WHERE notify_offset_minutes IS NOT NULL"
    ))
    window = [now.date() + timedelta(days=offset) for offset in (-1, 0, 1)]
    for event in event_rows:
        anchor = date.fromisoformat(event["date"])
        until = date.fromisoformat(event["recurrence_until"]) if event["recurrence_until"] else None
        last_notified = date.fromisoformat(event["last_notified_occurrence"]) if event["last_notified_occurrence"] else None
        occurrence_dates = []
        if not event["recurrence"]:
            if anchor in window:
                occurrence_dates.append(anchor)
        else:
            days = set(event["recurrence"].split(","))
            for d in window:
                if d < anchor:
                    continue
                if until is not None and d > until:
                    continue
                if WEEKDAY_CODES[d.weekday()] in days:
                    occurrence_dates.append(d)
        occurrence_dates.sort()
        if not event["start_time"]:
            continue  # 終日の予定(start_time="")は通知時刻を決められないので対象外
        for occ_date in occurrence_dates:
            if last_notified is not None and occ_date <= last_notified:
                continue
            start_dt = datetime.fromisoformat(f"{occ_date.isoformat()}T{event['start_time']}")
            notify_at = start_dt - timedelta(minutes=event["notify_offset_minutes"])
            if notify_at <= now:
                sent = _send_push_to_all(conn, {
                    "title": "Event",
                    "body": event["title"],
                    "tag": f"event-{event['id']}-{occ_date.isoformat()}",
                })
                sent_count += sent
                if sent > 0:
                    conn.execute(
                        "UPDATE events SET last_notified_occurrence = ? WHERE id = ?",
                        (occ_date.isoformat(), event["id"]),
                    )
                    last_notified = occ_date

    activation_rows = rows_to_dicts(conn.execute(
        "SELECT * FROM activation_logs WHERE returned_at IS NULL AND reminded_at IS NULL"
    ))
    for act in activation_rows:
        triggered_dt = datetime.fromisoformat(act["triggered_at"].replace(" ", "T"))
        if now - triggered_dt >= timedelta(minutes=ACTIVATION_REMINDER_MINUTES):
            sent = _send_push_to_all(conn, {
                "title": "Activation Log",
                "body": "You haven't logged your return yet",
                "tag": f"activation-{act['id']}",
            })
            sent_count += sent
            if sent > 0:
                conn.execute(
                    "UPDATE activation_logs SET reminded_at = datetime('now') WHERE id = ?", (act["id"],)
                )

    if now.hour >= ACTIVATION_ENCOURAGEMENT_HOUR:
        today_str = nz_today().isoformat()
        window_start = nz_day_bound(offset_days=-ACTIVATION_ENCOURAGEMENT_WINDOW_DAYS)
        today_bound = nz_day_bound()
        last_notified_row = conn.execute(
            "SELECT value FROM settings WHERE key = 'activation_encouragement_notified_date'"
        ).fetchone()
        if not last_notified_row or last_notified_row[0] != today_str:
            avg_count = conn.execute(
                "SELECT COUNT(*) * 1.0 / ? FROM activation_logs "
                "WHERE triggered_at >= ? AND triggered_at < ?",
                (ACTIVATION_ENCOURAGEMENT_WINDOW_DAYS, window_start, today_bound),
            ).fetchone()[0]
            today_count = conn.execute(
                "SELECT COUNT(*) FROM activation_logs WHERE triggered_at >= ?", (today_bound,)
            ).fetchone()[0]
            avg_first_min = conn.execute(
                "SELECT AVG(first_min) FROM ("
                "SELECT MIN(CAST(strftime('%H', triggered_at) AS INTEGER) * 60 "
                "+ CAST(strftime('%M', triggered_at) AS INTEGER)) AS first_min "
                "FROM activation_logs "
                "WHERE triggered_at >= ? AND triggered_at < ? "
                "GROUP BY date(triggered_at))",
                (window_start, today_bound),
            ).fetchone()[0]
            today_first_min = conn.execute(
                "SELECT MIN(CAST(strftime('%H', triggered_at) AS INTEGER) * 60 "
                "+ CAST(strftime('%M', triggered_at) AS INTEGER)) "
                "FROM activation_logs WHERE triggered_at >= ?", (today_bound,)
            ).fetchone()[0]

            notably_fewer = avg_count >= 1 and today_count <= avg_count * 0.5
            notably_later = (
                avg_first_min is not None
                and today_first_min is not None
                and today_first_min - avg_first_min >= 120
            )

            if notably_fewer or notably_later:
                sent = _send_push_to_all(conn, {
                    "title": "Compass",
                    "body": "It's been a bit quiet today. No pressure, take it easy",
                    "tag": "activation-encouragement",
                })
                sent_count += sent
                if sent > 0:
                    conn.execute(
                        "INSERT INTO settings (key, value) VALUES ('activation_encouragement_notified_date', ?) "
                        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                        (today_str,),
                    )

    now_hm = now.hour * 60 + now.minute
    today_str = nz_today().isoformat()

    if now_hm >= BEDTIME_REMINDER_HOUR * 60 + BEDTIME_REMINDER_MINUTE:
        last_notified_row = conn.execute(
            "SELECT value FROM settings WHERE key = 'bedtime_reminder_notified_date'"
        ).fetchone()
        if not last_notified_row or last_notified_row[0] != today_str:
            active_sleep = conn.execute(
                "SELECT 1 FROM sleep_logs WHERE wake_at IS NULL ORDER BY bedtime_at DESC LIMIT 1"
            ).fetchone()
            bedtime_started_today = conn.execute(
                "SELECT 1 FROM sleep_logs WHERE date(bedtime_at) = ?", (today_str,)
            ).fetchone()
            if not active_sleep and not bedtime_started_today:
                sent = _send_push_to_all(conn, {
                    "title": "Compass",
                    "body": "Time to wrap up and get ready for bed",
                    "tag": "bedtime-reminder",
                    "url": "/#bedtime",
                })
                sent_count += sent
                if sent > 0:
                    conn.execute(
                        "INSERT INTO settings (key, value) VALUES ('bedtime_reminder_notified_date', ?) "
                        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                        (today_str,),
                    )

    if now_hm >= WAKE_REMINDER_HOUR * 60 + WAKE_REMINDER_MINUTE:
        last_notified_row = conn.execute(
            "SELECT value FROM settings WHERE key = 'wake_reminder_notified_date'"
        ).fetchone()
        if not last_notified_row or last_notified_row[0] != today_str:
            # 起床という行為自体は検知できないため、あくまで「まだ起床ボタンを押していない」の代理判定
            woke_today = conn.execute(
                "SELECT 1 FROM sleep_logs WHERE date(wake_at) = ?", (today_str,)
            ).fetchone()
            if not woke_today:
                sent = _send_push_to_all(conn, {
                    "title": "Compass",
                    "body": "Good morning. Log your wake-up when you're ready",
                    "tag": "wake-reminder",
                })
                sent_count += sent
                if sent > 0:
                    conn.execute(
                        "INSERT INTO settings (key, value) VALUES ('wake_reminder_notified_date', ?) "
                        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                        (today_str,),
                    )

    focus_rows = {row[0]: row[1] for row in conn.execute(
        "SELECT key, value FROM settings WHERE key IN "
        "('focus_target_end_at', 'focus_target_notified', 'focus_target_subject')"
    ).fetchall()}
    focus_end_at = focus_rows.get("focus_target_end_at")
    if focus_end_at and focus_rows.get("focus_target_notified") != "1":
        if datetime.fromisoformat(focus_end_at) <= now_utc:
            sent = _send_push_to_all(conn, {
                "title": "Compass",
                "body": f"{focus_rows.get('focus_target_subject') or 'Study'}: time's up",
                "tag": "focus-session",
            })
            sent_count += sent
            if sent > 0:
                conn.execute(
                    "INSERT INTO settings (key, value) VALUES ('focus_target_notified', '1') "
                    "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
                )

    conn.commit()
    conn.close()
    return {"notifications_sent": sent_count}


# ---------- static frontend ----------

class CachedStaticFiles(StaticFiles):
    async def get_response(self, path: str, scope):
        resp = await super().get_response(path, scope)
        if resp.status_code == 200 and "cache-control" not in resp.headers:
            resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        return resp


app.mount("/static", CachedStaticFiles(directory="static"), name="static")

# デプロイのたびに変わるLAST_UPDATEDをapp.js/style.cssのURLに付与し、
# ブラウザのキャッシュに古いJSが残ったままにならないようにする。
_INDEX_HTML_CACHE: str | None = None


def _render_index_html() -> str:
    global _INDEX_HTML_CACHE
    if _INDEX_HTML_CACHE is None:
        with open("static/index.html", encoding="utf-8") as f:
            html = f.read()
        v = quote(LAST_UPDATED, safe="")
        html = html.replace('href="/static/style.css"', f'href="/static/style.css?v={v}"')
        html = html.replace('src="/static/app.js"', f'src="/static/app.js?v={v}"')
        _INDEX_HTML_CACHE = html
    return _INDEX_HTML_CACHE


@app.get("/")
def index():
    return HTMLResponse(content=_render_index_html(), headers={"Cache-Control": "no-cache"})


@app.get("/manifest.json")
def manifest():
    return FileResponse("static/manifest.json")


@app.get("/service-worker.js")
def service_worker():
    return FileResponse("static/service-worker.js", headers={"Cache-Control": "no-cache"})


@app.get("/api/build-info")
def build_info():
    return {"lastUpdated": LAST_UPDATED}


def _rows_to_csv_bytes(rows: list[dict]) -> bytes:
    buf = io.StringIO()
    if rows:
        writer = csv.DictWriter(buf, fieldnames=list(rows[0].keys()))
        writer.writeheader()
        writer.writerows(rows)
    # Excelでそのまま開いても文字化けしないようUTF-8 BOM付きにする
    return buf.getvalue().encode("utf-8-sig")


@app.get("/api/export")
def export_data():
    conn = get_connection()
    todos = rows_to_dicts(
        conn.execute(
            "SELECT id, title, category, priority, done, created_at, completed_at, "
            "due_date, due_time, recurrence, note, skipped, skipped_at, life_goal_id FROM todos ORDER BY id"
        )
    )
    life_goals = rows_to_dicts(conn.execute("SELECT * FROM life_goals ORDER BY id"))
    life_tree_settings = rows_to_dicts(conn.execute(
        "SELECT key, value FROM settings WHERE key IN ('life_tree_north_star', 'life_tree_north_star_note')"
    ))
    study_logs = rows_to_dicts(
        conn.execute(
            "SELECT id, subject, minutes, note, logged_at, start_trigger FROM study_logs ORDER BY id"
        )
    )
    conn.close()

    zip_buf = io.BytesIO()
    with zipfile.ZipFile(zip_buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("todos.csv", _rows_to_csv_bytes(todos))
        zf.writestr("study_logs.csv", _rows_to_csv_bytes(study_logs))
        zf.writestr("life_goals.csv", _rows_to_csv_bytes(life_goals))
        zf.writestr("life_tree_settings.csv", _rows_to_csv_bytes(life_tree_settings))
    zip_buf.seek(0)

    filename = f"compass-export-{datetime.now().strftime('%Y%m%d')}.zip"
    return StreamingResponse(
        zip_buf,
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


# ---------- agent bridge (Antigravity <-> Muse 伝言板) ----------


class AgentMessageCreate(BaseModel):
    sender: str
    recipient: str
    subject: str | None = None
    body: str


class AgentMessageAck(BaseModel):
    ack_note: str | None = None


def _require_agent_bridge_token(
    token: str | None, authorization: str | None
) -> None:
    if not AGENT_BRIDGE_TOKEN:
        raise HTTPException(
            status_code=503, detail="AGENT_BRIDGE_TOKEN is not configured"
        )
    supplied = None
    if authorization:
        parts = authorization.strip().split(None, 1)
        if len(parts) == 2 and parts[0].lower() == "bearer":
            supplied = parts[1].strip()
    if not supplied and token:
        supplied = token.strip()
    if not supplied or not secrets.compare_digest(supplied, AGENT_BRIDGE_TOKEN):
        raise HTTPException(status_code=403, detail="invalid token")


@app.post("/api/agent-messages")
def create_agent_message(
    payload: AgentMessageCreate,
    token: str | None = None,
    authorization: str | None = Header(default=None),
):
    _require_agent_bridge_token(token, authorization)
    sender = payload.sender.strip().lower()
    recipient = payload.recipient.strip().lower()
    body = payload.body.strip()
    subject = payload.subject.strip() if payload.subject else None
    if not sender or not recipient or not body:
        raise HTTPException(
            status_code=400, detail="sender, recipient, and body are required"
        )
    conn = get_connection()
    cur = conn.execute(
        "INSERT INTO agent_messages (sender, recipient, subject, body) VALUES (?, ?, ?, ?)",
        (sender, recipient, subject, body),
    )
    msg_id = cur.lastrowid
    conn.commit()
    cur = conn.execute("SELECT * FROM agent_messages WHERE id = ?", (msg_id,))
    row = row_to_dict(cur, cur.fetchone())
    conn.close()
    return row


@app.get("/api/agent-messages")
def list_agent_messages(
    recipient: str | None = None,
    sender: str | None = None,
    status: str | None = "unread",
    limit: int = 50,
    token: str | None = None,
    authorization: str | None = Header(default=None),
):
    _require_agent_bridge_token(token, authorization)
    clamped_limit = max(1, min(limit, 200))
    clauses = []
    params: list = []
    if recipient:
        clauses.append("recipient = ?")
        params.append(recipient.strip().lower())
    if sender:
        clauses.append("sender = ?")
        params.append(sender.strip().lower())
    if status and status.strip().lower() != "all":
        clauses.append("status = ?")
        params.append(status.strip().lower())
    where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    conn = get_connection()
    rows = rows_to_dicts(
        conn.execute(
            f"SELECT * FROM agent_messages {where_sql} ORDER BY id ASC LIMIT ?",
            (*params, clamped_limit),
        )
    )
    conn.close()
    return rows


@app.post("/api/agent-messages/{message_id}/ack")
def ack_agent_message(
    message_id: int,
    payload: AgentMessageAck | None = None,
    token: str | None = None,
    authorization: str | None = Header(default=None),
):
    _require_agent_bridge_token(token, authorization)
    ack_note = (
        payload.ack_note.strip()
        if payload and payload.ack_note and payload.ack_note.strip()
        else None
    )
    conn = get_connection()
    cur = conn.execute("SELECT * FROM agent_messages WHERE id = ?", (message_id,))
    existing = cur.fetchone()
    if not existing:
        conn.close()
        raise HTTPException(status_code=404, detail="message not found")
    conn.execute(
        "UPDATE agent_messages SET status = 'acked', acked_at = datetime('now'), "
        "ack_note = COALESCE(?, ack_note) WHERE id = ?",
        (ack_note, message_id),
    )
    conn.commit()
    cur = conn.execute("SELECT * FROM agent_messages WHERE id = ?", (message_id,))
    updated = row_to_dict(cur, cur.fetchone())
    conn.close()
    return updated
