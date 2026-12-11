"""Real Chromium + production GIF modal/Canvas/Worker/OPFS; controlled model pixels and save bridge.
Run from frontend: CHROMIUM=... EVIDENCE_DIR=... python3 scripts/check-gif-budget.py.
BUDGET_BASELINE=git-ref instruments that revision's renderer/worker instead; no source checkout changes.
Requires Playwright, Pillow and psutil. RSS samples are separate from observed application RGBA.
"""
import base64
import json
import os
import subprocess
import tempfile
import threading
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import psutil
from PIL import Image, ImageSequence
from playwright.sync_api import sync_playwright, expect

FRONTEND = Path(__file__).resolve().parents[1]
EVIDENCE = Path(os.environ.get('EVIDENCE_DIR', FRONTEND.parent / 'evidence' / 'budget'))
EVIDENCE.mkdir(parents=True, exist_ok=True)
BUDGET = 128 * 1024 * 1024
BASELINE = os.getenv('BUDGET_BASELINE', '')
CASES = os.getenv('BUDGET_CASES', 'all')
BUILD = r"""
import fs from 'node:fs'; import {execFileSync} from 'node:child_process';
import {build} from 'vite'; import vue from '@vitejs/plugin-vue';
const observer=fs.readFileSync('scripts/gif-budget-observer.js','utf8');
const baseline=process.env.BUDGET_BASELINE;
function replace(code, from, to) {if(!code.includes(from))throw new Error('Probe anchor missing: '+from); return code.replace(from,to)}
const probe={name:'rgba-observer',enforce:'pre',
load(id){if(baseline && /\/gif(Render|Encode.worker)\.ts$/.test(id))return execFileSync('git',['show',`${baseline}:frontend/src/utils/${id.split('/').at(-1)}`],{encoding:'utf8'})},
transform(code,id){
if(id.endsWith('/gifCapture.ts')) {
code=replace(code,'    read(source: HTMLCanvasElement, pixels: Uint8ClampedArray): Uint8ClampedArray {',`    read(source: HTMLCanvasElement, pixels: Uint8ClampedArray): Uint8ClampedArray { globalThis.__gifBudget.record(pixels,'capture'); globalThis.__gifBudget.captureCanvas(source); globalThis.__gifBudget.gpu(width*height*8); globalThis.__gifBudget.sample('readback'); if(globalThis.__gifBudget.options.failCaptureAt===++globalThis.__gifCaptures) {globalThis.__gifBudget.options.failCaptureAt=0; throw new Error('injected capture failure')};`);
code=replace(code,'      disposed = true',`      disposed = true; globalThis.__gifBudget.gpu(0)`);
code='globalThis.__gifCaptures=0;\n'+code;
}
if(id.endsWith('/gifFrameStore.ts')) {
code=replace(code,'  const frameBytes = pixels.length',`  globalThis.__gifBudget?.readStart(); const frameBytes = pixels.length`);
code=replace(code,'  return pixels',`  globalThis.__gifBudget?.readEnd(pixels); return pixels`);
}
if(id.endsWith('/gifEncode.worker.ts')) {
code=observer+'\n'+code;
if(baseline) {
code=replace(code,'  const merged = new Uint8ClampedArray(totalLen)',`  const merged = new Uint8ClampedArray(totalLen); globalThis.__gifBudget.record(merged,'palette'); globalThis.__gifBudget.sample('palette')`);
code=replace(code,'  const { frameData,',`  data.frameData.forEach(p=>globalThis.__gifBudget.record(p,'worker')); globalThis.__gifBudget.sample('gate-worker-accepted');\n  const { frameData,`);
} else {
code=replace(code,'  const merged = new Uint8ClampedArray(indices.length * frameBytes)',`  const merged = new Uint8ClampedArray(indices.length * frameBytes); globalThis.__gifBudget.record(merged,'palette'); globalThis.__gifBudget.sample('palette')`);
code=replace(code,"    if (!request) throw new Error('GIF 编码尚未初始化')",`    if(data.type==='encode' && data.scratch) {globalThis.__gifBudget.record(data.scratch,'worker'); globalThis.__gifBudget.sample('scratch')}\n    if (!request) throw new Error('GIF 编码尚未初始化')`);
code=replace(code,'      request = data',`      request = data; globalThis.__gifFrameBytes=data.width*data.height*4; globalThis.__gifReadDelay=data.__readDelay??0; globalThis.__gifFailRead=data.__failRead; globalThis.__gifBudget.accepted(data.source); if(data.__receiveDelay) await new Promise(r=>setTimeout(r,data.__receiveDelay))`);
code=replace(code,'      writeGifFrame(access!, data.index, data.pixels)',`      try { globalThis.__gifBudget.writeStart(data.pixels); if(data.__writeDelay) await new Promise(r=>setTimeout(r,data.__writeDelay)); if(data.__failStoreWrite) throw new DOMException('injected quota failure','QuotaExceededError'); globalThis.__gifBudget.ioStart(); writeGifFrame(access!, data.index, data.pixels); if(data.__abortWrite) throw new Error('injected stream failure') } finally {globalThis.__gifBudget.writeEnd()}`);
code=replace(code,'        return readGifFrame(access!, index, pixels)',`        const frame=readGifFrame(access!, index, pixels); if(globalThis.__gifReadDelay) await new Promise(r=>setTimeout(r,globalThis.__gifReadDelay)); if(globalThis.__gifFailRead) {globalThis.__gifFailRead=false; throw new Error('injected read failure')}; return frame`);

}
}
return code;
}};
await build({configFile:false,logLevel:'error',plugins:[vue(),probe,{
name:'desktop-bindings',resolveId(id){if(id.endsWith('/wailsjs/go/main/App'))return 'virtual:desktop'},
load(id){if(id==='virtual:desktop')return `export const SaveGifFileDialog=(...a)=>window.go.main.App.SaveGifFileDialog(...a); export const WriteBase64File=(...a)=>window.go.main.App.WriteBase64File(...a); export let ReadModelJsonFile,PickLive2DModel,GetFileModifyTime,ListMotionAndExpressionFiles,SaveModelJsonFile,SaveModelJsonFileDialog,ListComposerFiles,ReadComposerFile;`}
}],worker:{plugins:[probe]},build:{outDir:process.env.GIF_TEST_OUT,emptyOutDir:false,rollupOptions:{input:'scripts/gif-modal-fixture.js',output:{entryFileNames:'fixture.js'}}}})
"""
OBSERVER = (FRONTEND / 'scripts/gif-budget-observer.js').read_text()
# Inject delays/faults only into the test message; production protocol and algorithms remain unchanged.
MESSAGE_OPTIONS = """
const send = Worker.prototype.postMessage;
Worker.prototype.postMessage = function(message, transfer) {
  message.__writeDelay=__gifBudget.options.writeDelayMs; message.__failStoreWrite=__gifBudget.options.failStoreWrite; message.__abortWrite=__gifBudget.options.abortWrite;
  message.__receiveDelay = __gifBudget.options.receiveDelayMs;
  message.__readDelay = __gifBudget.options.readDelayMs;
  message.__failRead = __gifBudget.options.failRead;
  return send.call(this, message, transfer);
}
"""
class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *_): pass


def databases(page):
    return page.evaluate("async()=> {const names=[]; for await(const [name] of await navigator.storage.getDirectory())if(name.startsWith('l2dw-gif-'))names.push(name); return names}")


def configure(page, frames=120, width=1920, height=1080, pattern='dynamic', phase='', **options):
    page.evaluate("o=>{Object.assign(__gifBudget.options,o.options); fixture.open(o.frames,o.phase,{width:o.width,height:o.height,pattern:o.pattern})}", dict(frames=frames,width=width,height=height,pattern=pattern,phase=phase,options=options))


def idle(page):
    page.wait_for_function('!fixture.snapshot().rendering && fixture.snapshot().idle')
    if page.evaluate('fixture.snapshot().visible'): expect(page.get_by_role('button',name='开始渲染')).to_be_enabled()
    assert page.evaluate('fixture.snapshot().playhead') == 1
    assert not page.workers
    assert databases(page) == []


def decode(data, width, height, samples, pattern):
    import io
    gif=Image.open(io.BytesIO(data)); assert gif.size == (width,height)
    colors=[]; duration=0
    for frame in ImageSequence.Iterator(gif):
        rgb=frame.convert('RGB'); color=rgb.getpixel((0,0))
        expected=(0,255,0) if pattern=='dynamic' and len(colors)%2 else (255,0,0)
        if pattern=='swatches':
            for tile in range(64):
                c=(tile+len(colors))%64
                assert rgb.getpixel((int((tile%8+.5)*width/8),int((tile//8+.5)*height/8)))==(c%4*85,c//4%4*85,c//16*85)
        else: assert color==expected,(len(colors),color,expected)
        assert rgb.getpixel((width-1,0))==(0,0,255)
        assert rgb.getpixel((0,height-1))==(0,255,0)
        duration+=frame.info['duration']; colors.append(color)
    assert len(colors)==(samples if pattern in ('dynamic','swatches') else 1)
    assert duration==round(samples*100/60)*10,(duration,samples)
    return dict(decodedFrames=len(colors),durationMs=duration,size=[width,height],colors='64 exact RGB swatches per frame' if pattern=='swatches' else 'red/green ordered, fixed blue/green markers')


def success(page, name, width, height, frames, pattern):
    previous=page.evaluate('fixture.snapshot().writes.length')
    page.get_by_role('button',name='开始渲染').click()
    page.wait_for_function('n=>fixture.snapshot().writes.length>n || (!fixture.snapshot().rendering && fixture.snapshot().messages.at(-1)?.includes("失败"))',arg=previous,timeout=240000)
    assert page.evaluate('fixture.snapshot().writes.length')==previous+1,page.evaluate('fixture.snapshot()')
    page.wait_for_function('!fixture.snapshot().visible'); idle(page)
    assert page.evaluate('fixture.applied()')==list(range(frames)), 'model frames driven twice/out of order'
    data=base64.b64decode(page.evaluate('fixture.gif()')); (EVIDENCE/(name+'.gif')).write_bytes(data)
    result=decode(data,width,height,frames,pattern)
    observed=page.evaluate('__gifBudget.state')
    if not BASELINE: assert observed['peaks']['total'] <= BUDGET, observed
    assert observed['maxPendingWrites']<=1, observed
    return dict(**result,gifBytes=len(data),observed=observed)


def abort_case(page, gate, options):
    configure(page, **options)
    before=page.evaluate('({dialogs:fixture.snapshot().dialogs,writes:fixture.snapshot().writes.length})')
    with page.expect_console_message(predicate=lambda m:(m.text.startswith('gif-check ') if gate=='gate-encode-half' else m.text.startswith('budget-gate ') and json.loads(m.text[12:])['stage']==gate),timeout=120000):
        page.get_by_role('button',name='开始渲染').click()
    held=page.evaluate('__gifBudget.sample("before-cancel")')
    if gate=='gate-worker-accepted': assert held['worker']>0 and held['sourceReserve']>=held['worker'],held
    if gate=='gate-write': assert len(page.evaluate('fixture.applied()'))==1,'producer ran ahead of consumer'
    page.get_by_role('button',name='中止',exact=True).click()
    idle(page)
    after=page.evaluate('fixture.snapshot()')
    if gate=='gate-encode-half': assert after['click'][1].startswith('索引化 ') and .5<after['click'][2]<1,after
    assert after['click'][0] and after['dialogs']==before['dialogs'] and len(after['writes'])==before['writes'],after
    page.wait_for_timeout(100)
    assert page.evaluate('fixture.snapshot()')==after,'late save/update after cancellation'
    assert page.evaluate('__gifBudget.state.peaks.total')<=BUDGET
    configure(page,frames=120,width=320,height=180,pattern='dynamic',writeDelayMs=0,receiveDelayMs=0,readDelayMs=0)
    result=success(page,'retry-'+gate,320,180,120,'dynamic')
    return dict(cancelMs=after['cancelMs'],trusted=after['click'][0],retry=result['decodedFrames'],heldBeforeCancel=held)


def main():
    results=[]
    with tempfile.TemporaryDirectory() as out:
        subprocess.run(['node','--input-type=module','-e',BUILD],cwd=FRONTEND,env={**os.environ,'GIF_TEST_OUT':out},check=True)
        css=next(Path(out).glob('assets/*.css')); Path(out,'index.html').write_text(f'<meta charset="utf-8"><link rel="stylesheet" href="/assets/{css.name}"><div id="app"></div><script type="module" src="/fixture.js"></script>')
        with ThreadingHTTPServer(('127.0.0.1',0),partial(Quiet,directory=out)) as server:
            threading.Thread(target=server.serve_forever,daemon=True).start()
            with sync_playwright() as pw:
                context=pw.chromium.launch_persistent_context(str(Path(out)/'profile'),executable_path=os.getenv('CHROMIUM'),args=['--enable-unsafe-swiftshader'])
                browser=context.browser
                for initial in context.pages: initial.close()
                rss=[]; stop=threading.Event()
                def measure():
                    while not stop.is_set():
                        row=dict(renderer=0,gpu=0,sumRSS=0)
                        for process in psutil.Process().children(recursive=True):
                            try:
                                cmd=' '.join(process.cmdline())
                                if 'chrom' not in cmd: continue
                                value=process.memory_info().rss;row['sumRSS']+=value
                                if '--type=renderer' in cmd:row['renderer']=max(row['renderer'],value)
                                if '--type=gpu-process' in cmd:row['gpu']=max(row['gpu'],value)
                            except psutil.Error:pass
                        rss.append(row);stop.wait(.02)
                sampler=threading.Thread(target=measure,daemon=True);sampler.start()
                def page_for():
                    page=context.new_page();page.add_init_script(OBSERVER+'\n'+MESSAGE_OPTIONS)
                    page.goto(f'http://127.0.0.1:{server.server_port}');page.wait_for_function('!!window.fixture')
                    if os.getenv('GIF_TEST_QUOTA_BYTES'):
                        context.new_cdp_session(page).send('Storage.overrideQuotaForOrigin',dict(origin=f'http://127.0.0.1:{server.server_port}',quotaSize=int(os.environ['GIF_TEST_QUOTA_BYTES'])))
                    return page
                cases=[(320,180,n,p) for n in (120,480) for p in ('static','dynamic')]
                cases += [(1920,1080,n,p) for n in (120,480) for p in ('static','dynamic')] if not BASELINE else [(1920,1080,120,p) for p in ('static','dynamic')]
                if CASES=='negative': cases=[]
                if CASES=='smoke': cases=[(1920,1080,120,'dynamic')]
                if CASES=='colors': cases=[(1920,1080,120,'swatches')]
                for w,h,n,pattern in cases:
                    page=page_for();configure(page,n,w,h,pattern)
                    rss.clear();start=time.monotonic(); name=f'{w}x{h}-{n}-{pattern}'
                    result=success(page,name,w,h,n,pattern)
                    result.update(storage=page.evaluate('navigator.storage.estimate()'),quotaOverride=os.getenv('GIF_TEST_QUOTA_BYTES'),name=name,seconds=round(time.monotonic()-start,3),sampledPeakRSS={k:max((r[k] for r in rss),default=0) for k in ('renderer','gpu','sumRSS')})
                    results.append(result);print('PASS',name,result['observed']['peaks'],result['seconds'],flush=True)
                    (EVIDENCE/'results.json').write_text(json.dumps(dict(chromium=browser.version,baseline=BASELINE,results=results),indent=2));page.close()
                if not BASELINE and CASES in ('all','negative'):
                    for gate,options in [('gate-write',dict(writeDelayMs=2000)),('gate-worker-accepted',dict(receiveDelayMs=2000,width=320,height=180,frames=120)),('gate-read',dict(readDelayMs=2000)),('gate-encode-half',dict(readDelayMs=15,phase='half'))]:
                        page=page_for();result=abort_case(page,gate,options);results.append(dict(name='abort-'+gate,**result));print('PASS abort',gate,result,flush=True);page.close()
                    for kind,opts in [('quota',dict(failStoreWrite=True)),('transaction',dict(abortWrite=True)),('read',dict(failRead=True)),('capture',dict(failCaptureAt=5))]:
                        page=page_for();configure(page,**opts);page.get_by_role('button',name='开始渲染').click()
                        page.wait_for_function('fixture.snapshot().messages.at(-1)?.includes("失败")',timeout=120000);idle(page)
                        assert page.evaluate('fixture.snapshot().dialogs')==0
                        configure(page,frames=120,width=320,height=180,pattern='dynamic',failRead=False)
                        success(page,'retry-error-'+kind,320,180,120,'dynamic');results.append(dict(name='error-'+kind,retry=True));print('PASS error',kind,flush=True);page.close()
                    # Full exports with deliberately slow storage writes and worker reads.
                    page=page_for();configure(page,writeDelayMs=5,readDelayMs=5)
                    result=success(page,'slow-consumers',1920,1080,120,'dynamic');results.append(dict(name='slow-consumers',**result));print('PASS slow consumers',result['observed']['peaks'],flush=True);page.close()
                stop.set();sampler.join();context.close()
            server.shutdown()
    (EVIDENCE/'results.json').write_text(json.dumps(dict(chromium=browser.version,baseline=BASELINE,results=results),indent=2))

if __name__=='__main__': main()
