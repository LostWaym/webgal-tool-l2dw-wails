import type { GifEncodeMessage, GifEncodeRequest } from './gifEncode.worker'
import { sampleLanim, type LanimFile } from '../stores/motionEditor'
import type { ComposerDef } from './motionComposors'
import type { ParamCalc } from '../stores/wmdlTypes'

/** 抓帧用：调用方（MotionEditApp）注入的预览桥接能力。 */
export interface GifCaptureBridge {
  /** 逐帧写参数并驱动模型 update 求值。 */
  applyParameters(params: Array<{ id: string; val: number; calc: ParamCalc }>): void
  /** 抓取当前视口画面到指定尺寸的离屏 canvas。 */
  captureViewportFrame(bgColor: string, targetW: number, targetH: number): HTMLCanvasElement | null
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

export function computeSampleFrames(startFrame: number, endFrame: number, animFps: number, outFps: number): number[] {
  const safeFps = Math.max(1, animFps)
  const step = Math.max(1, safeFps / Math.max(0.1, outFps))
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

  // ── 阶段1：抓帧（RGBA 数据） ──────────────────────────────────────────────
  const frameData: Uint8ClampedArray[] = []
  for (let i = 0; i < frames.length; i++) {
    if (signal.aborted) return null
    const frame = frames[i]
    const sampled = sampleLanim(lanim, frame, composerDefOf)
    const params: Array<{ id: string; val: number; calc: ParamCalc }> = []
    sampled.forEach((val, id) => params.push({ id, val, calc: 'set' }))
    bridge.applyParameters(params)
    const canvas = bridge.captureViewportFrame(opts.bgColor, outW, outH)
    if (!canvas) throw new Error(`第 ${i + 1} 帧抓取失败`)
    const ctx = canvas.getContext('2d')!
    frameData.push(ctx.getImageData(0, 0, outW, outH).data)
    if (i % 4 === 3) {
      await new Promise((r) => setTimeout(r, 0))
      if (signal.aborted) return null
    }
    onProgress({
      phase: 'capture',
      percent: (i + 1) / frames.length,
      label: `抓帧 ${i + 1}/${frames.length}`,
    })
  }

  // ── 阶段2：全局调色板索引化 + 去重/差分 + 编码 ────────────────────────────
  if (signal.aborted) return null
  const worker = new Worker(new URL('./gifEncode.worker.ts', import.meta.url), { type: 'module' })
  let onAbort: () => void
  try {
    return await new Promise<GifRenderResult | null>((resolve, reject) => {
      onAbort = () => resolve(null)
      signal.addEventListener('abort', onAbort)
      worker.onerror = (event) => reject(new Error(event.message || 'GIF 编码失败'))
      worker.onmessageerror = () => reject(new Error('无法读取 GIF 编码结果'))
      worker.onmessage = ({ data }: MessageEvent<GifEncodeMessage>) => {
        if (signal.aborted) return
        try {
          if (data.type === 'progress') {
            onProgress({
              phase: 'encode',
              percent: data.end / frames.length,
              label: data.end ? `索引化 ${data.end}/${frames.length}` : '构建调色板',
            })
          } else {
            resolve({
              blob: new Blob([data.bytes], { type: 'image/gif' }),
              frameCount: data.frameCount,
              width: outW,
              height: outH,
            })
          }
        } catch (err) {
          reject(err)
        }
      }
      const request: GifEncodeRequest = {
        frameData, width: outW, height: outH, outFps: opts.outFps,
        colors: opts.colors, interframeDiff: opts.interframeDiff, repeat: opts.repeat,
      }
      worker.postMessage(request, frameData.map(pixels => pixels.buffer))
    })
  } finally {
    signal.removeEventListener('abort', onAbort!)
    worker.onmessage = worker.onmessageerror = worker.onerror = null
    worker.terminate()
  }
}
