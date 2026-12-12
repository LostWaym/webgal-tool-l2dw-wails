import { ReadTextFile, PickPreviewProjectFile, SavePreviewProjectFileDialog, MissingPreviewProjectFiles } from '../../wailsjs/go/main/App'
import { choosePath } from './fileDialog'
import { pathCombine, pathDirname, pathRelative } from '../path_utils'
import { buildInMemoryWmdlConfig, buildModelItem, deepClone as copy, buildWmdlConfig, resolveWmdlModelPath, wmdlModelReferences } from './wmdlUtils'
import { createDefaultTransformState, DEFAULT_BLINK_STATE, DEFAULT_FILTER_STATE, DEFAULT_FOCUS_STATE, useModelStore } from '../stores/previewStore'
import { previewRuntime } from './runtimeRegistry'
import { SpecialId } from '../live2d/specialIds'
import { isPreviewGuide, mergePreviewGuides, type PreviewGuide } from './previewGuides'
import type { ModelEntry, FigureGroupEntry, TransformSnapshot, TransformState, FilterState, FocusState, BlinkState } from '../stores/previewStore'

type Store = ReturnType<typeof useModelStore>
type ProjectModel = Pick<ModelEntry, 'id' | 'name' | 'kind' | 'visible' | 'playing' | 'state' | 'ignoreFigureGroupSelect'> & {
  source: string
  subModels: Array<{ path: string; offsetX: number; offsetY: number }>
  config?: { figureTemplate: string; transformTemplate: string; bounds?: [number, number, number, number] }
}

export interface PreviewProject {
  format: 'w2proj'
  version: 1
  models: ProjectModel[]
  figureGroups: FigureGroupEntry[]
  background: { path: string | null; state: TransformState; filter: FilterState; template: string; transformTemplate: string }
  stage: { state: TransformState; filter: FilterState; transformTemplate: string }
  camera?: TransformState
  guides?: PreviewGuide[]
  snapshots: TransformSnapshot[]
  imageTemplates: { figure: string; transform: string }
  filters: Record<string, FilterState>
  focus: Record<string, FocusState>
  blink: Record<string, BlinkState>
}

const relative = (base: string, path: string) => path ? pathRelative(base, path) : ''
const absolute = (base: string, path: string) => path ? pathCombine(base, path) : ''

export async function choosePreviewSavePath(): Promise<string> {
  let path = await choosePath(() => SavePreviewProjectFileDialog())
  if (!path) return ''
  if (!/\.w2proj$/i.test(path)) {
    path += '.w2proj'
    const missing = await MissingPreviewProjectFiles([path])
    if (!missing?.length && !window.confirm(`文件已存在，是否覆盖？\n${path}`)) return ''
  }
  return path
}

export function serializePreviewProject(store: Store, path: string): string {
  const base = pathDirname(path)
  const project: PreviewProject = {
    format: 'w2proj', version: 1,
    models: store.models.map(m => ({
      id: m.id, name: m.name, kind: m.kind, visible: m.visible, playing: m.playing, state: m.state,
      ignoreFigureGroupSelect: m.ignoreFigureGroupSelect,
      source: relative(base, m.kind === 'image' ? m.imageUrl || '' : m.wmdlConfig?.wmdlFilePath || m.jsonPath),
      subModels: m.wmdlModels.map(item => ({ path: relative(base, item.jsonAbsPath), offsetX: item.offsetX, offsetY: item.offsetY })),
      config: m.wmdlConfig ? { figureTemplate: m.wmdlConfig.figureTemplate, transformTemplate: m.wmdlConfig.transformTemplate, bounds: m.wmdlConfig.bounds ?? m.wmdlConfig.live2dBounds } : undefined,
    })),
    figureGroups: store.figureGroups,
    background: { path: store.backgroundUrl ? relative(base, store.backgroundUrl) : null, state: store.bgState, filter: store.bgFilterState, template: store.bgTemplate, transformTemplate: store.bgTransformTemplate },
    stage: { state: store.stageState, filter: store.stageFilterState, transformTemplate: store.stageTransformTemplate },
    camera: store.cameraState,
    guides: store.guides,
    snapshots: store.transformSnapshots,
    imageTemplates: { figure: store.imageFigureTemplate, transform: store.imageTransformTemplate },
    filters: store.figureFilterStates, focus: store.figureFocusStates, blink: store.figureBlinkStates,
  }
  return JSON.stringify(project, null, 2)
}

export function normalizeFilterState(raw?: Partial<FilterState>): FilterState {
  const merged: FilterState = { ...DEFAULT_FILTER_STATE }
  if (!recordValue(raw)) return merged
  for (const key of Object.keys(DEFAULT_FILTER_STATE) as Array<keyof FilterState>) {
    const value = raw![key]
    if (typeof value === 'number' && Number.isFinite(value)) {
      merged[key] = value
    }
  }
  return merged
}

export function normalizeFocusState(raw?: Partial<FocusState>): FocusState {
  return {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : DEFAULT_FOCUS_STATE.enabled,
    x: typeof raw?.x === 'number' && Number.isFinite(raw.x) ? raw.x : DEFAULT_FOCUS_STATE.x,
    y: typeof raw?.y === 'number' && Number.isFinite(raw.y) ? raw.y : DEFAULT_FOCUS_STATE.y,
    instant: typeof raw?.instant === 'boolean' ? raw.instant : DEFAULT_FOCUS_STATE.instant,
  }
}

export function normalizeBlinkState(raw?: Partial<BlinkState>): BlinkState {
  return {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : DEFAULT_BLINK_STATE.enabled,
    blinkInterval: typeof raw?.blinkInterval === 'number' && Number.isFinite(raw.blinkInterval) ? raw.blinkInterval : DEFAULT_BLINK_STATE.blinkInterval,
    blinkIntervalRandom: typeof raw?.blinkIntervalRandom === 'number' && Number.isFinite(raw.blinkIntervalRandom) ? raw.blinkIntervalRandom : DEFAULT_BLINK_STATE.blinkIntervalRandom,
    closingDuration: typeof raw?.closingDuration === 'number' && Number.isFinite(raw.closingDuration) ? raw.closingDuration : DEFAULT_BLINK_STATE.closingDuration,
    closedDuration: typeof raw?.closedDuration === 'number' && Number.isFinite(raw.closedDuration) ? raw.closedDuration : DEFAULT_BLINK_STATE.closedDuration,
    openingDuration: typeof raw?.openingDuration === 'number' && Number.isFinite(raw.openingDuration) ? raw.openingDuration : DEFAULT_BLINK_STATE.openingDuration,
  }
}

const ASSET_FILE_EXT_RE = /\.(moc3?|png|jpe?g|webp|json|mtn|wav|mp3|ogg)$/i

export function collectDescriptorAssetPaths(data: any, descriptorPath: string): string[] {
  if (!recordValue(data)) return []
  const dir = pathDirname(descriptorPath)
  const result = new Set<string>()
  const addPath = (value: unknown) => {
    if (typeof value === 'string' && ASSET_FILE_EXT_RE.test(value)) {
      result.add(absolute(dir, value))
    }
  }
  const addPathList = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(addPath)
    else addPath(value)
  }
  const addFileEntries = (entries: unknown) => {
    if (!Array.isArray(entries)) return
    for (const item of entries) {
      if (typeof item === 'string') addPath(item)
      else if (recordValue(item)) {
        addPath(item.File ?? item.file)
        addPath(item.Sound ?? item.sound)
      }
    }
  }

  const refs = recordValue(data.FileReferences) ? data.FileReferences : data
  addPath(refs.Moc ?? refs.model)
  addPathList(refs.Textures ?? refs.textures)
  addPath(refs.Physics ?? refs.physics)
  addPath(refs.Pose ?? refs.pose)
  addPath(refs.UserData ?? refs.userData)
  addPath(refs.DisplayInfo ?? refs.displayInfo)
  addFileEntries(refs.Expressions ?? refs.expressions)

  const motions = refs.Motions ?? refs.motions
  if (recordValue(motions)) {
    for (const group of Object.values(motions)) {
      addFileEntries(group)
    }
  }
  return [...result]
}

function validate(raw: any): asserts raw is PreviewProject {
  const transform = (v: any) => v && [v.x, v.y, v.rotation, v.scale?.x, v.scale?.y].every(Number.isFinite)
  const record = (v: any) => v && typeof v === 'object' && !Array.isArray(v)
  const numericRecord = (v: any) => record(v) && Object.values(v).every(Number.isFinite)
  const focusRecord = (v: any) => record(v) &&
    (v.enabled === undefined || typeof v.enabled === 'boolean') &&
    (v.instant === undefined || typeof v.instant === 'boolean') &&
    (v.x === undefined || Number.isFinite(v.x)) &&
    (v.y === undefined || Number.isFinite(v.y))
  const blinkRecord = (v: any) => record(v) &&
    (v.enabled === undefined || typeof v.enabled === 'boolean') &&
    [v.blinkInterval, v.blinkIntervalRandom, v.closingDuration, v.closedDuration, v.openingDuration].every(n => n === undefined || Number.isFinite(n))
  if (!record(raw) || raw.format !== 'w2proj' || raw.version !== 1 || !Array.isArray(raw.models) || !Array.isArray(raw.figureGroups) || !Array.isArray(raw.snapshots) || !record(raw.background) || !record(raw.stage) || !record(raw.imageTemplates) || !record(raw.filters) || !record(raw.focus) || !record(raw.blink)) throw new Error('项目格式无效或版本不受支持')
  if (!transform(raw.background.state) || !transform(raw.stage.state) || !numericRecord(raw.background.filter) || !numericRecord(raw.stage.filter) || (raw.background.path !== null && typeof raw.background.path !== 'string') || [raw.background.template, raw.background.transformTemplate, raw.stage.transformTemplate, raw.imageTemplates.figure, raw.imageTemplates.transform].some(v => typeof v !== 'string') || Object.values(raw.filters).some(v => !numericRecord(v)) || Object.values(raw.focus).some(v => !focusRecord(v)) || Object.values(raw.blink).some(v => !blinkRecord(v))) throw new Error('项目场景数据无效')
  if (raw.camera !== undefined && (!transform(raw.camera) || raw.camera.scale.x <= 0 || raw.camera.scale.x !== raw.camera.scale.y)) throw new Error('项目镜头数据无效')
  if (raw.guides !== undefined && (!Array.isArray(raw.guides) || !raw.guides.every(isPreviewGuide))) throw new Error('项目游标数据无效')
  const ids = new Set<string>()
  for (const m of raw.models) {
    if (!record(m) || typeof m.id !== 'string' || !m.id || ids.has(m.id) || typeof m.name !== 'string' || !['live2d', 'image'].includes(m.kind) || typeof m.source !== 'string' || typeof m.visible !== 'boolean' || !transform(m.state) || !record(m.playing) || (m.playing.motion !== null && (!record(m.playing.motion) || typeof m.playing.motion.group !== 'string' || !Number.isInteger(m.playing.motion.index) || typeof m.playing.motion.name !== 'string')) || (m.playing.expression !== null && (!record(m.playing.expression) || !Number.isInteger(m.playing.expression.index) || typeof m.playing.expression.name !== 'string')) || !Array.isArray(m.subModels) || m.subModels.some((s: any) => !record(s) || typeof s.path !== 'string' || !Number.isFinite(s.offsetX) || !Number.isFinite(s.offsetY)) || (m.config !== undefined && (!record(m.config) || typeof m.config.figureTemplate !== 'string' || typeof m.config.transformTemplate !== 'string' || (m.config.bounds !== undefined && (!Array.isArray(m.config.bounds) || m.config.bounds.length !== 4 || !m.config.bounds.every(Number.isFinite)))))) throw new Error('项目立绘数据无效')
    ids.add(m.id)
  }
  for (const g of raw.figureGroups) {
    if (!record(g) || typeof g.id !== 'string' || !g.id.startsWith('group:') || ids.has(g.id) || typeof g.name !== 'string' || !Number.isFinite(g.x) || !Number.isFinite(g.y) || !Array.isArray(g.targetIds) || !Array.isArray(g.targetGroupIds) || [...g.targetIds, ...g.targetGroupIds].some((id: any) => typeof id !== 'string') || [g.includeBackground, g.includeAllFigures, g.includeStageMainCmdCopy, g.editAnchorOnly].some(v => typeof v !== 'boolean')) throw new Error('项目立绘组数据无效')
    if (g.applyCameraToStageCopy !== undefined && typeof g.applyCameraToStageCopy !== 'boolean') throw new Error('项目立绘组数据无效')
    ids.add(g.id)
  }
  if (raw.snapshots.some((s: any) => !record(s) || typeof s.id !== 'string' || typeof s.name !== 'string' || !transform(s))) throw new Error('项目快照数据无效')
}

// Canonicalize separator and "." aliases only. An absolute POSIX path may
// traverse a symlink before "..", and case may distinguish files on either OS.
function projectFileKey(path: string, windows: boolean): string {
  if (windows && /^[\\/]{2}[?.][\\/]/.test(path)) return path
  const name = windows ? path.replace(/\\/g, '/').replace(/^[a-z]:\//, drive => drive.toUpperCase()) : path
  const root = name.match(/^\/+/)?.[0] ?? ''
  const parts = name.slice(root.length).split('/')
  const file = parts.pop()!
  const directories = parts.filter(part => part && part !== '.')
  return root + [...directories, file].join('/')
}

function createProjectJsonReader(projectPath: string) {
  const windows = /^(?:[a-z]:[\\/]|\\\\)/i.test(projectPath)
  const files = new Map<string, Promise<any>>()
  return (path: string) => {
    const key = projectFileKey(path, windows)
    let pending = files.get(key)
    if (!pending) {
      pending = ReadTextFile(path).then(text => JSON.parse(text))
      files.set(key, pending)
    }
    return pending
  }
}

export interface SelectedPreviewProject {
  path: string
  project: PreviewProject
  missing: string[]
  apply: (store: Store) => Promise<void>
}

export async function choosePreviewProject(): Promise<SelectedPreviewProject | null> {
  const path = await choosePath(() => PickPreviewProjectFile())
  if (!path) return null
  const project: unknown = JSON.parse(await ReadTextFile(path))
  validate(project)
  const base = pathDirname(path)
  const readJson = createProjectJsonReader(path)
  const paths = new Set<string>()
  const checkedDescriptors = new Set<string>()
  if (project.background.path) paths.add(absolute(base, project.background.path))
  for (const m of project.models) {
    if (m.source) paths.add(absolute(base, m.source))
    for (const sub of m.subModels) if (sub.path) paths.add(absolute(base, sub.path))
  }
  // Model descriptors reference additional assets, including textures, motions and expressions.
  for (const model of project.models) {
    const descriptors = model.subModels.filter(s => s.path).map(s => absolute(base, s.path))
    const source = absolute(base, model.source)
    if (model.kind === 'live2d' && /\.wmdl$/i.test(source)) {
      try {
        const nested = wmdlModelReferences(await readJson(source))
          .map(ref => resolveWmdlModelPath(ref.modelRelativePath, source))
        for (const path of nested) {
          descriptors.push(path)
          paths.add(path)
        }
      } catch { /* The source itself is checked below. */ }
    }
    for (const descriptor of descriptors) {
      if (checkedDescriptors.has(descriptor)) continue
      checkedDescriptors.add(descriptor)
      try {
        const data = await readJson(descriptor)
        for (const assetPath of collectDescriptorAssetPaths(data, descriptor)) {
          paths.add(assetPath)
        }
      } catch { /* Missing or invalid descriptors are reported when loading. */ }
    }
  }
  const missing = await MissingPreviewProjectFiles([...paths])
  return { path, project, missing: missing || [], apply: store => applyPreviewProject(store, project, path, readJson) }
}

function recordValue(value: any): boolean { return !!value && typeof value === 'object' }

export async function applyPreviewProject(store: Store, project: PreviewProject, path: string, readJson = createProjectJsonReader(path)): Promise<void> {
  // Model items are independently editable, even when they share a source file.
  const readForModel = async (file: string) => structuredClone(await readJson(file))
  const base = pathDirname(path)
  const models: ModelEntry[] = []
  for (const saved of project.models) {
    const source = absolute(base, saved.source)
    let config
    if (saved.kind === 'live2d') {
      try {
        config = /\.wmdl$/i.test(source)
          ? (await buildWmdlConfig(await readForModel(source), source, readForModel)).config
          : await buildInMemoryWmdlConfig(source, readForModel)
      } catch {
        const items = await Promise.all(saved.subModels.map(async s => {
          const item = await buildModelItem(absolute(base, s.path), source, readForModel)
          if (item) { item.offsetX = s.offsetX; item.offsetY = s.offsetY }
          return item
        }))
        config = { name: saved.name, figureTemplate: '', transformTemplate: '', live2dBounds: [0, 0, 0, 0] as [number, number, number, number], models: items.filter((item): item is NonNullable<typeof item> => !!item), wmdlFilePath: source }
      }
      if (saved.config) Object.assign(config, saved.config)
    }
    models.push({ id: saved.id, name: saved.name, kind: saved.kind, jsonPath: config?.models[0]?.jsonAbsPath || '', imageUrl: saved.kind === 'image' ? source : undefined, visible: saved.visible, playing: copy(saved.playing), state: copy(saved.state), wmdlModels: config?.models || [], wmdlConfig: config, isMoc3: config?.models[0]?.isMoc3 || false, ignoreFigureGroupSelect: saved.ignoreFigureGroupSelect })
  }
  const cameraFrameVisible = store.cameraFrameVisible
  store.$reset()
  store.cameraFrameVisible = cameraFrameVisible
  const normalizeRecord = <T>(entries: Record<string, Partial<T>>, fn: (v?: Partial<T>) => T): Record<string, T> =>
    Object.fromEntries(Object.entries(entries).map(([id, value]) => [id, fn(value)]))
  store.$patch({ models, figureGroups: copy(project.figureGroups).map(g => ({ ...g, applyCameraToStageCopy: g.applyCameraToStageCopy ?? false })), backgroundUrl: project.background.path ? absolute(base, project.background.path) : null, bgState: copy(project.background.state), bgFilterState: normalizeFilterState(project.background.filter), bgTemplate: project.background.template, bgTransformTemplate: project.background.transformTemplate, stageState: copy(project.stage.state), stageFilterState: normalizeFilterState(project.stage.filter), stageTransformTemplate: project.stage.transformTemplate, transformSnapshots: copy(project.snapshots), imageFigureTemplate: project.imageTemplates.figure, imageTransformTemplate: project.imageTemplates.transform, figureFilterStates: normalizeRecord(project.filters, normalizeFilterState), figureFocusStates: normalizeRecord(project.focus, normalizeFocusState), figureBlinkStates: normalizeRecord(project.blink, normalizeBlinkState) })
  store.cameraState = project.camera ? copy(project.camera) : createDefaultTransformState()
  store.guides = mergePreviewGuides([], copy(project.guides ?? []))
  const camera = previewRuntime.specialContainers.get(SpecialId.Camera)
  if (camera) {
    camera.position.set(store.cameraState.x, store.cameraState.y)
    camera.scale.set(store.cameraState.scale.x)
    camera.rotation = store.cameraState.rotation * Math.PI / 180
  }
}
