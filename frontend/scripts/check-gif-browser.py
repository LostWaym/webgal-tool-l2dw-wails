"""From frontend after npm ci: python scripts/check-gif-browser.py.
Requires Python Playwright and Chromium (CHROMIUM optional); EVIDENCE_DIR saves artifacts.
"""
import base64
import json
import os
import re
import subprocess
import tempfile
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

FRONTEND = Path(__file__).resolve().parents[1]
EVIDENCE = Path(os.environ["EVIDENCE_DIR"]) if os.getenv("EVIDENCE_DIR") else None


def evidence(page, name):
    if EVIDENCE:
        EVIDENCE.mkdir(parents=True, exist_ok=True)
        (EVIDENCE / (name + ".json")).write_text(json.dumps(snapshot(page), ensure_ascii=False, indent=2))
        page.screenshot(path=str(EVIDENCE / (name + ".png")))


BUILD = """
import { build } from 'vite'
import vue from '@vitejs/plugin-vue'
await build({
  configFile: false, logLevel: 'error',
  plugins: [vue(), {
    name: 'test-desktop-bindings',
    resolveId(id) { if (id.endsWith('/wailsjs/go/main/App')) return 'virtual:desktop' },
    load(id) {
      if (id === 'virtual:desktop') return `
        export const SaveGifFileDialog = (...args) => window.go.main.App.SaveGifFileDialog(...args)
        export const WriteBase64File = (...args) => window.go.main.App.WriteBase64File(...args)
        export let ReadModelJsonFile, PickLive2DModel, GetFileModifyTime, ListMotionAndExpressionFiles,
          SaveModelJsonFile, SaveModelJsonFileDialog, ListComposerFiles, ReadComposerFile
      `
    },
  }],
  build: { outDir: process.env.GIF_TEST_OUT, emptyOutDir: false, rollupOptions: {
    input: 'scripts/gif-modal-fixture.js', output: { entryFileNames: 'fixture.js' },
  } },
})
"""


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass


def snapshot(page):
    return page.evaluate("fixture.snapshot()")


def start_at(page, target):
    page.evaluate("target => fixture.open(96, target)", target)
    with page.expect_console_message(predicate=lambda m: m.text.startswith("gif-check ")) as progress:
        page.get_by_role("button", name="开始渲染").click()
    return json.loads(progress.value.text.removeprefix("gif-check "))


def check_idle(page):
    page.wait_for_function("!fixture.snapshot().rendering && fixture.snapshot().idle")
    expect(page.get_by_role("button", name="开始渲染")).to_be_enabled()
    assert snapshot(page)["playhead"] == 1


def export_success(page, previous):
    page.get_by_role("button", name="开始渲染").click()
    page.wait_for_function("n => fixture.snapshot().writes.length > n", arg=previous)
    page.wait_for_function("!fixture.snapshot().visible")
    state = snapshot(page)
    assert state["dialogs"] == previous + 1 and len(state["writes"]) == previous + 1, state
    assert state["writes"][-1] == ["test.gif", "GIF89a", 320, 180, ";"], state
    assert not state["rendering"] and state["idle"] and state["playhead"] == 1, state
    assert state["transfers"] and all(count > 0 and size > 0 and detached for count, size, detached in state["transfers"]), state
    assert not page.workers, "completed worker still alive"
    if EVIDENCE:
        (EVIDENCE / f"retry-{previous + 1}.gif").write_bytes(base64.b64decode(page.evaluate("fixture.gif()")))
    evidence(page, f"retry-{previous + 1}")


def check_abort(page, target):
    previous = len(snapshot(page)["writes"])
    label, x, y = start_at(page, target)
    # Dispatch native input while the real worker is busy.
    assert len(page.workers) == 1, page.workers
    with page.workers[0].expect_event("close"):
        page.mouse.click(x, y)
    check_idle(page)
    state = snapshot(page)
    trusted, phase, fraction = state["click"][:3]
    assert trusted and (phase == target if target != "half" else phase.startswith("索引化 ") and .5 < fraction < 1), state
    assert state["dialogs"] == previous and len(state["writes"]) == previous, state
    assert state["messages"][-1] == "渲染已中止", state
    page.wait_for_timeout(100)
    assert snapshot(page) == state, "late update or save after cancellation"
    elapsed = round(state["cancelMs"], 2)
    evidence(page, "abort-" + ("palette" if target != "half" else "half"))
    export_success(page, previous)
    print(f"PASS {label} -> trusted click at {phase} -> canceled in {elapsed}ms from the trusted click to idle, worker closed, buffers transferred, retry saved")


def check_error(page, runtime=False):
    previous = len(snapshot(page)["writes"])
    # Fail just the dedicated worker script request, then retry the same open modal.
    worker_script = re.compile(r"/assets/gifEncode\.worker[^/]*\.js$")

    def fail(route):
        if runtime:
            route.fulfill(content_type="application/javascript", body="self.onmessage = () => { throw new Error('test encoder failure') }")
        else:
            route.abort()
    page.route(worker_script, fail)
    page.evaluate("fixture.open(8)")
    page.get_by_role("button", name="开始渲染").click()
    page.wait_for_function("fixture.snapshot().messages.at(-1)?.includes('渲染失败')")
    check_idle(page)
    assert snapshot(page)["dialogs"] == previous and not page.workers
    page.unroute(worker_script)
    kind = "runtime" if runtime else "load"
    evidence(page, "worker-" + kind + "-error")
    export_success(page, previous)
    print(f"PASS worker {kind} error -> no save, worker closed, retry saved")


def check_write_error(page):
    previous = len(snapshot(page)["writes"])
    dialogs = snapshot(page)["dialogs"]
    page.evaluate("fixture.open(8); fixture.failWrite()")
    page.get_by_role("button", name="开始渲染").click()
    page.wait_for_function("fixture.snapshot().messages.at(-1)?.includes('test write failure')")
    check_idle(page)
    assert snapshot(page)["dialogs"] == dialogs + 1 and len(snapshot(page)["writes"]) == previous
    assert not page.workers
    evidence(page, "write-error")
    # This failed attempt reached the dialog, so compare the retry's dialog count separately.
    page.get_by_role("button", name="开始渲染").click()
    page.wait_for_function("n => fixture.snapshot().writes.length > n", arg=previous)
    page.wait_for_function("!fixture.snapshot().visible")
    state = snapshot(page)
    assert state["dialogs"] == dialogs + 2 and len(state["writes"]) == previous + 1, state
    assert not state["rendering"] and state["idle"] and not page.workers, state
    evidence(page, "write-error-retry")
    print("PASS Wails write error -> worker closed, retry saved")


def check_unmount(page):
    previous = len(snapshot(page)["writes"])
    start_at(page, "构建调色板")
    with page.workers[0].expect_event("close"):
        page.evaluate("fixture.unmount()")
    state = snapshot(page)
    assert not state["rendering"] and state["idle"] and state["dialogs"] == previous, state
    page.evaluate("fixture.mount(); fixture.open(8)")
    export_success(page, previous)
    print("PASS unmount during palette -> worker closed, remount saved")


def main():
    with tempfile.TemporaryDirectory() as out:
        subprocess.run(["node", "--input-type=module", "-e", BUILD], check=True, cwd=FRONTEND,
                       env={**os.environ, "GIF_TEST_OUT": out})
        css = next(Path(out).glob("assets/*.css"))
        Path(out, "index.html").write_text(f'<meta charset="utf-8"><link rel="stylesheet" href="/assets/{css.name}">'
                                          '<div id="app"></div><script type="module" src="/fixture.js"></script>')
        with ThreadingHTTPServer(("127.0.0.1", 0), partial(QuietHandler, directory=out)) as server:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            with sync_playwright() as pw:
                browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM"))
                page = browser.new_page()
                page.goto(f"http://127.0.0.1:{server.server_port}")
                page.wait_for_function("!!window.fixture")
                print(f"Chromium {browser.version}")
                check_abort(page, "构建调色板")
                check_abort(page, "half")
                check_error(page)
                check_error(page, runtime=True)
                check_unmount(page)
                check_write_error(page)
                browser.close()
            server.shutdown()


if __name__ == "__main__":
    main()
