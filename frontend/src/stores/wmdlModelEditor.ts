import { defineStore } from 'pinia'
import { choosePath } from '../utils/fileDialog'
import {
  PickLive2DModel,
  ListMotionAndExpressionFiles,
  SaveModelJsonFile,
  SaveModelJsonFileDialog,
} from '../../wailsjs/go/main/App'
import { pathDirname, pathRelative, pathBasename, pathCombine } from '../path_utils'
import {
  readMotionsAndExpressionsFromJson,
  listParameters,
  listParts,
  writeParameter,
  writePartOpacity,
} from '../live2d/coreAdapter'
import type { WmdlConfig, WmdlModelItem, InitParamEntry } from './wmdlTypes'
import { clearModelTextureRecords } from '../live2d/textureUtils'

function wmdlSnapshot(config: WmdlConfig): string {
  const { name, figureTemplate, transformTemplate, live2dBounds, models } = config
  return JSON.stringify({ name, figureTemplate, transformTemplate, live2dBounds,
    models: models.map(({ jsonAbsPath, offsetX, offsetY }) => ({ jsonAbsPath, offsetX, offsetY })) })
}
function modelEditsSnapshot(model: WmdlModelItem): string {
  const overrides = (entries: InitParamEntry[]) => entries.filter(p => p.override !== undefined)
    .map(p => ({ id: p.id, override: p.override }))
  return JSON.stringify({
    motions: serializeMotionGroups(model),
    expressions: model.expressions,
    params: model.isMoc3 ? [] : overrides(model.initParams),
    parts: model.isMoc3 ? [] : overrides(model.initOpacities),
  })
}

function makeUniqueMotionName(baseName: string, usedNames: Set<string>): string {
  if (!usedNames.has(baseName)) return baseName
  let idx = 2
  while (usedNames.has(`${baseName}_${idx}`)) idx++
  return `${baseName}_${idx}`
}

function motionGroups(model: WmdlModelItem): Record<string, any> {
  return model.motionGroups ?? (model.isMoc3
    ? model.rawJsonObject?.FileReferences?.Motions : model.rawJsonObject?.motions) ?? {}
}

function serializeMotionGroups(model: WmdlModelItem): Record<string, any> {
  const groups = new Map(Object.entries(deepClone(motionGroups(model))))
  for (const entry of model.motions) {
    const list = groups.get(entry.name)
    const first = Array.isArray(list) ? list[0] : undefined
    if (first && typeof first === 'object') {
      const key = first.File != null ? 'File' : first.file != null ? 'file' : model.isMoc3 ? 'File' : 'file'
      if (typeof first[key] !== 'string' || first[key].trim() !== entry.path) first[key] = entry.path
    } else {
      groups.set(entry.name, [{ [model.isMoc3 ? 'File' : 'file']: entry.path }])
    }
  }
  return Object.fromEntries(groups)
}

/** Editor-specific: output of `scanDirectory`. */
export interface ScannedEntry {
  kind: 'motion' | 'expression'
  name: string
  absPath: string
  relPath: string
  subFolders: string[]
}
export type { WmdlConfig, WmdlModelItem, InitParamEntry }
import { deriveNameFromFile, buildModelItem, buildInMemoryWmdlConfig, configToJson, parseWmdlJson, sortByName, deepClone, detectModelTypeFromJson, readRawJsonObject, toFileUrl, deriveNameFromPath } from '../utils/wmdlUtils'
export { deriveNameFromFile }

export const useWmdlModelEditorStore = defineStore('wmdlModelEditor', {
  state: () => ({
    currentWmdl: {
      name: '',
      figureTemplate: '',
      transformTemplate: '',
      live2dBounds: [0, 0, 0, 0],
      models: [],
      wmdlFilePath: undefined,
    } as WmdlConfig,
    selectedModelId: null as string | null,
    dynamicTextureWatch: false,
    savedWmdlSnapshot: '',
    savedModelSnapshots: {} as Record<string, string>,
    loadErrors: {} as Record<string, string>,
    loadingModelIds: [] as string[],
    pathRequests: {} as Record<string, number>,
  }),

  getters: {
    isDirty(): boolean {
      const configDirty = this.savedWmdlSnapshot
        ? wmdlSnapshot(this.currentWmdl) !== this.savedWmdlSnapshot
        : this.currentWmdl.models.length > 0 || !!this.currentWmdl.name || !!this.currentWmdl.figureTemplate ||
          !!this.currentWmdl.transformTemplate || this.currentWmdl.live2dBounds.some(Boolean)
      return configDirty || this.currentWmdl.models.some((m) =>
        this.savedModelSnapshots[m.id] !== undefined &&
        modelEditsSnapshot(m) !== this.savedModelSnapshots[m.id])
    },
    selectedModel(state): WmdlModelItem | null {
      if (!state.selectedModelId) return null
      return state.currentWmdl.models.find((m) => m.id === state.selectedModelId) ?? null
    },
  },

  actions: {
    markWmdlSaved(): void {
      this.savedWmdlSnapshot = wmdlSnapshot(this.currentWmdl)
    },
    markModelLoaded(id: string): void {
      const model = this.currentWmdl.models.find((m) => m.id === id)
      if (model && this.savedModelSnapshots[id] === undefined) {
        this.savedModelSnapshots[id] = modelEditsSnapshot(model)
      }
    },
    normalizeMainOffset(): void {
      const main = this.currentWmdl.models[0]
      if (main) { main.offsetX = 0; main.offsetY = 0 }
    },
    reorderModels(fromIndex: number, toIndex: number): void {
      const models = this.currentWmdl.models
      if (fromIndex < 0 || fromIndex >= models.length || toIndex < 0 || toIndex >= models.length) return
      const [item] = models.splice(fromIndex, 1)
      models.splice(toIndex, 0, item)
      this.normalizeMainOffset()
    },
    /** Add a new model by prompting the user to pick a file. */
    async addModel(): Promise<WmdlModelItem | null> {
      const targetWmdl = this.currentWmdl
      const jsonPath = await choosePath(() => PickLive2DModel())
      if (!jsonPath || this.currentWmdl !== targetWmdl) return null

      const rawJsonObject = await readRawJsonObject(jsonPath)
      if (this.currentWmdl !== targetWmdl) return null
      if (!rawJsonObject) throw new Error(`无法读取模型描述：${jsonPath}`)

      const id = crypto.randomUUID()
      const base = this.currentWmdl.wmdlFilePath ? pathDirname(this.currentWmdl.wmdlFilePath) : ''
      const modelRelativePath = pathRelative(base, jsonPath)
      const name = deriveNameFromPath(jsonPath)
      const isMoc3 = detectModelTypeFromJson(rawJsonObject)

      const item: WmdlModelItem = {
        id,
        name,
        modelRelativePath,
        jsonAbsPath: jsonPath,
        offsetX: 0,
        offsetY: 0,
        motions: [],
        expressions: [],
        initParams: [],
        initOpacities: [],
        rawJsonObject,
        state: { visible: true },
        isMoc3,
      }
      this.currentWmdl.models.push(item)
      this.selectedModelId = id
      return item
    },

    /** Remove a model by id. */
    async removeModel(id: string): Promise<void> {
      clearModelTextureRecords(id)
      delete this.savedModelSnapshots[id]
      delete this.loadErrors[id]
      delete this.pathRequests[id]
      this.currentWmdl.models = this.currentWmdl.models.filter((m) => m.id !== id)
      this.normalizeMainOffset()
      if (this.selectedModelId === id) {
        this.selectedModelId =
          this.currentWmdl.models.length > 0
            ? this.currentWmdl.models[this.currentWmdl.models.length - 1].id
            : null
      }
    },

    /** Select a model by id. */
    selectModel(id: string | null): void {
      this.selectedModelId = id
    },

    /** 设置动态更新纹理开关；具体启停逻辑由 EditStage 中的 watcher 监听该字段变化来驱动。 */
    setDynamicTextureWatch(enabled: boolean): void {
      this.dynamicTextureWatch = enabled
    },

    /** Toggle a model's runtime visibility flag. Not persisted to the wmdl file. */
    toggleVisible(id: string): void {
      const model = this.currentWmdl.models.find((m) => m.id === id)
      if (model) {
        model.state.visible = !model.state.visible
      }
    },

    /** Serialize currentWmdl to external wmdl JSON format. */
    toJson(): string {
      return configToJson(this.currentWmdl)
    },

    /** Parse external wmdl JSON into currentWmdl and load all model directories. */
    async fromJson(json: string, filePath: string): Promise<void> {
      const { config } = await parseWmdlJson(json, filePath)
      this.currentWmdl = config
      this.selectedModelId = config.models.length > 0 ? config.models[0].id : null
      this.savedModelSnapshots = {}
      this.loadErrors = {}
      this.pathRequests = {}
      this.markWmdlSaved()
    },

    /** Load a live2d model json as an in-memory single-main-model wmdl (no disk write). */
    async loadInMemory(jsonPath: string): Promise<void> {
      const config = await buildInMemoryWmdlConfig(jsonPath)
      this.currentWmdl = config
      this.selectedModelId = config.models.length > 0 ? config.models[0].id : null
      this.savedModelSnapshots = {}
      this.loadErrors = {}
      this.pathRequests = {}
      this.savedWmdlSnapshot = ''
    },

    /** Update currentWmdl fields directly (for wmdl panel editing). */
    updateConfig(patch: Partial<Pick<WmdlConfig, 'name' | 'figureTemplate' | 'transformTemplate' | 'live2dBounds'>>): void {
      Object.assign(this.currentWmdl, patch)
    },

    /** Update a single model's offset. */
    updateModelOffset(id: string, offsetX: number, offsetY: number): void {
      const model = this.currentWmdl.models.find((m) => m.id === id)
      if (model && Number.isFinite(offsetX) && Number.isFinite(offsetY)) {
        const isMain = model === this.currentWmdl.models[0]
        model.offsetX = isMain ? 0 : Number(offsetX.toFixed(3))
        model.offsetY = isMain ? 0 : Number(offsetY.toFixed(3))
      }
    },

    /** Update a single model's path by picking a new file. */
    async changeModelPath(id: string): Promise<void> {
      const jsonPath = await choosePath(() => PickLive2DModel())
      if (!jsonPath) return

      const model = this.currentWmdl.models.find((m) => m.id === id)
      if (!model) return
      const request = (this.pathRequests[id] ?? 0) + 1
      this.pathRequests[id] = request
      const rawJsonObject = await readRawJsonObject(jsonPath)
      if (this.pathRequests[id] !== request || !this.currentWmdl.models.includes(model)) return
      if (!rawJsonObject) throw new Error(`无法读取模型描述：${jsonPath}`)

      const base = this.currentWmdl.wmdlFilePath ? pathDirname(this.currentWmdl.wmdlFilePath) : ''
      const modelRelativePath = pathRelative(base, jsonPath)
      const name = deriveNameFromPath(jsonPath)

      clearModelTextureRecords(id)
      delete this.savedModelSnapshots[id]
      delete this.loadErrors[id]
      model.modelRelativePath = modelRelativePath
      model.name = name

      model.motions = []
      delete model.motionGroups
      model.expressions = []
      model.initParams = []
      model.initOpacities = []
      model.rawJsonObject = rawJsonObject
      model.isMoc3 = detectModelTypeFromJson(model.rawJsonObject)
      model.jsonAbsPath = jsonPath
    },

    /** Reset to a blank wmdl config. */
    reset(): void {
      this.currentWmdl = {
        name: '',
        figureTemplate: '',
        transformTemplate: '',
        live2dBounds: [0, 0, 0, 0],
        models: [],
        wmdlFilePath: undefined,
      }
      this.selectedModelId = null
      this.savedModelSnapshots = {}
      this.loadErrors = {}
      this.pathRequests = {}
      this.markWmdlSaved()
    },

    /**
     * Populate cached motions / expressions for a model by reading its model
     * descriptor json (model.json / model3.json) via /abs_files/... fetch.
     */
    async populateMotionsExps(modelId: string): Promise<void> {
      const item = this.currentWmdl.models.find((m) => m.id === modelId)
      if (!item || !item.jsonAbsPath) return
      const path = item.jsonAbsPath
      const raw = item.rawJsonObject
      const { motions, expressions } = await readMotionsAndExpressionsFromJson(
        path,
      )
      if (!this.currentWmdl.models.includes(item) || item.jsonAbsPath !== path || item.rawJsonObject !== raw) return
      item.motions = sortByName(motions)
      item.expressions = sortByName(expressions)
    },

    /**
     * Populate initParams / initOpacities from coreModel snapshot.
     */
    async populateInitValues(modelId: string): Promise<void> {
      const item = this.currentWmdl.models.find((m) => m.id === modelId)
      if (!item) return
      const params = listParameters(modelId)
      const parts = listParts(modelId)
      const oldParamMap = new Map(item.initParams.map((p) => [p.id, p]))
      const oldPartMap = new Map(item.initOpacities.map((p) => [p.id, p]))

      const isMoc3 = item.isMoc3
      let jsonInitParamMap = new Map<string, number>()
      let jsonInitOpacityMap = new Map<string, number>()
      if (!isMoc3 && item.rawJsonObject && typeof item.rawJsonObject === 'object') {
        const jsonParams = Array.isArray(item.rawJsonObject.init_params)
          ? item.rawJsonObject.init_params
          : []
        const jsonOpacities = Array.isArray(item.rawJsonObject.init_opacities)
          ? item.rawJsonObject.init_opacities
          : []
        jsonInitParamMap = new Map(
          jsonParams
            .filter((p: any) => p && typeof p.id === 'string')
            .map((p: any) => [p.id, Number(p.value) as number]),
        )
        jsonInitOpacityMap = new Map(
          jsonOpacities
            .filter((p: any) => p && typeof p.id === 'string')
            .map((p: any) => [p.id, Number(p.value) as number]),
        )
      }

      item.initParams = params.map((p) => {
        const old = oldParamMap.get(p.id)
        const jsonVal = jsonInitParamMap.get(p.id)
        const override =
          old?.override !== undefined
            ? old.override
            : jsonVal !== undefined
              ? jsonVal
              : undefined
        const entry: InitParamEntry = {
          id: p.id,
          value: p.value,
          min: p.min,
          max: p.max,
        }
        if (override !== undefined) {
          entry.override = override
          writeParameter(item.id, p.id, override)
        }
        return entry
      })
      item.initOpacities = parts.map((p) => {
        const old = oldPartMap.get(p.id)
        const jsonVal = jsonInitOpacityMap.get(p.id)
        const override =
          old?.override !== undefined
            ? old.override
            : jsonVal !== undefined
              ? jsonVal
              : undefined
        const entry: InitParamEntry = { id: p.id, value: p.value }
        if (override !== undefined) {
          entry.override = override
          writePartOpacity(item.id, p.id, override)
        }
        return entry
      })
    },

    /** Build the asset URL for a model (used by EditStage to load via /abs_files/). */
    getModelAssetUrl(model: WmdlModelItem): string {
      return toFileUrl(model.jsonAbsPath)
    },

    /**
     * 给所有已加载模型写入同一参数值。命中的模型会同步写入 override 与
     * coreModel；未命中该参数 id 的模型跳过。
     */
    applyParamToAll(paramId: string, value: number): void {
      for (const m of this.currentWmdl.models) {
        const entry = m.initParams.find((p) => p.id === paramId)
        if (!entry) continue
        writeParameter(m.id, paramId, value)
        entry.override = value
      }
    },

    /**
     * 重置所有已加载模型上同一参数的覆写。命中的模型会写回 value 并移除
     * override；未命中或本来就没有 override 的模型跳过。
     */
    resetParamForAll(paramId: string): void {
      for (const m of this.currentWmdl.models) {
        const entry = m.initParams.find((p) => p.id === paramId)
        if (!entry) continue
        writeParameter(m.id, paramId, entry.value)
        delete entry.override
      }
    },

    // ─── Motion / Expression entry edits (in-memory only) ────────────────────
    renameEntry(kind: 'motion' | 'expression', path: string, oldName: string, name: string): void {
      const model = this.selectedModel
      if (!model) return
      name = name.trim()
      const field = kind === 'motion' ? 'motions' : 'expressions'
      const items = model[field]
      if (!name) throw new Error('名称不能为空')
      if (items.some((it) => it.name === name && !(it.path === path && it.name === oldName)) ||
        (kind === 'motion' && name !== oldName && Object.hasOwn(motionGroups(model), name))) {
        throw new Error('名称已存在')
      }
      const item = items.find((it) => it.path === path && it.name === oldName)
      if (item) {
        if (kind === 'motion') {
          model.motionGroups = Object.fromEntries(Object.entries(motionGroups(model))
            .map(([key, value]) => [key === oldName ? name : key, deepClone(value)]))
        }
        item.name = name
        model[field] = sortByName(items)
      }
    },

    /** Append a single motion entry to the selected model. */
    addMotion(name: string, path: string): void {
      const m = this.selectedModel
      if (!m) return
      const modelDir = pathDirname(m.jsonAbsPath)
      const relPath = pathRelative(modelDir, path)
      if (m.motions.some((it) => it.path === relPath)) return
      const usedNames = new Set([...m.motions.map((it) => it.name), ...Object.keys(motionGroups(m))])
      const uniqueName = makeUniqueMotionName(name, usedNames)
      m.motions = sortByName([...m.motions, { name: uniqueName, path: relPath }])
    },

    /** Append a single expression entry to the selected model. */
    addExpression(name: string, path: string): void {
      const m = this.selectedModel
      if (!m) return
      const modelDir = pathDirname(m.jsonAbsPath)
      const relPath = pathRelative(modelDir, path)
      if (m.expressions.some((it) => it.path === relPath)) return
      m.expressions = sortByName([...m.expressions, { name, path: relPath }])
    },

    /** Append a batch of motion entries to the selected model, deduplicated by path. */
    addMotionsBatch(items: Array<{ name: string; path: string }>): void {
      const m = this.selectedModel
      if (!m) return
      const modelDir = pathDirname(m.jsonAbsPath)
      const existing = new Set(m.motions.map((it) => it.path))
      const usedNames = new Set([...m.motions.map((it) => it.name), ...Object.keys(motionGroups(m))])
      const next = [...m.motions]
      for (const it of items) {
        const relPath = pathRelative(modelDir, it.path)
        if (existing.has(relPath)) continue
        existing.add(relPath)
        const uniqueName = makeUniqueMotionName(it.name, usedNames)
        usedNames.add(uniqueName)
        next.push({ name: uniqueName, path: relPath })
      }
      m.motions = sortByName(next)
    },

    /** Append a batch of expression entries to the selected model, deduplicated by path. */
    addExpressionsBatch(items: Array<{ name: string; path: string }>): void {
      const m = this.selectedModel
      if (!m) return
      const modelDir = pathDirname(m.jsonAbsPath)
      const existing = new Set(m.expressions.map((it) => it.path))
      const next = [...m.expressions]
      for (const it of items) {
        const relPath = pathRelative(modelDir, it.path)
        if (existing.has(relPath)) continue
        existing.add(relPath)
        next.push({ name: it.name, path: relPath })
      }
      m.expressions = sortByName(next)
    },

    /** Clear all motions on the selected model. */
    clearMotions(): void {
      const m = this.selectedModel
      if (!m) return
      m.motions = []
      m.motionGroups = {}
    },

    /** Clear all expressions on the selected model. */
    clearExpressions(): void {
      const m = this.selectedModel
      if (!m) return
      m.expressions = []
    },

    /**
     * 把当前选中模型的 motions 数组整体覆盖到其余所有模型。
     */
    syncMotionsToOthers(): void {
      const src = this.selectedModel
      if (!src) return
      const items = src.motions
      const srcBase = pathDirname(src.jsonAbsPath)
      for (const target of this.currentWmdl.models) {
        if (target.id === src.id) continue
        const targetBase = pathDirname(target.jsonAbsPath)
        target.motionGroups = {}
        target.motions = items.map((it) => ({
          name: it.name,
          path: pathRelative(targetBase, pathCombine(srcBase, it.path)),
        }))
      }
    },

    /** 同 syncMotionsToOthers，作用于 expressions 数组。 */
    syncExpressionsToOthers(): void {
      const src = this.selectedModel
      if (!src) return
      const items = src.expressions
      const srcBase = pathDirname(src.jsonAbsPath)
      for (const target of this.currentWmdl.models) {
        if (target.id === src.id) continue
        const targetBase = pathDirname(target.jsonAbsPath)
        target.expressions = items.map((it) => ({
          name: it.name,
          path: pathRelative(targetBase, pathCombine(srcBase, it.path)),
        }))
      }
    },

    /** Remove a single motion. Matches both `name` and `path` to avoid deleting a same-named entry. */
    removeMotion(name: string, path: string): void {
      const m = this.selectedModel
      if (!m || !m.motions.some((it) => it.name === name && it.path === path)) return
      m.motions = m.motions.filter((it) => !(it.name === name && it.path === path))
      if (!m.motions.some((it) => it.name === name)) {
        m.motionGroups = deepClone(motionGroups(m))
        delete m.motionGroups[name]
      }
    },

    /** Remove a single expression. Matches both `name` and `path` to avoid deleting a same-named entry. */
    removeExpression(name: string, path: string): void {
      const m = this.selectedModel
      if (!m) return
      m.expressions = m.expressions.filter((it) => !(it.name === name && it.path === path))
    },

    /**
     * Scan a directory for motion and expression files via the Go backend.
     */
    async scanDirectory(dir: string, modelDir: string, recursive = true): Promise<ScannedEntry[]> {
      if (!dir) return []
      const list = (await ListMotionAndExpressionFiles(dir, recursive)) as any[]
      return list.map((it) => {
        const absPath = String(it.absPath ?? '')
        const subFolders = Array.isArray(it.subFolders)
          ? (it.subFolders as any[]).map((s) => String(s)).filter((s) => s.length > 0)
          : []
        return {
          kind: String(it.kind) as 'motion' | 'expression',
          name: String(it.name ?? ''),
          absPath,
          relPath: absPath ? pathRelative(modelDir, absPath) : '',
          subFolders,
        }
      })
    },

    /**
     * 把指定模型的 motions / expressions / initParams / initOpacities 写回到
     * rawJsonObject 的对应位置。
     */
    serializeModelToJson(item: WmdlModelItem): any {
      if (!item.rawJsonObject || typeof item.rawJsonObject !== 'object') {
        throw new Error(`serializeModelToJson: ${item.name} 缺少 rawJsonObject，请重新加载模型`)
      }
      const out = deepClone(item.rawJsonObject)
      const isMoc3 = item.isMoc3

      if (isMoc3) {
        if (!out.FileReferences || typeof out.FileReferences !== 'object') {
          out.FileReferences = {}
        }
        out.FileReferences.Motions = serializeMotionGroups(item)
        out.FileReferences.Expressions = item.expressions.map((e) => ({
          Name: e.name,
          File: e.path,
        }))
      } else {
        out.motions = serializeMotionGroups(item)
        out.expressions = item.expressions.map((e) => ({
          name: e.name,
          file: e.path,
        }))
        out.init_params = item.initParams
          .filter((p) => p.override !== undefined)
          .map((p) => ({ id: p.id, value: p.override as number }))
        out.init_opacities = item.initOpacities
          .filter((p) => p.override !== undefined)
          .map((p) => ({ id: p.id, value: p.override as number }))
      }
      return out
    },

    /** Save the specified model's descriptor json to its jsonAbsPath. */
    async saveModelJson(modelId: string): Promise<{ path: string } | null> {
      const item = this.currentWmdl.models.find((m) => m.id === modelId)
      if (!item) return null
      if (this.loadingModelIds.includes(modelId)) throw new Error('模型正在加载，请等待加载完成后再保存模型 JSON')
      if (this.loadErrors[modelId]) throw new Error('模型加载失败，请先更改路径修复后再保存模型 JSON')
      const obj = this.serializeModelToJson(item)
      const content = JSON.stringify(obj, null, 2)
      await SaveModelJsonFile(item.jsonAbsPath, content)
      item.motionGroups = item.isMoc3 ? obj.FileReferences.Motions : obj.motions
      this.savedModelSnapshots[item.id] = modelEditsSnapshot(item)
      return { path: item.jsonAbsPath }
    },

    /** Save descriptor jsons for every model. Returns the list of saved paths. */
    async saveAllModelJsons(): Promise<string[]> {
      const saved: string[] = []
      for (const item of this.currentWmdl.models) {
        const res = await this.saveModelJson(item.id)
        if (res) saved.push(res.path)
      }
      return saved
    },

    /**
     * Prompt for a destination path and save the specified model's descriptor json there.
     */
    async saveModelJsonAs(modelId: string): Promise<{ path: string } | null> {
      const item = this.currentWmdl.models.find((m) => m.id === modelId)
      if (!item) return null
      if (this.loadingModelIds.includes(modelId)) throw new Error('模型正在加载，请等待加载完成后再保存模型 JSON')
      if (this.loadErrors[modelId]) throw new Error('模型加载失败，请先更改路径修复后再保存模型 JSON')
      const newPath = await choosePath(() => SaveModelJsonFileDialog(item.jsonAbsPath))
      if (!newPath) return null
      if (!this.currentWmdl.models.includes(item)) return null
      if (this.loadingModelIds.includes(modelId)) throw new Error('模型正在加载，请等待加载完成后再保存模型 JSON')
      if (this.loadErrors[modelId]) throw new Error('模型加载失败，请先更改路径修复后再保存模型 JSON')
      const obj = this.serializeModelToJson(item)
      const content = JSON.stringify(obj, null, 2)
      await SaveModelJsonFile(newPath, content)
      if (!this.currentWmdl.models.includes(item)) return { path: newPath }
      item.jsonAbsPath = newPath
      item.rawJsonObject = obj
      item.motionGroups = item.isMoc3 ? obj.FileReferences.Motions : obj.motions
      const base = this.currentWmdl.wmdlFilePath ? pathDirname(this.currentWmdl.wmdlFilePath) : ''
      item.modelRelativePath = pathRelative(base, newPath)
      this.savedModelSnapshots[item.id] = modelEditsSnapshot(item)
      return { path: newPath }
    },
  },
})
