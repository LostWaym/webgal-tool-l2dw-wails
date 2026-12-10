// From frontend/ after npm ci: node --test scripts/check-gif-timing.mjs
// Requires Python 3 with Pillow (set PYTHON to its executable if needed).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Worker as NodeWorker } from 'node:worker_threads'
import { build } from 'esbuild'

// Run the browser worker in a real Node thread with the same transferable messages.
const mainUrl = new URL('../src/utils/gifRender.ts', import.meta.url)
const workerUrl = new URL('./gifEncode.worker.ts', mainUrl)
const worker = await build({
  entryPoints: [fileURLToPath(workerUrl)], bundle: true, write: false, format: 'iife',
})
const workerScript = `
const { parentPort } = require('node:worker_threads')
globalThis.self = { postMessage: (data, options) => parentPort.postMessage(data, options.transfer) }
${worker.outputFiles[0].text}
parentPort.on('message', data => self.onmessage({ data }))
`
globalThis.Worker = class extends NodeWorker {
  constructor(url) {
    assert.equal(url.href, workerUrl.href)
    super(workerScript, { eval: true })
    this.on('message', data => this.onmessage?.({ data }))
    this.on('error', error => this.onerror?.(error))
    this.on('messageerror', error => this.onmessageerror?.(error))
  }
}

// Keep the real animation sampler and encoder. Only the desktop model APIs
// imported by unused motion-editor store actions are unavailable in Node.
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(mainUrl)],
  bundle: true,
  write: false,
  format: 'esm',
  define: { 'process.env.NODE_ENV': '"production"', 'import.meta.url': JSON.stringify(mainUrl.href) },
  external: ['../../wailsjs/go/main/App'],
  plugins: [{
    name: 'isolate-model-preview',
    setup(build) {
      build.onLoad({ filter: /[/\\]coreAdapter\.ts$/ }, () => ({
        contents: 'export let listParameters, writeParameter',
      }))
      build.onLoad({ filter: /[/\\]wmdlModelEditor\.ts$/ }, () => ({
        contents: 'export let useWmdlModelEditorStore',
      }))
    },
  }],
})
const { renderLanimToGif } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))

const decode = `
import io, json, sys
from PIL import Image, ImageSequence
gif = Image.open(io.BytesIO(sys.stdin.buffer.read()))
assert gif.format == 'GIF' and gif.size == (2, 1)
frames = []
for frame in ImageSequence.Iterator(gif):
    rgb = frame.convert('RGB')
    frames.append([rgb.getpixel((0, 0)), rgb.getpixel((1, 0)), frame.info['duration'], gif.disposal_method])
print(json.dumps(frames))
`
const colors = { R: [255, 0, 0], G: [0, 255, 0], B: [0, 0, 255] }

async function exportFrames(sequence, fps, interframeDiff) {
  let frame
  const lanim = {
    version: 1, name: 'timing', fps, durationFrames: sequence.length,
    tracks: [{ paramId: 'frame', keys: Array.from(sequence, (_, frame) => ({ frame, v: frame })) }],
  }
  const bridge = {
    applyParameters(params) { frame = params[0].val },
    getViewportPixelSize: () => ({ width: 2, height: 1 }),
    captureViewportFrame() {
      // The second pixel must survive compositing across every delta frame.
      const data = new Uint8ClampedArray([...colors[sequence[frame]], 255, ...colors.B, 255])
      return { getContext: () => ({ getImageData: () => ({ data }) }) }
    },
  }
  const { blob, frameCount } = await renderLanimToGif(bridge, lanim, {
    startFrame: 0, endFrame: sequence.length - 1, animFps: fps, outFps: fps,
    outputWidth: 2, bgColor: '#ffffff', repeat: 0, colors: 128, interframeDiff,
  }, () => {}, new AbortController().signal)
  const decoded = JSON.parse(execFileSync(process.env.PYTHON || 'python3', ['-c', decode], {
    input: Buffer.from(await blob.arrayBuffer()), encoding: 'utf8',
  }))
  assert.equal(decoded.length, frameCount)
  return decoded.map(([rgb, fixedPixel, ms, disposal], index) => {
    assert.deepEqual(fixedPixel, colors.B)
    assert.equal(disposal, interframeDiff && index > 0 ? 1 : 0)
    const color = Object.keys(colors).find(key => colors[key].every((v, i) => v === rgb[i]))
    return [color, ms]
  })
}

const cases = [
  ['leading repeats', 'RRG', 10, 'RG', [200, 100]],
  ['middle repeats', 'RGGR', 10, 'RGR', [100, 200, 100]],
  ['trailing repeats', 'RGG', 10, 'RG', [100, 200]],
  ['all identical', 'RRRR', 10, 'R', [400]],
  ['one frame at minimum fps', 'G', 1, 'G', [1000]],
  ['half-centisecond ties', 'RGRG', 8, 'RGRG', [130, 120, 130, 120]],
  ['fractional fps with repeats', 'RRGGR', 12.5, 'RGR', [160, 160, 80]],
  ['rounded boundaries across repeats', 'RRGGGR', 30, 'RGR', [70, 100, 30]],
  ['alternating at 30 fps', 'RG'.repeat(15), 30, 'RG'.repeat(15), Array(10).fill([30, 40, 30]).flat()],
  ['maximum fps', 'RGRGRG', 60, 'RGRGRG', [20, 10, 20, 20, 10, 20]],
]
for (const interframeDiff of [false, true]) {
  for (const [name, sequence, fps, order, delays] of cases) {
    test(`${name}, delta=${interframeDiff}`, async () => {
      const frames = await exportFrames(sequence, fps, interframeDiff)
      assert.deepEqual(frames, [...order].map((color, i) => [color, delays[i]]))
    })
  }
  test(`hold exceeding the 16-bit delay field, delta=${interframeDiff}`, async () => {
    const frames = await exportFrames('R'.repeat(657), 1, interframeDiff)
    assert.equal(frames.length, 2)
    assert.ok(frames.every(([color, ms]) => color === 'R' && ms > 0 && ms <= 655350))
    assert.equal(frames.reduce((total, [, ms]) => total + ms, 0), 657000)
  })
}
