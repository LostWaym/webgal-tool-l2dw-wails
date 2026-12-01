<script setup lang="ts">
/**
 * 动作编辑器的轨道面板：参数列表与时间轴的合并视图。
 *
 * 结构：左右两列。
 *   左列（固定宽 260px）= 行头（标尺信息 + 参数卡片），overflow: hidden，
 *     垂直滚动通过响应右列 scroll 事件用 translateY 同步。
 *   右列 = 标尺 + 车道，双向 overflow: auto，横向滚动只影响车道。
 * 播放头是外层覆盖层（不参与滚动），left 随右列 scrollLeft 修正。
 *
 * 帧制：底层一切以整数帧号运算（fps/durationFrames 存于 store.lanim）。
 *  - 拖拽车道/标尺 → 播放头帧吸附
 *  - 双击车道 → 当前帧插关键帧（值 = 当前采样值）
 *  - 拖拽关键帧 → 帧吸附；Delete 删除选中帧
 *  - 拖动参数卡片 → 实时写模型预览 + 当前帧打帧（已有轨道时）
 *  - 行头显示值：有轨道时 = 当前帧采样值，随播放头刷新
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import SearchInput from '../common/SearchInput.vue'
import EditRangeCard from '../ModelEditApp/EditRangeCard.vue'
import ComposerHeadCard from './ComposerHeadCard.vue'
import ResizeHandle from '../ModelEditApp/ResizeHandle.vue'
import { listParameters, listPhysicsOutputIds, type ParamEntry } from '../../live2d/coreAdapter'
import { filterBySearch } from '../../utils/searchUtils'
import { useWmdlModelEditorStore } from '../../stores/wmdlModelEditor'
import { useMotionEditorStore, sampleTrack, sampleComposerIndex } from '../../stores/motionEditor'
import { keyId, snapshotKeys, validateKeyPlacement, type KeyRef, type KeySnapshot } from '../../utils/motionKeyframes'
import { useMessage } from '../../composables/useMessage'
import { useFrameSettingsModal } from '../../composables/useFrameSettingsModal'
import { useMotionExportModal } from '../../composables/useMotionExportModal'
import { useMotionGifRenderModal } from '../../composables/useMotionGifRenderModal'
import {
  resolveComposerMembers,
  isMemberValid,
  loadComposerDefsByIds,
  type ComposerDef,
} from '../../utils/motionComposors'
import {
  ListMotionPresetFiles,
  ReadMotionPresetFile,
  ListComposerFiles,
} from '../../../wailsjs/go/main/App'

const wmdlStore = useWmdlModelEditorStore()
const store = useMotionEditorStore()
const msg = useMessage()
const selectedKeys = ref<KeyRef[]>([])
let clipboard: KeySnapshot[] = []
const selectedIds = computed(() => new Set(selectedKeys.value.map(keyId)))
const frameModal = useFrameSettingsModal()
const exportModal = useMotionExportModal()
const gifModal = useMotionGifRenderModal()

watch(() => store.lanim, () => { selectedKeys.value = []; clipboard = []; cancelDrag() })
watch(() => [store.lanim.tracks, store.lanim.composers], () => {
  const existing = new Set(snapshotKeys(store.lanim, selectedKeys.value).map(keyId))
  selectedKeys.value = selectedKeys.value.filter((key) => existing.has(keyId(key)))
}, { deep: true })

const search = ref('')
const params = ref<ParamEntry[]>([])
/** 是否在列表中显示被物理驱动的参数（显示时禁用交互 + 遮罩提示）。 */
const showPhysics = ref(false)
/** 是否在车道上绘制采样折线。 */
const showCurve = ref(true)
const physicsIdSet = ref<Set<string>>(new Set())

const pollTimer = window.setInterval(refreshParams, 500)

function refreshParams() {
  if (!wmdlStore.currentWmdl.models.length) return
  const next = listParameters(wmdlStore.selectedModelId)
  physicsIdSet.value = new Set(listPhysicsOutputIds(wmdlStore.selectedModelId))
  const prev = params.value
  if (
    prev.length !== next.length ||
    (prev.length && (prev[0].id !== next[0].id || prev[prev.length - 1].id !== next[next.length - 1].id))
  ) {
    params.value = next
    const ranges: Record<string, [number, number]> = {}
    for (const p of next) ranges[p.id] = [p.min, p.max]
    store.paramRanges = ranges
    store.sortTracksByParamOrder(next.map((p) => p.id))
    resolveAllComposers()
  }
  for (const p of next) {
    if (!(p.id in store.liveValues)) store.liveValues[p.id] = p.value
  }
}

onBeforeUnmount(() => window.clearInterval(pollTimer))

function isPhysics(id: string): boolean {
  return physicsIdSet.value.has(id)
}

const filtered = computed(() => {
  const base = showPhysics.value ? params.value : params.value.filter((p) => !isPhysics(p.id))
  const presetVis = presetVisibility.value
  const memberIds = store.composerMemberParamIds
  const afterPreset = presetVis
    ? base.filter((p) => presetVis.get(p.id) !== false && !memberIds.has(p.id))
    : base.filter((p) => !memberIds.has(p.id))
  return filterBySearch(afterPreset, search.value, (p) => p.id)
})

// ── 预设筛选（motion_part_presets） ────────────────────────────────────────

const presetFiles = ref<string[]>([])
const presetOpen = ref(false)
const activePreset = ref<string | null>(null)
const presetRules = ref<Array<{ regex: RegExp; visible: boolean }>>([])

/** 参数可见性映射：按行顺序逐行覆盖；未匹配的参数默认显示。空规则 = 不过滤。 */
const presetVisibility = computed(() => {
  if (!presetRules.value.length) return null
  const vis = new Map<string, boolean>()
  for (const p of params.value) {
    let visible = true
    for (const r of presetRules.value) {
      if (r.regex.test(p.id)) visible = r.visible
    }
    vis.set(p.id, visible)
  }
  return vis
})

async function loadPresetFiles() {
  try {
    presetFiles.value = await ListMotionPresetFiles()
  } catch {
    presetFiles.value = []
  }
}

async function togglePreset() {
  if (!presetOpen.value) {
    await loadPresetFiles()
  }
  presetOpen.value = !presetOpen.value
}

function closePreset() {
  presetOpen.value = false
}

async function onPresetPick(filename: string) {
  // 点中选项不关闭下拉框；重复点同一项 = 取消选中
  if (activePreset.value === filename) {
    activePreset.value = null
    presetRules.value = []
    return
  }
  try {
    const content = await ReadMotionPresetFile(filename)
    activePreset.value = filename
    applyPresetContent(content)
  } catch (e) {
    console.error('failed to read motion preset', filename, e)
  }
}

function applyPresetContent(content: string) {
  const rules: Array<{ regex: RegExp; visible: boolean }> = []
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eqIdx = line.lastIndexOf('=')
    if (eqIdx <= 0) continue
    const pattern = line.slice(0, eqIdx)
    const valueStr = line.slice(eqIdx + 1).trim()
    if (valueStr !== '0' && valueStr !== '1') continue
    try {
      rules.push({ regex: new RegExp(pattern), visible: valueStr === '1' })
    } catch {
      // 忽略非法正则
    }
  }
  presetRules.value = rules
}

function onDocClick(e: MouseEvent) {
  if (!presetOpen.value) return
  const root = document.getElementById('motion-preset-root')
  if (root && !root.contains(e.target as Node)) {
    presetOpen.value = false
  }
}

// ── 组合器（motion_composors） ─────────────────────────────────────────────

const composerFiles = ref<string[]>([])
const composerOpen = ref(false)
/** 添加下拉选中的文件名（仅添加入口用，非轨道状态） */
const composerLoading = ref(false)

/** 模型参数变化时重解析所有 def 的成员（唯一 resolve 入口）。 */
function resolveAllComposers() {
  const ids = params.value.map((p) => p.id)
  for (const def of Object.values(store.composerDefs)) {
    resolveComposerMembers(def, ids)
  }
}

async function loadComposerFiles() {
  try {
    composerFiles.value = await ListComposerFiles()
  } catch {
    composerFiles.value = []
  }
}

async function toggleComposer() {
  if (!composerOpen.value) {
    await loadComposerFiles()
  }
  composerOpen.value = !composerOpen.value
}

async function onComposerPick(filename: string) {
  if (composerLoading.value) return
  composerLoading.value = true
  try {
    const id = filename.replace(/\.json$/i, '')
    const { defs, failed } = await loadComposerDefsByIds([id])
    const def = defs[id]
    if (!def) {
      console.error('failed to load composer', id, failed[0]?.reason)
      return
    }
    resolveComposerMembers(def, params.value.map((p) => p.id))
    store.composerDefs[id] = def
    store.addComposerTrack(def)
  } catch (e) {
    console.error('failed to read composer file', filename, e)
  } finally {
    composerLoading.value = false
  }
}

/** 已建轨的组合器轨道（渲染行头与车道用）。 */
const composerTracks = computed(() => store.lanim.composers ?? [])

/** 组合器行同样受搜索栏过滤：匹配目标 = def 显示名（缺失时用 id）。 */
const filteredComposerTracks = computed(() => {
  return filterBySearch(composerTracks.value, search.value, (c) => {
    return composerDefOf(c.id)?.name ?? c.id
  })
})

function composerDefOf(id: string): ComposerDef | null {
  return store.composerDefs[id] ?? null
}

/** 组合器轨道 def 是否缺失（灰显不可 k 帧）。 */
function isComposerMissing(id: string): boolean {
  return !composerDefOf(id)
}

/** 组合器轨道在播放头帧的激活成员索引。 */
function composerDisplayIndex(id: string): number {
  const track = composerTracks.value.find((c) => c.id === id)
  if (!track) return -1
  return sampleComposerIndex(track.keys, store.playhead)
}

function onComposerValueChange(id: string, index: number) {
  store.applyComposerValue(id, index)
}

function hasComposerKeyAtPlayhead(id: string): boolean {
  const track = composerTracks.value.find((c) => c.id === id)
  if (!track) return false
  return track.keys.some((k) => k.frame === store.playhead)
}

function onRemoveComposerKeyAtPlayhead(id: string) {
  store.removeComposerKeyNear(id, store.playhead)
}

function onToggleComposerTrack(id: string) {
  if (composerTracks.value.some((c) => c.id === id)) {
    store.removeComposerTrack(id)
  } else {
    const def = composerDefOf(id)
    if (def) store.addComposerTrack(def)
  }
}

function isTracked(id: string): boolean {
  return store.trackParamIds.has(id)
}

function trackOf(id: string) {
  return store.lanim.tracks.find((tr) => tr.paramId === id) ?? null
}

/** 行头卡片显示值：有轨道 → 当前帧采样值；无轨道 → 实时值。 */
function displayValue(p: ParamEntry): number {
  const track = trackOf(p.id)
  if (track && track.keys.length) return sampleTrack(track.keys, store.playhead)
  return store.liveValues[p.id] ?? p.value
}

function onValueChange(p: ParamEntry, v: number) {
  store.applyLiveValue(p.id, v)
}

function onToggleTrack(p: ParamEntry) {
  if (isTracked(p.id)) {
    store.removeTrack(p.id)
  } else {
    store.addTrack(p.id)
    store.upsertKeyframe(p.id, store.playhead, displayValue(p))
  }
}

/** 当前播放头帧上该参数轨道是否有关键帧（控制行头删帧按钮显隐）。 */
function hasKeyAtPlayhead(p: ParamEntry): boolean {
  const track = trackOf(p.id)
  if (!track) return false
  return track.keys.some((k) => k.frame === store.playhead)
}

function onRemoveKeyAtPlayhead(p: ParamEntry) {
  store.removeKeyframeNear(p.id, store.playhead)
}

/** 双击帧点：把播放头移动到该帧。 */
function onKeyframeDblClick(frame: number, e: MouseEvent) {
  e.stopPropagation()
  store.playhead = frame
}

// ── 采样折线几何 ────────────────────────────────────────────────────────────

/** 车道上下保护带（占行高比例）。 */
const CURVE_PAD = 0.1

/** 值 → 归一化比例（0=下界, 1=上界），clamp 到 [0,1]。 */
function v2t(paramId: string, v: number): number {
  const [min, max] = store.paramRanges[paramId] ?? [0, 1]
  const span = max - min || 1
  return Math.max(0, Math.min(1, (v - min) / span))
}

/** 归一化比例 → 行内 y 百分比（保护区映射：1=顶, 0=底）。 */
function t2topPct(t: number): number {
  return ((1 - t) * (1 - CURVE_PAD * 2) + CURVE_PAD) * 100
}

/** 帧点的行内 y 百分比（按关键帧值映射）。 */
function keyTopPct(paramId: string, v: number): number {
  return t2topPct(v2t(paramId, v))
}

/** 曲线几何参数：宽度（帧区像素）与帧号序列，供 polyline 采样。 */
const curveGeom = computed(() => {
  const width = durationFrames.value * effectivePpf()
  const frames: number[] = []
  for (let f = 0; f <= durationFrames.value; f++) frames.push(f)
  return { width, frames }
})

/** 每条 tracked 轨道的 polyline points（值 → y 百分比，viewBox 高度固定 100）。 */
const curves = computed(() => {
  const { width, frames } = curveGeom.value
  const out: Array<{ paramId: string; points: string }> = []
  for (const track of store.lanim.tracks) {
    if (!track.keys.length) continue
    const keys = dragDelta.value
      ? track.keys.map((key) => ({
        ...key,
        frame: key.frame + keyOffset({ kind: 'param', id: track.paramId, frame: key.frame }),
      })).sort((a, b) => a.frame - b.frame)
      : track.keys
    const pts = frames.map((f) => {
      const y = t2topPct(v2t(track.paramId, sampleTrack(keys, f)))
      return `${f2x(f).toFixed(2)},${y.toFixed(2)}`
    })
    out.push({ paramId: track.paramId, points: pts.join(' ') })
  }
  return out
})

function curveOf(paramId: string): string | null {
  return curves.value.find((c) => c.paramId === paramId)?.points ?? null
}

// ── 帧几何 ──────────────────────────────────────────────────────────────────

/** 行头宽度（可拖拽调整）。 */
const HEAD_MIN = 180
const HEAD_MAX = 460
const headWidth = ref(260)
/** 行高固定像素，保证左右两列一一平齐。 */
const RULER_H = 26
const ROW_H = 70

const lanesEl = ref<HTMLElement | null>(null)
const lanesInnerWidth = ref(800)
/** 右列横向滚动量（播放头覆盖层坐标修正用）。 */
const scrollLeft = ref(0)
/** lanes 容器相对 body 的横向起点（含 ResizeHandle 宽度，布局变化时自动刷新）。 */
const lanesOffsetX = ref(0)

/** 车道右侧安全距离（px），不参与帧映射。 */
const SAFE_TAIL_PX = 120

/** 像素/帧缩放；null = 自动适配面板宽度。Ctrl 滚轮缩放后为固定值。 */
const PPF_MIN = 0.5
const PPF_MAX = 40
const pxPerFrame = ref<number | null>(null)
const userZoomed = ref(false)

const durationFrames = computed(() => Math.max(1, store.lanim.durationFrames))

function fitPxPerFrame(): number {
  return Math.max(PPF_MIN, (lanesInnerWidth.value - SAFE_TAIL_PX) / durationFrames.value)
}

function effectivePpf(): number {
  return pxPerFrame.value ?? fitPxPerFrame()
}

function refreshWidth() {
  const el = lanesEl.value
  if (!el) return
  lanesInnerWidth.value = Math.max(200, el.clientWidth)
  lanesOffsetX.value = el.offsetLeft
}

let resizeObserver: ResizeObserver | null = null

onMounted(() => {
  refreshWidth()
  loadPresetFiles()
  document.addEventListener('mousedown', onDocClick)
  window.addEventListener('keydown', onShortcut)
  window.addEventListener('blur', cancelDrag)
  if (typeof ResizeObserver !== 'undefined' && lanesEl.value) {
    resizeObserver = new ResizeObserver(refreshWidth)
    resizeObserver.observe(lanesEl.value)
  }
})

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  resizeObserver = null
  cancelDrag()
  document.removeEventListener('mousedown', onDocClick)
  window.removeEventListener('keydown', onShortcut)
  window.removeEventListener('blur', cancelDrag)
})

function onLanesScroll() {
  const el = lanesEl.value
  if (!el) return
  scrollLeft.value = el.scrollLeft
  // 同步左列垂直滚动
  if (headEl.value) headEl.value.style.transform = `translateY(${-el.scrollTop}px)`
  if (drag?.kind === 'box') updateBox(drag.clientX, drag.clientY)
}

// 时长变化时，非手动缩放状态下重新适配面板宽度
watch(durationFrames, () => {
  if (!userZoomed.value) pxPerFrame.value = null
})

/** 车道内层总宽 = 帧区（缩放后）+ 右侧安全距离。 */
const laneContentWidth = computed(() => durationFrames.value * effectivePpf() + SAFE_TAIL_PX)

/** 帧 → 车道内横向像素（基于帧区，不含安全距离）。 */
function f2x(f: number): number {
  return f * effectivePpf()
}

/** 客户端 X → 帧号（整数吸附，clamp 到 [0, durationFrames]）。 */
function x2f(clientX: number): number {
  const el = lanesEl.value
  if (!el) return 0
  const rect = el.getBoundingClientRect()
  const x = Math.max(0, Math.min(rect.width, clientX - rect.left))
  const f = (x + scrollLeft.value) / Math.max(0.0001, effectivePpf())
  return Math.max(0, Math.min(durationFrames.value, Math.round(f)))
}

/** 刻度帧间隔：从 1/2/5×10ⁿ 序列中取使每格 ≥ 80px 的最小档位（密度固定，不随宽度变）。 */
const tickStep = computed(() => {
  const ppf = effectivePpf()
  const minPx = 80
  let base = 1
  for (;;) {
    for (const m of [1, 2, 5]) {
      if (base * m * ppf >= minPx) return base * m
    }
    base *= 10
  }
})

/** 标尺刻度：固定密度（tickStep 档位），覆盖到帧区末尾。 */
const ticks = computed(() => {
  const out: number[] = []
  const step = tickStep.value
  for (let f = 0; f <= durationFrames.value; f += step) out.push(f)
  return out
})

/** 行头列滚轮：转发垂直滚动到车道容器（边界时放行冒泡）。 */
function onHeadsWheel(e: WheelEvent) {
  const el = lanesEl.value
  if (!el) return
  const maxTop = el.scrollHeight - el.clientHeight
  const next = el.scrollTop + e.deltaY
  if ((e.deltaY < 0 && el.scrollTop <= 0) || (e.deltaY > 0 && next >= maxTop)) return
  e.preventDefault()
  el.scrollTop = next
}

/** Ctrl + 滚轮：以鼠标所在帧为中心缩放刻度密度。 */
function onLanesWheel(e: WheelEvent) {
  if (!e.ctrlKey) return
  e.preventDefault()
  const el = lanesEl.value
  if (!el) return
  const rect = el.getBoundingClientRect()
  // 鼠标下的帧（缩放锚点）
  const anchorX = e.clientX - rect.left
  const anchorFrame = (anchorX + el.scrollLeft) / Math.max(0.0001, effectivePpf())
  const old = effectivePpf()
  const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1
  const next = Math.max(PPF_MIN, Math.min(PPF_MAX, old * factor))
  if (next === old) return
  userZoomed.value = true
  pxPerFrame.value = next
  // 补偿 scrollLeft：锚点帧保持在鼠标下方
  el.scrollLeft = anchorFrame * next - anchorX
  scrollLeft.value = el.scrollLeft
}

function fmtTime(frame: number): string {
  const fps = store.lanim.fps || 60
  return (frame / fps).toFixed(2)
}

// ── 拖拽（播放头 / 关键帧） ─────────────────────────────────────────────────

type DragState =
  | { kind: 'playhead' }
  | { kind: 'keys'; startX: number; keys: KeySnapshot[] }
  | { kind: 'box'; startX: number; startY: number; clientX: number; clientY: number; base: KeyRef[]; moved: boolean }

let drag: DragState | null = null
const dragDelta = ref(0)
const box = ref<{ left: number; top: number; width: number; height: number } | null>(null)

function contentPoint(clientX: number, clientY: number) {
  const el = lanesEl.value!
  const rect = el.getBoundingClientRect()
  return { x: clientX - rect.left + el.scrollLeft, y: clientY - rect.top + el.scrollTop }
}

function updateBox(clientX: number, clientY: number) {
  if (!drag || drag.kind !== 'box' || !lanesEl.value) return
  drag.clientX = clientX
  drag.clientY = clientY
  const p = contentPoint(clientX, clientY)
  const left = Math.min(drag.startX, p.x), top = Math.min(drag.startY, p.y)
  const width = Math.abs(p.x - drag.startX), height = Math.abs(p.y - drag.startY)
  if (width > 3 || height > 3) drag.moved = true
  if (!drag.moved) return
  box.value = { left, top, width, height }
  const found: KeyRef[] = []
  lanesEl.value.querySelectorAll<HTMLElement>('.lane-row__key').forEach((node) => {
    const rect = node.getBoundingClientRect()
    const center = contentPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
    if (center.x < left || center.x > left + width || center.y < top || center.y > top + height) return
    const kind = node.dataset.kind as KeyRef['kind']
    const id = node.dataset.id
    if (id !== undefined) found.push({ kind, id, frame: Number(node.dataset.frame) })
  })
  const combined = new Map(drag.base.map((key) => [keyId(key), key]))
  for (const key of found) combined.set(keyId(key), key)
  selectedKeys.value = [...combined.values()]
}

function selected(key: KeyRef): boolean { return selectedIds.value.has(keyId(key)) }
function keyOffset(key: KeyRef): number { return drag?.kind === 'keys' && selected(key) ? dragDelta.value : 0 }

function onShortcut(e: KeyboardEvent) {
  const target = e.target
  if (target instanceof Element && target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return
  if (frameModal.state.visible || exportModal.state.visible || gifModal.state.visible) return
  if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && !drag) {
    e.preventDefault()
    store.onPlayheadGrab?.()
    const delta = e.key === 'ArrowLeft' ? -1 : 1
    store.playhead = Math.max(0, Math.min(store.lanim.durationFrames, store.playhead + delta))
    return
  }
  if (e.key === 'Escape') {
    if (drag) cancelDrag()
    else selectedKeys.value = []
    return
  }
  if (e.key === 'Delete' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && !drag && selectedKeys.value.length) {
    e.preventDefault()
    if (store.deleteKeys(selectedKeys.value)) selectedKeys.value = []
    return
  }
  if (!e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || e.repeat || drag) return
  const key = e.key.toLowerCase()
  if (key === 'c' || key === 'x') {
    const keys = snapshotKeys(store.lanim, selectedKeys.value)
    if (!keys.length || keys.length !== selectedKeys.value.length) return
    e.preventDefault()
    clipboard = keys.map((item) => ({ ...item }))
    if (key === 'x' && store.deleteKeys(selectedKeys.value)) selectedKeys.value = []
  } else if (key === 'v' && clipboard.length) {
    e.preventDefault()
    const earliest = Math.min(...clipboard.map((item) => item.frame))
    const pasted = clipboard.map((item) => ({ ...item, frame: item.frame - earliest + store.playhead }))
    const error = store.placeKeys(pasted)
    if (error) msg.warning(`无法粘贴：${error}`)
    else selectedKeys.value = pasted.map(({ kind, id, frame }) => ({ kind, id, frame }))
  }
}

function onWindowMove(e: MouseEvent) {
  if (!drag) return
  if (drag.kind === 'playhead') {
    store.playhead = x2f(e.clientX)
  } else if (drag.kind === 'keys') {
    const frames = drag.keys.map((key) => key.frame)
    const delta = Math.round((e.clientX - drag.startX) / effectivePpf())
    const next = Math.max(-Math.min(...frames), Math.min(durationFrames.value - Math.max(...frames), delta))
    const targets = drag.keys.map((key) => ({ ...key, frame: key.frame + next }))
    if (next !== dragDelta.value && !validateKeyPlacement(store.lanim, targets, drag.keys)) {
      dragDelta.value = next
      store.keyframePreview = next ? { sources: drag.keys, keys: targets } : null
    }
  } else {
    updateBox(e.clientX, e.clientY)
  }
}

function onWindowUp() {
  if (drag?.kind === 'keys' && dragDelta.value) {
    const targets = drag.keys.map((key) => ({ ...key, frame: key.frame + dragDelta.value }))
    const error = validateKeyPlacement(store.lanim, targets, drag.keys) || store.placeKeys(targets, drag.keys)
    if (error) msg.warning(`无法移动：${error}`)
    else selectedKeys.value = targets.map(({ kind, id, frame }) => ({ kind, id, frame }))
  } else if (drag?.kind === 'box' && !drag.moved && !drag.base.length) {
    selectedKeys.value = []
  }
  cancelDrag()
}

function cancelDrag() {
  drag = null
  dragDelta.value = 0
  store.keyframePreview = null
  box.value = null
  window.removeEventListener('mousemove', onWindowMove)
  window.removeEventListener('mouseup', onWindowUp)
}

function beginDrag(state: DragState, e: MouseEvent) {
  e.preventDefault()
  e.stopPropagation()
  drag = state
  window.addEventListener('mousemove', onWindowMove)
  window.addEventListener('mouseup', onWindowUp)
  if (state.kind === 'playhead') {
    // 播放中抓取播放头 → 先暂停，拖动由 playhead watch 实时采样
    store.onPlayheadGrab?.()
    store.playhead = x2f(e.clientX)
  }
}

function onRulerDown(e: MouseEvent) {
  if (e.button !== 0) return
  beginDrag({ kind: 'playhead' }, e)
}

function onLaneDown(e: MouseEvent) {
  if (e.button !== 0 || !lanesEl.value) return
  const point = contentPoint(e.clientX, e.clientY)
  beginDrag({ kind: 'box', startX: point.x, startY: point.y, clientX: e.clientX, clientY: e.clientY, base: e.ctrlKey ? [...selectedKeys.value] : [], moved: false }, e)
}

function onLaneDblClick(paramId: string, e: MouseEvent) {
  if (isPhysics(paramId)) return
  const track = trackOf(paramId)
  if (!track) return
  const f = x2f(e.clientX)
  if (track.keys.some((k) => k.frame === f)) return
  store.selectedTrackId = paramId
  store.upsertKeyframe(paramId, f, sampleTrack(track.keys, f))
}

function onKeyframeDown(paramId: string, frame: number, e: MouseEvent) {
  store.selectedTrackId = paramId
  onAnyKeyDown({ kind: 'param', id: paramId, frame }, e)
}

function onAnyKeyDown(key: KeyRef, e: MouseEvent) {
  if (e.button !== 0) return
  if (e.ctrlKey) {
    selectedKeys.value = selected(key) ? selectedKeys.value.filter((item) => keyId(item) !== keyId(key)) : [...selectedKeys.value, key]
    e.stopPropagation()
    e.preventDefault()
    return
  }
  if (!selected(key)) selectedKeys.value = [key]
  const keys = snapshotKeys(store.lanim, selectedKeys.value)
  if (keys.length) beginDrag({ kind: 'keys', startX: e.clientX, keys }, e)
}

function onComposerKeyDown(id: string, frame: number, e: MouseEvent) {
  store.selectedTrackId = 'composer:' + id
  onAnyKeyDown({ kind: 'composer', id, frame }, e)
}

function onComposerKeyDblClick(frame: number, e: MouseEvent) {
  e.stopPropagation()
  store.playhead = frame
}

// 左列垂直同步目标
const headEl = ref<HTMLElement | null>(null)

function onHeadDrag(dx: number) {
  headWidth.value = Math.max(HEAD_MIN, Math.min(HEAD_MAX, headWidth.value + dx))
}
</script>

<template>
  <div class="track-panel">
    <div class="track-panel__search">
      <SearchInput v-model="search" variant="edit" placeholder="搜索参数..." />
      <span v-if="selectedKeys.length" class="track-panel__selection">已选 {{ selectedKeys.length }} 帧</span>
      <div id="motion-preset-root" class="preset-root">
        <button
          class="preset-toggle"
          :class="{ 'is-open': presetOpen }"
          @click="togglePreset"
        >
          预设 <span class="caret">▾</span>
        </button>
        <ul v-if="presetOpen" class="preset-menu">
          <li
            v-for="name in presetFiles"
            :key="name"
            class="preset-item"
            :class="{ 'is-active': activePreset === name }"
            @click="onPresetPick(name)"
          >
            {{ name }}
          </li>
          <li v-if="presetFiles.length === 0" class="preset-empty">
            无可用预设
          </li>
        </ul>
      </div>
      <div id="motion-composer-root" class="preset-root">
        <button
          class="preset-toggle"
          :class="{ 'is-open': composerOpen }"
          @click="toggleComposer"
        >
          组合器 <span class="caret">▾</span>
        </button>
        <ul v-if="composerOpen" class="preset-menu">
          <li
            v-for="name in composerFiles"
            :key="name"
            class="preset-item"
            @click="onComposerPick(name)"
          >
            {{ name }}
          </li>
          <li v-if="composerFiles.length === 0" class="preset-empty">
            无可用组合器
          </li>
        </ul>
      </div>
      <label class="track-panel__physics-toggle" title="显示被 Live2D 物理系统驱动的参数（只读）">
        <input v-model="showPhysics" class="ui-switch" type="checkbox" role="switch" />
        <span>显示物理参数</span>
      </label>
      <label class="track-panel__physics-toggle" title="在车道上按帧绘制采样线段">
        <input v-model="showCurve" class="ui-switch" type="checkbox" role="switch" />
        <span>显示采样线</span>
      </label>
    </div>
    <div class="track-panel__body">
      <!-- 左列：行头（垂直滚动由右列 scroll 事件同步） -->
      <div class="track-panel__heads" :style="{ width: headWidth + 'px' }" @wheel="onHeadsWheel">
        <div ref="headEl" class="track-panel__heads-inner">
          <div class="head-row head-row--ruler" :style="{ height: RULER_H + 'px' }">
            <span class="head-row__ruler-info">{{ store.playhead }}帧 ({{ fmtTime(store.playhead) }}s)</span>
          </div>
          <div
            v-for="p in filtered"
            :key="p.id"
            class="head-row"
            :class="{ 'is-selected': store.selectedTrackId === p.id }"
            :style="{ height: ROW_H + 'px' }"
          >
            <EditRangeCard
              :context-key="`${wmdlStore.selectedModelId}:${store.playhead}`"
              :name="p.id"
              :min="p.min"
              :max="p.max"
              :model-value="displayValue(p)"
              :highlight="isTracked(p.id)"
              :disabled="isPhysics(p.id)"
              @update:model-value="onValueChange(p, $event)"
            />
            <div v-if="isPhysics(p.id)" class="head-row__physics-mask">
              <span>该参数由物理驱动</span>
            </div>
            <button
              v-if="hasKeyAtPlayhead(p)"
              type="button"
              class="head-row__btn head-row__btn--del"
              :title="`移除第 ${store.playhead} 帧的关键帧`"
              @click.stop="onRemoveKeyAtPlayhead(p)"
            >
              ✕
            </button>
            <button
              type="button"
              class="head-row__btn"
              :class="{ 'is-tracked': isTracked(p.id) }"
              :disabled="!isTracked(p.id) && isPhysics(p.id)"
              :title="isTracked(p.id) ? '移除轨道' : isPhysics(p.id) ? '该参数由物理驱动，无法建轨' : '添加为轨道（当前帧插帧）'"
              @click.stop="onToggleTrack(p)"
            >
              {{ isTracked(p.id) ? '−' : '+' }}
            </button>
          </div>
          <!-- 组合器轨道行头 -->
          <div
            v-for="c in filteredComposerTracks"
            :key="'composer-' + c.id"
            class="head-row"
            :class="{ 'is-selected': store.selectedTrackId === 'composer:' + c.id }"
            :style="{ height: ROW_H + 'px' }"
          >
            <ComposerHeadCard
              v-if="composerDefOf(c.id)"
              :def="composerDefOf(c.id)!"
              :model-value="composerDisplayIndex(c.id)"
              :highlight="true"
              :disabled="false"
              @update:model-value="onComposerValueChange(c.id, $event)"
            />
            <div v-else class="head-row__missing">
              <span>组合器 {{ c.id }} 定义缺失</span>
            </div>
            <button
              v-if="hasComposerKeyAtPlayhead(c.id)"
              type="button"
              class="head-row__btn head-row__btn--del"
              :title="`移除第 ${store.playhead} 帧的关键帧`"
              @click.stop="onRemoveComposerKeyAtPlayhead(c.id)"
            >
              ✕
            </button>
            <button
              type="button"
              class="head-row__btn"
              :class="{ 'is-tracked': true }"
              title="移除组合器轨道"
              @click.stop="onToggleComposerTrack(c.id)"
            >
              −
            </button>
          </div>
        </div>
      </div>
      <ResizeHandle side="right" @drag="onHeadDrag" />
      <!-- 右列：标尺 + 车道（双向滚动；Ctrl+滚轮缩放刻度密度） -->
      <div ref="lanesEl" class="track-panel__lanes" @scroll="onLanesScroll" @wheel="onLanesWheel">
        <div class="track-panel__lanes-inner" :style="{ width: laneContentWidth + 'px' }">
          <!-- 标尺 -->
          <div class="lane-row lane-row--ruler" :style="{ height: RULER_H + 'px' }" @mousedown="onRulerDown">
            <div
              v-for="f in ticks"
              :key="f"
              class="lane-row__tick"
              :style="{ left: f2x(f) + 'px' }"
            >
              <span class="lane-row__tick-label">{{ f }}</span>
            </div>
          </div>
          <!-- 车道 -->
          <div
            v-for="p in filtered"
            :key="p.id"
            class="lane-row"
            :class="{ 'is-selected': store.selectedTrackId === p.id }"
            :style="{ height: ROW_H + 'px' }"
            @mousedown="onLaneDown"
            @dblclick="onLaneDblClick(p.id, $event)"
          >
            <template v-if="isTracked(p.id)">
              <svg
                v-if="showCurve && curveOf(p.id)"
                class="lane-row__curve"
                :viewBox="`0 0 ${curveGeom.width} 100`"
                preserveAspectRatio="none"
                :style="{ width: curveGeom.width + 'px' }"
              >
                <polyline :points="curveOf(p.id)!" :vector-effect="'non-scaling-stroke'" />
              </svg>
              <div
                v-for="key in trackOf(p.id)?.keys ?? []"
                :key="key.frame"
                class="lane-row__key"
                :class="{ 'is-key-selected': selected({ kind: 'param', id: p.id, frame: key.frame }) }"
                :data-kind="'param'" :data-id="p.id" :data-frame="key.frame"
                :style="{ left: f2x(key.frame + keyOffset({ kind: 'param', id: p.id, frame: key.frame })) + 'px', top: keyTopPct(p.id, key.v) + '%' }"
                title="拖动改帧 / 双击移动播放头 / Delete 删除选中帧"
                @mousedown="onKeyframeDown(p.id, key.frame, $event)"
                @dblclick.stop="onKeyframeDblClick(key.frame, $event)"
                @contextmenu.prevent
              />
            </template>
          </div>
          <!-- 组合器车道（只显示帧点，垂直居中） -->
          <div
            v-for="c in filteredComposerTracks"
            :key="'composer-' + c.id"
            class="lane-row"
            :class="{ 'is-selected': store.selectedTrackId === 'composer:' + c.id }"
            :style="{ height: ROW_H + 'px' }"
            @mousedown="onLaneDown"
          >
            <div
              v-for="key in c.keys"
              :key="key.frame"
              class="lane-row__key lane-row__key--composer"
              :class="{ 'is-missing': isComposerMissing(c.id), 'is-key-selected': selected({ kind: 'composer', id: c.id, frame: key.frame }) }"
              :data-kind="'composer'" :data-id="c.id" :data-frame="key.frame"
              :style="{ left: f2x(key.frame + keyOffset({ kind: 'composer', id: c.id, frame: key.frame })) + 'px', top: '50%' }"
              :title="isComposerMissing(c.id) ? '组合器定义缺失' : '拖动改帧 / 双击移动播放头 / Delete 删除选中帧'"
              @mousedown="onComposerKeyDown(c.id, key.frame, $event)"
              @dblclick.stop="onComposerKeyDblClick(key.frame, $event)"
              @contextmenu.prevent
            />
          </div>
          <div v-if="box" class="track-panel__selection-box" :style="{ left: box.left + 'px', top: box.top + 'px', width: box.width + 'px', height: box.height + 'px' }" />
        </div>
      </div>
      <!-- 播放头覆盖层（不随滚动；left 随 lanesOffsetX/scrollLeft 修正） -->
      <div
        class="track-panel__playhead"
        :style="{
          left: `calc(${lanesOffsetX}px + ${f2x(store.playhead) - scrollLeft}px)`,
          top: RULER_H + 'px',
        }"
      />
    </div>
    <div v-if="!filtered.length && !filteredComposerTracks.length" class="track-panel__empty">无匹配参数</div>
  </div>
</template>

<style scoped>
.track-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--ui-panel);
}

.track-panel__search {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px;
  flex-shrink: 0;
}

/* SearchInput 默认 width:100%，这里改为弹性收缩，给右侧开关/按钮让位 */
.track-panel__search :deep(.search-box) {
  width: auto;
  flex: 1;
  min-width: 0;
}
.track-panel__physics-toggle {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  font-size: 12px;
  color: var(--ui-muted);
  cursor: pointer;
  white-space: nowrap;
  user-select: none;
}

.track-panel__physics-toggle input {
  cursor: pointer;
}

.preset-root {
  position: relative;
  flex-shrink: 0;
}

.preset-toggle {
  background: var(--ui-control-fill);
  border: 1px solid var(--ui-control-line);
  border-radius: var(--ui-radius-compact);
  color: var(--ui-text);
  font-size: 13px;
  padding: 6px 12px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  transition: border-color 0.15s, background 0.15s;
  white-space: nowrap;
}

.preset-toggle:hover,
.preset-toggle.is-open {
  border-color: var(--ui-link);
}

.caret {
  font-size: 10px;
  color: var(--ui-muted);
}

.preset-menu {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  z-index: 20;
  min-width: 180px;
  max-height: 240px;
  overflow-y: auto;
  margin: 0;
  padding: 4px;
  list-style: none;
  background: var(--ui-menu-fill);
  border: 1px solid var(--ui-link);
  border-radius: var(--ui-radius-control);
  box-shadow: var(--ui-panel-shadow);
}

.preset-item {
  padding: 6px 12px;
  font-size: 13px;
  color: var(--ui-text);
  cursor: pointer;
  border-radius: var(--ui-radius-compact);
  white-space: nowrap;
}

.preset-item:hover {
  background: var(--ui-hover);
}

.preset-item.is-active {
  background: var(--ui-selected);
  color: var(--ui-link);
}

.preset-empty {
  padding: 6px 12px;
  font-size: 12px;
  color: var(--ui-muted);
  cursor: default;
}

.track-panel__body {
  position: relative;
  display: flex;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

/* 左列：行头（层级高于播放头，红线只出现在车道区） */
.track-panel__heads {
  position: relative;
  z-index: 4;
  flex-shrink: 0;
  overflow: hidden;
  border-right: 1px solid var(--ui-line);
  background: var(--ui-panel);
}

.track-panel__heads-inner {
  will-change: transform;
}

.head-row {
  position: relative;
  box-sizing: border-box;
  padding: 3px 26px 3px 4px;
  border-bottom: 1px solid var(--ui-line);
  display: flex;
  align-items: center;
}

/* 卡片固定尺寸：填满行内余下空间，不随内容伸缩 */
.head-row :deep(.range-card) {
  flex: 1;
  min-width: 0;
  height: calc(100% - 6px);
  overflow: hidden;
  gap: 3px;
  padding: 4px 8px;
}

.head-row :deep(.range-card .range-card__track),
.head-row :deep(.range-card:not(.is-highlight) .range-card__track) {
  background: color-mix(in srgb, var(--ui-edge) 52%, var(--ui-well));
}

.head-row--ruler {
  padding: 0 8px;
  font-size: 11px;
  color: var(--ui-muted);
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--ui-panel);
  box-sizing: border-box;
}

.head-row__ruler-info {
  font-variant-numeric: tabular-nums;
}

.head-row__btn {
  position: absolute;
  top: 6px;
  right: 6px;
  width: 18px;
  height: 18px;
  padding: 0;
  border: 1px solid var(--ui-edge);
  border-radius: 3px;
  background: var(--ui-panel);
  color: var(--ui-text);
  cursor: pointer;
  line-height: 1;
  font-size: 12px;
}

.head-row__btn:hover {
  border-color: var(--ui-link);
  color: var(--ui-link);
}

.head-row__btn.is-tracked {
  border-color: var(--ui-link);
  color: var(--ui-link);
}

/* 物理参数遮罩：盖住卡片，黑底红字提示；pointer-events 穿透（卡片本身已禁用） */
.head-row__physics-mask {
  position: absolute;
  inset: 3px 26px 3px 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--ui-floating);
  border-radius: 4px;
  pointer-events: none;
  z-index: 1;
}

.head-row__physics-mask span {
  color: var(--ui-danger);
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
}

/* 删帧按钮：由 v-if 控制显隐，出现本身即提示"已对准帧" */
.head-row__btn--del {
  right: 28px;
  color: var(--ui-danger);
  border-color: var(--ui-danger);
}

.head-row__btn--del:hover {
  border-color: var(--ui-danger);
  color: var(--ui-danger);
  background: var(--ui-panel-tint-danger);
}

/* 右列：标尺 + 车道 */
.track-panel__lanes {
  flex: 1;
  min-width: 0;
  overflow: auto;
}

.track-panel__lanes-inner {
  position: relative;
}

.track-panel__selection { color: var(--ui-link); font-size: 12px; white-space: nowrap; }
.track-panel__selection-box { position: absolute; z-index: 3; border: 1px solid var(--ui-link); background: color-mix(in srgb, var(--ui-link) 18%, transparent); pointer-events: none; box-sizing: border-box; }

.lane-row {
  position: relative;
  border-bottom: 1px solid var(--ui-line);
  box-sizing: border-box;
}

.lane-row--ruler {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--ui-panel);
  cursor: ew-resize;
}

.lane-row__tick {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 1px;
  background: var(--ui-edge);
}

.lane-row__tick-label {
  position: absolute;
  top: 4px;
  left: 3px;
  font-size: 10px;
  color: var(--ui-muted);
  white-space: nowrap;
}

.lane-row__curve {
  position: absolute;
  top: 0;
  left: 0;
  height: 100%;
  pointer-events: none;
  overflow: visible;
}

.lane-row__curve polyline {
  fill: none;
  stroke: var(--ui-link);
  stroke-width: 1.5;
}

.lane-row__key {
  --key-color: var(--ui-accent);
  --key-border: color-mix(in srgb, var(--key-color) 40%, var(--ui-window));
  position: absolute;
  width: 10px;
  height: 10px;
  box-sizing: border-box;
  border-radius: 50%;
  background: var(--key-color);
  border: 1px solid var(--key-border);
  cursor: ew-resize;
  transform: translate(-50%, -50%);
}

:global(:root[data-scheme="light"]) .lane-row__key {
  --key-border: color-mix(in srgb, var(--key-color) 30%, var(--ui-text));
}

.lane-row__key:hover {
  background: var(--ui-link);
}

.lane-row__key.is-key-selected { outline: 2px solid var(--ui-warning); outline-offset: 2px; z-index: 1; }

/* 组合器帧点：绿色系以示区分；定义缺失时灰显 */
.lane-row__key--composer {
  --key-color: var(--ui-success);
  border-radius: 2px;
}

.lane-row__key--composer:hover {
  background: var(--ui-success);
}

.lane-row__key--composer.is-missing {
  background: var(--ui-edge);
  border-color: var(--ui-line);
  cursor: not-allowed;
}

/* 组合器定义缺失的行头灰显提示 */
.head-row__missing {
  flex: 1;
  min-width: 0;
  height: calc(100% - 6px);
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--ui-well);
  border: 1px solid var(--ui-line);
  border-radius: 4px;
  overflow: hidden;
}

.head-row__missing span {
  color: var(--ui-muted);
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 播放头覆盖层（层级低于行头列，高于车道） */
.track-panel__playhead {
  position: absolute;
  bottom: 0;
  width: 2px;
  margin-left: -1px;
  background: var(--ui-danger);
  pointer-events: none;
  z-index: 2;
}

.track-panel__empty {
  flex-shrink: 0;
  padding: 24px 16px;
  color: var(--ui-muted);
  font-size: 12px;
  text-align: center;
}
</style>
