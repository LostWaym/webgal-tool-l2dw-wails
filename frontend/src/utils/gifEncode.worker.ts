import { paletteFrameIndices, openGifFrameAccess, readGifFrame, writeGifFrame, type GifFrameAccess, type GifFrameSource } from './gifFrameStore'
import { GIFEncoder, quantize, applyPalette } from 'gifenc'

export interface GifEncodeRequest {
  type: 'start'
  source: GifFrameSource
  width: number
  height: number
  outFps: number
  colors: number
  interframeDiff: boolean
  repeat: number
}

export type GifWorkerRequest = GifEncodeRequest
  | { type: 'frame'; index: number; pixels: Uint8ClampedArray }
  | { type: 'encode'; scratch?: Uint8ClampedArray }
  | { type: 'dispose'; pixels: Uint8ClampedArray }

export type GifEncodeMessage =
  | { type: 'ready' }
  | { type: 'stored'; index: number; pixels: Uint8ClampedArray }
  | { type: 'progress'; end: number }
  | { type: 'done'; bytes: Uint8Array; frameCount: number }
  | { type: 'error'; message: string }

function post(message: GifEncodeMessage, transfer: Transferable[] = []) {
  self.postMessage(message, { transfer })
}

/** RGBA 像素是否与上一帧完全一致（逐字节比较，用于帧去重）。 */
function rgbaEquals(a: Uint8ClampedArray, b: Uint8ClampedArray): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/** 按原采样步长从整段动画取色，构建共享调色板。 */
async function buildPalette(count: number, frameBytes: number, read: (index: number, slot?: number) => Promise<Uint8ClampedArray>, maxColors: number): Promise<{ palette: number[][]; rgba: Uint8ClampedArray }> {
  const indices = paletteFrameIndices(count)
  const merged = new Uint8ClampedArray(indices.length * frameBytes)
  for (let i = 0; i < indices.length; i++) {
    const pixels = await read(indices[i])
    merged.set(pixels, i * frameBytes)
  }
  return { palette: quantize(merged, maxColors - 1, { format: 'rgb565' }), rgba: merged }
}

/**
 * 帧间差分：与上一帧索引图比较，未变化像素写透明索引，
 * 配合 dispose=1 让解码器保留上一帧内容，视觉等效全帧且 LZW 压缩率极高。
 */
export function diffIndexFrame(
  cur: Uint8Array,
  prev: Uint8Array | null,
  transparentIndex: number,
): Uint8Array {
  const out = new Uint8Array(cur.length)
  for (let i = 0; i < cur.length; i++) {
    out[i] = prev && prev[i] === cur[i] ? transparentIndex : cur[i]
  }
  return out
}

async function encode(data: GifEncodeRequest, read: (index: number, slot?: number) => Promise<Uint8ClampedArray>, count: number) {
  const { width, height, outFps, colors, interframeDiff, repeat } = data
  const fps = Math.max(0.1, outFps)
  const timeCs = (sample: number) => Math.round(sample * 100 / fps)
  post({ type: 'progress', end: 0 })
  const maxColors = Math.max(2, Math.min(256, Math.round(colors)))
  const paletteData = await buildPalette(count, width * height * 4, read, maxColors)
  const palette = paletteData.palette
  const transparentIndex = palette.length
  const gif = GIFEncoder()
  let written = 0
  let prevIndex: Uint8Array | null = null

  let slot = 0
  let current = await read(0, slot)
  for (let start = 0; start < count;) {
    const startCs = timeCs(start)
    let end = start + 1
    // 合并同画面采样，用累计时间差计时；单帧延时字段最多 65535 厘秒。
    let next: Uint8ClampedArray | null = null
    while (end < count) {
      next = await read(end, slot ^ 1)
      if (timeCs(end + 1) - startCs > 0xffff || !rgbaEquals(current, next)) break
      next = null
      end++
    }
    const fullIndex = applyPalette(current, palette, 'rgb565')
    const useDiff = interframeDiff && prevIndex !== null
    const index = useDiff ? diffIndexFrame(fullIndex, prevIndex, transparentIndex) : fullIndex
    prevIndex = fullIndex
    gif.writeFrame(index, width, height, {
      palette: written === 0 ? [...palette, [0, 0, 0]] : undefined,
      delay: (timeCs(end) - startCs) * 10,
      repeat,
      transparent: useDiff,
      transparentIndex,
      dispose: useDiff ? 1 : -1,
    })
    written++
    post({ type: 'progress', end })
    if (next) { current = next; slot ^= 1 }
    start = end
  }
  // 调色工作区仍计入预算，与两个读取槽一同由 Worker 生命周期释放。
  void paletteData.rgba
  gif.finish()
  const bytes = gif.bytes()
  return { bytes, frameCount: written }
}

let access: GifFrameAccess | null = null
let request: GifEncodeRequest | null = null

self.onmessage = async ({ data }: MessageEvent<GifWorkerRequest>) => {
  try {
    if (data.type === 'dispose') return
    if (data.type === 'start') {
      request = data
      if (data.source.kind === 'files') {
        access = await openGifFrameAccess(data.source.directory)
        post({ type: 'ready' })
        return
      }
    } else if (data.type === 'frame') {
      writeGifFrame(access!, data.index, data.pixels)
      post({ type: 'stored', index: data.index, pixels: data.pixels }, [data.pixels.buffer])
      return
    }
    if (!request) throw new Error('GIF 编码尚未初始化')
    const source = request.source
    const count = source.kind === 'memory' ? source.frames.length : source.frameCount
    const slots: Uint8ClampedArray[] = data.type === 'encode' && data.scratch ? [data.scratch] : []
    const read = source.kind === 'memory'
      ? async (index: number) => source.frames[index]
      : async (index: number, slot = 0) => {
        const pixels = slots[slot] ?? (slots[slot] = new Uint8ClampedArray(request!.width * request!.height * 4))
        return readGifFrame(access!, index, pixels)
      }
    access?.flush()
    const result = await encode(request, read, count)
    access?.close()
    access = null
    post({ type: 'done', ...result }, [result.bytes.buffer])
  } catch (err) {
    try { access?.close() } catch { /* terminate 后仍会释放底层句柄。 */ } finally { access = null }
    post({ type: 'error', message: err instanceof Error ? err.message : String(err) })
  }
}
