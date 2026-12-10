// Synthetic pixels at the model boundary. The sampler, modal and encoder are real.
import { createApp, watch } from 'vue'
import '../src/style.css'
import palettes from '../src/themes/palettes.json'
import { createPinia } from 'pinia'
import Modal from '../src/components/MotionEditorApp/MotionGifRenderModal.vue'
import { useMotionGifRenderModal } from '../src/composables/useMotionGifRenderModal'
import { useMotionEditorStore } from '../src/stores/motionEditor'
import { messageState } from '../src/composables/useMessage'

for (const [role, value] of Object.entries(palettes[0].colors)) document.documentElement.style.setProperty(`--ui-${role}`, value)
document.documentElement.dataset.scheme = palettes[0].scheme
const pinia = createPinia()
let app
function mount() {
  app = createApp(Modal).use(pinia)
  app.mount('#app')
}
mount()
const store = useMotionEditorStore()
const modal = useMotionGifRenderModal()
const { state } = modal
const canvas = document.createElement('canvas')
canvas.width = 320
canvas.height = 180
const ctx = canvas.getContext('2d', { willReadFrequently: true })
const image = ctx.createImageData(canvas.width, canvas.height)
let seed = 1
for (let i = 0; i < image.data.length; i += 4) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
  image.data.set([seed >>> 24, (seed >>> 16) & 255, (seed >>> 8) & 255, 255], i)
}
ctx.putImageData(image, 0, 0)

let frame = 0
modal.setBridge({
  getViewportPixelSize: () => ({ width: canvas.width, height: canvas.height }),
  applyParameters(params) { frame = params[0].val },
  captureViewportFrame() {
    ctx.fillStyle = `rgb(${frame},0,0)`
    ctx.fillRect(0, 0, 10, 10)
    return canvas
  },
})

const io = { dialogs: 0, writes: [], transfers: [] }
let lastGif = ''
let failWrite = false
const postMessage = Worker.prototype.postMessage
Worker.prototype.postMessage = function (message, transfer) {
  const buffers = message.frameData.map(pixels => pixels.buffer)
  const before = buffers.reduce((total, buffer) => total + buffer.byteLength, 0)
  postMessage.call(this, message, transfer)
  io.transfers.push([buffers.length, before, buffers.every(buffer => buffer.byteLength === 0)])
}
window.go = { main: { App: {
  async SaveGifFileDialog() { io.dialogs++; return 'test.gif' },
  async WriteBase64File(path, base64) {
    if (failWrite) {
      failWrite = false
      throw new Error('test write failure')
    }
    lastGif = base64
    const gif = atob(base64)
    io.writes.push([path, gif.slice(0, 6), gif.charCodeAt(6) + 256 * gif.charCodeAt(7),
      gif.charCodeAt(8) + 256 * gif.charCodeAt(9), gif.at(-1)])
  },
} } }

let target = ''
let updates = 0
let click = null
let cancelMs = null
watch(() => state.rendering, rendering => {
  if (!rendering && click) cancelMs = performance.now() - click[3]
}, { flush: 'sync' })
watch(() => state.progressLabel, label => {
  if (label) updates++
  const halfway = label.startsWith('索引化 ') && state.progressPercent > 0.5
  if (!target || !(label === target || (target === 'half' && halfway))) return
  target = ''
  // Capture the actual button location before the browser queues trusted input.
  const { x, y, width, height } = document.querySelector('.mgr-modal__footer button').getBoundingClientRect()
  console.info('gif-check ' + JSON.stringify([label, x + width / 2, y + height / 2]))
}, { flush: 'sync' })
document.addEventListener('click', event => {
  if (event.target.textContent.trim() === '中止') {
    click = [event.isTrusted, state.progressLabel, state.progressPercent, performance.now()]
  }
}, true)

window.fixture = {
  open(frames, phase = '') {
    target = phase
    click = null
    cancelMs = null
    store.lanim = { version: 1, name: 'test', fps: 60, durationFrames: frames, tracks: [
      { paramId: 'frame', keys: Array.from({ length: frames }, (_, frame) => ({ frame, v: frame })) },
    ] }
    store.playhead = 1
    state.outFps = 60
    modal.open(frames - 1)
  },
  gif: () => lastGif,
  failWrite: () => { failWrite = true },
  unmount: () => app.unmount(),
  mount,
  snapshot: () => ({ ...io, updates, click, cancelMs, visible: state.visible, rendering: state.rendering,
    idle: state.progressPhase === 'idle', playhead: store.playhead, messages: messageState.items.map(m => m.text) }),
}
