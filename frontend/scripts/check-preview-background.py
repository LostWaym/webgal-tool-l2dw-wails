"""Run after building: CHROMIUM=/path/to/chromium python scripts/check-preview-background.py.
Uses real Vue/Pixi, synthetic images and the in-memory Wails bridge; EVIDENCE_DIR is optional.
--baseline reproduces the old canvas/file disagreement before applying the fix.
"""
import base64
import argparse
import json
import os
from pathlib import Path
import runpy
from urllib.parse import urlparse

from playwright.sync_api import expect, sync_playwright

project_test = runpy.run_path(str(Path(__file__).with_name("check-preview-project.py")))
RED = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC")
BLUE = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC")
BACKGROUND = "window.__l2dwDebugPreview.specialContainers.get('__bg_container__')?.children[0]?.texture"
EVIDENCE = Path(os.environ["EVIDENCE_DIR"]) if os.getenv("EVIDENCE_DIR") else None


def test_background(page, baseline=False):
    held = {}
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.set_default_timeout(8000)

    def serve(route):
        path = urlparse(route.request.url).path
        if path.endswith(("/slow.png", "/late.png", "/disposed.png", "/failed.png", "/older.png")):
            held[path.split("/")[-1]] = route
        elif path.endswith("/pixel.png"):
            route.fulfill(content_type="image/png", body=BLUE)
        else:
            project_test["serve"](route)

    page.route("**/*", serve)
    page.add_init_script(project_test["BRIDGE"] + """
        window.go.main.App.PickImageFile = () => testIO.bg
        testIO.savePath = testIO.openPath = '/project/scene.w2proj'
        window.delayedImages = new Map()
        const descriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src')
        Object.defineProperty(HTMLImageElement.prototype, 'src', {...descriptor, set(url) {
          if (/\\/(slow|late|disposed|failed|older)\\.png$/.test(url)) delayedImages.set(url.split('/').pop(), this)
          descriptor.set.call(this, url)
        }})
    """)
    page.goto("https://preview.test/")
    rendered = BACKGROUND + "?.baseTexture?.resource?.source?.src"
    page.wait_for_function(rendered)
    default = page.evaluate(rendered)
    page.evaluate("""() => {
      window.backgroundPixel = (isolated = false) => {
        const app = __l2dwDebugPreview.app
        app.renderer.render(app.stage)
        const sprite = __l2dwDebugPreview.specialContainers.get('__bg_container__').children[0]
        const canvas = app.renderer.extract.canvas(isolated ? sprite : undefined)
        return [...canvas.getContext('2d').getImageData(canvas.width / 2 + 50, canvas.height / 2 + 50, 1, 1).data]
      }
    }""")
    # An image load may still have Pixi loader middleware queued after native decoding.
    page.evaluate("""() => {
      window.testLoaders = []
      const load = PIXI.Loader.prototype.load
      PIXI.Loader.prototype.load = function (...args) {
        testLoaders.push(this)
        return load.apply(this, args)
      }
    }""")

    def choose(name):
        page.evaluate("name => testIO.bg = '/project/' + name", name)
        with page.expect_request("**/" + name):
            page.get_by_role("button", name="加载背景", exact=True).click()

    def release(name):
        held.pop(name).fulfill(content_type="image/png", body=RED)
        page.evaluate("""async name => {
          await delayedImages.get(name).decode()
          await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
        }""", name)
        page.wait_for_function("testLoaders.every(loader => !loader.loading)")

    def assert_background(expected, pixel=None, isolated=False):
        actual = page.evaluate(rendered)
        assert actual == expected, (actual, expected)
        if pixel is not None:
            actual_pixel = page.evaluate("backgroundPixel", isolated)
            assert actual_pixel == pixel, (actual_pixel, pixel)

    def snapshot(name):
        if EVIDENCE:
            page.screenshot(path=str(EVIDENCE / (name + ".png")))

    def open_saved(discard=False):
        page.locator(".model-list__header--secondary button").first.click()
        modal = page.locator(".project-modal")
        modal.get_by_role("button", name="选择要加载的项目…").click()
        modal.get_by_role("button", name="确认加载并覆盖").click()
        if discard:
            page.get_by_role("button", name="放弃修改", exact=True).click()
        expect(modal).not_to_be_visible()

    choose("slow.png")
    choose("pixel.png")
    page.wait_for_function(f"{rendered}?.endsWith('/pixel.png')")
    blue = page.evaluate(rendered)
    assert_background(blue, [0, 0, 255, 255])
    page.evaluate("window.currentTexture = " + BACKGROUND)
    release("slow.png")
    if baseline:
        page.wait_for_function(f"{rendered}?.endsWith('/slow.png')")
        assert page.evaluate("backgroundPixel()") == [255, 0, 0, 255]
        snapshot("baseline-red-canvas")
    else:
        assert_background(blue, [0, 0, 255, 255])
        assert page.evaluate("currentTexture === " + BACKGROUND + " && currentTexture.baseTexture.valid")
        snapshot("blue-after-late-red")
    page.keyboard.press("Control+s")
    page.wait_for_function("testFiles[testIO.savePath]")
    assert json.loads(page.evaluate("testFiles[testIO.savePath]"))["background"]["path"] == "pixel.png"
    if EVIDENCE:
        (EVIDENCE / ("baseline-saved.w2proj" if baseline else "saved.w2proj")).write_text(page.evaluate("testFiles[testIO.savePath]"))
    open_saved()
    page.wait_for_function("url => " + rendered + " === url", arg=blue)
    assert_background(blue, [0, 0, 255, 255])
    if baseline:
        snapshot("baseline-blue-reopened")
        assert not errors, errors
        print("REPRODUCED baseline: late red A replaced blue B on canvas; saved path pixel.png and reopened canvas are blue B")
        return
    snapshot("blue-reopened")
    print("PASS slower red A cannot replace blue B; canvas, saved path and reopened project agree")

    # Use the same image as a figure, then switch away from it as a background.
    page.get_by_role("button", name="加载图片", exact=True).first.click()
    page.wait_for_function("__l2dwDebugPreview.previewStore.selectedModel?.kind === 'image'")
    page.evaluate("window.figure = [...__l2dwDebugPreview.modelWrappers.values()][0].children[0]")
    page.wait_for_function("figure.texture.baseTexture.valid")
    choose("late.png")
    page.evaluate("__l2dwDebugPreview.previewStore.setBackground(null)")
    page.wait_for_function("url => " + rendered + " === url", arg=default)
    # The same-URL figure overlaps the viewport sample; render the background alone here.
    default_pixel = page.evaluate("backgroundPixel(true)")
    release("late.png")
    assert_background(default, default_pixel, isolated=True)
    assert page.evaluate("figure.texture.baseTexture.valid")
    print("PASS switching back to default supersedes red A and preserves the same-URL figure texture")
    snapshot("default-after-late-red")
    page.keyboard.press("Control+s")
    page.wait_for_function("JSON.parse(testFiles[testIO.savePath]).background.path === null")
    open_saved()
    page.wait_for_function("url => " + rendered + " === url", arg=default)
    assert_background(default, default_pixel, isolated=True)
    print("PASS default background saves a null path and reopens with the same rendered background pixels")

    # A stale error must leave both the displayed texture and error reporting alone.
    choose("failed.png")
    choose("pixel.png")
    page.wait_for_function("url => " + rendered + " === url", arg=blue)
    page.evaluate("window.currentTexture = " + BACKGROUND)
    held.pop("failed.png").abort()
    page.evaluate("""async () => {
      await delayedImages.get('failed.png').decode().catch(() => {})
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
    }""")
    assert_background(blue, [0, 0, 255, 255])
    assert page.evaluate("currentTexture === " + BACKGROUND + " && currentTexture.baseTexture.valid")
    print("PASS stale failed A leaves current blue B and its texture intact")
    page.keyboard.press("Control+s")
    page.wait_for_function("JSON.parse(testFiles[testIO.savePath]).background.path === 'pixel.png'")

    # Even when the latest choice fails, a still older success is not current.
    choose("older.png")
    choose("failed.png")
    held.pop("failed.png").abort()
    page.evaluate("async () => { await delayedImages.get('failed.png').decode().catch(() => {}); await new Promise(requestAnimationFrame) }")
    release("older.png")
    assert_background(blue, [0, 0, 255, 255])
    assert page.evaluate("currentTexture === " + BACKGROUND + " && currentTexture.baseTexture.valid")
    print("PASS failed latest choice cannot revive an older red success")

    choose("disposed.png")
    old = page.evaluate_handle("__l2dwDebugPreview.app")
    open_saved(discard=True)
    page.wait_for_function("app => app !== __l2dwDebugPreview.app", arg=old)
    page.wait_for_function("url => " + rendered + " === url", arg=blue)
    page.evaluate("window.currentTexture = " + BACKGROUND)
    release("disposed.png")
    assert_background(blue, [0, 0, 255, 255])
    assert page.evaluate("currentTexture === " + BACKGROUND + " && currentTexture.baseTexture.valid")
    snapshot("blue-after-stage-remount")
    assert not errors, errors
    print("PASS completion after a project switch leaves the new stage and its texture intact")


def test_initial_default(page):
    held = []
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.set_default_timeout(8000)

    def serve(route):
        path = urlparse(route.request.url).path
        if path.startswith("/assets/default."):
            held.append(route)
        elif path.endswith("/pixel.png"):
            route.fulfill(content_type="image/png", body=BLUE)
        else:
            project_test["serve"](route)

    page.route("**/*", serve)
    page.add_init_script(project_test["BRIDGE"] + """
      window.go.main.App.PickImageFile = () => '/project/pixel.png'
      window.initialDefault = null
      const descriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src')
      Object.defineProperty(HTMLImageElement.prototype, 'src', {...descriptor, set(url) {
        if (String(url).includes('/assets/default.')) initialDefault = this
        descriptor.set.call(this, url)
      }})
    """)
    page.goto("https://preview.test/", wait_until="domcontentloaded")
    page.wait_for_function("testIO.registered && initialDefault")
    assert len(held) == 1
    page.get_by_role("button", name="加载背景", exact=True).click()
    rendered = BACKGROUND + "?.baseTexture?.resource?.source?.src"
    page.wait_for_function(f"{rendered}?.endsWith('/pixel.png')")
    page.evaluate("window.currentTexture = " + BACKGROUND)
    project_test["serve"](held.pop())
    page.evaluate("""async () => {
      await initialDefault.decode()
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
    }""")
    assert page.evaluate("currentTexture === " + BACKGROUND + " && currentTexture.baseTexture.valid")
    assert page.evaluate(rendered).endswith("/pixel.png")
    assert not errors, errors
    print("PASS delayed initial default cannot replace a newer custom background")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--baseline", action="store_true")
    args = parser.parse_args()
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv("CHROMIUM"),
                                             args=["--enable-unsafe-swiftshader"])
        try:
            print("Browser:", browser.version)
            test_background(browser.new_page(viewport={"width": 1440, "height": 900}), args.baseline)
            if not args.baseline:
                test_initial_default(browser.new_page(viewport={"width": 1440, "height": 900}))
        finally:
            browser.close()
