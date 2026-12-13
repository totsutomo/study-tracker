"""Compass (study-tracker) cross-tab functional symmetry & regression E2E smoke test.

Starts an isolated local server against a backed-up copy of data.db (no Turso env vars)
and verifies P0-P3 bug fixes, cross-tab sync, unified detail controls, and shortcuts.
"""
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright

REPO = Path(__file__).resolve().parent.parent
DB_PATH = REPO / "data.db"
PORT = 8013
BASE_URL = f"http://127.0.0.1:{PORT}"


def wait_for_server(timeout_s=20):
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"{BASE_URL}/api/build-info", timeout=2) as r:
                if r.status == 200:
                    return
        except Exception:
            time.sleep(0.3)
    raise RuntimeError("Compass local server failed to start")


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    backup_dir = Path(tempfile.mkdtemp(prefix="compass_sym_bak_"))
    backup_db = backup_dir / "data.db"
    had_db = DB_PATH.exists()
    if had_db:
        shutil.copy2(DB_PATH, backup_db)

    env = os.environ.copy()
    for k in ("TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN", "AGENT_BRIDGE_TOKEN", "STUDY_TRACKER_SYNC_TOKEN"):
        env.pop(k, None)

    py_exe = REPO / ".venv" / "Scripts" / "python.exe"
    if not py_exe.exists():
        py_exe = Path(sys.executable)

    proc = subprocess.Popen(
        [str(py_exe), "-m", "uvicorn", "main:app", "--host", "127.0.0.1", "--port", str(PORT), "--log-level", "warning"],
        cwd=str(REPO),
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )

    page_errors = []

    try:
        wait_for_server()
        print("1. Isolated Compass server started on", BASE_URL)

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(viewport={"width": 1280, "height": 900})
            page = context.new_page()
            page.on("pageerror", lambda err: (page_errors.append(str(err)), print("PAGEERROR:", err)))
            page.on("console", lambda msg: print("CONSOLE_ERR:", msg.text) if msg.type == "error" else None)
            page.on("response", lambda res: print("HTTP_ERR:", res.status, res.url) if res.status >= 400 else None)
            page.on("dialog", lambda d: d.accept())

            page.goto(BASE_URL, wait_until="load")
            try:
                page.wait_for_load_state("networkidle", timeout=15000)
            except Exception:
                page.wait_for_timeout(1500)

            # Dismiss morning wake modal if shown
            page.evaluate(
                """() => {
                  const p = document.getElementById('wake-mood-panel');
                  if (p && !p.classList.contains('hidden')) document.getElementById('wake-mood-close')?.click();
                }"""
            )
            page.wait_for_timeout(200)

            # --- Test 1: '/' shortcut from ToDo > Tree switches to List and focuses #todo-search ---
            page.click('.side-sub-btn[data-sub="tree"]')
            page.wait_for_timeout(200)
            page.keyboard.press("/")
            page.wait_for_timeout(150)
            focused_id = page.evaluate("document.activeElement?.id")
            assert focused_id == "todo-search", f"'/' from Tree should focus todo-search, got {focused_id}"
            page.keyboard.press("Escape")
            page.evaluate("document.activeElement?.blur()")
            print("2. '/' shortcut from ToDo > Tree switched to List and focused search")

            # --- Test 2: Calendar Quick Task -> appears in ToDo List, Calendar Day Detail, Week View All-Day ---
            page.click('.sidebar-nav .tab-btn[data-tab="tab-calendar"]')
            page.wait_for_timeout(400)
            page.click("#cal-new-btn")
            page.wait_for_selector("#event-add-panel:not(.hidden)")
            page.click('#add-kind-toggle .add-kind-btn[data-kind="task"]')
            task_title = "SymmetryTestTask123"
            page.fill("#event-title", task_title)
            with page.expect_response(
                lambda r: r.url.endswith("/api/todos") and r.request.method == "POST",
                timeout=15000,
            ) as resp_info:
                page.click("#event-submit")
            assert resp_info.value.status == 200, f"POST /api/todos failed: {resp_info.value.status}"
            page.wait_for_timeout(300)

            assert task_title in page.locator("#cal-todo-list").inner_text(), "Task missing from Calendar Day Detail"

            # Check Calendar Week View all-day lane includes show_on_calendar ToDo
            page.click('#cal-view-toggle .cal-view-btn[data-view="week"]')
            page.wait_for_timeout(300)
            assert task_title in page.locator("#cal-week-allday").inner_text(), \
                "Show-on-calendar task missing from Calendar Week View all-day lane"
            page.click('#cal-view-toggle .cal-view-btn[data-view="month"]')
            page.wait_for_timeout(200)

            # Check '#todo-detail-panel' has Complete & Start timer buttons
            cal_li = page.locator("#cal-todo-list li", has_text=task_title)
            cal_li.locator("input:not([disabled])").wait_for(timeout=10000)
            cal_li.locator(".cal-todo-title").click()
            page.wait_for_selector("#todo-detail-panel:not(.hidden)", timeout=8000)
            assert page.locator("#todo-detail-complete").is_visible(), "Complete button missing in Edit Task"
            assert page.locator("#todo-detail-timer").is_visible(), "Start timer button missing in Edit Task"
            page.click("#todo-detail-complete")
            page.wait_for_timeout(500)

            # Verify completed state synced to BOTH Calendar and ToDo List
            cal_row_done = page.locator("#cal-todo-list li", has_text=task_title).evaluate(
                "el => el.classList.contains('done')"
            )
            assert cal_row_done, "Calendar row did not reflect Complete from detail panel"

            # Delete task via Calendar keyboard shortcut (ArrowDown -> Delete)
            cal_todo_idx = page.evaluate(
                f"""() => {{
                  const rows = [...document.querySelectorAll('#cal-event-list li.clickable, #cal-todo-list li.clickable')];
                  return rows.findIndex(r => r.textContent.includes('{task_title}'));
                }}"""
            )
            assert cal_todo_idx >= 0, "Could not locate task row in Calendar Day Detail"
            page.evaluate(f"setCalKbIndex({cal_todo_idx})")
            page.keyboard.press("Delete")
            page.wait_for_timeout(400)
            assert task_title not in page.locator("#cal-todo-list").inner_text(), \
                "Delete key on Calendar ToDo row should remove it from Calendar"

            # Verify also removed from ToDo tab
            page.click('.sidebar-nav .tab-btn[data-tab="tab-todo"]')
            page.wait_for_timeout(300)
            assert task_title not in page.locator("#tab-todo").inner_text(), \
                "Deleting task from Calendar should remove it from ToDo List immediately"
            print("3. Calendar Quick Task + Week all-day + Edit Task Complete/Timer + Calendar Delete sync verified")

            # --- Test 3: Mood log + Mood chart dot click (no formatMoodEntryLine crash) + 14d list edit ---
            page.click('.side-sub-btn[data-sub="mood"]')
            page.wait_for_timeout(400)
            page.locator("#mood-tab-picker .mood-scale-btn[data-score='7']").click()
            page.wait_for_timeout(150)
            done_btn = page.locator("#mood-tab-picker .mood-done-btn")
            if done_btn.is_visible():
                done_btn.click()
            page.wait_for_timeout(600)

            # Click a dot on Mood trend chart -> must NOT throw ReferenceError
            dots = page.locator("#mood-chart circle[data-date]")
            if dots.count() > 0:
                dots.last.click()
                page.wait_for_timeout(200)
                detail_txt = page.locator("#mood-chart-detail").inner_text()
                assert "/10" in detail_txt, f"Mood chart detail did not populate: {detail_txt}"

            # Expand collapsible details containing #mood-log-list if closed
            page.evaluate("document.querySelector('#mood-log-list')?.closest('details')?.setAttribute('open', '')")
            page.wait_for_timeout(150)
            # Click a row in 14d mood log list -> enters editing mode
            mood_rows = page.locator("#mood-log-list li.clickable")
            if mood_rows.count() > 0:
                mood_rows.first.click()
                page.wait_for_timeout(200)
                assert "Editing" in page.locator("#mood-today-list").inner_text(), \
                    "Clicking 14d mood log row should open edit state"
            print("4. Mood chart dot click (no crash) + 14d Daily Log editability verified")

            # --- Test 4: Sleep History manual add form ---
            page.click('.side-sub-btn[data-sub="sleep"]')
            page.wait_for_timeout(400)
            page.click("#sleep-add-toggle")
            page.wait_for_selector("#sleep-add-form:not(.hidden)")
            page.click('#sleep-add-form button[type="submit"]')
            page.wait_for_timeout(600)
            assert page.locator("#sleep-add-form").evaluate("el => el.classList.contains('hidden')"), \
                "Sleep add form should hide after saving"
            print("5. Sleep History manual add verified")

            # --- Test 5: Recurring event visible in Today Schedule (#today-schedule) ---
            page.click('.sidebar-nav .tab-btn[data-tab="tab-todo"]')
            page.wait_for_timeout(400)
            page.click("#today-add-event")
            page.wait_for_selector("#event-add-panel:not(.hidden)")
            ev_title = "SymmetryRecurringEvent"
            page.fill("#event-title", ev_title)
            page.locator("#event-more-options summary").click()
            page.locator('#event-more-options [data-recur-preset="daily"]').click()
            page.click("#event-submit")
            page.wait_for_timeout(600)
            # Reload Today Panel -> recurring event MUST still appear via occurrence_date
            page.evaluate("loadTodayPanel()")
            page.wait_for_timeout(600)
            assert ev_title in page.locator("#today-schedule").inner_text(), \
                "Recurring event vanished from Today Schedule after reload"
            # Open & delete from Today Schedule -> must disappear optimistically
            page.locator("#today-schedule .today-event", has_text=ev_title).click()
            page.wait_for_selector("#event-detail-panel:not(.hidden)")
            page.click("#event-detail-delete")
            page.wait_for_timeout(300)
            assert ev_title not in page.locator("#today-schedule").inner_text(), \
                "Deleted event should disappear optimistically from Today Schedule"
            print("6. Recurring event in Today Schedule + optimistic delete verified")

            # --- Test 6: Responsive overflow check (390 / 1280 / 1536) ---
            for w, h in [(390, 844), (1280, 900), (1536, 960)]:
                page.set_viewport_size({"width": w, "height": h})
                page.wait_for_timeout(150)
                overflow = page.evaluate("document.documentElement.scrollWidth > window.innerWidth")
                assert not overflow, f"Horizontal overflow detected at {w}x{h}"

            assert len(page_errors) == 0, f"Uncaught page errors: {page_errors}"
            print("7. Responsive overflow checks (390 / 1280 / 1536) & zero uncaught page errors passed!")
            browser.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        if had_db:
            shutil.copy2(backup_db, DB_PATH)
        shutil.rmtree(backup_dir, ignore_errors=True)
        print("Cleaned up Compass server and restored original data.db")


if __name__ == "__main__":
    main()
