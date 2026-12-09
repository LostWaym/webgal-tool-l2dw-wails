"""Run after npm run build with Python Playwright and Chromium (CHROMIUM optional).
Serves the built preview UI, synthetic assets and an isolated Wails bridge in memory.
"""
import base64
import json
import mimetypes
import os
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import expect, sync_playwright

DIST = Path(__file__).resolve().parents[1] / "dist"
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=")
BRIDGE = """
window.testFiles = {}
window.testIO = {savePath: '', openPath: '', writes: [], pickCount: 0, closes: 0}
const io = window.testIO
const events = new Map()
window.runtime = new Proxy({
  EventsOnMultiple(name, cb) {events.set(name, cb); return () => events.delete(name)}
}, {get: (obj, key) => obj[key] ?? (() => {})})
io.close = () => events.get('preview:request-close')()
window.go = {main: {App: new Proxy({
  AppMode: () => 'main',
  GetAppTheme: () => 'dark',
  RegisterPreviewCloseGuard: () => { io.registered = true },
  ConfirmPreviewClose: () => { io.closes++ },
  SavePreviewProjectFileDialog: () => { io.pickCount++; return io.savePath },
  PickPreviewProjectFile: () => io.openPath,
  async PickImageFiles() {
    if (io.pauseImage) await new Promise(resolve => { io.releaseImage = resolve })
    return ['/project/pixel.png']
  },
  MissingPreviewProjectFiles: paths => paths.filter(p => !testFiles[p] && !p.endsWith('pixel.png')),
  async ReadTextFile(path) {
    if (path.endsWith('.wmdl')) io.modelReads = (io.modelReads || 0) + 1
    if (io.pauseModel && path.endsWith('.wmdl')) await new Promise(resolve => { io.releaseModel = resolve })
    return testFiles[path]
  },
  async SavePreviewProjectFile(path, text) {
    io.writes.push(path)
    if (io.pause) await new Promise(resolve => { io.release = resolve })
    if (io.fail) throw new Error('injected: replace failed')
    testFiles[path] = text
  },
}, {get: (obj, key) => async (...args) => obj[key] ? obj[key](...args) : null})}}
window.Live2D = {}
window.AMotion = class {}
window.Live2DMotion = class {}
window.PhysicsHair = {Src: {}}
window.Live2DCubismCore = {Memory: {initializeAmountOfMemory() {}}}
"""


def serve(route):
    path = urlparse(route.request.url).path
    if path.startswith("/lib/"):
        route.fulfill(content_type="application/javascript", body="")
    elif path.startswith("/abs_files/") and path.endswith("pixel.png"):
        route.fulfill(content_type="image/png", body=PNG)
    elif path == "/" or path.startswith("/assets/"):
        file = DIST / ("index.html" if path == "/" else path[1:])
        route.fulfill(path=file, content_type=mimetypes.guess_type(file)[0])
    else:
        route.abort()


def test_document(page):
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.on("dialog", lambda dialog: dialog.accept())
    page.set_default_timeout(6500)
    page.route("**/*", serve)
    page.add_init_script(BRIDGE)
    page.goto("https://preview.test/")
    button = lambda label: page.get_by_role("button", name=label, exact=True)
    evaluate = page.evaluate
    wait = page.wait_for_function
    project = page.locator(".model-list__header--secondary button").first
    panel = page.locator(".project-modal")
    unsaved = page.get_by_role("dialog", name="是否保存当前项目的修改？")
    click_panel = lambda name: panel.get_by_role("button", name=name, exact=True).click()
    choice = lambda name: unsaved.get_by_role("button", name=name, exact=True).click()
    shortcut = lambda: page.keyboard.press("Control+s")

    try:
        expect(project).to_have_text("项目")
    except AssertionError:
        print("Bootstrap errors:", errors)
        raise
    wait("testIO.registered")
    expect(page.locator(".stage canvas")).to_be_visible()
    page.get_by_text("*主场景*", exact=True).click()
    expect(project).to_have_text("项目")
    button("变换").click()
    x = page.locator(".number-input").first
    x.fill("8.75")
    expect(project).to_have_text("项目 *")
    x.fill("0")
    expect(project).to_have_text("项目")
    x.fill("8.75")
    shortcut()
    wait("testIO.pickCount === 1")
    assert evaluate("testIO.writes") == []
    expect(project).to_have_text("项目 *")
    evaluate("testIO.savePath = '/project/A'")
    shortcut()
    wait("testFiles['/project/A.w2proj']")
    expect(project).to_have_text("项目")
    data = json.loads(evaluate("testFiles['/project/A.w2proj']"))
    assert data["stage"]["state"]["x"] == 8.75
    print("PASS selection, edit/revert, Ctrl+S from focused input, cancelled/first Save As")

    # A synthetic existing project stores higher precision than the numeric fields display.
    def transform(x, y):
        return {"x": x, "y": y, "rotation": y, "scale": {"x": 1.123456789, "y": 0.987654321}}

    bg = transform(-56.1234567890123, 2.3456789012345)
    stage = transform(14.567890123456, -8.1234567890123)
    sprite = transform(0.987654321012345, -7.6543210987654)
    data["background"].update(path="pixel.png", state=bg)
    data["stage"]["state"] = stage
    data["models"] = [{"id": "sprite", "name": "pixel", "kind": "image", "source": "pixel.png",
                       "playing": {"motion": None, "expression": None}, "state": sprite,
                       "subModels": [], "visible": True}]
    page.evaluate("(data) => testFiles['/project/B.w2proj'] = JSON.stringify(data)", data)
    project.click()
    evaluate("testIO.openPath = '/project/B.w2proj'")
    click_panel("选择要加载的项目…")
    click_panel("确认加载并覆盖")
    expect(panel).not_to_be_visible()
    expect(button("隐藏模型")).to_be_visible()
    expect(project).to_have_text("项目")

    # Mutate while the write is awaiting acknowledgement.
    button("隐藏模型").click()
    evaluate("testIO.pause = true")
    shortcut()
    wait("!!testIO.release")
    button("显示模型").click()
    shortcut()
    evaluate("testIO.pause = false; testIO.release()")
    expect(project).to_have_text("项目 *")
    first_write = json.loads(evaluate("testFiles['/project/B.w2proj']"))
    assert len(evaluate("testIO.writes")) == 2 and first_write["models"][0]["visible"] is False
    shortcut()
    expect(project).to_have_text("项目")
    project.click()
    evaluate("testIO.savePath = '/copies/C.w2proj'")
    click_panel("项目另存为…")
    expect(panel.locator(".path").first).to_have_text("/copies/C.w2proj")
    c = json.loads(evaluate("testFiles['/copies/C.w2proj']"))
    assert c["background"]["path"] == c["models"][0]["source"] == "../project/pixel.png"
    assert [c["background"]["state"], c["stage"]["state"], c["models"][0]["state"]] == [bg, stage, sprite]
    evaluate("testIO.openPath = '/copies/C.w2proj'")
    click_panel("选择要加载的项目…")
    click_panel("确认加载并覆盖")
    expect(panel).not_to_be_visible()
    project.click()
    click_panel("保存项目 (Ctrl+S)")
    assert json.loads(evaluate("testFiles['/copies/C.w2proj']")) == c
    assert evaluate("testIO.pickCount") == 3
    print("PASS opened-path saves, overlapping writes, Save As path rebasing, reopen and resave decimals")
    print("Round-trip x:", [bg["x"], stage["x"], sprite["x"]])

    click_panel("取消")
    button("隐藏模型").click()
    project.click()
    evaluate("testIO.openPath = '/project/A.w2proj'")
    click_panel("选择要加载的项目…")
    click_panel("确认加载并覆盖")
    choice("取消")
    expect(panel.locator(".path").first).to_have_text("/copies/C.w2proj · 未保存")
    click_panel("确认加载并覆盖")
    evaluate("testIO.fail = true")
    choice("保存")
    expect(page.get_by_text("保存项目失败：Error: injected: replace failed", exact=True)).to_be_visible()
    expect(panel.locator(".path").first).to_have_text("/copies/C.w2proj · 未保存")
    assert json.loads(evaluate("testFiles['/copies/C.w2proj']")) == c
    evaluate("testIO.savePath = '/other/fail.w2proj'")
    click_panel("项目另存为…")
    expect(panel.locator(".path").first).to_have_text("/copies/C.w2proj · 未保存")
    assert evaluate("testFiles['/other/fail.w2proj']") is None
    evaluate("testIO.savePath = ''; testIO.fail = false")
    click_panel("项目另存为…")
    expect(panel.locator(".path").first).to_have_text("/copies/C.w2proj · 未保存")
    click_panel("确认加载并覆盖")
    choice("放弃修改")
    expect(panel).not_to_be_visible()
    expect(button("隐藏模型")).not_to_be_visible()
    expect(project).to_have_text("项目")
    print("PASS switch cancellation, injected save failure retains bytes and current document, discard")

    # The selected snapshot predates this edit to the very same file.
    groups = page.locator(".model-row--group .model-row__name")
    button("新建立绘组").click()
    expect(groups).to_have_count(1)
    group_name = groups.inner_text()
    project.click()
    evaluate("testIO.openPath = '/project/A.w2proj'")
    click_panel("选择要加载的项目…")
    expect(panel.get_by_role("heading", name="立绘组（0）", exact=True)).to_be_visible()
    click_panel("确认加载并覆盖")
    choice("保存")
    expect(panel).not_to_be_visible()
    expect(project).to_have_text("项目")
    expect(groups).to_have_text([group_name])
    saved_groups = json.loads(evaluate("testFiles['/project/A.w2proj']"))["figureGroups"]
    assert [group["name"] for group in saved_groups] == [group_name]
    button("新建立绘组").click()
    evaluate("testIO.close()")
    choice("取消")
    assert evaluate("testIO.closes") == 0
    evaluate("testIO.close()")
    evaluate("testIO.fail = true")
    choice("保存")
    expect(unsaved).not_to_be_visible()
    expect(project).to_have_text("项目 *")
    assert evaluate("testIO.closes") == 0
    evaluate("testIO.fail = false; testIO.close()")
    choice("保存")
    wait("testIO.closes === 1")
    expect(project).to_have_text("项目")
    print("PASS save to selected project, host close cancel/failure/save")
    # A pending image picker edits the original document while an open is preparing a model.
    data["models"][0].update(kind="live2d", source="empty.wmdl", name="empty")
    page.evaluate("(data) => testFiles['/project/slow.w2proj'] = JSON.stringify(data)", data)
    evaluate("""testFiles['/project/empty.wmdl'] = JSON.stringify({
      name: 'empty', figureTemplate: '', transformTemplate: '', live2dBounds: [0,0,0,0]
    }); testIO.pauseImage = true""")
    page.locator(".model-list__header").get_by_role("button", name="加载图片", exact=True).click()
    wait("!!testIO.releaseImage")
    project.click()
    evaluate("testIO.openPath = '/project/slow.w2proj'; testIO.pauseModel = true")
    click_panel("选择要加载的项目…")
    wait("!!testIO.releaseModel")
    evaluate("testIO.releaseImage(); testIO.pauseImage = false")
    expect(project).to_have_text("项目 *")
    evaluate("testIO.pauseModel = false; testIO.releaseModel()")
    click_panel("确认加载并覆盖")
    choice("取消")
    expect(panel.locator(".path").first).to_have_text("/project/A.w2proj · 未保存")
    expect(page.locator(".model-row--figure")).to_contain_text("pixel")
    assert json.loads(evaluate("testFiles['/project/A.w2proj']"))["models"] == []
    click_panel("确认加载并覆盖")
    choice("放弃修改")
    expect(panel).not_to_be_visible()
    expect(page.locator(".model-row--figure.is-selected")).to_contain_text("empty")
    expect(project).to_have_text("项目")
    assert evaluate("testIO.modelReads") == 1
    print("PASS edit during preflight, cancel preserves current document, discard opens cached selection, one WMDL read")

    # Repeated native close requests wait for an in-flight save, then ask about newer edits.
    button("新建立绘组").click()
    evaluate("testIO.pause = true; testIO.release = null")
    shortcut()
    wait("!!testIO.release")
    evaluate("testIO.close(); testIO.close()")
    button("新建立绘组").click()
    evaluate("testIO.pause = false; testIO.release()")
    choice("放弃修改")
    wait("testIO.closes === 2")
    print("PASS queued host close waits for write and guards newer edits")
    # Save As overwrites an already-previewed destination with the current document.
    expect(project).to_have_text("项目 *")
    group_names = groups.all_text_contents()
    assert len(group_names) == 2
    project.click()
    evaluate("testIO.openPath = testIO.savePath = '/project/B.w2proj'")
    click_panel("选择要加载的项目…")
    expect(panel.get_by_text("pixel · 图片 · pixel.png")).to_be_visible()
    click_panel("项目另存为…")
    expect(panel.locator(".path").first).to_have_text("/project/B.w2proj")
    expect(panel.get_by_role("button", name="确认加载并覆盖")).to_be_disabled()
    click_panel("取消")
    expect(project).to_have_text("项目")
    expect(groups).to_have_text(group_names)
    expect(page.locator(".model-row--figure")).to_contain_text("empty")
    overwritten = json.loads(evaluate("testFiles['/project/B.w2proj']"))
    assert [model["name"] for model in overwritten["models"]] == ["empty"]
    assert [group["name"] for group in overwritten["figureGroups"]] == group_names
    print("PASS Save As invalidates older destination selection and keeps live UI and saved content in sync")
    assert not errors, errors


if __name__ == "__main__":
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv("CHROMIUM"),
                                             args=["--enable-unsafe-swiftshader"])
        try:
            test_document(browser.new_page(viewport={"width": 1440, "height": 900}))
        finally:
            browser.close()
