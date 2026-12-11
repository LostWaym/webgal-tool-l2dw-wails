// Test-only allocation observer. WeakRefs retain no RGBA; byteLength is read at each boundary.
(() => {
  const worker = typeof document === 'undefined'
  const refs = new Map()
  const seen = new WeakSet()
  const state = { peaks: {}, samples: [], pendingWrites: 0, maxPendingWrites: 0, queued: 0, worker: 0, serialized: 0 }
  const options = worker ? {} : (window.budgetOptions ?? {})
  let canvas = null
  let serial = 0
  let captured = 0
  function record(pixels, kind) {
    if (pixels?.buffer && !seen.has(pixels.buffer)) {seen.add(pixels.buffer); refs.set(new WeakRef(pixels.buffer), kind)}
  }
  function sample(stage) {
    const row = { stage, capture: 0, worker: 0, palette: 0, canvas: canvas?.deref() ? canvas.deref().width * canvas.deref().height * 4 : 0,
      serialized: state.serialized, queued: state.queued, captureGpu: state.captureGpu ?? 0, sourceReserve: state.sourceReserve ?? 0, pendingWrites: state.pendingWrites }
    for (const [ref, kind] of refs) {
      const buffer = ref.deref()
      if (!buffer) refs.delete(ref)
      else row[kind] += buffer.byteLength
    }
    if (!worker) { row.worker += state.worker; row.palette += state.workerPalette ?? 0; row.serialized += state.workerSerialized ?? 0 }
    row.total = row.capture + row.worker + row.palette + row.canvas + row.serialized + row.queued + row.captureGpu + row.sourceReserve
    if (!state.maximum || row.total>state.maximum.total) state.maximum=row
    for (const key of ['capture', 'worker', 'palette', 'canvas', 'serialized', 'queued', 'captureGpu', 'sourceReserve', 'total']) state.peaks[key] = Math.max(state.peaks[key] ?? 0, row[key])
    if (!state.samples.length || row.total > state.samples.at(-1).total || stage.startsWith('gate')) {
      if (state.samples.length < 100) state.samples.push(row)
    }
    if (worker) self.postMessage({ type: 'budget-probe', row })
    return row
  }
  globalThis.__gifBudget = { state, options, record, sample, gpu(bytes) {state.captureGpu=bytes}, captureCanvas(value) {canvas=new WeakRef(value)},
    accepted(source) {
      if (source?.kind === 'memory') source.frames.forEach(p => record(p, 'worker'))
      sample('gate-worker-accepted')
    },
    readStart() { state.serialized = globalThis.__gifFrameBytes; sample('read-start') },
    readEnd(pixels) { record(pixels, 'worker'); sample('gate-read'); state.serialized = 0 },
    released() { sample('release') },
    writeStart(pixels) { record(pixels,'worker'); state.pendingWrites++; state.maxPendingWrites=Math.max(state.maxPendingWrites,state.pendingWrites); sample('gate-write') },
    ioStart() { state.serialized=globalThis.__gifFrameBytes; sample('write-io') },
    writeEnd() { state.serialized=0; state.pendingWrites--; sample('write-end') },
  }
  if (worker) return
  const readPixels = CanvasRenderingContext2D.prototype.getImageData
  CanvasRenderingContext2D.prototype.getImageData = function (...args) {
    if (options.failCaptureAt === ++captured) { options.failCaptureAt = 0; throw new Error('injected capture failure') }
    const result = readPixels.apply(this, args)
    canvas = new WeakRef(this.canvas); record(result.data, 'capture'); sample('capture')
    return result
  }
  const NativeWorker = window.Worker
  window.Worker = class extends NativeWorker {
    constructor(...args) {
      super(...args); this.__budgetId = ++serial
      this.addEventListener('message', event => {
        if (event.data.type === 'stored') { record(event.data.pixels,'capture'); state.worker=state.queued=state.workerSerialized=0; sample('returned') }
        if (event.data.type !== 'budget-probe') return
        event.stopImmediatePropagation()
        const row = event.data.row
        state.queued = 0
        state.maxPendingWrites = Math.max(state.maxPendingWrites, row.pendingWrites)
        state.worker = row.worker; state.workerPalette = row.palette; state.workerSerialized = row.serialized
        sample(row.stage)
        if (row.stage.startsWith('gate')) console.info('budget-gate ' + JSON.stringify(row))
      })
    }
    postMessage(message, transfer) {
      const frames = message.scratch ? [message.scratch] : message.pixels ? [message.pixels] : (message.source?.frames ?? message.frameData ?? [])
      state.queued = frames.reduce((n, p) => n + p.byteLength, 0)
      if(message.source?.kind==='memory' || message.frameData) state.sourceReserve=state.queued
      super.postMessage(message, transfer)
      sample('gate-transfer-queued')
    }
    terminate() { super.terminate(); state.worker = state.queued = state.workerPalette = state.workerSerialized = state.sourceReserve = 0; sample('terminated') }
  }
})()
