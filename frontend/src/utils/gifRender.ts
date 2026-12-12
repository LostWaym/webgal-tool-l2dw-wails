import type { GifEncodeMessage, GifEncodeRequest, GifWorkerRequest } from './gifEncode.worker'
import { GIF_RGBA_BUDGET_BYTES, paletteFrameIndices, openGifFrameDirectory, deleteGifFrameDirectory } from './gifFrameStore'
import { createGifReadback } from './gifCapture'
import { sampleLanim, type LanimFile } from '../stores/motionEditor'
import type { ComposerDef } from './motionComposors'
import type { ParamCalc } from '../stores/wmdlTypes'

/** 抓帧用：调用方（MotionEditApp）注入的预览桥接能力。 */
export interface GifCaptureBridge {
  /** 逐帧写参数并驱动模型 update 求值。 */
  applyParameters(params: Array<{ id: string; val: number; calc: ParamCalc }>): void
  /** 抓取指定尺寸画面；提供 targetCanvas 时复用调用方的画布。 */
  captureViewportFrame(bgColor: string, targetW: number, targetH: number, targetCanvas?: HTMLCanvasElement): HTMLCanvasElement | null
  /** 视口画布像素尺寸（含 DPR）。 */
  getViewportPixelSize(): { width: number; height: number } | null
}

export interface GifRenderOptions {
  /** 动画起始帧（含）。 */
  startFrame: number
  /** 动画结束帧（含）。 */
  endFrame: number
  /** 动画 fps（lanim.fps）。 */
  animFps: number
  /** 输出 fps（决定采样步长 = animFps / outFps）。 */
  outFps: number
  /** 输出宽度像素；高度按视口宽高比等比算出。 */
  outputWidth: number
  /** 底色（不透明）。 */
  bgColor: string
  /** gif repeat：0=永远循环，-1=不循环，n=次数。 */
  repeat: number
  /** 全局调色板色数上限（32~256）。 */
  colors: number
  /** 帧间差分：未变化像素写透明索引（dispose=1 露出上一帧），大幅减小体积。 */
  interframeDiff: boolean
}

export interface GifRenderProgress {
  /** 阶段：capture=抓帧，encode=索引化+编码。 */
  phase: 'capture' | 'encode'
  /** 0~1。 */
  percent: number
  /** 当前阶段描述文本。 */
  label: string
}

export interface GifRenderResult {
  blob: Blob
  frameCount: number
  width: number
  height: number
}

/** 实际有效输出 fps：采样步长下限为 1 帧，输出帧率不超过动画帧率。 */
export function effectiveOutFps(animFps: number, outFps: number): number {
  return Math.min(Math.max(0.1, outFps), Math.max(0.1, animFps))
}

export function computeSampleFrames(startFrame: number, endFrame: number, animFps: number, outFps: number): number[] {
  const safeFps = Math.max(0.1, animFps)
  const effFps = effectiveOutFps(safeFps, outFps)
  const step = Math.max(1, safeFps / effFps)
  const frames: number[] = []
  for (let f = startFrame; f <= endFrame; f += step) {
    frames.push(Math.min(endFrame, Math.round(f)))
    if (Math.round(f) >= endFrame) break
  }
  return frames
}

/**
 * 逐帧采样 → 写参数并 update → 抓帧 → 全局调色板索引化 → 帧去重 → gifenc 编码。
 * 相比 gif.js：全动画共享一个调色板 + 重复帧合并 delay，显著减小体积。
 */
export async function renderLanimToGif(
  bridge: GifCaptureBridge,
  lanim: LanimFile,
  opts: GifRenderOptions,
  onProgress: (p: GifRenderProgress) => void,
  signal: AbortSignal,
  composerDefOf: (id: string) => ComposerDef | null = () => null,
): Promise<GifRenderResult | null> {
  const viewport = bridge.getViewportPixelSize()
  if (!viewport || viewport.width <= 0 || viewport.height <= 0) {
    throw new Error('预览尚未就绪，无法抓帧')
  }
  const outW = Math.max(1, Math.round(opts.outputWidth))
  const outH = Math.max(1, Math.round(outW * (viewport.height / viewport.width)))

  const frames = computeSampleFrames(opts.startFrame, opts.endFrame, opts.animFps, opts.outFps)
  if (!frames.length) throw new Error('采样帧列表为空，请检查帧范围')

  const frameBytes = outW * outH * 4
  const paletteFrames = paletteFrameIndices(frames.length).length
  if (!Number.isSafeInteger(frameBytes)) throw new Error('输出尺寸无效')
  // 内存路径保守预留转移前的外部后备区，不能把发送方 detached 当作已释放。
  const spill = (frames.length * 2 + paletteFrames) * frameBytes > GIF_RGBA_BUDGET_BYTES
  // 暂存路径：画布 + 两张固定纹理 + 一张往返缓冲 + I/O 副本；调色区 + 两个读取槽 + I/O 副本。
  if (spill && Math.max(5, paletteFrames + 3) * frameBytes > GIF_RGBA_BUDGET_BYTES) {
    throw new Error(`当前尺寸的全局调色所需 RGBA 超过 ${GIF_RGBA_BUDGET_BYTES / 1024 / 1024} MiB 预算，无法导出`)
  }
  if (spill && typeof navigator.storage?.getDirectory !== 'function') {
    throw new Error('当前浏览器不支持私有文件暂存，无法在预算内导出')
  }
  const captureCanvas = typeof document === 'undefined' ? undefined : document.createElement('canvas')
  captureCanvas?.getContext('2d', { willReadFrequently: true })
  let readback: ReturnType<typeof createGifReadback> | null = null
  let scratch: Uint8ClampedArray | undefined
  const frameData: Uint8ClampedArray[] = []
  const directoryName = spill ? `l2dw-gif-${Date.now()}-${Math.random().toString(36).slice(2)}` : null
  let worker: Worker | null = null
  let onAbort: (() => void) | null = null
  let pending: { resolve: (message: GifEncodeMessage | null) => void; reject: (err: Error) => void } | null = null
  let workerError: Error | null = null
  const effectiveFps = effectiveOutFps(opts.animFps, opts.outFps)
  const startRequest: GifEncodeRequest = {
    type: 'start', source: directoryName
      ? { kind: 'files', directory: directoryName, frameCount: frames.length }
      : { kind: 'memory', frames: frameData },
    width: outW, height: outH, outFps: effectiveFps,
    colors: opts.colors, interframeDiff: opts.interframeDiff, repeat: opts.repeat,
  }
  const fail = (err: Error) => { workerError = err; pending?.reject(err); pending = null }
  function startWorker() {
    const encoder = new Worker(new URL('./gifEncode.worker.ts', import.meta.url), { type: 'module' })
    worker = encoder
    onAbort = () => { pending?.resolve(null); pending = null }
    signal.addEventListener('abort', onAbort)
    encoder.onerror = event => fail(new Error(event.message || 'GIF 编码失败'))
    encoder.onmessageerror = () => fail(new Error('无法读取 GIF 编码结果'))
    encoder.onmessage = ({ data }: MessageEvent<GifEncodeMessage>) => {
      if (signal.aborted) return
      try {
        if (data.type === 'progress') {
          onProgress({ phase: 'encode', percent: data.end / frames.length,
            label: data.end ? `索引化 ${data.end}/${frames.length}` : '构建调色板' })
        } else if (data.type === 'error') fail(new Error(data.message))
        else { pending?.resolve(data); pending = null }
      } catch (err) { fail(err instanceof Error ? err : new Error(String(err))) }
    }
  }
  async function exchange(message: GifWorkerRequest, expected: 'ready' | 'stored' | 'done', transfer: Transferable[] = []): Promise<GifEncodeMessage | null> {
    if (signal.aborted) return null
    if (workerError) throw workerError
    const response = await new Promise<GifEncodeMessage | null>((resolve, reject) => {
      pending = { resolve, reject }
      worker!.postMessage(message, transfer)
    })
    if (response && response.type !== expected) throw new Error('GIF 编码响应顺序错误')
    return response
  }
  try {
    if (signal.aborted) return null
    if (directoryName) {
      await openGifFrameDirectory(directoryName, true)
      if (signal.aborted) return null
      startWorker()
      if (!await exchange(startRequest, 'ready')) return null
      readback = createGifReadback(outW, outH)
      scratch = new Uint8ClampedArray(frameBytes)
    }
    for (let i = 0; i < frames.length; i++) {
      if (signal.aborted) return null
      const sampled = sampleLanim(lanim, frames[i], composerDefOf)
      const params: Array<{ id: string; val: number; calc: ParamCalc }> = []
      sampled.forEach((val, id) => params.push({ id, val, calc: 'set' }))
      bridge.applyParameters(params)
      const canvas = bridge.captureViewportFrame(opts.bgColor, outW, outH, captureCanvas)
      if (!canvas) throw new Error(`第 ${i + 1} 帧抓取失败`)
      try {
        const ctx = canvas.getContext('2d')
        if (!ctx) throw new Error('无法读取抓帧画布')
        const pixels = readback ? readback.read(canvas, scratch!) : ctx.getImageData(0, 0, outW, outH).data
        if (directoryName) {
          const stored = await exchange({ type: 'frame', index: i, pixels }, 'stored', [pixels.buffer])
          if (!stored || stored.type !== 'stored') return null
          scratch = stored.pixels
        } else frameData.push(pixels)
      } finally { if (canvas !== captureCanvas) canvas.width = canvas.height = 0 }
      if (i % 4 === 3) {
        await new Promise((r) => setTimeout(r, 0))
        if (signal.aborted) return null
      }
      onProgress({ phase: 'capture', percent: (i + 1) / frames.length, label: `抓帧 ${i + 1}/${frames.length}` })
    }
    if (signal.aborted) return null
    readback?.dispose()
    if (captureCanvas) captureCanvas.width = captureCanvas.height = 0
    if (!worker) startWorker()
    const done = directoryName
      ? await exchange({ type: 'encode', scratch }, 'done', [scratch!.buffer])
      : await exchange(startRequest, 'done', frameData.map(pixels => pixels.buffer))
    if (!done || done.type !== 'done') return null
    return { blob: new Blob([done.bytes], { type: 'image/gif' }), frameCount: done.frameCount, width: outW, height: outH }
  } catch (err) {
    if (signal.aborted) return null
    throw err
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
    if (worker) {
      const encoder = worker as Worker
      encoder.onmessage = encoder.onmessageerror = encoder.onerror = null
      if (scratch?.byteLength) {
        try { encoder.postMessage({ type: 'dispose', pixels: scratch }, [scratch.buffer]) } catch { /* Worker 可能已失败。 */ }
      }
      encoder.terminate()
    }
    readback?.dispose()
    if (captureCanvas) captureCanvas.width = captureCanvas.height = 0
    frameData.length = 0
    if (directoryName) {
      try {
        await deleteGifFrameDirectory(directoryName)
      } catch (err) {
        console.warn('[gifRender] 清理 OPFS 暂存目录失败', err)
      }
    }
  }
}
