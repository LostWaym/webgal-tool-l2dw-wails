/** 导出管线 RGBA 预算；模型视口、索引图、GIF 和浏览器/GPU 缓存另计。 */
export const GIF_RGBA_BUDGET_BYTES = 128 * 1024 * 1024

export type GifFrameSource =
  | { kind: 'memory'; frames: Uint8ClampedArray[] }
  | { kind: 'files'; directory: string; frameCount: number }

export function paletteFrameIndices(frameCount: number): number[] {
  const stride = Math.max(1, Math.floor(frameCount / Math.min(8, frameCount)))
  const indices: number[] = []
  for (let i = 0; i < frameCount; i += stride) indices.push(i)
  return indices
}

export async function openGifFrameDirectory(name: string, create = false): Promise<FileSystemDirectoryHandle> {
  return (await navigator.storage.getDirectory()).getDirectoryHandle(name, { create })
}

// TS 4.6 尚未声明 Worker 专用同步文件句柄。
export interface GifFrameAccess {
  write(data: Uint8ClampedArray, options: { at: number }): number
  read(data: Uint8ClampedArray, options: { at: number }): number
  flush(): void
  close(): void
}

export async function openGifFrameAccess(name: string): Promise<GifFrameAccess> {
  const directory = await openGifFrameDirectory(name)
  const file = await directory.getFileHandle('frames.rgba', { create: true }) as FileSystemFileHandle & {
    createSyncAccessHandle(): Promise<GifFrameAccess>
  }
  return file.createSyncAccessHandle()
}

export function writeGifFrame(access: GifFrameAccess, index: number, pixels: Uint8ClampedArray): void {
  let written = 0
  while (written < pixels.length) {
    const count = access.write(pixels.subarray(written), { at: index * pixels.length + written })
    if (count <= 0) throw new Error('无法写入抓帧暂存文件')
    written += count
  }
}

export function readGifFrame(access: GifFrameAccess, index: number, pixels: Uint8ClampedArray): Uint8ClampedArray {
  const frameBytes = pixels.length
  let read = 0
  while (read < frameBytes) {
    const count = access.read(pixels.subarray(read), { at: index * frameBytes + read })
    if (count <= 0) throw new Error(`第 ${index + 1} 帧暂存数据缺失`)
    read += count
  }
  return pixels
}

export async function deleteGifFrameDirectory(name: string): Promise<void> {
  const root = await navigator.storage.getDirectory()
  for (let attempt = 0; ; attempt++) {
    try { await root.removeEntry(name, { recursive: true }); return }
    catch (err) {
      if (err instanceof DOMException) {
        if (err.name === 'NotFoundError') return
        // terminate 后同步句柄的底层关闭可能晚一个任务完成。
        if (attempt < 50 && ['NoModificationAllowedError', 'InvalidModificationError'].includes(err.name)) {
          await new Promise(r => setTimeout(r, 10))
          continue
        }
      }
      throw err
    }
  }
}
