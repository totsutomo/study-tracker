# Compass (study-tracker) — プロジェクト指示

## 概要・Obsidian入口
- **アプリ名**: Compass (旧名 study-tracker)
- **本番URL**: https://study-tracker-x6zf.onrender.com (Render無料プラン)
- **Obsidian概要ノート**: `C:\Users\totsu\No1\アプリ開発\Compass\00_概要_Compass.md`
- **開発ログ**: `C:\Users\totsu\No1\アプリ開発\Compass\開発ログ_Compass_2026-12.md`

## 技術構成
- **バックエンド**: Python / FastAPI (`main.py`, `database.py`)
- **データベース**: Turso (libSQL, 東京リージョン) / ローカル検証時は `data.db` (SQLite)
- **フロントエンド**: バニラJS + CSS (`static/index.html`, `static/app.js`, `static/style.css`, `static/service-worker.js`)
- **関連ツール**: `tools/layout_audit.py` (PC幅1536/1280でのレイアウト監査スクリプト)

## エンティティ × 表示画面台帳 (機能対称性チェック用、2026-12-13〜)
操作や新画面を追加する着手前に、該当エンティティが出ている全画面で対称性が保たれるか確認する(`app-design-rules` §3.5)。
- **ToDo (`todos`)**:
  - 表示画面: (1) ToDo › List (2) `#todo-detail-panel` (3) Calendar 月・週グリッド(`show_on_calendar`) (4) Calendar 日別詳細 (5) 就寝前パネル Step1 (6) ToDo › Tree (7) 朝の概要モーダル (8) Screen予算(`todo_bonus`)
  - 単一更新経路: `syncTodoInCaches()` + `afterTodoMutation()` を必ず通し、`allTodos`・`calTodosCache`・Screen予算・Life Tree を一括同期する。
  - 意図的な仕様差: ワークアウトToDo(`isWorkoutTodo`)は手動完了・後ろ倒し不可(ワークアウトアプリ連携が正)。
- **Calendar Event (`events`)**:
  - 表示画面: (1) Calendar 月・週グリッド (2) Calendar 日別詳細 (3) ToDo PC右サイドバー(`today-schedule`) (4) `#event-detail-panel` (5) Copy Last Week パネル
  - 単一更新経路: 展開日の照合は必ず `e.occurrence_date || e.date` を使い、削除は `deleteEventWithUndo()` で Calendar・`today-schedule` の両方を即時反映する。
- **Study Log (`study_logs`)**:
  - 表示画面: Study › Log(目標・グラフ・ヒートマップ・履歴) / Status Strip / ToDo PC右サイドバー(`today-study`) / Calendar 日別合計・達成マーク / Study › Scores / Study › Insights / Study › Screen / Mood › Slacking
  - 単一更新経路: 追加・削除・未送信再送後はすべて `reloadStudyViews()` を通す。手動追加UIは意図的に置かない(タイマー計測のみ `timed=1` 対象)。
- **Mood Log (`mood_logs`)**:
  - 表示画面: Mood › Mood(今日チップ・14日グラフ・14日日別履歴・統計) / ⚡メニュー / 就寝前・起床・サボり復帰パネル / Study › Insights
  - 編集・削除: 今日チップ・14日履歴のどちらからも `moodTabPicker.edit()`・`deleteMoodLogById()` で操作可能。
- **Sleep Log (`sleep_logs`)**:
  - 表示画面: Now Dock(就寝中/起床帯) / ⚡メニュー / 起床パネル / Mood › Sleep(統計・30晩グラフ・履歴・手動追加)
  - 更新経路: 追加・編集・削除後は必ず `loadSleepActive()` と `loadSleepPanel()` の両方を呼ぶ。
- **Activation Log (`activation_logs`)**:
  - 表示画面: Now Dock / ⚡メニュー / 復帰パネル / 就寝前 Step3 / Mood › Slacking
  - 更新経路: 変更後は `refreshActivation()` を通す。
- **Category (`categories`) / Study Goals (`settings`) / Life Tree (`life_goals`) / Device Lock (Phone & PC)**:
  - Category変更時は ToDo・Calendar・Study・Todayサイドバー・Screen予算へ横断反映。Life Treeの作成・削除は意図的にAI/API管理。
  - Device Lock(Phone / PC)は `#phone-lock-panel`(⚡メニュー `Device lock`)・`#start-panel`・Now Dock(`#phone-lock-now`/`#pc-lock-now`)・`/approve` のすべてが `/api/phone-lock`・`/api/pc-lock` を単一経路で共有する。

## 起動・検証・デプロイ手順
- **構文チェック**: `python -m compileall -q main.py database.py` / `node --check static/app.js`
- **ローカル起動**: `powershell -ExecutionPolicy Bypass -File .\start_local.ps1` (ポート8000)
  - ※ **注意**: ローカルの `.env` は本番と同じTurso DBを見ている。テスト時は `TURSO_DATABASE_URL` を外し `data.db` のコピー上で起動すること。
- **時刻扱いのルール**:
  - 日付境界(「今日」「今月」など)の判定には必ず `nz_now()` / `nz_today()` / `nz_day_bound()` を使う。
  - セッション開始時刻や承認期限などの絶対時刻比較には `utc_now_naive()` を使う。
- **デプロイ**: `main` ブランチへの `git push` で Render が自動デプロイする（push前に必ずとっつーの了承を取ること）。
- **完了前チェック**:
  - レイアウト変更時は `python tools/layout_audit.py` でPC幅(1536/1280)の右余白・縦積み崩れがないか全タブ確認する。
  - ショートカット変更時は `C:\Users\totsu\No1\アプリ開発\_横断\ショートカット対応表(4アプリ共通).md` に揃える。
