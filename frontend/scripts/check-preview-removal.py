"""Run with frontend dependencies, Wails bindings, Python Playwright and Chromium.
Builds the real preview into a temporary directory. Only the Cubism factory
and Wails host are replaced. Set CHROMIUM to select an installed browser.
--baseline checks the issue reproducer before the fix.
"""
import argparse
import importlib.util
import json
import os
import subprocess
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("document_test", HERE / "check-preview-project.py")
document = importlib.util.module_from_spec(spec)
spec.loader.exec_module(document)

BUILD = """
import { build } from 'vite'
await build({
  logLevel: 'warn', build: { outDir: process.argv[1], emptyOutDir: true },
  plugins: [{ name: 'synthetic-cubism', enforce: 'pre', transform(code, id) {
    if (id.endsWith('/src/main.ts')) return `import { Live2DModel as TestModel } from 'pixi-live2d-display-webgal'
      TestModel.from = window.testLoadModel;
      ${code}`
  }}]
})
"""

FIXTURE = """
window.testLoadModel = async url => {
  const model = new PIXI.Sprite(PIXI.Texture.WHITE)
  model.internalModel = {
    focusController: {focus() {}}, setBlinkParam() {},
    motionManager: {startMotion(group) {testIO.motionCalls.push([url, group])}}
  }
  if (testIO.pauseNext && --testIO.pauseNext === 0) {
    testIO.pauseNext = false
    testIO.pending = model
    await new Promise(resolve => {testIO.release = resolve})
  }
  return model
}
testIO.motionCalls = []
const backend = window.go.main.App
backend.PickLive2DModelsOrWmdl = () => [testIO.pick]
backend.ReadWmdlFile = backend.ReadModelJsonFile = path => testFiles[path]
testIO.savePath = testIO.openPath = '/project/removal.w2proj'
for (const name of ['A', 'B']) {
  const descriptor = name + '.model3.json'
  testFiles['/project/' + descriptor] = '{"Version":3}'
  testFiles['/project/' + name + '.wmdl'] = JSON.stringify({
    name, modelRelativePath: descriptor, live2dBounds: [0,0,0,0],
    figureTemplate: '', transformTemplate: '',
    subModels: name === 'A' ? [{modelRelativePath:descriptor}, {modelRelativePath:descriptor}] : []
  })
}
"""

def test_removal(page, baseline=False):
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.set_default_timeout(8000)
    page.add_init_script(document.BRIDGE + FIXTURE)
    page.route("**/*", document.serve)
    page.goto("https://preview.test/")
    page.wait_for_function("window.__l2dwDebugPreview?.app")
    page.evaluate("""window.rt = window.__l2dwDebugPreview
        window.s = rt.previewStore
        testIO.pick = '/project/B.wmdl'""")
    page.get_by_role("button", name="加载模型", exact=True).first.click()
    page.wait_for_function("s.selectedModel?.name === 'B' && rt.live2dModels.size === 1")
    survivor = page.evaluate("""() => {
      const b = s.selectedId
      s.setFilterState(b, {l2dwAlphaFilter: 0.75})
      s.setFocusState(b, {enabled:true, x:0.5})
      s.setBlinkState(b, {enabled:true, blinkInterval:1975})
      const kept = s.addFigureGroup('kept')
      s.toggleFigureGroupTarget(kept.id, b)
      s.addFigureGroup('empty after removal')
      testIO.pick = '/project/A.wmdl'
      return b
    }""")

    counts = []
    for cycle in range(1, 51):
        figure = page.evaluate("""async () => {
          await s.addFromPicker()
          return s.models.at(-1).id
        }""")
        page.wait_for_function("id => s.selectedId === id", arg=figure)
        page.evaluate("""async id => {
          s.setFilterState(id, {l2dwAlphaFilter:0.25})
          s.setFocusState(id, {enabled:true})
          s.setBlinkState(id, {enabled:true})
          s.setMotionSearch('pose')
          s.setExpressionSearch('smile')
          for (const group of s.figureGroups) s.toggleFigureGroupTarget(group.id, id)
          window.removingWrapper = rt.modelWrappers.get(id)
          window.removingModels = rt.wmdlSubModels.get(id).subModelIds.map(subId => rt.live2dModels.get(subId))
        }""", figure)
        page.locator(".model-row--figure").filter(has_text="A").get_by_role("button", name="移除", exact=True).click()
        page.wait_for_function("id => !rt.modelWrappers.has(id)", arg=figure)
        assert page.evaluate("removingWrapper.destroyed && removingModels.length === 3 && removingModels.every(m => m.destroyed)")
        if not baseline:
            assert page.evaluate("[rt.live2dModels.size, rt.modelWrappers.size, rt.wmdlSubModels.size]") == [1, 1, 1]
            assert page.evaluate("""id => ![s.figureFilterStates, s.figureFocusStates, s.figureBlinkStates,
              s.motionSearchMap, s.expressionSearchMap].some(states => id in states) &&
              s.figureGroups.every(group => !group.targetIds.includes(id))""", figure)
        if cycle in (1, 10, 50):
            counts.append(page.evaluate("rt.live2dModels.size - 1"))

    await_motion = """async id => {
      testIO.motionCalls = []
      await s.playMotion(id, 'still-alive', 0, 'Still Alive')
      return testIO.motionCalls
    }"""
    assert page.evaluate(await_motion, survivor) == [["/abs_files//project/B.model3.json", "still-alive"]]
    page.keyboard.press("Control+s")
    page.wait_for_function("testFiles[testIO.savePath]")
    data = json.loads(page.evaluate("testFiles[testIO.savePath]"))
    group_targets = [g["targetIds"] for g in data["figureGroups"]]
    state_keys = {key: list(data[key]) for key in ("filters", "focus", "blink")}
    print("Removed submodels remaining after 1/10/50 cycles:", counts)
    print("Saved filter/focus/blink key counts:", [len(ids) for ids in state_keys.values()],
          "group sizes:", [len(ids) for ids in group_targets], flush=True)
    if baseline:
        assert counts == [3, 30, 150]
        assert [len(ids) for ids in state_keys.values()] == [51, 51, 51]
        assert [len(ids) for ids in group_targets] == [51, 50]
        print("PASS baseline reproduces destroyed model references and stale saved state")
        return
    assert counts == [0, 0, 0]
    assert page.evaluate("[rt.modelWrappers.size, rt.wmdlSubModels.size]") == [1, 1]
    assert all(ids == [survivor] for ids in state_keys.values())
    assert group_targets == [[survivor], []]
    assert page.evaluate("[Object.keys(s.motionSearchMap).length, Object.keys(s.expressionSearchMap).length]") == [0, 0]
    assert [entry["id"] for entry in data["models"]] == [survivor]

    def reopen():
        page.locator(".model-list__header--secondary button").first.click()
        panel = page.locator(".project-modal")
        panel.get_by_role("button", name="选择要加载的项目…").click()
        panel.get_by_role("button", name="确认加载并覆盖").click()
        expect(panel).not_to_be_visible()
        page.wait_for_function("id => s.selectedId === id && rt.live2dModels.size === 1", arg=survivor)

    def assert_survivor_renders():
        rendering = page.evaluate("""id => {
          const model = rt.live2dModels.values().next().value
          const wrapper = rt.modelWrappers.get(id)
          const app = rt.app
          app.renderer.render(app.stage)
          const bounds = model.getBounds()
          const x = Math.round(bounds.x + bounds.width / 2)
          const y = Math.round(bounds.y + bounds.height / 2)
          const sample = () => {
            const canvas = app.renderer.extract.canvas()
            return [...canvas.getContext('2d').getImageData(x, y, 1, 1).data]
          }
          const visible = sample()
          wrapper.visible = false
          app.renderer.render(app.stage)
          const hidden = sample()
          wrapper.visible = true
          app.renderer.render(app.stage)
          return {destroyed: model.destroyed || wrapper.destroyed, valid: model.texture.baseTexture.valid,
            visible, hidden, bounds: {x, y, width: bounds.width, height: bounds.height}}
        }""", survivor)
        assert not rendering['destroyed'] and rendering['valid'], rendering
        assert rendering['visible'] != rendering['hidden'], rendering
        print("PASS B renders with shared texture:", rendering, flush=True)

    assert_survivor_renders()
    reopen()
    assert_survivor_renders()
    assert page.evaluate("""id => [s.figureFilterStates, s.figureFocusStates, s.figureBlinkStates]
      .every(states => JSON.stringify(Object.keys(states)) === JSON.stringify([id]))""", survivor)
    assert page.evaluate("""id => [s.getFilterState(id).l2dwAlphaFilter, s.getFocusState(id).x,
        s.getBlinkState(id).blinkInterval, ...s.figureGroups.map(g => g.targetIds)]""", survivor) == [
            0.75, 0.5, 1975, [survivor], []]
    assert len(page.evaluate(await_motion, survivor)) == 1

    # Delete A while each factory position awaits; completed children and
    # the late result must be released without changing B.
    for waiting_model in (1, 2, 3):
        page.evaluate("n => { testIO.release = null; testIO.pauseNext = n }", waiting_model)
        page.get_by_role("button", name="加载模型", exact=True).first.click()
        page.wait_for_function("!!testIO.release")
        assert page.evaluate("rt.live2dModels.size") == waiting_model
        page.locator(".model-row--figure").filter(has_text="A").get_by_role("button", name="移除", exact=True).click()
        page.wait_for_function("s.models.length === 1 && rt.wmdlSubModels.size === 1")
        page.evaluate("testIO.release()")
        page.wait_for_function("testIO.pending.destroyed")
        assert page.evaluate("[rt.live2dModels.size, s.selectedId]") == [1, survivor]
    print("PASS deletion during submodel loads 1/2/3")

    # Reload B's config, reopen its saved project (same figure ID) while the
    # old Stage awaits Cubism, then let the old stage's request complete.
    page.evaluate("testIO.release = null; testIO.pauseNext = true")
    row = page.locator(".model-row--figure").filter(has_text="B")
    row.hover()
    row.get_by_role("button", name="重载模型配置").click()
    page.wait_for_function("!!testIO.release")
    reopen()
    page.evaluate("testIO.release()")
    page.wait_for_function("testIO.pending.destroyed")
    assert page.evaluate("[rt.modelWrappers.size, rt.wmdlSubModels.size, rt.live2dModels.size]") == [1, 1, 1]
    assert len(page.evaluate(await_motion, survivor)) == 1
    assert_survivor_renders()
    assert not errors, errors
    print("PASS survivor state, motion, empty group, delete during load and same-ID project replacement")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--baseline", action="store_true")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="l2dw-removal-") as out:
        document.DIST = Path(out)
        subprocess.run(["node", "--input-type=module", "-e", BUILD, out], cwd=HERE.parent, check=True)
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM"), args=["--enable-unsafe-swiftshader"])
            try:
                print("Browser:", browser.version, flush=True)
                test_removal(browser.new_page(viewport={"width":1440, "height":900}), args.baseline)
            finally:
                browser.close()
