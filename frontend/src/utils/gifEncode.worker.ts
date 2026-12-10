import { GIFEncoder, quantize, applyPalette } from 'gifenc'

export interface GifEncodeRequest {
  frameData: Uint8ClampedArray[]
  width: number
  height: number
  outFps: number
  colors: number
  interframeDiff: boolean
  repeat: number
}

export type GifEncodeMessage =
  | { type: 'progress'; end: number }
  | { type: 'done'; bytes: Uint8Array; frameCount: number }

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
function buildPalette(frameData: Uint8ClampedArray[], maxColors: number): number[][] {
  const usable = maxColors - 1 // 预留 1 个透明索引
  const sampleCount = Math.min(8, frameData.length)
  const stride = Math.max(1, Math.floor(frameData.length / sampleCount))
  const chunks: Uint8ClampedArray[] = []
  for (let i = 0; i < frameData.length; i += stride) {
    chunks.push(frameData[i])
  }
  const totalLen = chunks.reduce((acc, c) => acc + c.length, 0)
  const merged = new Uint8ClampedArray(totalLen)
  let offset = 0
  for (const c of chunks) {
    merged.set(c, offset)
    offset += c.length
  }
  return quantize(merged, usable, { format: 'rgb565' })
}

/**
 * 帧间差分：与上一帧索引图比较，未变化像素写透明索引（TRANSPARENT_IDX），
 * 配合 dispose=1 让解码器保留上一帧内容，视觉等效全帧且 LZW 压缩率极高。
 */
const TRANSPARENT_IDX = 255

function diffIndexFrame(
  cur: Uint8Array,
  prev: Uint8Array | null,
): Uint8Array {
  const out = new Uint8Array(cur.length)
  for (let i = 0; i < cur.length; i++) {
    out[i] = prev && prev[i] === cur[i] ? TRANSPARENT_IDX : cur[i]
  }
  return out
}

self.onmessage = ({ data }: MessageEvent<GifEncodeRequest>) => {
  const { frameData, width, height, outFps, colors, interframeDiff, repeat } = data
  const fps = Math.max(1, outFps)
  const timeCs = (sample: number) => Math.round(sample * 100 / fps)
  post({ type: 'progress', end: 0 })
  const maxColors = Math.max(2, Math.min(256, Math.round(colors)))
  const palette = buildPalette(frameData, maxColors)
  const gif = GIFEncoder()
  let written = 0
  let prevIndex: Uint8Array | null = null

  for (let start = 0; start < frameData.length;) {
    const startCs = timeCs(start)
    let end = start + 1
    // 合并同画面采样，用累计时间差计时；单帧延时字段最多 65535 厘秒。
    while (end < frameData.length && timeCs(end + 1) - startCs <= 0xffff
      && rgbaEquals(frameData[start], frameData[end])) {
      end++
    }
    const fullIndex = applyPalette(frameData[start], palette, 'rgb565')
    const useDiff = interframeDiff && prevIndex !== null
    const index = useDiff ? diffIndexFrame(fullIndex, prevIndex) : fullIndex
    prevIndex = fullIndex
    gif.writeFrame(index, width, height, {
      palette: written === 0 ? [...palette, [0, 0, 0]] : undefined,
      delay: (timeCs(end) - startCs) * 10,
      repeat,
      transparent: useDiff,
      transparentIndex: TRANSPARENT_IDX,
      dispose: useDiff ? 1 : -1,
    })
    written++
    post({ type: 'progress', end })
    start = end
  }
  gif.finish()
  const bytes = gif.bytes()
  post({ type: 'done', bytes, frameCount: written }, [bytes.buffer])
}
